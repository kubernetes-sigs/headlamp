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
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"strings"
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
	oldTokenTTL              = time.Second * 10 // seconds
	oidcKeyPrefix            = "oidc-token-"
	oidcIDTokenKeyPrefix     = "oidc-id-token-"        // #nosec G101 -- cache key prefix, not a credential
	oidcOwnerKeyPrefix       = "oidc-token-owner-"     // #nosec G101 -- cache key prefix, not a credential
	oidcCurrentTokenPrefix   = "oidc-current-token-"   // #nosec G101 -- cache key prefix, not a credential
	oidcPreviousTokenPrefix  = "oidc-previous-token-"  // #nosec G101 -- cache key prefix, not a credential
	oidcRevokedClusterPrefix = "oidc-revoked-cluster-" // #nosec G101 -- cache key prefix, not a credential
	defaultIDTokenTTL        = 24 * time.Hour
	clusterLogField          = "cluster"
)

type oidcRefreshResult struct {
	token        *oauth2.Token
	notification atomic.Bool
}

var oidcRefreshGroup singleflight.Group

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

var slashClusterPathRegex = regexp.MustCompile(
	`^/clusters/(.+?)/(?:wsTerminal|set-token|accessible-namespaces|drain-node(?:-status)?|` +
		`helm(?:/.*)?|serviceproxy(?:/.*)?|(?:api|apis|version|openapi|healthz|livez|readyz)(?:/.*)?$)`,
)

var terminalProxyPathRegex = regexp.MustCompile(
	`^/terminal-proxy/(.+?)/(?:api|apis|version|openapi|healthz|livez|readyz)(?:/.*)?$`,
)

// bearerTokenRegex matches valid bearer tokens as specified by RFC 6750:
// https://datatracker.ietf.org/doc/html/rfc6750#section-2.1
var bearerTokenRegex = regexp.MustCompile(`^[\x21-\x7E]+$`)

// ValidBearerToken reports whether token contains RFC 6750 b64token characters.
func ValidBearerToken(token string) bool {
	return bearerTokenRegex.MatchString(token)
}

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

	path := StripBaseURL(r.URL.EscapedPath(), baseURL)
	matches := clusterPathRegex.FindStringSubmatch(path)
	terminalProxy := false

	if slashMatches := slashClusterPathRegex.FindStringSubmatch(path); len(slashMatches) > 1 {
		matches = slashMatches
	}

	if proxyMatches := terminalProxyPathRegex.FindStringSubmatch(path); len(proxyMatches) > 1 {
		matches = proxyMatches
		terminalProxy = true
	}

	if len(matches) > 1 {
		cluster = decodeClusterRouteSegment(matches[1])

		if terminalProxy {
			decoded, err := base64.RawURLEncoding.DecodeString(cluster)
			if err != nil {
				cluster = ""
			} else {
				cluster = string(decoded)
			}
		}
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

	if token != "" && !ValidBearerToken(token) {
		return cluster, ""
	}

	return cluster, token
}

func decodeClusterRouteSegment(segment string) string {
	decoded, err := url.PathUnescape(segment)
	if err != nil {
		return ""
	}

	return DecodeClusterRouteSegment(decoded)
}

// DecodeClusterRouteSegment expands an opaque dot-safe cluster route segment.
func DecodeClusterRouteSegment(segment string) string {
	const prefix = "~hl-v1-"

	encoded, ok := strings.CutPrefix(segment, prefix)
	if !ok {
		return segment
	}

	decoded, err := base64.RawURLEncoding.DecodeString(encoded)
	if err != nil {
		return segment
	}

	return string(decoded)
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

// ResolveCurrentToken follows server-side credential rotation mappings so
// browser cookies and terminal aliases stay on the same authentication session.
func ResolveCurrentToken(ctx context.Context, tokenCache cache.Cache[interface{}], token string) string {
	current := token
	visited := map[string]struct{}{}

	for {
		if _, ok := visited[current]; ok {
			return current
		}

		visited[current] = struct{}{}

		next, err := tokenCache.Get(ctx, oidcCurrentTokenPrefix+current)
		nextToken, ok := next.(string)

		if err != nil || !ok || nextToken == "" || nextToken == current {
			return current
		}

		current = nextToken
	}
}

// RevokeTokenLineageForCluster prevents a logged-out cluster from resuming any
// token in a shared OIDC rotation chain without invalidating other clusters.
func RevokeTokenLineageForCluster(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	cluster string,
	tokens ...string,
) {
	for _, token := range tokens {
		if token == "" {
			continue
		}

		_ = tokenCache.SetWithTTL(
			ctx,
			clusterTokenRevocationKey(cluster, token),
			true,
			tokenRevocationTTL(token),
		)
	}
}

func tokenRevocationTTL(token string) time.Duration {
	parts := strings.SplitN(token, ".", 3)
	if len(parts) != 3 || parts[1] == "" {
		return defaultIDTokenTTL
	}

	payload, err := DecodeBase64JSON(parts[1])
	if err != nil {
		return defaultIDTokenTTL
	}

	expiry, err := GetExpiryUnixTimeUTC(payload)
	if err != nil {
		return defaultIDTokenTTL
	}

	untilExpiry := time.Until(expiry) + time.Minute
	if untilExpiry > defaultIDTokenTTL {
		return untilExpiry
	}

	return defaultIDTokenTTL
}

// IsTokenLineageRevokedForCluster reports whether a cluster logged out a token lineage.
func IsTokenLineageRevokedForCluster(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	cluster, token string,
) bool {
	if token == "" {
		return false
	}

	revoked, err := tokenCache.Get(ctx, clusterTokenRevocationKey(cluster, token))
	flag, ok := revoked.(bool)

	return err == nil && ok && flag
}

// AllowTokenLineageForCluster permits an explicit subsequent login with a token
// whose earlier browser session was revoked.
func AllowTokenLineageForCluster(
	ctx context.Context,
	tokenCache cache.Cache[interface{}],
	cluster, token string,
) {
	pending := []string{token}
	visited := make(map[string]struct{})

	for len(pending) > 0 {
		current := pending[0]
		pending = pending[1:]

		if current == "" {
			continue
		}

		if _, ok := visited[current]; ok {
			continue
		}

		visited[current] = struct{}{}
		_ = tokenCache.Delete(ctx, clusterTokenRevocationKey(cluster, current))

		for _, prefix := range []string{oidcCurrentTokenPrefix, oidcPreviousTokenPrefix} {
			linked, err := tokenCache.Get(ctx, prefix+current)

			linkedToken, ok := linked.(string)
			if err == nil && ok {
				pending = append(pending, linkedToken)
			}
		}
	}
}

func clusterTokenRevocationKey(cluster, token string) string {
	tokenHash := sha256.Sum256([]byte(token))

	return oidcRevokedClusterPrefix +
		base64.RawURLEncoding.EncodeToString([]byte(cluster)) + "-" +
		base64.RawURLEncoding.EncodeToString(tokenHash[:])
}

// RevokeCurrentToken removes server-side rotation links for an authentication
// session while avoiding cycles.
func RevokeCurrentToken(ctx context.Context, tokenCache cache.Cache[interface{}], token string) {
	visited := make(map[string]struct{})
	pending := []string{token}

	for len(pending) > 0 {
		current := pending[0]
		pending = pending[1:]

		if current == "" {
			continue
		}

		if _, ok := visited[current]; ok {
			continue
		}

		visited[current] = struct{}{}

		for _, prefix := range []string{oidcCurrentTokenPrefix, oidcPreviousTokenPrefix} {
			key := prefix + current
			linked, err := tokenCache.Get(ctx, key)
			_ = tokenCache.Delete(ctx, key)

			linkedToken, ok := linked.(string)
			if err == nil && ok && linkedToken != "" {
				pending = append(pending, linkedToken)
			}
		}
	}
}

// GetNewToken uses the provided credentials and fetches the old refresh
// token from the cache to obtain a new OAuth2 token
// from the specified token URL endpoint.
func GetNewToken(clientID, clientSecret string, tokenCache cache.Cache[interface{}],
	tokenType string, token string, tokenURL string, ctx context.Context, sessionTTL time.Duration,
) (*oauth2.Token, error) {
	// get refresh token
	refreshToken, err := tokenCache.Get(ctx, oidcKeyPrefix+token)
	if err != nil {
		return nil, fmt.Errorf("getting refresh token: %w", err)
	}

	rToken, ok := refreshToken.(string)
	if !ok {
		return nil, fmt.Errorf("failed to get refresh token")
	}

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
	if err := CacheRefreshedToken(retainedToken, tokenType, token, rToken, tokenCache); err != nil {
		return nil, fmt.Errorf("caching refreshed token: %w", err)
	}

	if newAuthToken != token {
		if err := tokenCache.UpdateTTL(ctx, oidcIDTokenKeyPrefix+token, oldTokenTTL); err != nil &&
			!errors.Is(err, cache.ErrNotFound) {
			return nil, fmt.Errorf("retaining previous cached ID token: %w", err)
		}
	}

	return retainedToken, nil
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
//
//nolint:funlen // Refresh ownership, cache rotation, and lineage updates must remain atomic.
func RefreshAndCacheNewToken(ctx context.Context, oidcAuthConfig *kubeconfig.OidcConfig,
	cache cache.Cache[interface{}],
	tokenType, token, issuerURL, validatorIssuerURL string,
	sessionTTL time.Duration,
) (*oauth2.Token, error) {
	if err := requireOIDCRefreshOwner(ctx, cache, token, oidcAuthConfig.ClientID, issuerURL); err != nil {
		return nil, err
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
	// get refresh token
	newToken, err := GetNewToken(
		oidcAuthConfig.ClientID,
		oidcAuthConfig.ClientSecret,
		cache,
		tokenType,
		token,
		provider.Endpoint().TokenURL,
		ctx,
		sessionTTL,
	)
	if err != nil {
		return nil, fmt.Errorf("refreshing token: %w", err)
	}

	newAuthToken := oauthTokenValue(newToken, tokenType)
	if newAuthToken != "" {
		if err := CacheOIDCRefreshOwner(
			ctx, cache, newAuthToken, oidcAuthConfig.ClientID, issuerURL, sessionTTL,
		); err != nil {
			return nil, fmt.Errorf("binding refreshed token: %w", err)
		}

		if newAuthToken != token {
			if err := expireOIDCRefreshOwner(ctx, cache, token); err != nil {
				return nil, fmt.Errorf("expiring previous refresh owner: %w", err)
			}
		}
	}

	if newAuthToken != "" && newAuthToken != token && sessionTTL > 0 {
		if err := cache.SetWithTTL(
			ctx,
			oidcCurrentTokenPrefix+token,
			newAuthToken,
			sessionTTL,
		); err != nil {
			return nil, fmt.Errorf("linking refreshed token: %w", err)
		}

		if err := cache.SetWithTTL(
			ctx,
			oidcPreviousTokenPrefix+newAuthToken,
			token,
			sessionTTL,
		); err != nil {
			return nil, fmt.Errorf("linking previous token: %w", err)
		}
	}

	return newToken, nil
}

// PreviousTokenChain returns credential predecessors for validating metadata
// created before one or more OIDC rotations.
func PreviousTokenChain(ctx context.Context, tokenCache cache.Cache[interface{}], token string) []string {
	chain := []string{token}
	if token == "" || tokenCache == nil {
		return chain
	}

	visited := map[string]struct{}{token: {}}

	for {
		previous, err := tokenCache.Get(ctx, oidcPreviousTokenPrefix+chain[len(chain)-1])
		previousToken, ok := previous.(string)

		if err != nil || !ok || previousToken == "" {
			return chain
		}

		if _, exists := visited[previousToken]; exists {
			return chain
		}

		visited[previousToken] = struct{}{}
		chain = append(chain, previousToken)
	}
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
	SuppressCookies           bool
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

	idpIssuerURL := params.OIDCAuthConfig.IdpIssuerURL
	if idpIssuerURL == "" {
		idpIssuerURL = params.OIDCIdpIssuerURL
	}

	refreshKey := fmt.Sprintf(
		"%T:%p:%s:%s:%x",
		params.Cache,
		params.Cache,
		tokenType,
		idpIssuerURL,
		sha256.Sum256([]byte(params.Token)),
	)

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

	if !params.SuppressCookies {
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
	}

	// The current request must use the renewed credential, not only the next browser request.
	params.Request.Header.Set("Authorization", "Bearer "+newTokenString)

	if newTokenString != params.Token && refreshResult.notification.CompareAndSwap(false, true) {
		params.Writer.Header().Set(authChangeHeader, "1")
	}

	params.TelemetryHandler.RecordEvent(params.Span, "Token refreshed successfully")
}
