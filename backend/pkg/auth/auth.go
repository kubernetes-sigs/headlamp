/*
Copyright 2025 The Kubernetes Authors.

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
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"net/http"
	"reflect"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"github.com/gorilla/mux"
	"github.com/jmespath/go-jmespath"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	cfg "github.com/kubernetes-sigs/headlamp/backend/pkg/config"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"
	"golang.org/x/oauth2"
	"golang.org/x/sync/singleflight"
)

const (
	oldTokenTTL             = time.Second * 10 // seconds
	oidcKeyPrefix           = "oidc-token-"
	oidcIDTokenKeyPrefix    = "oidc-id-token-"        // #nosec G101 -- cache key prefix, not a credential
	oidcOwnerKeyPrefix      = "oidc-token-owner-"     // #nosec G101 -- cache key prefix, not a credential
	refreshedTokenKeyPrefix = "oidc-refreshed-token-" //nolint:gosec // cache key prefix, not a credential
	recoveryTokenKeyPrefix  = "oidc-recovery-token-"  //nolint:gosec // cache key prefix, not a credential
	refreshChainKeyPrefix   = "oidc-refresh-chain-"   // #nosec G101 -- cache key prefix, not a credential
	defaultIDTokenTTL       = 24 * time.Hour
	clusterLogField         = "cluster"
	idCookieMetaPrefix      = "oidc-id-cookie-meta-"
	maxIDCookieHistory      = 16
	maxIDCleanupHeaders     = maxIDTokenChunks
	maxCookieDestinations   = 64
	// refreshTimeout bounds the detached context used for the shared IdP
	// exchange in GetNewToken, so a hung IdP can't block waiting callers
	// indefinitely.
	refreshTimeout = 30 * time.Second
)

func oidcRefreshOwnerValue(clientID, issuerURL string) string {
	return clientID + "\x00" + issuerURL
}

// CacheOIDCRefreshOwner binds a cached refresh token to trusted OIDC settings.
func CacheOIDCRefreshOwner(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	authToken string,
	clientID string,
	issuerURL string,
	sessionTTL ...time.Duration,
) error {
	ttl := defaultIDTokenTTL
	if len(sessionTTL) > 0 {
		ttl = sessionTTL[0]
	}

	if ttl <= 0 {
		ttl = defaultIDTokenTTL
	}

	return tokenCache.SetWithTTL(
		ctx,
		oidcOwnerKeyPrefix+authToken,
		oidcRefreshOwnerValue(clientID, issuerURL),
		ttl,
	)
}

func requireOIDCRefreshOwner(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	authToken string,
	clientID string,
	issuerURL string,
) error {
	value, err := tokenCache.Get(ctx, oidcOwnerKeyPrefix+authToken)
	if err != nil {
		return fmt.Errorf("getting OIDC refresh owner: %w", err)
	}

	owner, ok := value.(string)
	if !ok || owner != oidcRefreshOwnerValue(clientID, issuerURL) {
		return errors.New("OIDC refresh token is not owned by this issuer and client")
	}

	return nil
}

func expireOIDCRefreshOwner(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	authToken string,
) error {
	if err := tokenCache.UpdateTTL(ctx, oidcOwnerKeyPrefix+authToken, oldTokenTTL); err != nil &&
		!errors.Is(err, cache.ErrNotFound) {
		return err
	}

	return nil
}

// refreshGroup deduplicates concurrent OIDC refreshes for the same token.
//
// The OIDC refresh middleware runs independently for every incoming request, and
// Headlamp's frontend commonly fires many concurrent requests against a cluster.
// Without this, every request that observes the same soon-to-expire token would
// race to exchange the same cached refresh token with the IdP: only the first
// exchange succeeds, and the rest fail (or, on providers with refresh-token
// rotation and reuse detection, can revoke the whole token family and force the
// user to fully re-authenticate). Keying on the old token string is sufficient
// since it uniquely identifies the in-flight refresh for a given session.
//
// This only dedupes calls that overlap in time. A request can still observe the
// old, about-to-expire token via RefreshTokenIfNeeded's IsTokenAboutToExpire
// check, then reach GetNewToken after some other request already completed a
// refresh for that same token (the singleflight.Group forgets a key as soon as
// its Do call returns). refreshedTokenKeyPrefix below covers that non-overlapping
// case.
var (
	refreshGroup singleflight.Group

	latestCookieDelivery sync.Map
	latestRefreshByChain sync.Map
)

type refreshCallerCancellation struct {
	err               error
	sharedFlightStill bool
}

func sharedRefreshStillActive(err error) bool {
	var canceled *refreshCallerCancellation

	return errors.As(err, &canceled) && canceled.sharedFlightStill
}

func abandonTerminalRefreshDelivery(
	params RefreshAndSetTokenParams,
	chainID, destination string,
) {
	abandonPendingCookieIntent(
		chainID,
		destination,
		params.Token,
		cacheScopeOf(params.Cache),
	)

	result := latestRefreshResult(chainID, cacheScopeOf(params.Cache))
	if result == nil {
		return
	}

	result.retireRecoveryIfIdle(
		params.Cache,
		recoveryTokenKeyPrefix+params.Token,
	)
}

func (r *tokenRefreshResult) abandonPendingCookieIntent(destination, ownerToken string) {
	gate := r.cookieRecoveryGate()
	gate.Lock()
	defer gate.Unlock()

	key := pendingCookieIntentKey{destination: destination, ownerToken: ownerToken}

	current, loaded := r.pendingCookieDestinations().Load(key)
	if !loaded {
		return
	}

	intent, ok := current.(pendingCookieIntent)
	if !ok {
		return
	}

	if intent.references <= 1 {
		r.pendingCookieDestinations().CompareAndDelete(key, current)

		return
	}

	intent.references--
	r.pendingCookieDestinations().CompareAndSwap(key, current, intent)
}

func (e *refreshCallerCancellation) Error() string {
	return e.err.Error()
}

func (e *refreshCallerCancellation) Unwrap() error {
	return e.err
}

type latestRefreshState struct {
	gate                   chan struct{}
	result                 *tokenRefreshResult
	pendingCookies         *sync.Map
	retiredKeys            *sync.Map
	recoveryAliases        *sync.Map
	recoveryGate           *sync.Mutex
	cacheScope             any
	lastActivity           atomic.Int64
	recoveryDeadline       atomic.Int64
	cookieDestinations     sync.Map
	cookieDestinationCount atomic.Int64
	cleanupTimer           atomic.Pointer[time.Timer]
	activeDeliveries       atomic.Int64
}

type refreshStateKey struct {
	chainID    string
	cacheScope any
}

type pendingCookieIntentKey struct {
	destination string
	ownerToken  string
}

type pendingCookieIntent struct {
	generation uint64
	references uint64
}

type cookieDeliveryState struct {
	gate                chan struct{}
	committedGeneration atomic.Uint64
	references          atomic.Int64
	lastActivity        atomic.Int64
	cookieEpoch         uint64
	cookieGeneration    uint64
	cookieVersion       uint64
}

func stageLatestRefreshCookies(
	params RefreshAndSetTokenParams,
	delivery *cookieDelivery,
	expectedPolicy refreshValidationPolicy,
) func(*tokenRefreshResult) error {
	return func(result *tokenRefreshResult) error {
		if err := result.validatePolicy(expectedPolicy); err != nil {
			return err
		}

		newTokenString, err := refreshedTokenString(result.token, params.OIDCUseAccessToken)
		if err != nil {
			return err
		}

		params.Request.Header.Set("Authorization", "Bearer "+newTokenString)

		return stageRefreshCookies(params, result.token, newTokenString, delivery)()
	}
}

func (d *cookieDelivery) finishCookieState(committed bool) {
	if committed && d.result.generation > d.state.committedGeneration.Load() {
		d.state.committedGeneration.Store(d.result.generation)
	}

	if d.acquired {
		claimKey := d.claimKey
		if claimKey == "" {
			claimKey = fmt.Sprintf("%d\x00%s", d.result.generation, d.destination)
		}

		d.result.releaseCookieClaim(claimKey)
	}

	if committed {
		if d.recovery != nil {
			d.result.completeCookieDeliveryAndRetire(
				d.recovery,
				d.recoveryKey,
				d.destination,
			)
		} else {
			d.result.completeCookieDelivery(d.destination)
		}
	}

	d.state.references.Add(-1)
	d.state.lastActivity.Store(time.Now().UnixNano())

	if d.locked {
		<-d.state.gate
	}
}

func effectiveRefreshValidationPolicy(
	ctx context.Context,
	policy refreshValidationPolicy,
) refreshValidationPolicy {
	client, ok := ctx.Value(oauth2.HTTPClient).(*http.Client)
	if !ok || client == nil {
		return policy
	}

	transport := client.Transport
	if transport == nil {
		transport = http.DefaultTransport
	}

	httpTransport, ok := transport.(*http.Transport)
	if !ok {
		policy.transportTrust = roundTripperIdentity(transport)

		return policy
	}

	tlsConfig := httpTransport.TLSClientConfig
	if tlsConfig == nil {
		return policy
	}

	if tlsConfig.InsecureSkipVerify {
		policy.skipTLSVerify = true
	}

	if tlsConfig.RootCAs != nil && policy.caCert == "" {
		policy.rootCAs = tlsConfig.RootCAs
	}

	return policy
}

func roundTripperIdentity(transport http.RoundTripper) string {
	value := reflect.ValueOf(transport)
	if value.Kind() == reflect.Pointer && !value.IsNil() {
		return fmt.Sprintf("%T:%x", transport, value.Pointer())
	}

	return fmt.Sprintf("%T", transport)
}

var (
	refreshGeneration       atomic.Uint64
	refreshCookieClaimCount atomic.Uint64
	refreshCookieVersion    atomic.Uint64
)

var cookieDeliveryWriteTimeout = 5 * time.Second

const JWTExpirationTTL = 10 * time.Second // seconds

// errFieldMessage is the JSON field name used by writeMeJSON for error messages.
const errFieldMessage = "message"

// DecodeBase64JSON decodes a base64 URL-encoded JSON string into a map.
func DecodeBase64JSON(base64JSON string) (map[string]interface{}, error) {
	payloadBytes, err := base64.RawURLEncoding.DecodeString(base64JSON)
	if err != nil {
		return nil, err
	}

	var payloadMap map[string]interface{}
	if err := json.Unmarshal(payloadBytes, &payloadMap); err != nil {
		return nil, err
	}

	return payloadMap, nil
}

// clusterPathRegex matches /clusters/<cluster>/...
var clusterPathRegex = regexp.MustCompile(`^/clusters/([^/]+)/.*`)

// bearerTokenRegex matches valid bearer tokens as specified by RFC 6750:
// https://datatracker.ietf.org/doc/html/rfc6750#section-2.1
var bearerTokenRegex = regexp.MustCompile(`^[\x21-\x7E]+$`)

// BearerTokenValue returns the raw token from an Authorization header value.
func BearerTokenValue(token string) string {
	trimmedToken := strings.TrimLeft(token, " \t")

	const bearerScheme = "Bearer"
	if len(trimmedToken) > len(bearerScheme) && strings.EqualFold(trimmedToken[:len(bearerScheme)], bearerScheme) {
		credentials := trimmedToken[len(bearerScheme):]
		if credentials[0] == ' ' || credentials[0] == '\t' {
			return strings.TrimSpace(credentials)
		}
	}

	return strings.TrimSpace(token)
}

// StripBaseURL removes baseURL from the start of path so that a request made
// under a path-based base URL can be matched against the /clusters/... routes.
// The base URL only matches up to a "/" boundary, so "/foo" doesn't strip
// "/foobar". The path is returned unchanged when it doesn't start with baseURL.
func StripBaseURL(path, baseURL string) string {
	baseURL = strings.TrimSuffix(baseURL, "/")
	if baseURL == "" {
		return path
	}

	if path == baseURL {
		return "/"
	}

	if strings.HasPrefix(path, baseURL+"/") {
		return path[len(baseURL):]
	}

	return path
}

// ParseClusterAndToken extracts the cluster name from the URL path and
// the Bearer token from the Authorization header of the HTTP request, falling
// back to the cluster cookie when the header is missing.
func ParseClusterAndToken(r *http.Request) (string, string) {
	return ParseClusterAndTokenWithBaseURL(r, "")
}

// ParseClusterAndTokenWithBaseURL is like ParseClusterAndToken, but first
// strips baseURL from the request path, for when Headlamp is served under a
// path-based base URL.
func ParseClusterAndTokenWithBaseURL(r *http.Request, baseURL string) (string, string) {
	cluster := ""

	matches := clusterPathRegex.FindStringSubmatch(StripBaseURL(r.URL.Path, baseURL))
	if len(matches) > 1 {
		cluster = matches[1]
	}

	// Try Authorization header first (for backward compatibility)
	token := BearerTokenValue(r.Header.Get("Authorization"))
	if strings.Contains(token, ",") {
		return cluster, ""
	}

	// If no auth header, try cookie
	if token == "" && cluster != "" {
		if cookieToken, err := GetTokenFromCookie(r, cluster); err == nil && cookieToken != "" {
			token = cookieToken
		}
	}

	if token != "" && !bearerTokenRegex.MatchString(token) {
		return cluster, ""
	}

	return cluster, token
}

// GetExpiryUnixTimeUTC expiration unix time UTC from a token payload map exp field.
//
// The exp field is UTC unix time in seconds.
// See https://openid.net/specs/openid-connect-core-1_0.html#IDTokenValidation
// See exp field: https://www.rfc-editor.org/rfc/rfc7519#section-4.1.4
func GetExpiryUnixTimeUTC(tokenPayload map[string]interface{}) (time.Time, error) {
	// Numbers in JSON are floats (54-bit)
	exp, ok := tokenPayload["exp"].(float64)
	if !ok {
		return time.Time{}, errors.New("expiry time not found or invalid")
	}

	return time.Unix(int64(exp), 0).UTC(), nil
}

// TokenExpiry returns a JWT's signed payload expiry without validating the signature.
func TokenExpiry(token string) (time.Time, bool) {
	parts := strings.SplitN(token, ".", 3)
	if len(parts) != 3 || parts[1] == "" {
		return time.Time{}, false
	}

	payload, err := DecodeBase64JSON(parts[1])
	if err != nil {
		return time.Time{}, false
	}

	expiry, err := GetExpiryUnixTimeUTC(payload)

	return expiry, err == nil
}

// IsTokenAboutToExpire reports whether the given token is within JWTExpirationTTL
// of its expiry time.
func IsTokenAboutToExpire(token string) bool {
	expiryUnixTimeUTC, ok := TokenExpiry(token)
	if !ok {
		return false
	}

	// This time comparison is timezone aware, so it works correctly
	return time.Until(expiryUnixTimeUTC) <= JWTExpirationTTL
}

// CacheIDToken retains the ID token associated with the authentication token.
func CacheIDToken(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	authToken, idToken string,
	ttl time.Duration,
) error {
	if authToken == "" || idToken == "" {
		return nil
	}

	if ttl <= 0 {
		ttl = defaultIDTokenTTL
	}

	if err := tokenCache.SetWithTTL(ctx, oidcIDTokenKeyPrefix+authToken, idToken, ttl); err != nil {
		return fmt.Errorf("caching ID token: %w", err)
	}

	return nil
}

func oauthTokenValue(token *oauth2.Token, tokenType string) string {
	if tokenType == "access_token" {
		return token.AccessToken
	}

	value, _ := token.Extra(tokenType).(string)

	return value
}

func retainIDTokenForRefreshedToken(
	ctx context.Context,
	token *oauth2.Token,
	oldAuthToken, newAuthToken string,
	tokenCache cache.Cache[interface{}],
	sessionTTL time.Duration,
) (*oauth2.Token, error) {
	idToken, _ := token.Extra("id_token").(string)
	if idToken == "" {
		cachedIDToken, err := tokenCache.Get(ctx, oidcIDTokenKeyPrefix+oldAuthToken)
		if err != nil && !errors.Is(err, cache.ErrNotFound) {
			return nil, fmt.Errorf("getting cached ID token: %w", err)
		}

		idToken, _ = cachedIDToken.(string)
	}

	if idToken == "" {
		return token, nil
	}

	if err := CacheIDToken(ctx, tokenCache, newAuthToken, idToken, sessionTTL); err != nil {
		return nil, err
	}

	return token.WithExtra(map[string]interface{}{"id_token": idToken}), nil
}

// CacheRefreshedToken updates the refresh token in the cache.
func CacheRefreshedToken(token *oauth2.Token, tokenType string, oldToken string,
	oldRefreshToken string, cache cache.Cache[interface{}],
	sessionTTL ...time.Duration,
) error {
	newToken := oauthTokenValue(token, tokenType)
	if newToken == "" {
		return nil
	}

	ctx := context.Background()

	ttl := time.Duration(0)
	if len(sessionTTL) > 0 {
		ttl = refreshStateLifetime(sessionTTL[0])
	}

	var err error
	if ttl > 0 {
		err = cache.SetWithTTL(ctx, oidcKeyPrefix+newToken, token.RefreshToken, ttl)
	} else {
		err = cache.Set(ctx, oidcKeyPrefix+newToken, token.RefreshToken)
	}

	if err != nil {
		logger.Log(logger.LevelError, nil, err, "failed to cache refreshed token")
		return err
	}

	if newToken == oldToken {
		return nil
	}

	if err := cache.SetWithTTL(ctx, oidcKeyPrefix+oldToken, oldRefreshToken, oldTokenTTL); err != nil {
		logger.Log(logger.LevelError, nil, err, "failed to cache refreshed token")
		return err
	}

	return nil
}

// GetNewToken uses the provided credentials and fetches the old refresh
// token from the cache to obtain a new OAuth2 token
// from the specified token URL endpoint.
func GetNewToken(clientID, clientSecret string, tokenCache cache.Cache[interface{}],
	tokenType string, token string, tokenURL string, ctx context.Context, sessionTTL time.Duration,
) (*oauth2.Token, error) {
	result, err := getNewToken(
		clientID,
		clientSecret,
		tokenCache,
		tokenType,
		token,
		tokenURL,
		ctx,
		sessionTTL,
	)
	if err != nil {
		return nil, err
	}

	return result.token, nil
}

type tokenRefreshResult struct {
	token                 *oauth2.Token
	validationPolicy      *refreshValidationPolicy
	cookieClaims          *sync.Map
	chainID               string
	generation            uint64
	sourceToken           string
	pendingCookies        sync.Map
	sharedPendingCookies  *sync.Map
	retiredKeys           sync.Map
	sharedRetiredKeys     *sync.Map
	recoveryAliases       sync.Map
	sharedRecoveryAliases *sync.Map
	recoveryGate          sync.Mutex
	sharedRecoveryGate    *sync.Mutex
	cacheScope            any
	lifetime              time.Duration
	recoveryDeadline      atomic.Int64
	authNotifications     sync.Map
}

type refreshValidationPolicy struct {
	clientID           string
	clientSecret       string
	tokenType          string
	endpoint           string
	validatorIssuerURL string
	skipTLSVerify      bool
	caCert             string
	transportTrust     string
	rootCAs            *x509.CertPool
}

func oidcRefreshValidationPolicy(
	oidcAuthConfig *kubeconfig.OidcConfig,
	tokenType, issuerURL, validatorIssuerURL string,
) refreshValidationPolicy {
	policy := refreshValidationPolicy{
		clientID:           oidcAuthConfig.ClientID,
		clientSecret:       hashRefreshPolicyValue(oidcAuthConfig.ClientSecret),
		tokenType:          tokenType,
		endpoint:           issuerURL,
		validatorIssuerURL: validatorIssuerURL,
	}

	if oidcAuthConfig.SkipTLSVerify != nil {
		policy.skipTLSVerify = *oidcAuthConfig.SkipTLSVerify
	}

	if oidcAuthConfig.CACert != nil && *oidcAuthConfig.CACert != "" {
		policy.caCert = hashRefreshPolicyValue(*oidcAuthConfig.CACert)
		// ConfigureTLSContext gives an explicit CA bundle precedence over
		// SkipTLSVerify by restoring certificate validation.
		policy.skipTLSVerify = false
	}

	return policy
}

func tokenURLRefreshValidationPolicy(
	clientID, clientSecret, tokenType, tokenURL string,
) refreshValidationPolicy {
	return refreshValidationPolicy{
		clientID:     clientID,
		clientSecret: hashRefreshPolicyValue(clientSecret),
		tokenType:    tokenType,
		endpoint:     tokenURL,
	}
}

func hashRefreshPolicyValue(value string) string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(value)))
}

func (p refreshValidationPolicy) allowsReuseOf(actual *refreshValidationPolicy) bool {
	if actual == nil {
		return false
	}

	if p.clientID != actual.clientID ||
		p.clientSecret != actual.clientSecret ||
		p.tokenType != actual.tokenType ||
		p.endpoint != actual.endpoint ||
		p.validatorIssuerURL != actual.validatorIssuerURL {
		return false
	}

	// A result obtained while skipping certificate validation cannot satisfy a
	// caller that requires validation. The reverse is safe: a strictly validated
	// result is compatible with a caller configured for looser transport trust.
	if actual.skipTLSVerify && !p.skipTLSVerify {
		return false
	}

	if (actual.transportTrust != "" || p.transportTrust != "") &&
		actual.transportTrust != p.transportTrust {
		return false
	}

	if actual.rootCAs != nil || p.rootCAs != nil {
		if actual.rootCAs == nil || p.rootCAs == nil || !actual.rootCAs.Equal(p.rootCAs) {
			return false
		}
	}

	return p.skipTLSVerify || actual.caCert == p.caCert
}

func (r *tokenRefreshResult) validatePolicy(expected refreshValidationPolicy) error {
	if expected.allowsReuseOf(r.validationPolicy) {
		return nil
	}

	return errors.New("cached OIDC refresh result is incompatible with certificate or issuer validation policy")
}

func refreshStateLifetime(lifetime time.Duration) time.Duration {
	if lifetime <= 0 {
		return defaultIDTokenTTL
	}

	return lifetime
}

func (r *tokenRefreshResult) remainingRecoveryTTL() time.Duration {
	now := time.Now()
	deadline := r.recoveryDeadline.Load()

	for deadline == 0 {
		candidate := now.Add(oldTokenTTL).UnixNano()
		if r.recoveryDeadline.CompareAndSwap(0, candidate) {
			deadline = candidate
		} else {
			deadline = r.recoveryDeadline.Load()
		}
	}

	remaining := time.Until(time.Unix(0, deadline))
	if r.hasDirectPendingCookieDeliveryLocked() &&
		r.lifetime > remaining {
		return r.lifetime
	}

	return remaining
}

func nextRefreshCookieVersion() uint64 {
	candidate := uint64(time.Now().UnixNano())

	for {
		previous := refreshCookieVersion.Load()
		if candidate <= previous {
			if previous == math.MaxUint64 {
				candidate = uint64(time.Now().UnixNano())
				if !refreshCookieVersion.CompareAndSwap(previous, candidate) {
					continue
				}

				return candidate
			}

			candidate = previous + 1
		}

		if refreshCookieVersion.CompareAndSwap(previous, candidate) {
			return candidate
		}
	}
}

func validRefreshCookieEpoch(epoch uint64) bool {
	return epoch <= uint64(time.Now().Add(time.Minute).UnixNano())
}

func refreshedCookieVersion(epoch, generation uint64) uint64 {
	if !validRefreshCookieEpoch(epoch) ||
		generation >= math.MaxUint64-epoch {
		return nextRefreshCookieVersion()
	}

	return reserveRefreshCookieVersion(epoch + generation + 1)
}

func reserveRefreshCookieVersion(candidate uint64) uint64 {
	for {
		previous := refreshCookieVersion.Load()
		if previous >= candidate {
			return candidate
		}

		if refreshCookieVersion.CompareAndSwap(previous, candidate) {
			return candidate
		}
	}
}

//nolint:funlen // Coordinates bounded destination tracking and response-delivery state.
func (r *tokenRefreshResult) claimCookieWrite(
	ctx context.Context,
	destination string,
	cookieCapability ...bool,
) (*cookieDelivery, bool) {
	cookieCapable := len(cookieCapability) == 0 || cookieCapability[0]
	if r.cookieClaims == nil || ctx.Err() != nil || !cookieCapable {
		return nil, false
	}

	key := cookieDeliveryKey(r.chainID, destination, r.cacheScope)

	stateForDestinations := currentLatestRefreshState(r.chainID, r.cacheScope)
	if stateForDestinations != nil &&
		!registerCookieDestination(stateForDestinations, key) {
		return &cookieDelivery{
			result:       r,
			destination:  destination,
			refreshState: retainActiveRefreshState(r.chainID, r.cacheScope),
		}, true
	}

	var state *cookieDeliveryState

	for {
		stateValue, loaded := latestCookieDelivery.LoadOrStore(
			key,
			&cookieDeliveryState{gate: make(chan struct{}, 1)},
		)

		state = stateValue.(*cookieDeliveryState)
		if !tryLockDeliveryState(ctx, state) {
			if !loaded {
				scheduleCookieDeliveryCleanupAfter(key, state, oldTokenTTL)
			}

			return nil, false
		}

		current, ok := latestCookieDelivery.Load(key)
		if ok && current == state {
			state.references.Add(1)
			state.lastActivity.Store(time.Now().UnixNano())
			<-state.gate

			if !loaded {
				scheduleCookieDeliveryCleanupAfter(key, state, oldTokenTTL)
			}

			break
		}

		<-state.gate
	}

	refreshState := retainActiveRefreshState(r.chainID, r.cacheScope)

	return &cookieDelivery{
		result:        r,
		destination:   destination,
		ownerToken:    r.sourceToken,
		cookieVersion: reserveRefreshCookieVersion(r.generation),
		state:         state,
		refreshState:  refreshState,
	}, true
}

func registerCookieDestination(state *latestRefreshState, key string) bool {
	_, loaded := state.cookieDestinations.LoadOrStore(key, struct{}{})
	if loaded {
		return true
	}

	if state.cookieDestinationCount.Add(1) <= maxCookieDestinations {
		return true
	}

	state.cookieDestinationCount.Add(-1)
	state.cookieDestinations.Delete(key)

	return false
}

func retainActiveRefreshState(chainID string, cacheScope any) *latestRefreshState {
	for {
		state := currentLatestRefreshState(chainID, cacheScope)
		if state == nil {
			return nil
		}

		state.gate <- struct{}{}

		if currentLatestRefreshState(chainID, cacheScope) != state {
			<-state.gate

			continue
		}

		state.activeDeliveries.Add(1)
		<-state.gate

		return state
	}
}

func (r *tokenRefreshResult) releaseCookieClaim(claimKey string) {
	r.cookieClaims.Delete(claimKey)
}

func (r *tokenRefreshResult) retireRecovery(tokenCache cache.Cache[interface{}], incomingKey string) {
	gate := r.cookieRecoveryGate()
	gate.Lock()
	defer gate.Unlock()

	r.retireRecoveryLocked(tokenCache, incomingKey)
}

func (r *tokenRefreshResult) retireRecoveryIfIdle(
	tokenCache cache.Cache[interface{}],
	incomingKey string,
) {
	gate := r.cookieRecoveryGate()
	gate.Lock()
	defer gate.Unlock()

	if !r.hasPendingCookieDeliveryLocked() {
		r.retireRecoveryLocked(tokenCache, incomingKey)
	}
}

func (r *tokenRefreshResult) retireRecoveryLocked(tokenCache cache.Cache[interface{}], incomingKey string) {
	aliases := map[string]struct{}{
		incomingKey:                            {},
		recoveryTokenKeyPrefix + r.sourceToken: {},
	}
	r.sharedRecoveryAliasKeys().Range(func(key, _ any) bool {
		alias, ok := key.(string)
		if ok {
			aliases[alias] = struct{}{}
		}

		return true
	})

	for key := range aliases {
		if key == recoveryTokenKeyPrefix {
			continue
		}

		marker := new(byte)

		retirements := r.recoveryRetirementKeys()
		if _, loaded := retirements.LoadOrStore(key, marker); loaded {
			continue
		}

		r.retireOIDCRefreshOwnerAlias(tokenCache, key)

		err := tokenCache.UpdateTTL(context.Background(), key, oldTokenTTL)
		if err != nil {
			retirements.CompareAndDelete(key, marker)

			if errors.Is(err, cache.ErrNotFound) {
				r.sharedRecoveryAliasKeys().Delete(key)
			}

			continue
		}

		time.AfterFunc(oldTokenTTL, func() {
			gate := r.cookieRecoveryGate()
			gate.Lock()
			defer gate.Unlock()

			if !retirements.CompareAndDelete(key, marker) {
				return
			}

			if _, err := tokenCache.Get(context.Background(), key); errors.Is(err, cache.ErrNotFound) {
				r.sharedRecoveryAliasKeys().Delete(key)
			}
		})
	}
}

func (r *tokenRefreshResult) retireOIDCRefreshOwnerAlias(
	tokenCache cache.Cache[interface{}],
	recoveryKey string,
) {
	ownerToken := strings.TrimPrefix(recoveryKey, recoveryTokenKeyPrefix)
	if ownerToken == recoveryKey || ownerToken == "" {
		return
	}

	if r.token != nil {
		if r.token.AccessToken == ownerToken {
			return
		}

		idToken, _ := r.token.Extra("id_token").(string)
		if idToken == ownerToken {
			return
		}
	}

	ownerKey := oidcOwnerKeyPrefix + ownerToken

	owner, err := tokenCache.Get(context.Background(), ownerKey)
	if err != nil || owner == nil {
		return
	}

	if err := expireOIDCRefreshOwner(
		context.Background(),
		tokenCache,
		ownerToken,
	); err != nil {
		logger.Log(
			logger.LevelWarn,
			nil,
			err,
			"failed to retire OIDC refresh owner with recovery alias",
		)
	}
}

func cacheScopeOf(tokenCache cache.Cache[interface{}]) any {
	valueType := reflect.TypeOf(tokenCache)
	if valueType != nil && valueType.Comparable() {
		return tokenCache
	}

	return nil
}

func (r *tokenRefreshResult) hasPendingCookieDelivery() bool {
	gate := r.cookieRecoveryGate()
	gate.Lock()
	defer gate.Unlock()

	return r.hasPendingCookieDeliveryLocked()
}

func (r *tokenRefreshResult) hasPendingCookieDeliveryLocked() bool {
	if latest := latestRefreshResult(r.chainID, r.cacheScope); latest != nil &&
		latest.generation > r.generation {
		return latest.hasPendingCookieDeliveryLocked()
	}

	return r.hasDirectPendingCookieDeliveryLocked()
}

func (r *tokenRefreshResult) hasDirectPendingCookieDeliveryLocked() bool {
	pending := false

	r.pendingCookieDestinations().Range(func(key, value any) bool {
		intentKey, ok := key.(pendingCookieIntentKey)
		if !ok {
			return true
		}

		intent, ok := value.(pendingCookieIntent)
		if !ok {
			return true
		}

		generation := intent.generation
		if generation == 0 {
			pending = true

			return false
		}

		state, loaded := latestCookieDelivery.Load(
			cookieDeliveryKey(r.chainID, intentKey.destination, r.cacheScope),
		)
		if loaded && state.(*cookieDeliveryState).committedGeneration.Load() >= generation {
			r.pendingCookieDestinations().CompareAndDelete(key, value)

			return true
		}

		pending = true

		return false
	})

	return pending
}

func (r *tokenRefreshResult) markPendingCookieDelivery(destination string) {
	gate := r.cookieRecoveryGate()
	gate.Lock()
	defer gate.Unlock()

	r.markPendingCookieDeliveryLocked(destination, r.sourceToken)
}

func (r *tokenRefreshResult) markPendingCookieDeliveryLocked(destination, ownerToken string) {
	if destination == "" {
		return
	}

	key := pendingCookieIntentKey{destination: destination, ownerToken: ownerToken}
	for {
		current, loaded := r.pendingCookieDestinations().LoadOrStore(
			key,
			pendingCookieIntent{generation: r.generation, references: 1},
		)
		if !loaded {
			return
		}

		intent, ok := current.(pendingCookieIntent)
		if !ok || intent.generation >= r.generation {
			return
		}

		if r.pendingCookieDestinations().CompareAndSwap(
			key,
			current,
			pendingCookieIntent{generation: r.generation, references: intent.references},
		) {
			return
		}
	}
}

func (r *tokenRefreshResult) bindPendingCookieIntentsLocked() {
	r.pendingCookieDestinations().Range(func(key, value any) bool {
		intent, valueOK := value.(pendingCookieIntent)
		_, keyOK := key.(pendingCookieIntentKey)

		if keyOK && valueOK && intent.generation < r.generation {
			r.pendingCookieDestinations().CompareAndSwap(
				key,
				value,
				pendingCookieIntent{generation: r.generation, references: intent.references},
			)
		}

		return true
	})
}

func (r *tokenRefreshResult) completeCookieDelivery(destination string) {
	gate := r.cookieRecoveryGate()
	gate.Lock()
	defer gate.Unlock()

	r.completeCookieDeliveryLocked(destination)
}

func (r *tokenRefreshResult) completeCookieDeliveryLocked(destination string) {
	if latest := latestRefreshResult(r.chainID, r.cacheScope); latest != nil &&
		latest.generation > r.generation {
		return
	}

	r.pendingCookieDestinations().Range(func(key, value any) bool {
		intentKey, keyOK := key.(pendingCookieIntentKey)

		intent, valueOK := value.(pendingCookieIntent)
		if keyOK && valueOK &&
			intentKey.destination == destination &&
			intent.generation != 0 &&
			intent.generation <= r.generation {
			r.pendingCookieDestinations().CompareAndDelete(key, value)
		}

		return true
	})
}

func (r *tokenRefreshResult) completeCookieDeliveryAndRetire(
	tokenCache cache.Cache[interface{}],
	recoveryKey, destination string,
) {
	gate := r.cookieRecoveryGate()
	gate.Lock()
	defer gate.Unlock()

	r.completeCookieDeliveryLocked(destination)

	if !r.hasPendingCookieDeliveryLocked() {
		r.retireRecoveryLocked(tokenCache, recoveryKey)
	}
}

func (r *tokenRefreshResult) pendingCookieDestinations() *sync.Map {
	if r.sharedPendingCookies != nil {
		return r.sharedPendingCookies
	}

	return &r.pendingCookies
}

func (r *tokenRefreshResult) recoveryRetirementKeys() *sync.Map {
	if r.sharedRetiredKeys != nil {
		return r.sharedRetiredKeys
	}

	return &r.retiredKeys
}

func (r *tokenRefreshResult) sharedRecoveryAliasKeys() *sync.Map {
	if r.sharedRecoveryAliases != nil {
		return r.sharedRecoveryAliases
	}

	return &r.recoveryAliases
}

func (r *tokenRefreshResult) cookieRecoveryGate() *sync.Mutex {
	if r.sharedRecoveryGate != nil {
		return r.sharedRecoveryGate
	}

	return &r.recoveryGate
}

type cookieDelivery struct {
	result           *tokenRefreshResult
	destination      string
	ownerToken       string
	claimKey         string
	cookieEpoch      uint64
	cookieVersion    uint64
	cookieRequest    *http.Request
	responseHeaders  http.Header
	expectedPolicy   *refreshValidationPolicy
	useAccessToken   bool
	setCookies       []string
	stage            func() error
	stageLatest      func(*tokenRefreshResult) error
	commitHeader     http.Header
	state            *cookieDeliveryState
	finished         atomic.Bool
	acquired         bool
	locked           bool
	recovery         cache.Cache[interface{}]
	recoveryKey      string
	refreshState     *latestRefreshState
	authNotification *authNotification
	authDestination  string
	authHeader       http.Header
	registryVersion  uint64
	needsAuthChange  bool
}

type authNotification struct {
	done      chan struct{}
	committed atomic.Bool
	finished  sync.Once
}

type idCookieHistoryEntry struct {
	version       uint64
	chunkCount    int
	clearedChunks int
	cleared       bool
}

type idCookieHistory struct {
	entries []idCookieHistoryEntry
}

func (d *cookieDelivery) finish(committed bool) {
	if d == nil || !d.finished.CompareAndSwap(false, true) {
		return
	}

	d.finishNotification(committed)

	if d.state != nil {
		d.finishCookieState(committed)
	} else if committed && d.result != nil {
		if d.recovery != nil {
			d.result.completeCookieDeliveryAndRetire(
				d.recovery,
				d.recoveryKey,
				d.destination,
			)
		} else {
			d.result.completeCookieDelivery(d.destination)
		}
	}

	if d.refreshState != nil && d.refreshState.activeDeliveries.Add(-1) == 0 {
		releaseCompletedRefreshState(d.refreshState)
	}
}

func (d *cookieDelivery) finishNotification(committed bool) {
	notification := d.authNotification
	if notification == nil || d.result == nil {
		return
	}

	if committed {
		notification.committed.Store(true)
	}

	notification.finished.Do(func() {
		if !committed {
			d.result.authNotifications.CompareAndDelete(
				d.authDestination,
				notification,
			)
		}

		close(notification.done)
	})

	if committed {
		return
	}

	d.needsAuthChange = false
	d.authHeader.Del(authChangeHeader)
	d.responseHeaders.Del(authChangeHeader)
}

func (r *tokenRefreshResult) claimAuthNotification(
	ctx context.Context,
	destination string,
) *authNotification {
	for {
		if ctx.Err() != nil {
			return nil
		}

		candidate := &authNotification{done: make(chan struct{})}

		current, loaded := r.authNotifications.LoadOrStore(destination, candidate)
		if !loaded {
			return candidate
		}

		notification, ok := current.(*authNotification)
		if !ok {
			r.authNotifications.CompareAndDelete(destination, current)

			continue
		}

		select {
		case <-notification.done:
			if notification.committed.Load() {
				return nil
			}
		case <-ctx.Done():
			return nil
		}
	}
}

func scheduleCookieDeliveryCleanupAfter(key string, state *cookieDeliveryState, idleTTL time.Duration) {
	time.AfterFunc(idleTTL, func() {
		runCookieDeliveryCleanup(key, state, idleTTL)
	})
}

func recordLatestRefreshResult(chainID string, result *tokenRefreshResult) {
	stateKey := refreshStateKey{chainID: chainID, cacheScope: result.cacheScope}

	for {
		value, loaded := latestRefreshByChain.LoadOrStore(
			stateKey,
			newLatestRefreshState(),
		)

		state := value.(*latestRefreshState)
		if state.recoveryGate == nil {
			state.recoveryGate = &sync.Mutex{}
		}

		state.recoveryGate.Lock()
		state.gate <- struct{}{}

		current, ok := latestRefreshByChain.Load(stateKey)
		if !ok || current != state {
			<-state.gate
			state.recoveryGate.Unlock()

			continue
		}

		prepareLatestRefreshState(state, result.cacheScope)
		result.sharedPendingCookies = state.pendingCookies
		result.sharedRetiredKeys = state.retiredKeys
		result.sharedRecoveryAliases = state.recoveryAliases
		result.sharedRecoveryGate = state.recoveryGate
		result.bindPendingCookieIntentsLocked()

		if state.result == nil || state.result.generation < result.generation {
			state.result = result

			retention := oldTokenTTL
			if result.hasDirectPendingCookieDeliveryLocked() && result.lifetime > retention {
				retention = result.lifetime
			}

			deadline := time.Now().Add(retention).UnixNano()
			extendAtomicDeadline(&result.recoveryDeadline, deadline)
			extendAtomicDeadline(&state.recoveryDeadline, deadline)
		}

		state.lastActivity.Store(time.Now().UnixNano())

		if !loaded {
			scheduleLatestRefreshCleanupAfter(stateKey, state, oldTokenTTL)
		}

		<-state.gate
		state.recoveryGate.Unlock()

		return
	}
}

func newLatestRefreshState() *latestRefreshState {
	return &latestRefreshState{
		gate:            make(chan struct{}, 1),
		pendingCookies:  &sync.Map{},
		retiredKeys:     &sync.Map{},
		recoveryAliases: &sync.Map{},
		recoveryGate:    &sync.Mutex{},
	}
}

func prepareLatestRefreshState(state *latestRefreshState, cacheScope any) {
	state.pendingCookies = orSyncMap(state.pendingCookies)
	state.retiredKeys = orSyncMap(state.retiredKeys)
	state.recoveryAliases = orSyncMap(state.recoveryAliases)

	if state.recoveryGate == nil {
		state.recoveryGate = &sync.Mutex{}
	}

	if state.cacheScope != nil && cacheScope != nil && state.cacheScope != cacheScope {
		state.pendingCookies = &sync.Map{}
		state.retiredKeys = &sync.Map{}
		state.recoveryAliases = &sync.Map{}
		state.result = nil
	}

	if cacheScope != nil {
		state.cacheScope = cacheScope
	}
}

func orSyncMap(value *sync.Map) *sync.Map {
	if value == nil {
		return &sync.Map{}
	}

	return value
}

func extendAtomicDeadline(deadline *atomic.Int64, candidate int64) {
	for current := deadline.Load(); current < candidate; current = deadline.Load() {
		if deadline.CompareAndSwap(current, candidate) {
			return
		}
	}
}

//nolint:funlen // Serializes cookie-intent registration, collision, and cleanup state.
func recordPendingCookieDelivery(
	chainID, destination, ownerToken string,
	stateOptions ...any,
) bool {
	cacheScope, lifetime, ownerGeneration := pendingCookieDeliveryOptions(stateOptions)

	if cookieGenerationCommitted(chainID, destination, cacheScope, ownerGeneration) {
		return false
	}

	stateKey := refreshStateKey{chainID: chainID, cacheScope: cacheScope}

	for {
		value, loaded := latestRefreshByChain.LoadOrStore(
			stateKey,
			newLatestRefreshState(),
		)

		state := value.(*latestRefreshState)
		if state.recoveryGate == nil {
			state.recoveryGate = &sync.Mutex{}
		}

		state.recoveryGate.Lock()
		state.gate <- struct{}{}

		current, ok := latestRefreshByChain.Load(stateKey)
		if !ok || current != state {
			<-state.gate
			state.recoveryGate.Unlock()

			continue
		}

		prepareLatestRefreshState(state, cacheScope)

		refreshDeadline := time.Now().
			Add(refreshTimeout + cookieDeliveryWriteTimeout).
			UnixNano()
		if state.result != nil {
			refreshDeadline = max(
				refreshDeadline,
				time.Now().Add(state.result.lifetime).UnixNano(),
			)
		}

		for {
			current := state.recoveryDeadline.Load()
			if current >= refreshDeadline {
				break
			}

			if state.recoveryDeadline.CompareAndSwap(current, refreshDeadline) {
				break
			}
		}

		if cookieGenerationCommitted(chainID, destination, cacheScope, ownerGeneration) {
			if !loaded {
				latestRefreshByChain.CompareAndDelete(stateKey, state)
			}

			<-state.gate
			state.recoveryGate.Unlock()

			return false
		}

		key := pendingCookieIntentKey{destination: destination, ownerToken: ownerToken}
		if !registerCookieDestination(
			state,
			cookieDeliveryKey(chainID, destination, cacheScope),
		) {
			<-state.gate
			state.recoveryGate.Unlock()

			return false
		}

		incrementPendingCookieIntent(state.pendingCookies, key, ownerGeneration)
		state.lastActivity.Store(time.Now().UnixNano())

		if !loaded {
			scheduleLatestRefreshCleanupAfter(stateKey, state, lifetime)
		}

		<-state.gate
		state.recoveryGate.Unlock()

		return true
	}
}

func pendingCookieDeliveryOptions(stateOptions []any) (any, time.Duration, uint64) {
	var (
		cacheScope      any
		ownerGeneration uint64
	)

	lifetime := defaultIDTokenTTL

	if len(stateOptions) > 0 {
		cacheScope = stateOptions[0]
	}

	if len(stateOptions) > 1 {
		if configured, ok := stateOptions[1].(time.Duration); ok {
			lifetime = refreshStateLifetime(configured)
		}
	}

	if len(stateOptions) > 2 {
		if configured, ok := stateOptions[2].(uint64); ok {
			ownerGeneration = configured
		}
	}

	return cacheScope, lifetime, ownerGeneration
}

func cookieGenerationCommitted(
	chainID, destination string,
	cacheScope any,
	generation uint64,
) bool {
	if generation == 0 {
		return false
	}

	value, ok := latestCookieDelivery.Load(cookieDeliveryKey(chainID, destination, cacheScope))

	return ok && value.(*cookieDeliveryState).committedGeneration.Load() >= generation
}

func incrementPendingCookieIntent(
	destinations *sync.Map,
	key pendingCookieIntentKey,
	generation uint64,
) {
	pendingValue, loaded := destinations.LoadOrStore(
		key,
		pendingCookieIntent{generation: generation, references: 1},
	)
	for loaded {
		intent, ok := pendingValue.(pendingCookieIntent)
		if !ok {
			return
		}

		updated := intent
		updated.references++

		if updated.generation == 0 {
			updated.generation = generation
		}

		if destinations.CompareAndSwap(key, pendingValue, updated) {
			return
		}

		pendingValue, loaded = destinations.Load(key)
	}
}

func abandonFailedPendingCookieDelivery(chainID string, cacheScope any) {
	stateKey := refreshStateKey{chainID: chainID, cacheScope: cacheScope}

	value, ok := latestRefreshByChain.Load(stateKey)
	if !ok {
		return
	}

	state := value.(*latestRefreshState)
	state.recoveryGate.Lock()
	state.gate <- struct{}{}

	current, loaded := latestRefreshByChain.Load(stateKey)
	if loaded && current == state && state.result == nil &&
		(state.cacheScope == nil || cacheScope == nil || state.cacheScope == cacheScope) {
		latestRefreshByChain.CompareAndDelete(stateKey, state)

		if timer := state.cleanupTimer.Swap(nil); timer != nil {
			timer.Stop()
		}
	}

	<-state.gate
	state.recoveryGate.Unlock()
}

func abandonPendingCookieIntent(
	chainID, destination, ownerToken string,
	cacheScope any,
) {
	stateKey := refreshStateKey{chainID: chainID, cacheScope: cacheScope}

	value, ok := latestRefreshByChain.Load(stateKey)
	if !ok {
		return
	}

	state := value.(*latestRefreshState)
	state.recoveryGate.Lock()
	defer state.recoveryGate.Unlock()

	stateGateValue, stateLoaded := latestRefreshByChain.Load(stateKey)
	if !stateLoaded || stateGateValue != state {
		return
	}

	key := pendingCookieIntentKey{destination: destination, ownerToken: ownerToken}

	current, loaded := state.pendingCookies.Load(key)
	if !loaded {
		return
	}

	intent, ok := current.(pendingCookieIntent)
	if !ok {
		return
	}

	if intent.references <= 1 {
		state.pendingCookies.CompareAndDelete(key, current)

		return
	}

	intent.references--
	state.pendingCookies.CompareAndSwap(key, current, intent)
}

func latestRefreshResult(chainID string, cacheScopes ...any) *tokenRefreshResult {
	for {
		state := currentLatestRefreshState(chainID, cacheScopes...)
		if state == nil {
			return nil
		}

		state.gate <- struct{}{}

		current := currentLatestRefreshState(chainID, cacheScopes...)
		if current != state {
			<-state.gate

			continue
		}

		result := state.result
		state.lastActivity.Store(time.Now().UnixNano())
		<-state.gate

		return result
	}
}

func currentLatestRefreshState(chainID string, cacheScopes ...any) *latestRefreshState {
	var cacheScope any
	if len(cacheScopes) > 0 {
		cacheScope = cacheScopes[0]
	}

	stateKey := refreshStateKey{chainID: chainID, cacheScope: cacheScope}

	for {
		value, ok := latestRefreshByChain.Load(stateKey)
		if !ok {
			return nil
		}

		state, ok := value.(*latestRefreshState)
		if ok {
			return state
		}
	}
}

func releaseCompletedRefreshState(state *latestRefreshState) {
	if state == nil {
		return
	}

	state.lastActivity.Store(time.Now().UnixNano())
}

func scheduleLatestRefreshCleanupAfter(
	stateKey refreshStateKey,
	state *latestRefreshState,
	idleTTL time.Duration,
) {
	timer := time.AfterFunc(idleTTL, func() {
		runLatestRefreshCleanup(stateKey, state, idleTTL)
	})
	state.cleanupTimer.Store(timer)
}

func runLatestRefreshCleanup(stateKey refreshStateKey, state *latestRefreshState, idleTTL time.Duration) {
	state.gate <- struct{}{}

	deadline := state.recoveryDeadline.Load()

	remaining := idleTTL
	if deadline != 0 {
		remaining = time.Until(time.Unix(0, deadline))
	}

	if state.activeDeliveries.Load() > 0 && remaining <= 0 {
		remaining = idleTTL
	}

	if remaining > 0 {
		<-state.gate

		timer := time.AfterFunc(remaining, func() {
			runLatestRefreshCleanup(stateKey, state, idleTTL)
		})
		state.cleanupTimer.Store(timer)

		return
	}

	latestRefreshByChain.CompareAndDelete(stateKey, state)
	<-state.gate
}

func runCookieDeliveryCleanup(key string, state *cookieDeliveryState, idleTTL time.Duration) {
	select {
	case state.gate <- struct{}{}:
	default:
		scheduleCookieDeliveryCleanupAfter(key, state, idleTTL)

		return
	}

	defer func() { <-state.gate }()

	lastActivity := time.Unix(0, state.lastActivity.Load())

	remaining := idleTTL - time.Since(lastActivity)
	if state.references.Load() > 0 || remaining > 0 {
		if remaining <= 0 {
			remaining = idleTTL
		}

		time.AfterFunc(remaining, func() {
			runCookieDeliveryCleanup(key, state, idleTTL)
		})

		return
	}

	latestCookieDelivery.CompareAndDelete(key, state)
}

type refreshResponseWriter struct {
	http.ResponseWriter
	delivery      *cookieDelivery
	ctx           context.Context
	pendingStatus int
	pendingHeader http.Header
	headerWritten bool
	hijacked      bool
}

func (w *refreshResponseWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}

func (w *refreshResponseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hijacker, ok := w.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("response writer does not support hijacking")
	}

	if w.headerWritten {
		setWriteDeadline(w.ResponseWriter, time.Time{})

		conn, readWriter, err := hijacker.Hijack()
		w.hijacked = err == nil

		return conn, readWriter, err
	}

	valid := w.prepareCookies()
	if !valid {
		w.delivery.finish(false)
	} else {
		w.delivery.applyResponseHeaders(w.ctx, w.Header())
	}

	if w.pendingStatus != 0 {
		return w.hijackAfterStatusCommit(hijacker)
	}

	setWriteDeadline(w.ResponseWriter, time.Now().Add(cookieDeliveryWriteTimeout))

	conn, readWriter, err := hijacker.Hijack()
	if err != nil {
		if !w.delivery.finished.Load() {
			w.delivery.removeStagedCookies(w.Header())
			w.delivery.setCookies = nil
		}

		w.delivery.finish(false)
		setWriteDeadline(w.ResponseWriter, time.Time{})

		return conn, readWriter, err
	}

	w.hijacked = true
	_ = conn.SetWriteDeadline(time.Now().Add(cookieDeliveryWriteTimeout))
	commit := &hijackedCommitState{
		delivery: w.delivery,
		conn:     conn,
	}
	commit.mu.Lock()
	commit.timeout = time.AfterFunc(cookieDeliveryWriteTimeout, commit.timeoutUnfinished)
	commit.mu.Unlock()
	wrappedConn := &hijackedResponseConn{
		Conn:   conn,
		commit: commit,
	}
	writer := bufio.NewWriter(&hijackedCommitWriter{
		writer: readWriter.Writer,
		commit: commit,
	})

	return wrappedConn, bufio.NewReadWriter(readWriter.Reader, writer), nil
}

func (w *refreshResponseWriter) hijackAfterStatusCommit(
	hijacker http.Hijacker,
) (net.Conn, *bufio.ReadWriter, error) {
	prepareResponseDeliveryIO(w.ResponseWriter)
	w.commitStatus()

	if err := flushOptional(w.ResponseWriter); err != nil {
		w.delivery.finish(false)
		setWriteDeadline(w.ResponseWriter, time.Time{})

		return nil, nil, err
	}

	w.delivery.finish(true)
	setWriteDeadline(w.ResponseWriter, time.Time{})

	conn, readWriter, err := hijacker.Hijack()
	w.hijacked = err == nil

	return conn, readWriter, err
}

func (w *refreshResponseWriter) WriteHeader(statusCode int) {
	if statusCode >= 100 && statusCode < 200 && statusCode != http.StatusSwitchingProtocols {
		if w.pendingStatus != 0 || w.headerWritten {
			return
		}

		w.ResponseWriter.WriteHeader(statusCode)

		return
	}

	if w.headerWritten {
		return
	}

	if w.delivery.finished.Load() {
		if w.pendingStatus == 0 {
			w.pendingStatus = statusCode
		}

		w.commitStatus()

		return
	}

	if w.pendingStatus == 0 {
		w.pendingStatus = statusCode
		w.pendingHeader = w.Header().Clone()
	}
}

func (w *refreshResponseWriter) Flush() {
	_ = w.FlushError()
}

func (w *refreshResponseWriter) FlushError() error {
	valid := w.prepareCookies()
	if !valid {
		w.commitStatus()

		return flushOptional(w.ResponseWriter)
	}

	w.commitStatus()
	prepareResponseDeliveryIO(w.ResponseWriter)
	err := flushOptional(w.ResponseWriter)
	w.delivery.finish(err == nil)
	setWriteDeadline(w.ResponseWriter, time.Time{})

	return err
}

func (w *refreshResponseWriter) Write(payload []byte) (int, error) {
	if len(payload) == 0 && !w.headerWritten {
		if w.pendingStatus == 0 {
			w.pendingStatus = http.StatusOK
		}

		if w.pendingHeader == nil {
			w.pendingHeader = w.Header().Clone()
		}

		return 0, nil
	}

	valid := w.prepareCookies()
	if !valid {
		w.prepareContentType(payload)
		w.commitStatus()

		return w.ResponseWriter.Write(payload)
	}

	prepareResponseDeliveryIO(w.ResponseWriter)

	w.prepareContentType(payload)
	w.commitStatus()
	flushErr := flushOptional(w.ResponseWriter)
	w.delivery.finish(flushErr == nil && valid)
	setWriteDeadline(w.ResponseWriter, time.Time{})

	if flushErr != nil {
		return 0, flushErr
	}

	return w.ResponseWriter.Write(payload)
}

func (w *refreshResponseWriter) prepareContentType(payload []byte) {
	header := w.Header()
	if w.pendingHeader != nil {
		header = w.pendingHeader
	}

	if _, exists := header["Content-Type"]; exists {
		return
	}

	if header.Get("Content-Encoding") != "" {
		return
	}

	header.Set("Content-Type", http.DetectContentType(payload))
}

func (d *cookieDelivery) refreshResponseHeaders() {
	if d == nil || d.state != nil || d.result == nil || d.expectedPolicy == nil {
		return
	}

	result := d.result

	latest := latestRefreshResult(result.chainID, result.cacheScope)
	if latest != nil &&
		latest.generation > result.generation &&
		latest.validatePolicy(*d.expectedPolicy) == nil {
		result = latest
	}

	tokenType := "id_token"
	if d.useAccessToken {
		tokenType = "access_token"
	}

	if !refreshedTokenIsValid(result.token, tokenType) {
		return
	}

	token, err := refreshedTokenString(result.token, d.useAccessToken)
	if err != nil {
		return
	}

	if d.responseHeaders == nil {
		d.responseHeaders = make(http.Header)
	}

	d.responseHeaders.Set("Authorization", "Bearer "+token)
	d.responseHeaders.Set("Cache-Control", "private, no-store")
}

func (d *cookieDelivery) applyResponseHeaders(
	ctx context.Context,
	header http.Header,
) {
	d.refreshResponseHeaders()
	d.stageAuthNotification(ctx, header)

	for name, values := range d.responseHeaders {
		header.Del(name)

		for _, value := range values {
			header.Add(name, value)
		}
	}
}

func (d *cookieDelivery) stageAuthNotification(
	ctx context.Context,
	header http.Header,
) {
	if !d.needsAuthChange || d.authNotification != nil || d.finished.Load() {
		return
	}

	d.authNotification = d.result.claimAuthNotification(
		ctx,
		d.authDestination,
	)
	if d.authNotification == nil {
		return
	}

	d.authHeader = header
	header.Set(authChangeHeader, "1")

	if d.responseHeaders == nil {
		d.responseHeaders = make(http.Header)
	}

	d.responseHeaders.Set(authChangeHeader, "1")
}

func (w *refreshResponseWriter) commitStatus() {
	if w.headerWritten {
		return
	}

	status := w.pendingStatus
	if status == 0 {
		status = http.StatusOK
	}

	header := w.Header()

	snapshot := w.pendingHeader
	if snapshot == nil {
		snapshot = header.Clone()
	}

	trailers := pendingTrailerValues(header, snapshot)
	resetHeader(header, snapshot)

	if w.ctx.Err() != nil && !w.delivery.finished.Load() {
		w.delivery.removeStagedCookies(header)
		w.delivery.finish(false)
	}

	if !w.delivery.finished.Load() {
		for _, staged := range w.delivery.setCookies {
			if !hasSetCookieName(header["Set-Cookie"], staged) {
				header.Add("Set-Cookie", staged)
			}
		}
	}

	if !w.delivery.finished.Load() {
		w.delivery.applyResponseHeaders(w.ctx, header)
	}

	w.ResponseWriter.WriteHeader(status)
	w.headerWritten = true
	w.pendingStatus = 0
	w.pendingHeader = nil

	for name, values := range trailers {
		header.Del(name)

		for _, value := range values {
			header.Add(name, value)
		}
	}
}

func resetHeader(header, snapshot http.Header) {
	clear(header)

	for name, values := range snapshot {
		header[name] = append([]string(nil), values...)
	}
}

func pendingTrailerValues(current, snapshot http.Header) http.Header {
	trailers := make(http.Header)

	for name, values := range current {
		if strings.HasPrefix(name, http.TrailerPrefix) {
			trailers[name] = append([]string(nil), values...)
		}
	}

	for _, trailerLine := range snapshot.Values("Trailer") {
		for _, name := range strings.Split(trailerLine, ",") {
			name = http.CanonicalHeaderKey(strings.TrimSpace(name))
			if name == "" {
				continue
			}

			trailers[name] = append([]string(nil), current.Values(name)...)
		}
	}

	return trailers
}

func (w *refreshResponseWriter) prepareCookies() bool {
	if w.delivery.finished.Load() {
		return false
	}

	if w.delivery.authNotification != nil && w.pendingHeader != nil {
		w.delivery.authHeader = w.pendingHeader
	}

	if w.delivery.state == nil {
		return w.prepareUntrackedDelivery()
	}

	w.delivery.commitHeader = w.pendingHeader
	if w.delivery.commitHeader == nil {
		w.delivery.commitHeader = w.Header()
	}

	if w.ctx.Err() != nil {
		w.delivery.removeStagedCookies(w.Header())
		w.delivery.finish(false)

		return false
	}

	if w.delivery.locked {
		w.ensureStagedCookies()

		return true
	}

	if !tryLockDeliveryState(w.ctx, w.delivery.state) {
		w.delivery.removeStagedCookies(w.Header())

		return false
	}

	w.delivery.locked = true

	return w.claimLatestCookie()
}

func (w *refreshResponseWriter) prepareUntrackedDelivery() bool {
	if w.ctx.Err() != nil {
		w.delivery.finish(false)

		return false
	}

	latest := w.delivery.result
	if w.delivery.refreshState != nil {
		if current := latestRefreshResult(latest.chainID, latest.cacheScope); current != nil &&
			w.delivery.expectedPolicy != nil &&
			current.validatePolicy(*w.delivery.expectedPolicy) == nil {
			latest = current
		}
	}

	if latest != w.delivery.result {
		w.delivery.result = latest
		w.delivery.cookieVersion = refreshedCookieVersion(
			w.delivery.cookieEpoch,
			latest.generation,
		)
	}

	var err error

	switch {
	case w.delivery.stageLatest != nil:
		err = w.delivery.stageLatest(latest)
	case w.delivery.stage != nil:
		err = w.delivery.stage()
	}

	if err != nil {
		w.delivery.removeStagedCookies(w.Header())
		w.delivery.finish(false)

		return false
	}

	if w.ctx.Err() != nil {
		w.delivery.removeStagedCookies(w.Header())
		w.delivery.finish(false)

		return false
	}

	return true
}

func (w *refreshResponseWriter) claimLatestCookie() bool {
	latestResult := latestRefreshResult(
		w.delivery.result.chainID,
		w.delivery.result.cacheScope,
	)
	if latestResult != nil && latestResult.generation > w.delivery.result.generation {
		w.delivery.result = latestResult
	}

	w.delivery.cookieVersion = w.delivery.state.cookieVersionFor(
		w.delivery.cookieEpoch,
		w.delivery.result.generation,
	)
	w.delivery.registryVersion = w.delivery.cookieVersion

	claimKey := fmt.Sprintf(
		"%d\x00%s\x00%d",
		w.delivery.result.generation,
		w.delivery.destination,
		refreshCookieClaimCount.Add(1),
	)
	_, claimed := w.delivery.result.cookieClaims.LoadOrStore(claimKey, struct{}{})

	if !claimed && w.delivery.result.generation >= w.delivery.state.committedGeneration.Load() {
		w.delivery.claimKey = claimKey

		w.delivery.acquired = true
		if err := w.stageLatestCookie(); err != nil {
			w.delivery.removeStagedCookies(w.Header())
			w.delivery.result.abandonPendingCookieIntent(
				w.delivery.destination,
				w.delivery.ownerToken,
			)
			w.delivery.finish(false)

			return false
		}

		return true
	}

	w.delivery.removeStagedCookies(w.Header())
	w.delivery.finish(false)

	return false
}

func (s *cookieDeliveryState) cookieVersionFor(epoch, generation uint64) uint64 {
	nextEpoch := max(epoch, s.cookieEpoch)

	nextGeneration := max(generation, s.cookieGeneration)
	if nextGeneration > s.cookieGeneration || nextEpoch > s.cookieEpoch {
		s.cookieEpoch = nextEpoch
		s.cookieGeneration = nextGeneration
		s.cookieVersion = refreshedCookieVersion(nextEpoch, nextGeneration)
	}

	return s.cookieVersion
}

func (w *refreshResponseWriter) stageLatestCookie() error {
	if w.delivery.stageLatest != nil {
		return w.delivery.stageLatest(w.delivery.result)
	}

	if w.delivery.stage != nil {
		return w.delivery.stage()
	}

	return nil
}

func tryLockDeliveryState(ctx context.Context, state *cookieDeliveryState) bool {
	select {
	case state.gate <- struct{}{}:
		return true
	case <-ctx.Done():
		return false
	}
}

func (d *cookieDelivery) removeStagedCookies(header http.Header) {
	values := header["Set-Cookie"]
	for _, staged := range d.setCookies {
		values = removeString(values, staged)
	}

	header["Set-Cookie"] = values
}

func containsString(values []string, candidate string) bool {
	for _, value := range values {
		if value == candidate {
			return true
		}
	}

	return false
}

func setCookieName(value string) string {
	name, _, _ := strings.Cut(value, "=")

	return strings.TrimSpace(name)
}

func hasSetCookieName(values []string, candidate string) bool {
	for _, value := range values {
		if setCookieIdentity(value) == setCookieIdentity(candidate) {
			return true
		}
	}

	return false
}

func setCookieIdentity(value string) string {
	parts := strings.Split(value, ";")
	name := setCookieName(parts[0])
	path := ""
	domain := ""

	for _, part := range parts[1:] {
		attribute, attributeValue, ok := strings.Cut(strings.TrimSpace(part), "=")
		if !ok {
			continue
		}

		switch strings.ToLower(attribute) {
		case "path":
			path = attributeValue
		case "domain":
			domain = strings.ToLower(strings.TrimPrefix(attributeValue, "."))
		}
	}

	return name + "\x00" + strings.ToLower(domain) + "\x00" + path
}

type cookieHeaderWriter struct {
	header http.Header
}

func (w *cookieHeaderWriter) Header() http.Header {
	return w.header
}

func (w *cookieHeaderWriter) Write(payload []byte) (int, error) {
	return len(payload), nil
}

func (w *cookieHeaderWriter) WriteHeader(_ int) {}

func (w *refreshResponseWriter) ensureStagedCookies() {
	values := w.Header()["Set-Cookie"]
	for _, staged := range w.delivery.setCookies {
		if !containsString(values, staged) && !hasSetCookieName(values, staged) {
			w.Header().Add("Set-Cookie", staged)
			values = append(values, staged)
		}
	}
}

type hijackedCommitWriter struct {
	writer *bufio.Writer
	commit *hijackedCommitState
}

type hijackedCommitState struct {
	mu         sync.Mutex
	delivery   *cookieDelivery
	conn       net.Conn
	headers    []byte
	headerDone bool
	timeout    *time.Timer
}

func (w *hijackedCommitWriter) Write(payload []byte) (int, error) {
	written, err := w.writer.Write(payload)
	if err != nil {
		w.commit.abort()

		return written, err
	}

	if err := w.writer.Flush(); err != nil {
		w.commit.abort()

		return written, err
	}

	w.commit.observe(payload)

	return written, nil
}

type hijackedResponseConn struct {
	net.Conn
	commit *hijackedCommitState
}

func (c *hijackedResponseConn) Write(payload []byte) (int, error) {
	written, err := c.Conn.Write(payload)
	if err != nil {
		c.commit.abort()

		return written, err
	}

	c.commit.observe(payload[:written])

	return written, nil
}

func (c *hijackedResponseConn) Close() error {
	err := c.Conn.Close()
	c.commit.abort()

	return err
}

func (s *hijackedCommitState) observe(payload []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.headerDone {
		return
	}

	s.headers = append(s.headers, payload...)
	if bytes.Contains(s.headers, []byte("\r\n\r\n")) {
		s.headerDone = true
		s.headers = nil
		s.delivery.finish(true)
		s.stopTimeout()
		_ = s.conn.SetWriteDeadline(time.Time{})

		return
	}

	if len(s.headers) > http.DefaultMaxHeaderBytes {
		s.headerDone = true
		s.headers = nil
		s.delivery.finish(false)
		s.stopTimeout()
		_ = s.conn.SetWriteDeadline(time.Time{})
	}
}

func (s *hijackedCommitState) timeoutUnfinished() {
	if s.abort() {
		_ = s.conn.Close()
	}
}

func (s *hijackedCommitState) abort() bool {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.headerDone {
		return false
	}

	s.headerDone = true
	s.headers = nil
	s.delivery.finish(false)
	s.stopTimeout()
	_ = s.conn.SetWriteDeadline(time.Time{})

	return true
}

func (s *hijackedCommitState) stopTimeout() {
	if s.timeout != nil {
		s.timeout.Stop()
	}
}

func setWriteDeadline(writer http.ResponseWriter, deadline time.Time) {
	_ = http.NewResponseController(writer).SetWriteDeadline(deadline)
}

func prepareResponseDeliveryIO(writer http.ResponseWriter) {
	controller := http.NewResponseController(writer)
	_ = controller.EnableFullDuplex()
	_ = controller.SetWriteDeadline(time.Now().Add(cookieDeliveryWriteTimeout))
}

func flushOptional(writer http.ResponseWriter) error {
	err := http.NewResponseController(writer).Flush()
	if errors.Is(err, http.ErrNotSupported) {
		return nil
	}

	return err
}

func cookieDeliveryKey(chainID, destination string, cacheScopes ...any) string {
	if len(cacheScopes) > 0 && cacheScopes[0] != nil {
		return fmt.Sprintf("%T:%p\x00%s\x00%s", cacheScopes[0], cacheScopes[0], chainID, destination)
	}

	return chainID + "\x00" + destination
}

func refreshCookieDestination(params RefreshAndSetTokenParams) string {
	host := ""
	if params.Request != nil {
		host = params.Request.Host
	}

	if hostname, _, err := net.SplitHostPort(host); err == nil {
		host = hostname
	}

	host = strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))

	return params.Cluster + "\x00" + params.BaseURL + "\x00" + host
}

func removeString(values []string, remove string) []string {
	for i, value := range values {
		if value == remove {
			return append(values[:i], values[i+1:]...)
		}
	}

	return values
}

func getNewToken(clientID, clientSecret string, tokenCache cache.Cache[interface{}],
	tokenType string, token string, tokenURL string, ctx context.Context, sessionTTL time.Duration,
) (*tokenRefreshResult, error) {
	key := refreshFlightKey(tokenCache, clientID, clientSecret, tokenType, token, tokenURL)
	policy := tokenURLRefreshValidationPolicy(clientID, clientSecret, tokenType, tokenURL)
	policy = effectiveRefreshValidationPolicy(ctx, policy)

	return awaitSharedRefresh(ctx, key, policy, func(refreshCtx context.Context) (*tokenRefreshResult, error) {
		return refreshTokenFromIDP(
			refreshCtx,
			clientID,
			clientSecret,
			tokenCache,
			tokenType,
			token,
			tokenURL,
			sessionTTL,
			refreshChainID(refreshCtx, tokenCache, token),
			policy,
		)
	})
}

func awaitSharedRefresh(
	ctx context.Context,
	key string,
	expectedPolicy refreshValidationPolicy,
	refresh func(context.Context) (*tokenRefreshResult, error),
) (*tokenRefreshResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, &refreshCallerCancellation{err: err}
	}

	resultCh := refreshGroup.DoChan(key, func() (interface{}, error) {
		// Detach from the caller's context so that one request's cancellation (e.g.
		// the client disconnecting) doesn't abort the shared refresh that other
		// concurrent requests for the same token are waiting on. Bound it with its
		// own timeout so a hung IdP can't block waiting callers indefinitely.
		//
		// Created here, inside the singleflight closure, so it's allocated exactly
		// once per in-flight refresh rather than once per waiting caller.
		refreshCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), refreshTimeout)
		defer cancel()

		return refresh(refreshCtx)
	})

	select {
	case <-ctx.Done():
		select {
		case <-resultCh:
			return nil, &refreshCallerCancellation{
				err:               ctx.Err(),
				sharedFlightStill: true,
			}
		default:
			return nil, &refreshCallerCancellation{
				err:               ctx.Err(),
				sharedFlightStill: true,
			}
		}
	case result := <-resultCh:
		if result.Err != nil {
			return nil, result.Err
		}

		refreshed, ok := result.Val.(*tokenRefreshResult)
		if !ok {
			return nil, fmt.Errorf("unexpected refresh result type %T", result.Val)
		}

		if err := refreshed.validatePolicy(expectedPolicy); err != nil {
			return nil, err
		}

		return refreshed, nil
	}
}

func successfulSharedRefresh(
	result singleflight.Result,
	expectedPolicy refreshValidationPolicy,
) bool {
	if result.Err != nil {
		return false
	}

	refreshed, ok := result.Val.(*tokenRefreshResult)

	return ok && refreshed.validatePolicy(expectedPolicy) == nil
}

func refreshChainID(ctx context.Context, tokenCache cache.Cache[interface{}], token string) string {
	cachedChain, err := tokenCache.Get(ctx, refreshChainKeyPrefix+token)
	if err != nil {
		return token
	}

	chainID, ok := cachedChain.(string)
	if !ok || chainID == "" {
		return token
	}

	return chainID
}

// refreshTokenFromIDP performs the actual refresh-token exchange with the IdP
// and updates the token cache. It is only ever invoked once per in-flight
// token, via refreshGroup in GetNewToken, even when multiple goroutines call
// GetNewToken concurrently for the same token.
//
// The very first thing it does is check whether this old token was already
// refreshed by an earlier, now-completed singleflight call for the same key.
// That check has to live here, inside the singleflight execution, rather than
// in GetNewToken before calling refreshGroup.Do: checking there would leave a
// window between the check and the Do call where a concurrent refresh could
// complete, so a late caller could still retry the exchange with a refresh
// token the IdP already rotated out.
func refreshTokenFromIDP(ctx context.Context, clientID, clientSecret string, tokenCache cache.Cache[interface{}],
	tokenType, token, tokenURL string, sessionTTL time.Duration, chainID string,
	policy refreshValidationPolicy,
	flightScopes ...string,
) (*tokenRefreshResult, error) {
	cachedResult, successor, err := recentRefreshResult(ctx, tokenCache, tokenType, token, policy)
	if err != nil {
		return nil, err
	}

	if cachedResult != nil {
		return cachedResult, nil
	}

	if successor != "" {
		return refreshSuccessorToken(
			ctx,
			clientID,
			clientSecret,
			tokenCache,
			tokenType,
			successor,
			tokenURL,
			sessionTTL,
			chainID,
			policy,
			flightScopes...,
		)
	}

	// get refresh token
	refreshToken, err := tokenCache.Get(ctx, oidcKeyPrefix+token)
	if err != nil {
		return nil, fmt.Errorf("getting refresh token: %w", err)
	}

	rToken, ok := refreshToken.(string)
	if !ok {
		return nil, fmt.Errorf("failed to get refresh token")
	}

	newToken, err := exchangeRefreshToken(ctx, clientID, clientSecret, tokenURL, rToken)
	if err != nil {
		return nil, err
	}

	return retainAndCacheRefreshedToken(
		ctx,
		newToken,
		tokenCache,
		tokenType,
		token,
		rToken,
		sessionTTL,
		chainID,
		policy,
	)
}

//nolint:funlen // Coordinates token retention, rotation caching, recovery, and publication.
func retainAndCacheRefreshedToken(
	ctx context.Context,
	newToken *oauth2.Token,
	tokenCache cache.Cache[interface{}],
	tokenType, token, refreshToken string,
	sessionTTL time.Duration, chainID string,
	policy refreshValidationPolicy,
) (*tokenRefreshResult, error) {
	newAuthToken := oauthTokenValue(newToken, tokenType)
	if newAuthToken == "" && tokenType == "id_token" {
		newAuthToken = token
	}

	retainedToken, err := retainIDTokenForRefreshedToken(
		ctx,
		newToken,
		token,
		newAuthToken,
		tokenCache,
		sessionTTL,
	)
	if err != nil {
		return nil, fmt.Errorf("retaining refreshed ID token: %w", err)
	}

	// Update the refresh token cache after determining the effective authentication
	// token, since providers may omit id_token in refresh responses.
	if err := CacheRefreshedToken(
		retainedToken,
		tokenType,
		token,
		refreshToken,
		tokenCache,
		sessionTTL,
	); err != nil {
		return nil, fmt.Errorf("caching refreshed token: %w", err)
	}

	if newAuthToken != token {
		if err := tokenCache.UpdateTTL(ctx, oidcIDTokenKeyPrefix+token, oldTokenTTL); err != nil &&
			!errors.Is(err, cache.ErrNotFound) {
			return nil, fmt.Errorf("retaining previous cached ID token: %w", err)
		}
	}

	// Remember the outcome of this refresh under the old token for a short
	// grace period, so a request that checked the old token before this
	// refresh happened but only reaches GetNewToken afterwards reuses this
	// result instead of retrying the exchange with a now-stale refresh token.
	result := &tokenRefreshResult{
		token:            retainedToken,
		validationPolicy: &policy,
		cookieClaims:     &sync.Map{},
		chainID:          chainID,
		generation:       refreshGeneration.Add(1),
		sourceToken:      token,
		cacheScope:       cacheScopeOf(tokenCache),
		lifetime:         refreshStateLifetime(sessionTTL),
	}

	recordLatestRefreshResult(chainID, result)

	if err := cacheRefreshChain(
		ctx,
		tokenCache,
		token,
		newAuthToken,
		chainID,
		sessionTTL,
	); err != nil {
		return nil, err
	}

	cacheRefreshOutcome(ctx, tokenCache, token, result)
	cacheRecoveryOutcome(ctx, tokenCache, token, result, sessionTTL)

	return result, nil
}

func cacheRecoveryOutcome(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	token string,
	result *tokenRefreshResult,
	_ time.Duration,
) {
	gate := result.cookieRecoveryGate()
	gate.Lock()
	defer gate.Unlock()

	if destination, ok := ctx.Value(refreshCookieIntentKey{}).(string); ok {
		result.markPendingCookieDeliveryLocked(destination, result.sourceToken)
	}

	ttl := result.remainingRecoveryTTL()
	if ttl <= 0 {
		return
	}

	if err := tokenCache.SetWithTTL(
		ctx,
		recoveryTokenKeyPrefix+token,
		result,
		ttl,
	); err != nil {
		logger.Log(logger.LevelError, nil, err, "failed to cache refresh recovery outcome")
	}

	recoveryKey := recoveryTokenKeyPrefix + token
	result.recoveryRetirementKeys().Delete(recoveryKey)
	result.sharedRecoveryAliasKeys().Store(recoveryKey, struct{}{})

	if !result.hasPendingCookieDeliveryLocked() {
		result.retireRecoveryLocked(tokenCache, recoveryKey)
	}
}

type refreshCookieIntentKey struct{}

func cacheRefreshChain(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	oldToken, newToken, chainID string,
	sessionTTL time.Duration,
) error {
	chainTTL := sessionTTL
	if chainTTL <= 0 {
		chainTTL = defaultIDTokenTTL
	}

	if err := tokenCache.SetWithTTL(
		ctx,
		refreshChainKeyPrefix+newToken,
		chainID,
		chainTTL,
	); err != nil {
		logger.Log(logger.LevelError, nil, err, "failed to cache refresh chain")
	}

	if newToken == oldToken {
		return nil
	}

	if err := tokenCache.UpdateTTL(ctx, refreshChainKeyPrefix+oldToken, oldTokenTTL); err != nil &&
		!errors.Is(err, cache.ErrNotFound) {
		return fmt.Errorf("retiring previous refresh chain: %w", err)
	}

	return nil
}

//nolint:funlen // Normalizes legacy results, validates policy, and advances expired outcomes.
func recentRefreshResult(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	tokenType, token string,
	expectedPolicies ...refreshValidationPolicy,
) (*tokenRefreshResult, string, error) {
	cached, err := tokenCache.Get(ctx, refreshedTokenKeyPrefix+token)
	if err != nil {
		return nil, "", nil
	}

	var cachedResult *tokenRefreshResult

	switch cachedValue := cached.(type) {
	case *tokenRefreshResult:
		cachedResult = cachedValue
	case *oauth2.Token:
		var policy *refreshValidationPolicy

		if len(expectedPolicies) > 0 {
			expected := expectedPolicies[0]
			policy = &expected
		}

		cachedResult = &tokenRefreshResult{
			token:            cachedValue,
			validationPolicy: policy,
			cookieClaims:     &sync.Map{},
			chainID:          token,
			generation:       refreshGeneration.Add(1),
		}
		if policy != nil {
			_ = tokenCache.UpdateIf(
				ctx,
				refreshedTokenKeyPrefix+token,
				cachedResult,
				func(current interface{}) bool {
					return current == cachedValue
				},
			)
		}
	default:
		return nil, "", nil
	}

	if len(expectedPolicies) > 0 {
		if err := cachedResult.validatePolicy(expectedPolicies[0]); err != nil {
			return nil, "", err
		}
	}

	latest := latestRefreshResult(cachedResult.chainID, cacheScopeOf(tokenCache))
	if latest != nil && latest.generation > cachedResult.generation {
		if len(expectedPolicies) > 0 {
			if err := latest.validatePolicy(expectedPolicies[0]); err != nil {
				return nil, "", err
			}
		}

		cachedResult = latest
	}

	refreshedValue := oauthTokenValue(cachedResult.token, tokenType)
	if refreshedTokenIsValid(cachedResult.token, tokenType) &&
		(!IsTokenAboutToExpire(refreshedValue) || refreshedValue == token) {
		return cachedResult, "", nil
	}

	successor := refreshedValue
	if successor != "" && successor != token {
		return nil, successor, nil
	}

	if err := tokenCache.Delete(ctx, refreshedTokenKeyPrefix+token); err != nil &&
		!errors.Is(err, cache.ErrNotFound) {
		return nil, "", fmt.Errorf("deleting expired refreshed token: %w", err)
	}

	return nil, "", nil
}

func refreshSuccessorToken(ctx context.Context, clientID, clientSecret string, tokenCache cache.Cache[interface{}],
	tokenType, token, tokenURL string, sessionTTL time.Duration, chainID string,
	policy refreshValidationPolicy,
	flightScopes ...string,
) (*tokenRefreshResult, error) {
	flightScope := tokenURL
	if len(flightScopes) > 0 {
		flightScope = flightScopes[0]
	}

	key := refreshFlightKey(tokenCache, clientID, clientSecret, tokenType, token, flightScope)

	return awaitSharedRefresh(ctx, key, policy, func(refreshCtx context.Context) (*tokenRefreshResult, error) {
		return refreshTokenFromIDP(
			refreshCtx,
			clientID,
			clientSecret,
			tokenCache,
			tokenType,
			token,
			tokenURL,
			sessionTTL,
			chainID,
			policy,
			flightScope,
		)
	})
}

func refreshedTokenIsValid(token *oauth2.Token, tokenType string) bool {
	if token == nil || !token.Valid() {
		return false
	}

	value := oauthTokenValue(token, tokenType)

	parts := strings.SplitN(value, ".", 3)
	if len(parts) == 3 && parts[1] != "" {
		payload, err := DecodeBase64JSON(parts[1])
		if err == nil {
			expiry, expiryErr := GetExpiryUnixTimeUTC(payload)
			if expiryErr == nil {
				return time.Now().Before(expiry)
			}
		}
	}

	return true
}

func cacheRefreshOutcome(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	token string,
	refreshedResult *tokenRefreshResult,
) {
	if err := tokenCache.SetWithTTL(
		ctx,
		refreshedTokenKeyPrefix+token,
		refreshedResult,
		oldTokenTTL,
	); err != nil {
		logger.Log(logger.LevelError, nil, err, "failed to cache refresh outcome")
	}
}

func exchangeRefreshToken(
	ctx context.Context,
	clientID, clientSecret, tokenURL, refreshToken string,
) (*oauth2.Token, error) {
	conf := &oauth2.Config{
		ClientID:     clientID,
		ClientSecret: clientSecret,
		Endpoint: oauth2.Endpoint{
			TokenURL: tokenURL,
		},
	}

	return conf.TokenSource(ctx, &oauth2.Token{RefreshToken: refreshToken}).Token()
}

// ConfigureTLSContext configures TLS settings for the HTTP client in the context.
// When skipTLSVerify is true, a client that skips verification is installed.
// When caCert is provided, a client with that CA pool is installed and takes precedence,
// re-enabling verification while trusting the supplied certificate bundle.
func ConfigureTLSContext(ctx context.Context, skipTLSVerify *bool, caCert *string) context.Context {
	if caCert != nil && *caCert != "" {
		caCertPool := x509.NewCertPool()
		if !caCertPool.AppendCertsFromPEM([]byte(*caCert)) {
			logger.Log(logger.LevelError, nil,
				errors.New("failed to append ca cert to pool"), "couldn't add custom cert to context")

			return ctx
		}

		ctx = configureTLSClientContext(ctx, func(config *tls.Config) {
			config.RootCAs = caCertPool
			config.InsecureSkipVerify = false
		})

		return ctx
	}

	if skipTLSVerify != nil && *skipTLSVerify {
		ctx = configureTLSClientContext(ctx, func(config *tls.Config) {
			config.InsecureSkipVerify = true
		})
	}

	return ctx
}

func configureTLSClientContext(
	ctx context.Context, configure func(*tls.Config),
) context.Context {
	base, ok := http.DefaultTransport.(*http.Transport)
	if !ok {
		logger.Log(logger.LevelError, nil,
			errors.New("http.DefaultTransport is not *http.Transport"),
			"failed to configure TLS transport")

		return ctx
	}

	transport := base.Clone()

	config := &tls.Config{MinVersion: tls.VersionTLS12}
	if base.TLSClientConfig != nil {
		config = base.TLSClientConfig.Clone()
	}

	configure(config)
	transport.TLSClientConfig = config

	return oidc.ClientContext(ctx, &http.Client{Transport: transport})
}

// WithClientTimeout returns a context whose HTTP client, the one oidc.ClientContext stores,
// has the given timeout. It copies the client already in ctx (for example the one
// ConfigureTLSContext installed) or http.DefaultClient, keeps its Transport and leaves the
// original untouched. The timeout is on the client and not on the context because the
// context can outlive the request that created it. Call it after the client is configured.
func WithClientTimeout(ctx context.Context, timeout time.Duration) context.Context {
	client := http.DefaultClient
	if existing, ok := ctx.Value(oauth2.HTTPClient).(*http.Client); ok && existing != nil {
		client = existing
	}

	clientWithTimeout := *client
	clientWithTimeout.Timeout = timeout

	return oidc.ClientContext(ctx, &clientWithTimeout)
}

// RefreshAndCacheNewToken obtains a fresh OIDC token using the cached refresh token
// and re-populates the cache so subsequent requests can reuse it. The provided ctx
// cancels this caller's wait, but the shared IdP exchange is detached from caller
// cancellation and bounded by refreshTimeout so other callers can still receive
// the result. validatorIssuerURL overrides the issuer expected by provider
// discovery when the discovery URL and returned issuer differ.
func RefreshAndCacheNewToken(ctx context.Context, oidcAuthConfig *kubeconfig.OidcConfig,
	cache cache.Cache[interface{}],
	tokenType, token, issuerURL, validatorIssuerURL string,
	sessionTTL time.Duration,
) (*oauth2.Token, error) {
	if err := requireOIDCRefreshOwner(
		ctx,
		cache,
		token,
		oidcAuthConfig.ClientID,
		issuerURL,
	); err != nil {
		return nil, err
	}

	result, err := refreshAndCacheNewToken(
		ctx,
		oidcAuthConfig,
		cache,
		tokenType,
		token,
		issuerURL,
		validatorIssuerURL,
		sessionTTL,
	)
	if err != nil {
		return nil, err
	}

	return result.token, nil
}

//nolint:funlen // Validates ownership, coordinates shared refresh, and publishes provider state.
func refreshAndCacheNewToken(ctx context.Context, oidcAuthConfig *kubeconfig.OidcConfig,
	cache cache.Cache[interface{}],
	tokenType, token, issuerURL, validatorIssuerURL string,
	sessionTTL time.Duration,
) (*tokenRefreshResult, error) {
	if err := requireOIDCRefreshOwner(
		ctx,
		cache,
		token,
		oidcAuthConfig.ClientID,
		issuerURL,
	); err != nil {
		return nil, err
	}

	if err := retainValidatedRecoveryOwner(
		ctx,
		cache,
		token,
		oidcAuthConfig.ClientID,
		issuerURL,
		sessionTTL,
	); err != nil {
		return nil, err
	}

	ctx = ConfigureTLSContext(ctx, oidcAuthConfig.SkipTLSVerify, oidcAuthConfig.CACert)

	if validatorIssuerURL != "" {
		ctx = oidc.InsecureIssuerURLContext(ctx, validatorIssuerURL)
	}

	policy := oidcRefreshValidationPolicy(
		oidcAuthConfig,
		tokenType,
		issuerURL,
		validatorIssuerURL,
	)
	policy = effectiveRefreshValidationPolicy(ctx, policy)

	key := refreshFlightKey(
		cache,
		oidcAuthConfig.ClientID,
		oidcAuthConfig.ClientSecret,
		tokenType,
		token,
		issuerURL,
	)

	result, err := awaitSharedRefresh(ctx, key, policy, func(refreshCtx context.Context) (*tokenRefreshResult, error) {
		result, err := refreshTokenAfterCache(
			refreshCtx,
			oidcAuthConfig,
			cache,
			tokenType,
			token,
			issuerURL,
			sessionTTL,
			policy,
		)
		if err != nil {
			chainID, _, _ := pendingCookieRefreshChain(refreshCtx, cache, tokenType, token)
			abandonFailedPendingCookieDelivery(chainID, cacheScopeOf(cache))
		}

		return result, err
	})
	if err != nil {
		return nil, err
	}

	return result, nil
}

func retainValidatedRecoveryOwner(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	token, clientID, issuerURL string,
	sessionTTL time.Duration,
) error {
	recovery, err := tokenCache.Get(ctx, recoveryTokenKeyPrefix+token)
	if errors.Is(err, cache.ErrNotFound) {
		return nil
	}

	if err != nil {
		return fmt.Errorf("getting OIDC refresh recovery: %w", err)
	}

	if recovery == nil {
		return nil
	}

	if err := CacheOIDCRefreshOwner(
		ctx,
		tokenCache,
		token,
		clientID,
		issuerURL,
		sessionTTL,
	); err != nil {
		return fmt.Errorf("retaining OIDC refresh owner: %w", err)
	}

	return nil
}

func refreshFlightKey(
	tokenCache cache.Cache[interface{}],
	_, _, tokenType, token, _ string,
) string {
	key := fmt.Sprintf(
		"%T:%p\x00%s\x00%s",
		tokenCache,
		tokenCache,
		tokenType,
		token,
	)

	return fmt.Sprintf("%x", sha256.Sum256([]byte(key)))
}

func refreshTokenAfterCache(
	ctx context.Context,
	oidcAuthConfig *kubeconfig.OidcConfig,
	tokenCache cache.Cache[interface{}],
	tokenType, token, issuerURL string,
	sessionTTL time.Duration,
	policy refreshValidationPolicy,
) (*tokenRefreshResult, error) {
	cachedResult, _, err := recentRefreshResult(ctx, tokenCache, tokenType, token, policy)
	if err != nil {
		return nil, fmt.Errorf("getting recent refresh: %w", err)
	}

	if cachedResult != nil {
		return cachedResult, nil
	}

	recoveryResult, recoverySuccessor, err := recoveryRefreshResult(
		ctx,
		tokenCache,
		tokenType,
		token,
		policy,
	)
	if err != nil {
		return nil, fmt.Errorf("getting recovery refresh: %w", err)
	}

	if recoveryResult != nil && recoverySuccessor == "" {
		return recoveryResult, nil
	}

	chainID := refreshChainID(ctx, tokenCache, token)
	if recoveryResult != nil {
		chainID = recoveryResult.chainID
	}

	if err := requireOIDCRefreshOwner(
		ctx,
		tokenCache,
		token,
		oidcAuthConfig.ClientID,
		issuerURL,
	); err != nil {
		return nil, err
	}

	provider, err := oidc.NewProvider(ctx, issuerURL)
	if err != nil {
		return nil, fmt.Errorf("getting provider: %w", err)
	}

	refreshToken := recoverySuccessor
	if refreshToken == "" {
		refreshToken = token
	}

	return refreshProviderToken(
		ctx,
		oidcAuthConfig,
		tokenCache,
		tokenType,
		token,
		refreshToken,
		provider.Endpoint().TokenURL,
		sessionTTL,
		chainID,
		policy,
		issuerURL,
	)
}

//nolint:funlen // Coordinates successor reuse, ownership, and outcome publication.
func refreshProviderToken(
	ctx context.Context,
	oidcAuthConfig *kubeconfig.OidcConfig,
	tokenCache cache.Cache[interface{}],
	tokenType, token, refreshToken, tokenURL string,
	sessionTTL time.Duration,
	chainID string,
	policy refreshValidationPolicy,
	flightScopes ...string,
) (*tokenRefreshResult, error) {
	var result *tokenRefreshResult

	var err error

	if refreshToken != token {
		result, err = refreshSuccessorToken(
			ctx,
			oidcAuthConfig.ClientID,
			oidcAuthConfig.ClientSecret,
			tokenCache,
			tokenType,
			refreshToken,
			tokenURL,
			sessionTTL,
			chainID,
			policy,
			flightScopes...,
		)
	} else {
		result, err = refreshTokenFromIDP(
			ctx,
			oidcAuthConfig.ClientID,
			oidcAuthConfig.ClientSecret,
			tokenCache,
			tokenType,
			token,
			tokenURL,
			sessionTTL,
			chainID,
			policy,
			flightScopes...,
		)
	}

	if err != nil {
		return nil, fmt.Errorf("refreshing token: %w", err)
	}

	newAuthToken := oauthTokenValue(result.token, tokenType)
	if newAuthToken != "" {
		if err := CacheOIDCRefreshOwner(
			ctx, tokenCache, newAuthToken, oidcAuthConfig.ClientID, policy.endpoint, sessionTTL,
		); err != nil {
			return nil, fmt.Errorf("binding refreshed token: %w", err)
		}

		if newAuthToken != token {
			if err := updateOIDCRefreshOwnerAfterRefresh(
				ctx,
				tokenCache,
				token,
				oidcAuthConfig.ClientID,
				policy.endpoint,
				sessionTTL,
				result,
			); err != nil {
				return nil, fmt.Errorf("updating previous refresh owner: %w", err)
			}
		}
	}

	return result, nil
}

func updateOIDCRefreshOwnerAfterRefresh(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	token, clientID, issuerURL string,
	sessionTTL time.Duration,
	result *tokenRefreshResult,
) error {
	if result != nil && result.hasPendingCookieDelivery() {
		return CacheOIDCRefreshOwner(
			ctx,
			tokenCache,
			token,
			clientID,
			issuerURL,
			sessionTTL,
		)
	}

	return nil
}

func recoveryRefreshResult(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	tokenType, token string,
	expectedPolicies ...refreshValidationPolicy,
) (*tokenRefreshResult, string, error) {
	cached, err := tokenCache.Get(ctx, recoveryTokenKeyPrefix+token)
	if err != nil {
		return nil, "", nil
	}

	result, ok := cached.(*tokenRefreshResult)
	if !ok || result == nil {
		return nil, "", nil
	}

	if latest := latestRefreshResult(result.chainID, cacheScopeOf(tokenCache)); latest != nil &&
		latest.generation > result.generation {
		result = latest
	}

	if len(expectedPolicies) > 0 {
		if err := result.validatePolicy(expectedPolicies[0]); err != nil {
			return nil, "", err
		}
	}

	if refreshedTokenIsValid(result.token, tokenType) {
		return result, "", nil
	}

	return result, oauthTokenValue(result.token, tokenType), nil
}

func pendingCookieRefreshChain(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	tokenType, token string,
) (string, bool, *tokenRefreshResult) {
	lookupCtx := context.WithoutCancel(ctx)
	chainID := refreshChainID(lookupCtx, tokenCache, token)
	trusted := false

	recovery, _, _ := recoveryRefreshResult(lookupCtx, tokenCache, tokenType, token)
	if recovery != nil {
		chainID = recovery.chainID
		trusted = true
	}

	if _, err := tokenCache.Get(lookupCtx, oidcKeyPrefix+token); err == nil {
		trusted = true
	}

	if _, err := tokenCache.Get(lookupCtx, refreshedTokenKeyPrefix+token); err == nil {
		trusted = true
	}

	return chainID, trusted, recovery
}

type MeHandlerOptions struct {
	// UsernamePaths is a list of JMESPath expressions to resolve the username claim.
	UsernamePaths string
	// EmailPaths is a list of JMESPath expressions to resolve the email claim.
	EmailPaths string
	// GroupsPaths is a list of JMESPath expressions to resolve group memberships.
	GroupsPaths string
	// UserInfoURL is the URL to fetch additional user info for the /me endpoint.
	UserInfoURL string
	// BaseURL is the path Headlamp is served under, if any.
	BaseURL string
	// ProxyAuthEnabled indicates if the identity proxy bypass is enabled
	ProxyAuthEnabled        bool
	ProxyAuthUsernameHeader string
	ProxyAuthGroupHeader    string
	ProxyAuthEmailHeader    string
}

// HandleMe returns a handler that reads the per-cluster auth cookie and responds with user info.
func HandleMe(opts MeHandlerOptions) http.HandlerFunc {
	usernamePaths, emailPaths, groupsPaths, userInfoURL := cfg.ApplyMeDefaults(
		opts.UsernamePaths,
		opts.EmailPaths,
		opts.GroupsPaths,
		opts.UserInfoURL,
	)
	compiledUsernamePaths := compileJMESPaths(usernamePaths)
	compiledEmailPaths := compileJMESPaths(emailPaths)
	compiledGroupsPaths := compileJMESPaths(groupsPaths)

	return func(w http.ResponseWriter, r *http.Request) {
		clusterName := mux.Vars(r)["clusterName"]
		if clusterName == "" {
			writeMeJSON(w, http.StatusBadRequest, map[string]interface{}{errFieldMessage: "cluster not specified"})
			return
		}

		if tryProxyAuth(w, r, opts, userInfoURL) {
			return
		}

		requestCluster, token := ParseClusterAndTokenWithBaseURL(r, opts.BaseURL)

		if requestCluster == "" {
			requestCluster = clusterName
		}

		if requestCluster != clusterName {
			writeMeJSON(w, http.StatusBadRequest, map[string]interface{}{errFieldMessage: "cluster mismatch"})
			return
		}

		if token == "" {
			writeMeJSON(w, http.StatusUnauthorized, map[string]interface{}{errFieldMessage: "unauthorized"})
			return
		}

		claims, status, errMsg := parseClaimsFromToken(token)
		if status != 0 {
			writeMeJSON(w, status, map[string]interface{}{errFieldMessage: errMsg})
			return
		}

		if expiry, err := GetExpiryUnixTimeUTC(claims); err != nil || time.Now().After(expiry) {
			writeMeJSON(w, http.StatusUnauthorized, map[string]interface{}{errFieldMessage: "token expired"})
			return
		}

		username := stringValueFromJMESPaths(claims, compiledUsernamePaths)
		email := stringValueFromJMESPaths(claims, compiledEmailPaths)
		groups := stringSliceFromJMESPaths(claims, compiledGroupsPaths)

		writeMeResponse(w, username, email, groups, userInfoURL)
	}
}

// parseClaimsFromToken extracts the JWT claims from a token.
func parseClaimsFromToken(token string) (map[string]interface{}, int, string) {
	parts := strings.SplitN(token, ".", 3)
	if len(parts) != 3 || parts[1] == "" {
		return nil, http.StatusUnauthorized, "invalid token"
	}

	claims, err := DecodeBase64JSON(parts[1])
	if err != nil {
		return nil, http.StatusUnauthorized, "invalid token claims"
	}

	return claims, 0, ""
}

// tryProxyAuth checks if proxy auth is enabled and a proxy user header exists.
// If valid, it writes the response and returns true, allowing the caller to return early.
// Otherwise, it returns false.
func tryProxyAuth(w http.ResponseWriter, r *http.Request, opts MeHandlerOptions, userInfoURL string) bool {
	if !opts.ProxyAuthEnabled {
		return false
	}

	username := r.Header.Get(opts.ProxyAuthUsernameHeader)
	if username == "" {
		return false
	}

	email := r.Header.Get(opts.ProxyAuthEmailHeader)
	groupsRaw := r.Header.Get(opts.ProxyAuthGroupHeader)

	var groups []string

	if groupsRaw != "" {
		for _, group := range strings.Split(groupsRaw, ",") {
			group = strings.TrimSpace(group)
			if group != "" {
				groups = append(groups, group)
			}
		}
	}

	writeMeResponse(w, username, email, groups, userInfoURL)

	return true
}

// writeMeResponse writes the successful response for HandleMe with the standard cache-busting headers.
func writeMeResponse(w http.ResponseWriter, username, email string, groups []string, userInfoURL string) {
	writeMeJSON(w, http.StatusOK, map[string]interface{}{
		"username":    username,
		"email":       email,
		"groups":      groups,
		"userInfoURL": userInfoURL,
	})
}

// writeMeJSON sets the standard cache-control headers used by /me responses and writes the JSON payload.
func writeMeJSON(w http.ResponseWriter, status int, payload map[string]interface{}) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store, no-cache, must-revalidate, private")
	w.Header().Set("Pragma", "no-cache")
	w.Header().Set("Expires", "0")
	w.Header().Set("Vary", "Cookie")
	w.Header().Del("ETag")

	w.WriteHeader(status)

	if err := json.NewEncoder(w).Encode(payload); err != nil {
		logger.Log(logger.LevelError, nil, err, "failed to encode me response")
	}
}

// stringValueFromJMESPaths iterates pre-compiled JMESPath expressions and returns the first string result.
func stringValueFromJMESPaths(payload map[string]interface{}, paths []*jmespath.JMESPath) string {
	for _, expr := range paths {
		res, err := expr.Search(payload)
		if err != nil || res == nil {
			continue
		}

		switch v := res.(type) {
		case string:
			if v != "" {
				return v
			}
		case fmt.Stringer:
			vs := v.String()
			if vs != "" {
				return vs
			}
		case float64:
			return fmt.Sprintf("%v", v)
		case int64:
			return fmt.Sprintf("%v", v)
		case map[string]interface{}:
			if encoded, ok := marshalToString(v); ok && encoded != "" {
				return encoded
			}
		}
	}

	return ""
}

// stringSliceFromJMESPaths iterates pre-compiled JMESPath expressions and returns the first []string result.
func stringSliceFromJMESPaths(payload map[string]interface{}, paths []*jmespath.JMESPath) []string {
	for _, expr := range paths {
		res, err := expr.Search(payload)
		if err != nil || res == nil {
			continue
		}

		switch v := res.(type) {
		case []interface{}:
			out := make([]string, 0, len(v))

			for _, it := range v {
				switch s := it.(type) {
				case string:
					out = append(out, s)
				case float64:
					out = append(out, fmt.Sprintf("%v", s))
				case int64:
					out = append(out, fmt.Sprintf("%v", s))
				default:
					if encoded, ok := marshalToString(it); ok && encoded != "" {
						out = append(out, encoded)
					}
				}
			}

			return out
		case []string:
			return v
		case string:
			// The API server accepts a groups claim that is a single string,
			// so treat it as one group rather than dropping it.
			if v != "" {
				return []string{v}
			}
		}
	}

	return []string{}
}

// compileJMESPaths parses and compiles a list of JMESPath expressions once.
func compileJMESPaths(pathCSV string) []*jmespath.JMESPath {
	if strings.TrimSpace(pathCSV) == "" {
		return []*jmespath.JMESPath{}
	}

	rawPaths := strings.Split(pathCSV, ",")
	compiled := make([]*jmespath.JMESPath, 0, len(rawPaths))

	for _, raw := range rawPaths {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}

		expr, err := jmespath.Compile(raw)
		if err != nil {
			logger.Log(logger.LevelWarn, map[string]string{"jmespath": raw}, err,
				"failed to compile JMESPath expression, skipping")

			continue
		}

		compiled = append(compiled, expr)
	}

	return compiled
}

// marshalToString encodes the provided value as JSON and logs failures.
func marshalToString(val interface{}) (string, bool) {
	b, err := json.Marshal(val)
	if err != nil {
		logger.Log(logger.LevelWarn, nil, err, "failed to marshal value to JSON string")
		return "", false
	}

	return string(b), true
}

// RefreshAndSetTokenParams groups the inputs required to refresh a token and
// update the Headlamp auth cookie.
type RefreshAndSetTokenParams struct {
	Ctx                       context.Context
	OIDCAuthConfig            *kubeconfig.OidcConfig
	Cache                     cache.Cache[interface{}]
	Token                     string
	Cluster                   string
	Span                      trace.Span
	Writer                    http.ResponseWriter
	Request                   *http.Request
	TelemetryHandler          *telemetry.RequestHandler
	OIDCUseAccessToken        bool
	OIDCIdpIssuerURL          string
	OIDCValidatorIdpIssuerURL string
	BaseURL                   string
	SessionTTL                int
}

func setRefreshedIDTokenCookie(
	params RefreshAndSetTokenParams,
	newToken *oauth2.Token,
	authToken string,
	version uint64,
	registryVersion uint64,
) bool {
	refreshedIDToken, _ := newToken.Extra("id_token").(string)
	if refreshedIDToken == "" && !params.OIDCUseAccessToken {
		refreshedIDToken = authToken
	}

	if refreshedIDToken == "" {
		return false
	}

	if err := setVersionedIDTokenCookie(
		params.Writer,
		params.Request,
		params.Cluster,
		refreshedIDToken,
		params.BaseURL,
		params.SessionTTL,
		version,
	); err != nil {
		logger.Log(logger.LevelWarn, map[string]string{clusterLogField: params.Cluster},
			err, "failed to retain refreshed ID token for provider logout")

		return false
	}

	clearSupersededLoginFamily(
		params.Writer,
		params.Request,
		"headlamp-id-token-"+SanitizeClusterName(params.Cluster),
		"headlamp-login-id-token-"+EncodeClusterForURL(params.Cluster),
		GetOIDCLogoutCookiePath(params.BaseURL, params.Cluster),
	)
	setLoginFamilyMarker(
		params.Writer,
		params.Request,
		"headlamp-login-id-token-"+EncodeClusterForURL(params.Cluster),
		params.BaseURL,
		version,
		len(splitToken(refreshedIDToken)),
		params.SessionTTL,
		"v",
		registryVersion,
	)

	return true
}

func refreshedTokenString(newToken *oauth2.Token, useAccessToken bool) (string, error) {
	if useAccessToken {
		if newToken.AccessToken != "" {
			return newToken.AccessToken, nil
		}
	} else if idToken, ok := newToken.Extra("id_token").(string); ok && idToken != "" {
		return idToken, nil
	}

	return "", errors.New("refreshed token missing expected field")
}

func idCookieHistoryKey(params RefreshAndSetTokenParams, delivery *cookieDelivery) string {
	key := fmt.Sprintf(
		"%T:%p\x00%s\x00%s\x00%d",
		params.Cache,
		params.Cache,
		delivery.result.chainID,
		delivery.destination,
		delivery.cookieEpoch,
	)

	return idCookieMetaPrefix + fmt.Sprintf("%x", sha256.Sum256([]byte(key)))
}

func clearIDCookieHistory( //nolint:funlen // Tracks bounded cleanup progress across generations.
	w http.ResponseWriter,
	params RefreshAndSetTokenParams,
	delivery *cookieDelivery,
) []idCookieHistoryEntry {
	if params.Cache == nil {
		return nil
	}

	cached, err := params.Cache.Get(context.Background(), idCookieHistoryKey(params, delivery))
	if err != nil {
		return nil
	}

	history, ok := cached.(*idCookieHistory)
	if !ok || history == nil {
		return nil
	}

	secure := IsSecureContext(params.Request)
	path := GetOIDCLogoutCookiePath(params.BaseURL, params.Cluster)
	cluster := SanitizeClusterName(params.Cluster)

	remaining := append([]idCookieHistoryEntry(nil), history.entries...)
	previouslyCleared := make([]bool, len(remaining))

	for index := range remaining {
		previouslyCleared[index] = remaining[index].cleared
	}

	for _, clearedPass := range []bool{false, true} {
		for index := range remaining {
			entry := &remaining[index]
			if entry.version >= delivery.cookieVersion ||
				previouslyCleared[index] != clearedPass {
				continue
			}

			if entry.chunkCount <= 0 {
				continue
			}

			if previouslyCleared[index] {
				entry.clearedChunks = 0
			}

			prefix := fmt.Sprintf(
				"headlamp-id-token-%s.v%020d",
				cluster,
				entry.version,
			)

			for chunk := entry.clearedChunks; chunk < entry.chunkCount &&
				chunk < maxIDTokenChunks; chunk++ {
				if !clearCookiePrefixChunk(w, secure, path, prefix, chunk) {
					break
				}

				entry.clearedChunks++
			}

			entry.cleared = entry.clearedChunks >= entry.chunkCount
		}
	}

	return remaining
}

func capIDCookieHistory(entries []idCookieHistoryEntry) []idCookieHistoryEntry {
	if len(entries) <= maxIDCookieHistory {
		return entries
	}

	pending := make([]idCookieHistoryEntry, 0, len(entries))

	retries := make([]idCookieHistoryEntry, 0, len(entries))
	for _, entry := range entries {
		if entry.cleared {
			retries = append(retries, entry)
		} else {
			pending = append(pending, entry)
		}
	}

	remaining := maxIDCookieHistory - len(pending)
	if remaining <= 0 {
		return pending
	}

	if len(retries) > remaining {
		retries = retries[len(retries)-remaining:]
	}

	return append(pending, retries...)
}

func retainIDCookieHistory(
	params RefreshAndSetTokenParams,
	delivery *cookieDelivery,
	remaining []idCookieHistoryEntry,
	chunkCount int,
) {
	if params.Cache == nil {
		return
	}

	key := idCookieHistoryKey(params, delivery)
	history := &idCookieHistory{entries: append([]idCookieHistoryEntry(nil), remaining...)}
	duplicate := false

	for index := range history.entries {
		if history.entries[index].version != delivery.cookieVersion {
			continue
		}

		history.entries[index].chunkCount = max(
			history.entries[index].chunkCount,
			chunkCount,
		)
		duplicate = true

		break
	}

	if !duplicate {
		history.entries = append(history.entries, idCookieHistoryEntry{
			version:    delivery.cookieVersion,
			chunkCount: chunkCount,
		})
	}

	history.entries = capIDCookieHistory(history.entries)

	ttl := time.Duration(params.SessionTTL) * time.Second
	if ttl <= 0 {
		ttl = defaultIDTokenTTL
	}

	if err := params.Cache.SetWithTTL(context.Background(), key, history, ttl); err != nil &&
		!errors.Is(err, cache.ErrNotFound) {
		logger.Log(logger.LevelWarn, nil, err, "failed to retain refreshed ID-token cookie history")
	}
}

//nolint:funlen // Coordinates generation validation, cookie migration, and staging.
func stageRefreshCookies(
	params RefreshAndSetTokenParams,
	newToken *oauth2.Token,
	newTokenString string,
	delivery *cookieDelivery,
) func() error {
	return func() error {
		commitHeader := responseCommitHeader(params.Writer)
		if delivery.commitHeader != nil {
			commitHeader = delivery.commitHeader
		}

		if managesAuthCookieFamily(commitHeader["Set-Cookie"], params.Cluster) {
			return nil
		}

		removeMultiplexerCookieFamily(commitHeader, params.Cluster)

		stagedWriter := &cookieHeaderWriter{header: make(http.Header)}
		stagedParams := params
		stagedParams.Writer = stagedWriter

		stagedParams.Request = delivery.cookieRequest
		if stagedParams.Request == nil {
			stagedParams.Request = params.Request
		}

		// Refreshes use a generation-specific cookie so a delayed response cannot
		// replace an explicitly written legacy token.
		if err := setVersionedTokenCookie(
			stagedWriter,
			stagedParams.Request,
			params.Cluster,
			newTokenString,
			params.BaseURL,
			params.SessionTTL,
			delivery.cookieVersion,
		); err != nil {
			logger.Log(logger.LevelError, map[string]string{clusterLogField: params.Cluster},
				err, "failed to retain refreshed authentication token")
			params.TelemetryHandler.RecordError(params.Span, err, "Refreshed token cookie storage failed")

			return err
		}

		refreshExpires := time.Now().Add(time.Duration(params.SessionTTL) * time.Second)
		setRequestSessionExpiry(stagedParams.Request, refreshExpires)
		setMultiplexerTokenCookieChunks(
			stagedWriter,
			stagedParams.Request,
			params.Cluster,
			splitToken(newTokenString),
			params.BaseURL,
			params.SessionTTL,
			delivery.cookieVersion,
			refreshExpires,
			delivery.registryVersion,
			hasVersionedAuthTokenCookie(stagedParams.Request, params.Cluster),
		)
		clearOlderVersionedTokenCookies(
			stagedWriter,
			stagedParams.Request,
			params.Cluster,
			params.BaseURL,
			delivery.cookieVersion,
		)
		setLoginFamilyMarker(
			stagedWriter,
			stagedParams.Request,
			"headlamp-login-auth-"+EncodeClusterForURL(params.Cluster),
			params.BaseURL,
			delivery.cookieVersion,
			len(splitToken(newTokenString)),
			params.SessionTTL,
			"v",
			delivery.registryVersion,
		)

		remainingIDHistory := clearIDCookieHistory(stagedWriter, params, delivery)
		storedIDToken := setRefreshedIDTokenCookie(
			stagedParams,
			newToken,
			newTokenString,
			delivery.cookieVersion,
			delivery.registryVersion,
		)
		clearOlderVersionedIDTokenCookies(
			stagedWriter,
			stagedParams.Request,
			params.Cluster,
			params.BaseURL,
			delivery.cookieVersion,
		)

		refreshedIDToken, _ := newToken.Extra("id_token").(string)
		if refreshedIDToken == "" && !params.OIDCUseAccessToken {
			refreshedIDToken = newTokenString
		}

		if storedIDToken && refreshedIDToken != "" {
			retainIDCookieHistory(
				params,
				delivery,
				remainingIDHistory,
				len(splitToken(refreshedIDToken)),
			)
		}

		currentCookies := commitHeader["Set-Cookie"]

		for _, staged := range stagedWriter.Header()["Set-Cookie"] {
			if !hasSetCookieName(currentCookies, staged) {
				params.Writer.Header().Add("Set-Cookie", staged)
				currentCookies = append(currentCookies, staged)
				delivery.setCookies = append(delivery.setCookies, staged)
			}
		}

		return nil
	}
}

func managesAuthCookieFamily(values []string, cluster string) bool {
	prefix := "headlamp-auth-" + SanitizeClusterName(cluster)

	for _, value := range values {
		name := setCookieName(value)
		if name == prefix ||
			strings.HasPrefix(name, prefix+".") ||
			name == refreshResetCookieName(SanitizeClusterName(cluster)) {
			return true
		}
	}

	return false
}

func responseCommitHeader(writer http.ResponseWriter) http.Header {
	if refreshWriter, ok := writer.(*refreshResponseWriter); ok && refreshWriter.pendingHeader != nil {
		return refreshWriter.pendingHeader
	}

	return writer.Header()
}

func deliverRefreshCookiesNow(params RefreshAndSetTokenParams, delivery *cookieDelivery) bool {
	writer := &refreshResponseWriter{
		ResponseWriter: params.Writer,
		delivery:       delivery,
		ctx:            params.Ctx,
	}
	if !writer.prepareCookies() {
		delivery.finish(false)

		return false
	}

	delivery.applyResponseHeaders(params.Ctx, params.Writer.Header())
	delivery.finish(true)

	return true
}

func canDeliverRefreshCookie(params RefreshAndSetTokenParams) bool {
	if params.Request.Header.Get("Authorization") == "" {
		return true
	}

	tokenCookie, err := GetTokenFromCookie(params.Request, params.Cluster)

	return err == nil && tokenCookie == params.Token
}

func restorePendingCookieRecovery(
	params RefreshAndSetTokenParams,
	result *tokenRefreshResult,
	recoveryKey, destination string,
) {
	gate := result.cookieRecoveryGate()
	gate.Lock()
	defer gate.Unlock()

	result.markPendingCookieDeliveryLocked(destination, params.Token)

	if !result.hasPendingCookieDeliveryLocked() {
		return
	}

	ttl := result.remainingRecoveryTTL()
	if ttl <= 0 {
		return
	}

	ctx := context.WithoutCancel(params.Ctx)
	if err := params.Cache.SetWithTTL(ctx, recoveryKey, result, ttl); err == nil {
		result.recoveryRetirementKeys().Delete(recoveryKey)
		result.sharedRecoveryAliasKeys().Store(recoveryKey, struct{}{})
	}
}

// RefreshAndSetToken refreshes an expiring token, updates the auth cookie,
// and records telemetry based on the provided parameters.
func RefreshAndSetToken(params RefreshAndSetTokenParams) {
	delivery := refreshAndSetToken(params, false)
	if delivery != nil && delivery.state == nil {
		delivery.finish(true)
	}
}

func registerPendingRefreshDelivery(
	params RefreshAndSetTokenParams,
	tokenType, cookieDestination string,
) (string, bool) {
	chainID, trusted, recovery := pendingCookieRefreshChain(
		params.Ctx,
		params.Cache,
		tokenType,
		params.Token,
	)
	if !trusted {
		return chainID, false
	}

	var ownerGeneration uint64
	if recovery != nil {
		ownerGeneration = recovery.generation
	}

	registered := recordPendingCookieDelivery(
		chainID,
		cookieDestination,
		params.Token,
		cacheScopeOf(params.Cache),
		oldTokenTTL,
		ownerGeneration,
	)
	if registered {
		restoreLatestPendingCookieRecovery(params, chainID, cookieDestination)
	}

	return chainID, registered
}

func restoreLatestPendingCookieRecovery(
	params RefreshAndSetTokenParams,
	chainID, cookieDestination string,
) {
	result := latestRefreshResult(chainID, cacheScopeOf(params.Cache))
	if result == nil || result.sourceToken != params.Token {
		return
	}

	restorePendingCookieRecovery(
		params,
		result,
		recoveryTokenKeyPrefix+params.Token,
		cookieDestination,
	)
}

//nolint:funlen // Coordinates refresh, validation, notification, and deferred delivery.
func refreshAndSetToken(params RefreshAndSetTokenParams, deferDelivery bool) *cookieDelivery {
	// The token type to use
	tokenType := "id_token"
	if params.OIDCUseAccessToken {
		tokenType = "access_token"
	}

	idpIssuerURL := params.OIDCAuthConfig.IdpIssuerURL
	if idpIssuerURL == "" {
		idpIssuerURL = params.OIDCIdpIssuerURL
	}

	cookieDestination := refreshCookieDestination(params)

	claimCookie := canDeliverRefreshCookie(params)

	requestCookieEpoch := uint64(0)
	if claimCookie {
		requestCookieEpoch = requestRefreshCookieEpoch(params.Request, params.Cluster)
	}

	pendingChainID := ""
	pendingRegistered := false

	if claimCookie {
		pendingChainID, pendingRegistered = registerPendingRefreshDelivery(
			params,
			tokenType,
			cookieDestination,
		)

		params.Ctx = context.WithValue(params.Ctx, refreshCookieIntentKey{}, cookieDestination)
	}

	refreshResult, err := refreshAndCacheNewToken(
		params.Ctx,
		params.OIDCAuthConfig,
		params.Cache,
		tokenType,
		params.Token,
		idpIssuerURL,
		params.OIDCValidatorIdpIssuerURL,
		time.Duration(params.SessionTTL)*time.Second,
	)
	if err != nil {
		if pendingRegistered && !sharedRefreshStillActive(err) {
			abandonTerminalRefreshDelivery(
				params,
				pendingChainID,
				cookieDestination,
			)
		}

		logger.Log(logger.LevelError, map[string]string{clusterLogField: params.Cluster},
			err, "failed to refresh token")
		params.TelemetryHandler.RecordError(params.Span, err, "Token refresh failed")
		params.TelemetryHandler.RecordErrorCount(params.Ctx, attribute.String("error", "token_refresh_failure"))

		return nil
	}

	if refreshResult == nil || refreshResult.token == nil {
		return nil
	}

	newToken := refreshResult.token

	newTokenString, err := refreshedTokenString(newToken, params.OIDCUseAccessToken)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{clusterLogField: params.Cluster},
			err, "failed to extract token string")
		params.TelemetryHandler.RecordError(params.Span, err, "Token extraction failed")

		return nil
	}

	// Every caller uses the refreshed credential even if another response owns
	// cookie delivery.
	params.Request.Header.Set("Authorization", "Bearer "+newTokenString)
	setRequestSessionExpiry(
		params.Request,
		time.Now().Add(time.Duration(params.SessionTTL)*time.Second),
	)

	var delivery *cookieDelivery

	expectedPolicy := oidcRefreshValidationPolicy(
		params.OIDCAuthConfig,
		tokenType,
		idpIssuerURL,
		params.OIDCValidatorIdpIssuerURL,
	)
	policyContext := ConfigureTLSContext(
		params.Ctx,
		params.OIDCAuthConfig.SkipTLSVerify,
		params.OIDCAuthConfig.CACert,
	)
	expectedPolicy = effectiveRefreshValidationPolicy(policyContext, expectedPolicy)

	if !claimCookie {
		params.Writer.Header().Set("Authorization", "Bearer "+newTokenString)
		params.Writer.Header().Set("Cache-Control", "private, no-store")

		delivery = &cookieDelivery{
			responseHeaders: http.Header{
				"Authorization": {"Bearer " + newTokenString},
				"Cache-Control": {"private, no-store"},
			},
			result:         refreshResult,
			expectedPolicy: &expectedPolicy,
			useAccessToken: params.OIDCUseAccessToken,
			refreshState: retainActiveRefreshState(
				refreshResult.chainID,
				refreshResult.cacheScope,
			),
		}
	}

	claimedDelivery, claimed := refreshResult.claimCookieWrite(
		params.Ctx,
		cookieDestination,
		claimCookie,
	)
	if claimed {
		delivery = claimedDelivery
		delivery.ownerToken = params.Token
		delivery.expectedPolicy = &expectedPolicy
		delivery.useAccessToken = params.OIDCUseAccessToken
		delivery.cookieEpoch = requestCookieEpoch
		delivery.cookieRequest = params.Request.Clone(params.Ctx)
		delivery.cookieRequest.Header = params.Request.Header.Clone()
		delivery.cookieVersion = refreshedCookieVersion(
			requestCookieEpoch,
			delivery.result.generation,
		)
		delivery.registryVersion = delivery.cookieVersion
	}

	if delivery != nil && newTokenString != params.Token {
		delivery.authDestination = cookieDestination

		delivery.needsAuthChange = true
	}

	recoveryKey := recoveryTokenKeyPrefix + params.Token
	if delivery != nil && delivery.state != nil {
		delivery.recovery = params.Cache
		delivery.recoveryKey = recoveryKey
	}

	if !claimCookie || !pendingRegistered {
		refreshResult.retireRecoveryIfIdle(params.Cache, recoveryKey)
	} else {
		restorePendingCookieRecovery(
			params,
			refreshResult,
			recoveryKey,
			cookieDestination,
		)
	}

	if claimed {
		delivery.stage = stageRefreshCookies(params, newToken, newTokenString, delivery)

		delivery.stageLatest = stageLatestRefreshCookies(
			params,
			delivery,
			expectedPolicy,
		)
		if !deferDelivery && !deliverRefreshCookiesNow(params, delivery) {
			return nil
		}
	}

	params.TelemetryHandler.RecordEvent(params.Span, "Token refreshed successfully")

	return delivery
}

// RefreshTokenIfNeeded checks whether params.Token is close to expiring and, if
// so, refreshes it via RefreshAndSetToken. It reports whether a refresh was
// attempted, so callers can tell "token still valid, nothing to do" apart from
// "token was expiring, refresh was attempted" without checking expiry themselves.
//
// This keeps the expiry decision next to the refresh machinery it gates,
// instead of split out into the caller (e.g. the middleware): the caller no
// longer needs its own IsTokenAboutToExpire check before deciding whether to
// invoke a refresh.
func RefreshTokenIfNeeded(params RefreshAndSetTokenParams) bool {
	refreshed, delivery := refreshTokenIfNeeded(params, false)
	if delivery != nil && delivery.state == nil {
		delivery.finish(true)
	}

	return refreshed
}

func refreshTokenIfNeeded(params RefreshAndSetTokenParams, deferDelivery bool) (bool, *cookieDelivery) {
	if !IsTokenAboutToExpire(params.Token) {
		return false, nil
	}

	delivery := refreshAndSetToken(params, deferDelivery)

	return true, delivery
}
