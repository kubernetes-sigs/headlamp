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

package auth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"sync"
	"time"
)

const (
	headlessPairingPath   = "/auth/headless-pairing"
	headlessSessionCookie = "headlamp-headless-session"
)

type headlessBrowserProofKey struct{}

// HeadlessPairing pairs one browser profile to the current backend process.
// A session requires both the HttpOnly cookie and a separate origin-scoped proof.
// A cookie alone is insufficient because browsers share cookies across ports.
type HeadlessPairing struct {
	host     string
	digest   []byte
	deadline time.Time
	mu       sync.Mutex
	redeemed bool
	cookie   string
	proof    string
}

// NewHeadlessPairing configures pairing for the launcher's loopback endpoint.
func NewHeadlessPairing(host, digest string) (*HeadlessPairing, error) {
	decoded, err := hex.DecodeString(digest)
	if err != nil || len(decoded) != sha256.Size {
		return nil, errors.New("invalid headless pairing digest")
	}

	if hostname, port, err := net.SplitHostPort(host); err == nil && port == "80" {
		host = hostname
	}

	return &HeadlessPairing{
		host:     host,
		digest:   decoded,
		deadline: time.Now().Add(10 * time.Minute),
		cookie:   rand.Text(),
		proof:    rand.Text(),
	}, nil
}

// Handler adds the pairing endpoint and checks the browser session before routing
// ordinary requests. It removes the pairing cookie before requests reach proxies.
func (p *HeadlessPairing) Handler(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		peer, _, err := net.SplitHostPort(r.RemoteAddr)
		local := err == nil && net.ParseIP(peer).IsLoopback() && r.Host == p.host
		origin := r.Header.Get("Origin")
		sameOrigin := origin == "http://"+p.host
		fetchSite := r.Header.Get("Sec-Fetch-Site")

		if local && (sameOrigin || origin == "") &&
			(fetchSite == "" || fetchSite == "same-origin") {
			session, cookieErr := r.Cookie(headlessSessionCookie)
			if cookieErr == nil && subtle.ConstantTimeCompare([]byte(session.Value), []byte(p.cookie)) == 1 {
				r = r.WithContext(context.WithValue(r.Context(), headlessBrowserProofKey{}, p.proof))
			}
		}

		if r.URL.Path == headlessPairingPath {
			if !local || (r.Method == http.MethodPost && !sameOrigin) {
				http.Error(w, "access denied", http.StatusForbidden)

				return
			}

			p.servePairing(w, r)

			return
		}

		if _, cookieErr := r.Cookie(headlessSessionCookie); cookieErr == nil {
			cookies := r.Cookies()
			r.Header.Del("Cookie")

			for _, cookie := range cookies {
				if cookie.Name != headlessSessionCookie {
					r.AddCookie(cookie)
				}
			}
		}

		next.ServeHTTP(w, r)
	})
}

func (p *HeadlessPairing) servePairing(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Headlamp-Headless-Pairing", "1")

	switch r.Method {
	case http.MethodGet:
		if !verifyHeadlessBrowserProof(r.Context(), r.Header.Get(backendTokenHeader)) {
			http.Error(w, "pairing required", http.StatusUnauthorized)
			return
		}

		w.WriteHeader(http.StatusNoContent)
	case http.MethodPost:
		code, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 64))
		if err != nil || !p.redeem(code) {
			http.Error(w, "invalid or expired pairing code", http.StatusForbidden)
			return
		}
		// #nosec G124 -- The launcher may serve HTTP on its private loopback endpoint.
		http.SetCookie(w, &http.Cookie{
			Name:     headlessSessionCookie,
			Value:    p.cookie,
			Path:     "/",
			HttpOnly: true,
			Secure:   r.TLS != nil,
			SameSite: http.SameSiteStrictMode,
		})
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(p.proof)
	default:
		w.Header().Set("Allow", "GET, POST")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
	}
}

func (p *HeadlessPairing) redeem(code []byte) bool {
	digest := sha256.Sum256(code)
	if subtle.ConstantTimeCompare(digest[:], p.digest) != 1 {
		return false
	}

	p.mu.Lock()
	defer p.mu.Unlock()

	if p.redeemed || !time.Now().Before(p.deadline) {
		return false
	}

	p.redeemed = true

	return true
}

func verifyHeadlessBrowserProof(ctx context.Context, token string) bool {
	proof, ok := ctx.Value(headlessBrowserProofKey{}).(string)
	return ok && subtle.ConstantTimeCompare([]byte(token), []byte(proof)) == 1
}
