/*
Copyright 2026 The Kubernetes Authors.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

	http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

package main

import (
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/networkpolicy"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
)

const (
	// dynamicOwnerSessionTTL bounds how long a revoked login can keep owning
	// shared stateless state without re-validation.
	dynamicOwnerSessionTTL = 10 * time.Minute
	// dynamicOwnerSessionHeader tells clients to establish an owner session.
	dynamicOwnerSessionHeader = "X-Headlamp-Dynamic-Owner"
	// dynamicOwnerSessionExpiresHeader carries the session expiry in Unix seconds.
	dynamicOwnerSessionExpiresHeader = "X-Headlamp-Dynamic-Owner-Expires"
	// dynamicOwnerSessionVersion prefixes signed owner sessions so the format
	// can change without accepting old values.
	dynamicOwnerSessionVersion = "v1"
	// dynamicOwnerSessionGenerationBytes bounds the browser-generation nonce.
	dynamicOwnerSessionGenerationBytes = 32
	// maxDynamicOwnerGenerations is a fail-closed allowlist of live browser
	// generations. Capacity eviction revokes the oldest entries.
	maxDynamicOwnerGenerations = 4096
	// fallbackDynamicOwnerGenerationTTL keeps a session-scoped cookie active
	// when SessionTTL is intentionally zero.
	fallbackDynamicOwnerGenerationTTL = 24 * time.Hour
)

var activeDynamicOwnerGenerations = newBoundedTTLCache[string](
	maxDynamicOwnerGenerations)

// ownerSessionSigner issues and verifies owner sessions with a per-process
// key, so sessions never outlive the server that validated the login.
type ownerSessionSigner struct {
	// key is the random HMAC-SHA256 key generated at startup.
	key []byte
}

// dynamicOwnerSessions signs the owner sessions issued by this process.
var dynamicOwnerSessions = newOwnerSessionSigner()

// newDynamicOwnerGeneration returns a non-authorizing browser-session nonce.
func newDynamicOwnerGeneration() string {
	generation := make([]byte, dynamicOwnerSessionGenerationBytes)
	_, _ = rand.Read(generation)

	return base64.RawURLEncoding.EncodeToString(generation)
}

func dynamicOwnerGenerationExpiry(sessionTTL int) time.Time {
	ttl := time.Duration(sessionTTL) * time.Second
	if ttl <= 0 {
		ttl = fallbackDynamicOwnerGenerationTTL
	}

	return time.Now().Add(ttl)
}

func activateDynamicOwnerGeneration(generation, ownerID string, sessionTTL int) {
	activeDynamicOwnerGenerations.put(
		generation, ownerID, dynamicOwnerGenerationExpiry(sessionTTL))
}

func refreshDynamicOwnerGeneration(
	generation, ownerID string, sessionTTL int,
) bool {
	now := time.Now()

	return activeDynamicOwnerGenerations.update(
		generation, ownerID, dynamicOwnerGenerationExpiry(sessionTTL), now)
}

func dynamicOwnerGenerationActive(generation string) bool {
	_, ok := activeDynamicOwnerGeneration(generation)

	return ok
}

func activeDynamicOwnerGeneration(generation string) (string, bool) {
	return activeDynamicOwnerGenerations.get(generation, time.Now())
}

// dynamicOwnerSessionAt returns only a session whose signed value was issued
// for the browser generation currently carried by r.
func dynamicOwnerSessionAt(
	r *http.Request, now time.Time,
) (string, time.Time, bool) {
	value := dynamicOwnerSessionCookie(r)

	ownerID, signedGeneration, expires, ok := dynamicOwnerSessions.verifySession(value, now)
	if !ok {
		return "", time.Time{}, false
	}

	requestGeneration := dynamicOwnerGeneration(r)
	if signedGeneration == "" || requestGeneration == "" ||
		subtle.ConstantTimeCompare([]byte(signedGeneration), []byte(requestGeneration)) != 1 ||
		!dynamicOwnerGenerationActive(requestGeneration) {
		return "", time.Time{}, false
	}

	return ownerID, expires, true
}

// dynamicOwnerGeneration returns the browser generation captured before
// credential normalization stripped Cookie, or reads it directly when no
// normalization occurred.
func dynamicOwnerGeneration(r *http.Request) string {
	if generation, ok := r.Context().Value(dynamicOwnerGenerationKey{}).(string); ok {
		return generation
	}

	return auth.GetDynamicOwnerGenerationCookie(r)
}

// dynamicOwnerSessionCookie returns the owner session captured before Cookie
// normalization, or reads it directly for unnormalized requests.
func dynamicOwnerSessionCookie(r *http.Request) string {
	if session, ok := r.Context().Value(dynamicOwnerSessionKey{}).(string); ok {
		return session
	}

	return auth.GetDynamicOwnerCookie(r)
}

// dynamicOwnerSessionID returns the validated owner currently carried by r.
// It is used to bind login transitions to only the affected WebSockets.
func dynamicOwnerSessionID(r *http.Request) string {
	ownerID, _, ok := dynamicOwnerSessionAt(r, time.Now())
	if !ok {
		return ""
	}

	return ownerID
}

// newOwnerSessionSigner returns a signer with a fresh random key.
func newOwnerSessionSigner() *ownerSessionSigner {
	key := make([]byte, sha256.Size)
	// crypto/rand.Read never returns an error and always fills the buffer.
	_, _ = rand.Read(key)

	return &ownerSessionSigner{key: key}
}

// mac returns the HMAC-SHA256 of payload bound to dynamicOwnerSessionVersion.
func (s *ownerSessionSigner) mac(payload string) []byte {
	mac := hmac.New(sha256.New, s.key)
	_, _ = mac.Write([]byte(dynamicOwnerSessionVersion + "." + payload))

	return mac.Sum(nil)
}

// issue returns a legacy session value for compatibility tests.
func (s *ownerSessionSigner) issue(ownerID string, expires time.Time) string {
	return s.issueWithGeneration(ownerID, "", expires)
}

// issueWithGeneration binds one session to a browser credential generation.
func (s *ownerSessionSigner) issueWithGeneration(
	ownerID, generation string, expires time.Time,
) string {
	// Identity fields are dot-delimited. Emitting a separator here can turn a
	// legacy session into a generation-bound session with a different owner.
	if !strings.HasPrefix(ownerID, "auth-") || len(ownerID) == len("auth-") ||
		strings.Contains(ownerID, ".") || strings.Contains(generation, ".") {
		return ""
	}

	payload := ownerID + "." + strconv.FormatInt(expires.Unix(), 10)
	if generation != "" {
		payload += "." + generation
	}

	return dynamicOwnerSessionVersion + "." + payload + "." +
		base64.RawURLEncoding.EncodeToString(s.mac(payload))
}

// verify returns the owner ID in value and true when value was issued by s for
// an authenticated owner and has not expired as of now. Any malformed, forged
// or expired value returns false.
func (s *ownerSessionSigner) verify(value string, now time.Time) (string, bool) {
	ownerID, _, _, ok := s.verifySession(value, now)

	return ownerID, ok
}

// verifySession verifies a legacy or generation-bound owner session.
func (s *ownerSessionSigner) verifySession(
	value string, now time.Time,
) (string, string, time.Time, bool) {
	ownerID, generation, expires, ok := s.sessionIdentity(value)
	if !ok || !now.Before(expires) {
		return "", "", time.Time{}, false
	}

	return ownerID, generation, expires, true
}

// sessionIdentity verifies the signature and returns identity fields even if
// the session has expired. It is only for revoking already-authorized sockets,
// never for establishing a new owner.
func (s *ownerSessionSigner) sessionIdentity(
	value string,
) (string, string, time.Time, bool) {
	parts := strings.Split(value, ".")
	if (len(parts) != 4 && len(parts) != 5) || parts[0] != dynamicOwnerSessionVersion ||
		!strings.HasPrefix(parts[1], "auth-") ||
		len(parts[1]) == len("auth-") {
		return "", "", time.Time{}, false
	}

	payloadEnd := len(parts) - 1
	payload := strings.Join(parts[1:payloadEnd], ".")

	signature, err := base64.RawURLEncoding.DecodeString(parts[payloadEnd])
	if err != nil || !hmac.Equal(signature, s.mac(payload)) {
		return "", "", time.Time{}, false
	}

	expires, err := strconv.ParseInt(parts[2], 10, 64)
	if err != nil {
		return "", "", time.Time{}, false
	}

	generation := ""
	if len(parts) == 5 {
		generation = parts[3]
	}

	return parts[1], generation, time.Unix(expires, 0), true
}

// handleDynamicOwnerSession exchanges a Headlamp login for the trusted cluster
// in the path for a short-lived owner session. The login is validated with a
// SelfSubjectReview; an existing owner session is never accepted here.
func (c *HeadlampConfig) handleDynamicOwnerSession(w http.ResponseWriter, r *http.Request) {
	ownerID, err := c.validatedLoginOwnerID(r, mux.Vars(r)["clusterName"])
	if err != nil {
		c.writeDynamicOwnerError(w, r, err)

		return
	}

	generation := dynamicOwnerGeneration(r)
	if generation == "" || !dynamicOwnerGenerationActive(generation) {
		previousOwnerID, _, _, valid := dynamicOwnerSessions.sessionIdentity(
			dynamicOwnerSessionCookie(r))
		if valid && previousOwnerID != ownerID {
			c.invalidateDynamicOwnerConnections(previousOwnerID)
		}

		generation = newDynamicOwnerGeneration()
		activateDynamicOwnerGeneration(generation, ownerID, c.SessionTTL)
		auth.SetDynamicOwnerGenerationCookie(
			w, r, generation, c.BaseURL, c.SessionTTL)
		w.Header().Set("X-Headlamp-Dynamic-Owner-Retry", "required")
		http.Error(w, "credential generation required; retry", http.StatusConflict)

		return
	}

	if previousOwnerID, ok := activeDynamicOwnerGeneration(generation); ok &&
		previousOwnerID != "" && previousOwnerID != ownerID {
		activeDynamicOwnerGenerations.remove(generation)
		c.invalidateDynamicOwnerConnections(previousOwnerID)

		generation = newDynamicOwnerGeneration()
		activateDynamicOwnerGeneration(generation, ownerID, c.SessionTTL)
		auth.SetDynamicOwnerGenerationCookie(
			w, r, generation, c.BaseURL, c.SessionTTL)
		auth.ExpireDynamicOwnerCookie(w, r, c.BaseURL)
		w.Header().Set("X-Headlamp-Dynamic-Owner-Retry", "required")
		http.Error(w, "credential owner changed; retry", http.StatusConflict)

		return
	}

	// Refresh atomically after the SelfSubjectReview. A concurrent login
	// transition removes the key; update must not recreate it.
	if !refreshDynamicOwnerGeneration(generation, ownerID, c.SessionTTL) {
		generation = newDynamicOwnerGeneration()
		activateDynamicOwnerGeneration(generation, ownerID, c.SessionTTL)
		auth.SetDynamicOwnerGenerationCookie(
			w, r, generation, c.BaseURL, c.SessionTTL)
		w.Header().Set("X-Headlamp-Dynamic-Owner-Retry", "required")
		http.Error(w, "credential generation changed; retry", http.StatusConflict)

		return
	}

	expires := time.Now().Add(dynamicOwnerSessionTTL)
	session := dynamicOwnerSessions.issueWithGeneration(ownerID, generation, expires)
	auth.SetDynamicOwnerCookie(w, r, session,
		c.BaseURL, int(dynamicOwnerSessionTTL.Seconds()))
	w.Header().Set(dynamicOwnerSessionExpiresHeader, strconv.FormatInt(expires.Unix(), 10))
	w.WriteHeader(http.StatusNoContent)
}

// writeDynamicOwnerError records and maps an owner resolution failure, and
// asks clients to establish an owner session when no credential was found.
func (c *HeadlampConfig) writeDynamicOwnerError(w http.ResponseWriter, r *http.Request, err error) {
	reason, level := "invalid", uint(logger.LevelWarn)

	switch {
	case errors.Is(err, errDynamicOwnerUnavailable):
		reason = "unavailable"
	case errors.Is(err, errDynamicOwnerTokenRequired):
		reason, level = "missing", logger.LevelInfo
	}

	logger.Log(level, map[string]string{"reason": reason, logFieldCluster: mux.Vars(r)["clusterName"]},
		err, "dynamic cluster owner authentication failed")

	if c.Metrics != nil && c.Metrics.DynamicOwnerAuthFailures != nil {
		c.Metrics.DynamicOwnerAuthFailures.Add(r.Context(), 1,
			metric.WithAttributes(attribute.String("reason", reason)))
	}

	switch reason {
	case "unavailable":
		http.Error(w, "authentication service unavailable", http.StatusServiceUnavailable)
	case "missing":
		w.Header().Set(dynamicOwnerSessionHeader, "required")
		http.Error(w, "authentication required", http.StatusUnauthorized)
	default:
		http.Error(w, "authentication required", http.StatusUnauthorized)
	}
}

// recordDynamicDestinationDenial logs and counts a destination rejected by
// the dynamic cluster network policy.
func (c *HeadlampConfig) recordDynamicDestinationDenial(denial networkpolicy.Denial) {
	address := ""
	if denial.Address.IsValid() {
		address = denial.Address.String()
	}

	logger.Log(logger.LevelWarn, map[string]string{
		"reason": denial.Reason, "host": denial.Host, "address": address, "port": denial.Port,
	}, nil, "dynamic cluster destination denied")

	if c.Metrics != nil && c.Metrics.DynamicDestinationDenials != nil {
		c.Metrics.DynamicDestinationDenials.Add(context.Background(), 1,
			metric.WithAttributes(attribute.String("reason", denial.Reason)))
	}
}
