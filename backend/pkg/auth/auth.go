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
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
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
	oldTokenTTL          = time.Second * 10 // seconds
	oidcKeyPrefix        = "oidc-token-"
	oidcBindingKeyPrefix = "oidc-token-binding-" // #nosec G101 -- cache key prefix, not a credential
	oidcIDTokenKeyPrefix = "oidc-id-token-"      // #nosec G101 -- cache key prefix, not a credential
	oidcOwnerKeyPrefix   = "oidc-token-owner-"   // #nosec G101 -- cache key prefix, not a credential
	defaultIDTokenTTL    = 24 * time.Hour
	clusterLogField      = "cluster"
)

type oidcRefreshResult struct {
	token        *oauth2.Token
	notification atomic.Bool
}

var (
	oidcRefreshGroup          singleflight.Group
	beforeOwnerUpdateTestHook func()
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
	oidcCacheMu.Lock()
	defer oidcCacheMu.Unlock()

	return cacheOIDCRefreshOwnerLocked(ctx, tokenCache, authToken, clientID, issuerURL, sessionTTL...)
}

func cacheOIDCRefreshOwnerLocked(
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
	oidcCacheMu.RLock()
	defer oidcCacheMu.RUnlock()

	return requireOIDCRefreshOwnerLocked(ctx, tokenCache, authToken, clientID, issuerURL)
}

func requireOIDCRefreshOwnerLocked(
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
		return errors.New("OIDC refresh token owner mismatch: not owned by this issuer and client")
	}

	return nil
}

func expireOIDCRefreshOwnerLocked(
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

// RefreshTokenBinding binds a cached OIDC refresh token to the trusted provider
// and client identity established when the token was originally issued.
type RefreshTokenBinding struct {
	IssuerURL          string
	ValidatorIssuerURL string
	ClientID           string
	SkipTLSVerify      bool
	CACertHash         string
}

// NewRefreshTokenBinding builds a RefreshTokenBinding from the effective issuer
// URLs and OIDC client/TLS configuration.
func NewRefreshTokenBinding(
	issuerURL, validatorIssuerURL string,
	oidcAuthConfig *kubeconfig.OidcConfig,
) RefreshTokenBinding {
	binding := RefreshTokenBinding{
		IssuerURL:          issuerURL,
		ValidatorIssuerURL: validatorIssuerURL,
	}

	if oidcAuthConfig == nil {
		return binding
	}

	binding.ClientID = oidcAuthConfig.ClientID
	binding.SkipTLSVerify = oidcAuthConfig.SkipTLSVerify != nil && *oidcAuthConfig.SkipTLSVerify

	if oidcAuthConfig.CACert != nil && *oidcAuthConfig.CACert != "" {
		sum := sha256.Sum256([]byte(*oidcAuthConfig.CACert))
		binding.CACertHash = hex.EncodeToString(sum[:])
	}

	return binding
}

// Matches reports whether b matches expected across issuer, validator issuer,
// client ID, and TLS verification settings.
func (b RefreshTokenBinding) Matches(expected RefreshTokenBinding) bool {
	return b.IssuerURL == expected.IssuerURL &&
		b.ValidatorIssuerURL == expected.ValidatorIssuerURL &&
		b.ClientID == expected.ClientID &&
		b.SkipTLSVerify == expected.SkipTLSVerify &&
		b.CACertHash == expected.CACertHash
}

var oidcCacheMu sync.RWMutex

// CacheRefreshTokenWithBindingAndOwner atomically stores the OIDC binding,
// refresh token, and refresh owner under oidcCacheMu.
func CacheRefreshTokenWithBindingAndOwner(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	authToken, refreshToken string,
	binding RefreshTokenBinding,
	clientID, issuerURL string,
	sessionTTL ...time.Duration,
) error {
	if authToken == "" {
		return nil
	}

	oidcCacheMu.Lock()
	defer oidcCacheMu.Unlock()

	if err := cacheRefreshTokenWithBindingTTLLocked(
		ctx, tokenCache, authToken, refreshToken, binding, 0,
	); err != nil {
		return err
	}

	return cacheOIDCRefreshOwnerLocked(ctx, tokenCache, authToken, clientID, issuerURL, sessionTTL...)
}

// CacheRefreshTokenWithBinding stores the trusted OIDC binding and refresh token
// in the cache. The binding is written first, and if writing the refresh token
// fails, the previous binding is restored (or the new binding is removed if none
// existed) so an existing refresh token is never left paired with a different binding.
func CacheRefreshTokenWithBinding(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	authToken, refreshToken string,
	binding RefreshTokenBinding,
) error {
	return cacheRefreshTokenWithBindingTTL(ctx, tokenCache, authToken, refreshToken, binding, 0)
}

func cacheRefreshTokenWithBindingTTL(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	authToken, refreshToken string,
	binding RefreshTokenBinding,
	ttl time.Duration,
) error {
	if authToken == "" {
		return nil
	}

	oidcCacheMu.Lock()
	defer oidcCacheMu.Unlock()

	return cacheRefreshTokenWithBindingTTLLocked(ctx, tokenCache, authToken, refreshToken, binding, ttl)
}

func cacheRefreshTokenWithBindingTTLLocked(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	authToken, refreshToken string,
	binding RefreshTokenBinding,
	ttl time.Duration,
) error {
	if authToken == "" {
		return nil
	}

	prevBinding, prevErr := tokenCache.Get(ctx, oidcBindingKeyPrefix+authToken)
	if prevErr != nil && !errors.Is(prevErr, cache.ErrNotFound) {
		logger.Log(logger.LevelError, nil, prevErr, "failed to inspect existing refresh token binding")
		return prevErr
	}

	hadPrevBinding := prevErr == nil

	if err := setCacheEntry(ctx, tokenCache, oidcBindingKeyPrefix+authToken, binding, ttl); err != nil {
		logger.Log(logger.LevelError, nil, err, "failed to cache refresh token binding")
		return err
	}

	if err := setCacheEntry(ctx, tokenCache, oidcKeyPrefix+authToken, refreshToken, ttl); err != nil {
		logger.Log(logger.LevelError, nil, err, "failed to cache refresh token")

		if hadPrevBinding {
			if restoreErr := setCacheEntry(
				ctx, tokenCache, oidcBindingKeyPrefix+authToken, prevBinding, ttl,
			); restoreErr != nil {
				logger.Log(logger.LevelError, nil, restoreErr, "failed to restore previous refresh token binding")
			}
		} else if delErr := tokenCache.Delete(ctx, oidcBindingKeyPrefix+authToken); delErr != nil {
			logger.Log(logger.LevelError, nil, delErr, "failed to roll back refresh token binding")
		}

		return err
	}

	return nil
}

func setCacheEntry(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	key string,
	value interface{},
	ttl time.Duration,
) error {
	if ttl > 0 {
		return tokenCache.SetWithTTL(ctx, key, value, ttl)
	}

	return tokenCache.Set(ctx, key, value)
}

func getRefreshTokenBindingLocked(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	token string,
) (RefreshTokenBinding, error) {
	raw, err := tokenCache.Get(ctx, oidcBindingKeyPrefix+token)
	if err != nil {
		return RefreshTokenBinding{}, fmt.Errorf("getting refresh token binding: %w", err)
	}

	binding, ok := raw.(RefreshTokenBinding)
	if !ok {
		return RefreshTokenBinding{}, errors.New("invalid refresh token binding")
	}

	if binding.IssuerURL == "" || binding.ClientID == "" {
		return RefreshTokenBinding{}, errors.New("incomplete refresh token binding")
	}

	return binding, nil
}

func getRefreshTokenAndBinding(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	token string,
) (RefreshTokenBinding, string, error) {
	oidcCacheMu.RLock()
	defer oidcCacheMu.RUnlock()

	return getRefreshTokenAndBindingLocked(ctx, tokenCache, token)
}

func getRefreshTokenAndBindingLocked(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	token string,
) (RefreshTokenBinding, string, error) {
	binding, err := getRefreshTokenBindingLocked(ctx, tokenCache, token)
	if err != nil {
		return RefreshTokenBinding{}, "", err
	}

	refreshToken, err := tokenCache.Get(ctx, oidcKeyPrefix+token)
	if err != nil {
		return RefreshTokenBinding{}, "", fmt.Errorf("getting refresh token: %w", err)
	}

	rToken, ok := refreshToken.(string)
	if !ok {
		return RefreshTokenBinding{}, "", fmt.Errorf("failed to get refresh token")
	}

	return binding, rToken, nil
}

// CacheRefreshedToken updates the refresh token in the cache.
func CacheRefreshedToken(token *oauth2.Token, tokenType string, oldToken string,
	oldRefreshToken string, cache cache.Cache[interface{}],
) error {
	newToken := oauthTokenValue(token, tokenType)
	if newToken == "" {
		return nil
	}

	ctx := context.Background()

	if err := cache.Set(ctx, oidcKeyPrefix+newToken, token.RefreshToken); err != nil {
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

func persistRefreshedTokenState(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	newToken *oauth2.Token,
	tokenType, oldToken, oldRefreshToken string,
	binding RefreshTokenBinding,
	sessionTTL time.Duration,
) (*oauth2.Token, error) {
	oidcCacheMu.Lock()
	defer oidcCacheMu.Unlock()

	liveBinding, liveRefreshToken, err := getRefreshTokenAndBindingLocked(ctx, tokenCache, oldToken)
	if err != nil || !liveBinding.Matches(binding) || liveRefreshToken != oldRefreshToken {
		return nil, errors.New("refresh token state changed during refresh")
	}

	retainedToken, effectiveNewToken, newAuthToken, err := retainAndValidateRefreshedTokenLocked(
		ctx, tokenCache, newToken, tokenType, oldToken, binding, sessionTTL,
	)
	if err != nil {
		return nil, err
	}

	if effectiveNewToken == "" {
		return retainedToken, nil
	}

	if err := cacheRefreshTokenWithBindingTTLLocked(
		ctx, tokenCache, effectiveNewToken, retainedToken.RefreshToken, binding, 0,
	); err != nil {
		return nil, fmt.Errorf("caching refreshed token: %w", err)
	}

	if effectiveNewToken == oldToken {
		return retainedToken, nil
	}

	if err := cacheRefreshTokenWithBindingTTLLocked(
		ctx, tokenCache, oldToken, oldRefreshToken, binding, oldTokenTTL,
	); err != nil {
		return nil, fmt.Errorf("caching rotated refresh token: %w", err)
	}

	if newAuthToken != oldToken {
		if err := tokenCache.UpdateTTL(ctx, oidcIDTokenKeyPrefix+oldToken, oldTokenTTL); err != nil &&
			!errors.Is(err, cache.ErrNotFound) {
			return nil, fmt.Errorf("retaining previous cached ID token: %w", err)
		}
	}

	return retainedToken, nil
}

func retainAndValidateRefreshedTokenLocked(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	newToken *oauth2.Token,
	tokenType, oldToken string,
	binding RefreshTokenBinding,
	sessionTTL time.Duration,
) (*oauth2.Token, string, string, error) {
	newAuthToken := oauthTokenValue(newToken, tokenType)
	if newAuthToken == "" && tokenType == "id_token" {
		newAuthToken = oldToken
	}

	if newAuthToken != "" && newAuthToken != oldToken {
		if err := validateRefreshedDestinationLocked(
			ctx, tokenCache, newAuthToken, newToken.RefreshToken, binding,
		); err != nil {
			return nil, "", "", err
		}
	}

	retainedToken, err := retainIDTokenForRefreshedToken(
		ctx, newToken, oldToken, newAuthToken, tokenCache, sessionTTL,
	)
	if err != nil {
		return nil, "", "", fmt.Errorf("retaining refreshed ID token: %w", err)
	}

	effectiveNewToken := oauthTokenValue(retainedToken, tokenType)
	if effectiveNewToken != "" && effectiveNewToken != oldToken && effectiveNewToken != newAuthToken {
		if err := validateRefreshedDestinationLocked(
			ctx, tokenCache, effectiveNewToken, retainedToken.RefreshToken, binding,
		); err != nil {
			return nil, "", "", err
		}
	}

	return retainedToken, effectiveNewToken, newAuthToken, nil
}

// GetNewToken uses the provided credentials and fetches the old refresh
// token from the cache to obtain a new OAuth2 token
// from the specified token URL endpoint.
func GetNewToken(clientID, clientSecret string, tokenCache cache.Cache[interface{}],
	tokenType string, token string, tokenURL string, ctx context.Context, sessionTTL time.Duration,
) (*oauth2.Token, error) {
	binding, rToken, err := getRefreshTokenAndBinding(ctx, tokenCache, token)
	if err != nil {
		return nil, err
	}

	if binding.ClientID != clientID {
		return nil, errors.New("refresh token client mismatch")
	}

	return exchangeRefreshToken(
		ctx, clientID, clientSecret, tokenCache, tokenType, token, rToken, binding, tokenURL, sessionTTL,
	)
}

func exchangeRefreshToken(
	ctx context.Context,
	clientID, clientSecret string,
	tokenCache cache.Cache[interface{}],
	tokenType, token, rToken string,
	binding RefreshTokenBinding,
	tokenURL string,
	sessionTTL time.Duration,
) (*oauth2.Token, error) {
	// Create OAuth2 config with client credentials and token endpoint
	conf := &oauth2.Config{
		ClientID:     clientID,
		ClientSecret: clientSecret,
		Endpoint: oauth2.Endpoint{
			TokenURL: tokenURL,
		},
	}

	// Request new token using the refresh token
	newToken, err := conf.TokenSource(ctx, &oauth2.Token{RefreshToken: rToken}).Token()
	if err != nil {
		return nil, err
	}

	return persistRefreshedTokenState(ctx, tokenCache, newToken, tokenType, token, rToken, binding, sessionTTL)
}

// ConfigureTLSContext configures TLS settings for the HTTP client in the context.
// When skipTLSVerify is true, a client that skips verification is installed.
// When caCert is provided, a client with that CA pool is installed and takes precedence,
// re-enabling verification while trusting the supplied certificate bundle.
func ConfigureTLSContext(ctx context.Context, skipTLSVerify *bool, caCert *string) context.Context {
	if skipTLSVerify != nil && *skipTLSVerify {
		ctx = configureTLSClientContext(ctx, func(config *tls.Config) {
			config.InsecureSkipVerify = true
		})
	}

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
// controls cancellation and deadlines for all outbound requests during the refresh.
// validatorIssuerURL overrides the issuer expected by provider discovery when the
// discovery URL and returned issuer differ.
func RefreshAndCacheNewToken(ctx context.Context, oidcAuthConfig *kubeconfig.OidcConfig,
	cache cache.Cache[interface{}],
	tokenType, token, issuerURL, validatorIssuerURL string,
	sessionTTL time.Duration,
) (*oauth2.Token, error) {
	if err := requireOIDCRefreshOwner(ctx, cache, token, oidcAuthConfig.ClientID, issuerURL); err != nil {
		return nil, err
	}

	expectedBinding := NewRefreshTokenBinding(issuerURL, validatorIssuerURL, oidcAuthConfig)

	binding, rToken, err := getRefreshTokenAndBinding(ctx, cache, token)
	if err != nil {
		return nil, err
	}

	if !binding.Matches(expectedBinding) {
		return nil, errors.New("refresh token binding mismatch")
	}

	ctx = ConfigureTLSContext(ctx, oidcAuthConfig.SkipTLSVerify, oidcAuthConfig.CACert)

	if validatorIssuerURL != "" {
		ctx = oidc.InsecureIssuerURLContext(ctx, validatorIssuerURL)
	}

	// get provider
	provider, err := oidc.NewProvider(ctx, issuerURL)
	if err != nil {
		return nil, fmt.Errorf("getting provider: %w", err)
	}

	// Exchange using the snapshotted binding and refresh token from the same generation.
	newToken, err := exchangeRefreshToken(
		ctx,
		oidcAuthConfig.ClientID,
		oidcAuthConfig.ClientSecret,
		cache,
		tokenType,
		token,
		rToken,
		binding,
		provider.Endpoint().TokenURL,
		sessionTTL,
	)
	if err != nil {
		return nil, fmt.Errorf("refreshing token: %w", err)
	}

	if err := updateRefreshedTokenOwner(
		ctx, cache, newToken, tokenType, token, rToken, binding, oidcAuthConfig.ClientID, issuerURL, sessionTTL,
	); err != nil {
		return nil, err
	}

	return newToken, nil
}

func updateRefreshedTokenOwner(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	newToken *oauth2.Token,
	tokenType, oldToken, oldRefreshToken string,
	expectedBinding RefreshTokenBinding,
	clientID, issuerURL string,
	sessionTTL time.Duration,
) error {
	if beforeOwnerUpdateTestHook != nil {
		beforeOwnerUpdateTestHook()
	}

	newAuthToken := oauthTokenValue(newToken, tokenType)
	if newAuthToken == "" {
		return nil
	}

	expectedRefreshToken := oldRefreshToken
	if newAuthToken == oldToken {
		expectedRefreshToken = newToken.RefreshToken
	}

	oidcCacheMu.Lock()
	defer oidcCacheMu.Unlock()

	liveBinding, liveRefreshToken, err := getRefreshTokenAndBindingLocked(ctx, tokenCache, oldToken)
	if err != nil || !liveBinding.Matches(expectedBinding) || liveRefreshToken != expectedRefreshToken {
		return errors.New("refresh token state changed during refresh")
	}

	if err := requireOIDCRefreshOwnerLocked(ctx, tokenCache, oldToken, clientID, issuerURL); err != nil {
		return errors.New("refresh token state changed during refresh")
	}

	if newAuthToken != oldToken {
		if err := validateUpdatedDestinationLocked(
			ctx, tokenCache, newAuthToken, newToken.RefreshToken, expectedBinding, clientID, issuerURL,
		); err != nil {
			return err
		}
	}

	if err := cacheOIDCRefreshOwnerLocked(ctx, tokenCache, newAuthToken, clientID, issuerURL, sessionTTL); err != nil {
		return fmt.Errorf("binding refreshed token: %w", err)
	}

	if newAuthToken != oldToken {
		if err := expireOIDCRefreshOwnerLocked(ctx, tokenCache, oldToken); err != nil {
			return fmt.Errorf("expiring previous refresh owner: %w", err)
		}
	}

	return nil
}

func validateRefreshedDestinationLocked(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	destToken string,
	expectedRefreshToken string,
	expectedBinding RefreshTokenBinding,
) error {
	destBinding, err := getRefreshTokenBindingLocked(ctx, tokenCache, destToken)
	if err == nil {
		if !destBinding.Matches(expectedBinding) {
			return errors.New("refresh token state changed during refresh")
		}
	} else if !errors.Is(err, cache.ErrNotFound) {
		return errors.New("refresh token state changed during refresh")
	}

	rawRefresh, err := tokenCache.Get(ctx, oidcKeyPrefix+destToken)
	if err == nil {
		destRefresh, ok := rawRefresh.(string)
		if !ok || destRefresh != expectedRefreshToken {
			return errors.New("refresh token state changed during refresh")
		}
	} else if !errors.Is(err, cache.ErrNotFound) {
		return errors.New("refresh token state changed during refresh")
	}

	return validateDestinationOwnerLocked(
		ctx, tokenCache, destToken, expectedBinding.ClientID, expectedBinding.IssuerURL,
	)
}

func validateUpdatedDestinationLocked(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	destToken string,
	expectedRefreshToken string,
	expectedBinding RefreshTokenBinding,
	clientID string,
	issuerURL string,
) error {
	destBinding, destRefresh, err := getRefreshTokenAndBindingLocked(ctx, tokenCache, destToken)
	if err != nil || !destBinding.Matches(expectedBinding) || destRefresh != expectedRefreshToken {
		return errors.New("refresh token state changed during refresh")
	}

	return validateDestinationOwnerLocked(ctx, tokenCache, destToken, clientID, issuerURL)
}

func validateDestinationOwnerLocked(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	destToken string,
	clientID string,
	issuerURL string,
) error {
	rawOwner, err := tokenCache.Get(ctx, oidcOwnerKeyPrefix+destToken)
	if err == nil {
		destOwner, ok := rawOwner.(string)
		if !ok || destOwner != oidcRefreshOwnerValue(clientID, issuerURL) {
			return errors.New("refresh token state changed during refresh")
		}

		return nil
	}

	if !errors.Is(err, cache.ErrNotFound) {
		return errors.New("refresh token state changed during refresh")
	}

	return nil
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
) {
	refreshedIDToken, _ := newToken.Extra("id_token").(string)
	if refreshedIDToken == "" && !params.OIDCUseAccessToken {
		refreshedIDToken = authToken
	}

	if refreshedIDToken == "" {
		return
	}

	if err := SetIDTokenCookie(
		params.Writer,
		params.Request,
		params.Cluster,
		refreshedIDToken,
		params.BaseURL,
		params.SessionTTL,
	); err != nil {
		logger.Log(logger.LevelWarn, map[string]string{clusterLogField: params.Cluster},
			err, "failed to retain refreshed ID token for provider logout")
	}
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

func validateOIDCRefreshRequest(
	params RefreshAndSetTokenParams,
	tokenType, idpIssuerURL string,
) (string, error) {
	if params.OIDCAuthConfig == nil {
		return "", errors.New("missing OIDC configuration")
	}

	if err := requireOIDCRefreshOwner(
		params.Ctx, params.Cache, params.Token, params.OIDCAuthConfig.ClientID, idpIssuerURL,
	); err != nil {
		return "", err
	}

	expectedBinding := NewRefreshTokenBinding(idpIssuerURL, params.OIDCValidatorIdpIssuerURL, params.OIDCAuthConfig)

	binding, _, err := getRefreshTokenAndBinding(params.Ctx, params.Cache, params.Token)
	if err != nil {
		return "", err
	}

	if !binding.Matches(expectedBinding) {
		return "", errors.New("refresh token binding mismatch")
	}

	bindingSum := sha256.Sum256([]byte(fmt.Sprintf(
		"%s\x00%s\x00%s\x00%t\x00%s",
		expectedBinding.IssuerURL,
		expectedBinding.ValidatorIssuerURL,
		expectedBinding.ClientID,
		expectedBinding.SkipTLSVerify,
		expectedBinding.CACertHash,
	)))

	return fmt.Sprintf(
		"%T:%p:%s:%x:%x",
		params.Cache,
		params.Cache,
		tokenType,
		bindingSum,
		sha256.Sum256([]byte(params.Token)),
	), nil
}

// RefreshAndSetToken refreshes an expiring token, updates the auth cookie,
// and records telemetry based on the provided parameters.
//
//nolint:funlen // Updates both response cookies and current request identity.
func RefreshAndSetToken(params RefreshAndSetTokenParams) {
	// The token type to use
	tokenType := "id_token"
	if params.OIDCUseAccessToken {
		tokenType = "access_token"
	}

	var idpIssuerURL string
	if params.OIDCAuthConfig != nil {
		idpIssuerURL = params.OIDCAuthConfig.IdpIssuerURL
	}

	if idpIssuerURL == "" {
		idpIssuerURL = params.OIDCIdpIssuerURL
	}

	refreshKey, err := validateOIDCRefreshRequest(params, tokenType, idpIssuerURL)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{clusterLogField: params.Cluster},
			err, "failed to refresh token")
		params.TelemetryHandler.RecordError(params.Span, err, "Token refresh failed")
		params.TelemetryHandler.RecordErrorCount(params.Ctx, attribute.String("error", "token_refresh_failure"))

		return
	}

	value, err, _ := oidcRefreshGroup.Do(refreshKey, func() (interface{}, error) {
		token, refreshErr := RefreshAndCacheNewToken(
			params.Ctx,
			params.OIDCAuthConfig,
			params.Cache,
			tokenType,
			params.Token,
			idpIssuerURL,
			params.OIDCValidatorIdpIssuerURL,
			time.Duration(params.SessionTTL)*time.Second,
		)
		if refreshErr != nil {
			return nil, refreshErr
		}

		return &oidcRefreshResult{token: token}, nil
	})
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{clusterLogField: params.Cluster},
			err, "failed to refresh token")
		params.TelemetryHandler.RecordError(params.Span, err, "Token refresh failed")
		params.TelemetryHandler.RecordErrorCount(params.Ctx, attribute.String("error", "token_refresh_failure"))

		return
	}

	refreshResult := value.(*oidcRefreshResult)
	newToken := refreshResult.token

	if newToken == nil {
		return
	}

	newTokenString, err := refreshedTokenString(newToken, params.OIDCUseAccessToken)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{clusterLogField: params.Cluster},
			err, "failed to extract token string")
		params.TelemetryHandler.RecordError(params.Span, err, "Token extraction failed")

		return
	}

	if err := SetTokenCookie(
		params.Writer,
		params.Request,
		params.Cluster,
		newTokenString,
		params.BaseURL,
		params.SessionTTL,
	); err != nil {
		logger.Log(logger.LevelError, map[string]string{clusterLogField: params.Cluster},
			err, "failed to retain refreshed authentication token")
		params.TelemetryHandler.RecordError(params.Span, err, "Refreshed token cookie storage failed")

		return
	}

	setRefreshedIDTokenCookie(params, newToken, newTokenString)

	// The current request must use the renewed credential, not only the next browser request.
	params.Request.Header.Set("Authorization", "Bearer "+newTokenString)

	if newTokenString != params.Token && refreshResult.notification.CompareAndSwap(false, true) {
		params.Writer.Header().Set(authChangeHeader, "1")
	}

	params.TelemetryHandler.RecordEvent(params.Span, "Token refreshed successfully")
}
