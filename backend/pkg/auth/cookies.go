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
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
)

const (
	// chunkSize is the size of each token chunk, less than 4KB because of the size limit.
	chunkSize = 3800
	// maxIDTokenChunks bounds client-controlled chunk-count metadata.
	maxIDTokenChunks   = 16
	maxAuthTokenChunks = 32
	authChangeHeader   = "X-Headlamp-Auth-Changed"

	// sharedTokenCookiePrefix names the cookies holding a token shared by every
	// cluster that trusts the same OIDC issuer + client-id (token broadcast).
	// SanitizeClusterName strips "~", so no cluster name can produce this prefix.
	sharedTokenCookiePrefix = "headlamp-auth~shared-" //nolint:gosec // cookie name, not a credential
	// sharedTokenExpirySuffix names the cookie holding the shared token's session
	// expiry, next to its chunks: headlamp-auth~shared-<key>.expiry.
	sharedTokenExpirySuffix = ".expiry"
	// logoutMarkerPrefix names the cookie that keeps a logged-out cluster from
	// reading the shared token. It lives on the shared cookie's path.
	logoutMarkerPrefix = "headlamp-auth~out-"
	// logoutMarkerMaxAge is the lifetime of a logout marker: 400 days, the most
	// browsers allow. The shared cookie slides with every refresh, so a marker
	// with the session TTL could expire before it; refreshes never touch the
	// markers, so a login is the only thing that lifts one.
	logoutMarkerMaxAge = 400 * 24 * 60 * 60
)

// sharedTokenKeyRegex matches keys produced by SharedTokenKey.
var sharedTokenKeyRegex = regexp.MustCompile(`^[a-f0-9]{16}$`)

// SharedTokenKeyResolver returns the shared token key and logout marker name
// of a cluster, resolved on the server from its kubeconfig, or ok=false.
type SharedTokenKeyResolver func(cluster string) (key, logoutMarker string, ok bool)

// SharedTokenIdentity returns the OIDC issuer + client-id a context may share a
// token under. Only operator-configured contexts qualify: a client-controlled
// kubeconfig must not be able to claim an issuer.
func SharedTokenIdentity(kCtx *kubeconfig.Context) (issuer, clientID string, ok bool) {
	if kCtx == nil || kCtx.Internal || !operatorConfigured(kCtx.Source) || !isOIDCAuthContext(kCtx) {
		return "", "", false
	}

	issuer, clientID = oidcIssuerAndClientID(kCtx)
	if issuer == "" || clientID == "" {
		return "", "", false
	}

	return issuer, clientID, true
}

// operatorConfigured reports whether a context from this source is set up by
// the operator rather than by a client. It is an allow-list: a source that is
// unset, or added later, is not trusted until it is listed here.
func operatorConfigured(source int) bool {
	switch source {
	case kubeconfig.KubeConfig, kubeconfig.InCluster, kubeconfig.ClusterInventory:
		return true
	default:
		return false
	}
}

// GetCookiePath returns the full cookie path including baseURL.
func GetCookiePath(baseURL, cluster string) string {
	cluster = escapeCookiePathSegment(cluster)

	if baseURL != "" {
		baseURL = "/" + strings.Trim(baseURL, "/")
		return baseURL + "/clusters/" + cluster
	}

	return "/clusters/" + cluster
}

// escapeCookiePathSegment percent-encodes the bytes that browsers encode in a
// URL path (the WHATWG path percent-encode set: controls, space, '"', '#', '<',
// '>', '?', '`', '{', '}' and non-ASCII). Browsers match a cookie's Path against
// the encoded request path, so a cluster named "my cluster" is requested as
// /clusters/my%20cluster and never matches Path=/clusters/my cluster.
// Other characters are left as is, because browsers send them unencoded.
func escapeCookiePathSegment(s string) string {
	var b strings.Builder

	for i := 0; i < len(s); i++ {
		c := s[i]
		if c <= ' ' || c >= 0x7f || strings.IndexByte("\"#<>?`{}", c) >= 0 {
			fmt.Fprintf(&b, "%%%02X", c)
			continue
		}

		b.WriteByte(c)
	}

	return b.String()
}

// EncodeClusterForURL returns a path-safe representation of a cluster name.
func EncodeClusterForURL(cluster string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(cluster))
}

// DecodeClusterFromURL decodes an encoded cluster segment.
func DecodeClusterFromURL(segment string) (string, error) {
	cluster, err := base64.RawURLEncoding.DecodeString(segment)
	if err != nil {
		return "", fmt.Errorf("decode cluster URL segment: %w", err)
	}

	if len(cluster) == 0 {
		return "", errors.New("cluster URL segment is empty")
	}

	if !utf8.Valid(cluster) {
		return "", errors.New("cluster URL segment is not valid UTF-8")
	}

	return string(cluster), nil
}

// GetOIDCLogoutCookiePath returns the path for the restricted ID-token cookies.
func GetOIDCLogoutCookiePath(baseURL, cluster string) string {
	trimmedBaseURL := strings.Trim(baseURL, "/")
	if trimmedBaseURL != "" {
		trimmedBaseURL = "/" + trimmedBaseURL
	}

	return trimmedBaseURL + "/encoded-clusters/" + EncodeClusterForURL(cluster) + "/oidc-logout"
}

// SanitizeClusterName ensures cluster names are safe for use in cookie names.
func SanitizeClusterName(cluster string) string {
	// Only allow alphanumeric characters, hyphens, and underscores
	reg := regexp.MustCompile(`[^a-zA-Z0-9\-_]`)
	sanitized := reg.ReplaceAllString(cluster, "")

	// Limit length to prevent issues
	if len(sanitized) > 50 {
		sanitized = sanitized[:50]
	}

	return sanitized
}

// GetForwardedProto extracts and normalizes the client protocol from the X-Forwarded-Proto header.
// If multiple comma-separated protocols are present (e.g. from multi-tier reverse proxies),
// the first (client-facing) protocol is returned in lowercase. Only "http" and "https" are recognized.
func GetForwardedProto(r *http.Request) string {
	if r == nil {
		return ""
	}

	proto := r.Header.Get("X-Forwarded-Proto")
	if proto == "" {
		return ""
	}

	if before, _, found := strings.Cut(proto, ","); found {
		proto = before
	}

	proto = strings.ToLower(strings.TrimSpace(proto))
	if proto == "http" || proto == "https" {
		return proto
	}

	return ""
}

// IsSecureContext determines if we should use secure cookies.
func IsSecureContext(r *http.Request) bool {
	// Check if request came over HTTPS
	if r.TLS != nil {
		return true
	}

	// Check X-Forwarded-Proto header (for reverse proxies)
	if GetForwardedProto(r) == "https" {
		return true
	}

	// Check if we're in localhost/development (allow insecure for dev)
	host := r.Host
	if strings.HasPrefix(host, "localhost") || strings.HasPrefix(host, "127.0.0.1") {
		return false
	}

	return false
}

// SetTokenCookie sets an authentication cookie for a specific cluster.
func SetTokenCookie(
	w http.ResponseWriter,
	r *http.Request,
	cluster, token, baseURL string,
	sessionTTL int,
) error {
	// Validate inputs
	if cluster == "" || token == "" {
		return nil
	}

	sanitizedCluster := SanitizeClusterName(cluster)
	if sanitizedCluster == "" {
		return nil
	}

	secure := IsSecureContext(r)
	cookiePath := GetCookiePath(baseURL, cluster)
	expires := time.Now().Add(time.Duration(sessionTTL) * time.Second)
	setRequestSessionExpiry(r, expires)

	chunks, sizeErr := boundedAuthTokenChunks(token)
	setAuthTokenChunks(w, secure, cookiePath, authTokenCookiePrefix(sanitizedCluster), chunks, sessionTTL)

	if sizeErr == nil {
		setMultiplexerTokenCookieChunks(w, r, cluster, chunks, baseURL, sessionTTL, expires)
	} else {
		clearMultiplexerAuthTokenChunkCookie(
			w, secure, getMultiplexerCookiePath(baseURL), multiplexerCookieCluster(cluster), 0,
		)
	}

	if sizeErr == nil {
		setAuthTokenExpiryCookie(w, secure, cookiePath, sanitizedCluster, expires)
	}

	return sizeErr
}

// SetMultiplexerTokenCookie copies an already-authenticated token into the
// socket-specific HttpOnly cookie without exposing it to JavaScript.
func SetMultiplexerTokenCookie(
	w http.ResponseWriter,
	r *http.Request,
	cluster, token, baseURL string,
	sessionTTL int,
) error {
	if cluster == "" || token == "" || SanitizeClusterName(cluster) == "" {
		return nil
	}

	chunks, sizeErr := boundedAuthTokenChunks(token)
	if sizeErr != nil {
		return sizeErr
	}

	expiry, ok := requestAuthTokenExpiry(r, cluster)
	ttl := 0

	if !ok {
		return ErrAuthenticationSessionExpiryMissing
	}

	remaining := time.Until(expiry)
	if remaining <= 0 {
		return ErrAuthenticationSessionExpired
	}

	ttl = max(1, int(remaining/time.Second))

	setMultiplexerTokenCookieChunks(w, r, cluster, chunks, baseURL, ttl, expiry)

	return sizeErr
}

var (
	ErrAuthenticationSessionExpired       = errors.New("authentication session expired")
	ErrAuthenticationSessionExpiryMissing = errors.New("authentication session expiry is unavailable")
)

type (
	sessionExpiryContextKey struct{}
	oidcRefreshRequestKey   struct{}
)

// MarkOIDCRefreshedRequest records that Authorization was derived from a
// refreshed Headlamp cookie rather than supplied by an external caller.
func MarkOIDCRefreshedRequest(r *http.Request) {
	*r = *r.WithContext(context.WithValue(r.Context(), oidcRefreshRequestKey{}, true))
}

// IsOIDCRefreshedRequest reports whether OIDC middleware replaced this request's credential.
func IsOIDCRefreshedRequest(r *http.Request) bool {
	refreshed, _ := r.Context().Value(oidcRefreshRequestKey{}).(bool)

	return refreshed
}

// PreserveSessionExpiry attaches the original authenticated cookie lifetime
// to the request before downstream middleware removes Cookie.
func PreserveSessionExpiry(r *http.Request, cluster string) bool {
	if _, ok := r.Context().Value(sessionExpiryContextKey{}).(time.Time); ok {
		return true
	}

	expiry, ok := requestAuthTokenExpiry(r, cluster)
	if ok {
		setRequestSessionExpiry(r, expiry)
	}

	return ok
}

// EnsureSessionExpiry assigns a bounded lifetime for authenticated header or
// proxy credentials that do not carry Headlamp's login expiry marker.
func EnsureSessionExpiry(r *http.Request, ttl time.Duration) bool {
	if _, ok := r.Context().Value(sessionExpiryContextKey{}).(time.Time); ok {
		return true
	}

	if ttl <= 0 {
		return false
	}

	setRequestSessionExpiry(r, time.Now().Add(ttl))

	return true
}

func setRequestSessionExpiry(r *http.Request, expiry time.Time) {
	*r = *r.WithContext(context.WithValue(r.Context(), sessionExpiryContextKey{}, expiry))
}

func requestAuthTokenExpiry(r *http.Request, cluster string) (time.Time, bool) {
	if expiry, ok := r.Context().Value(sessionExpiryContextKey{}).(time.Time); ok {
		return expiry, true
	}

	if expiry, ok := authTokenExpiryFromRequest(r, cluster); ok {
		return expiry, true
	}

	token, err := GetTokenFromCookie(r, cluster)
	if err != nil {
		return time.Time{}, false
	}

	return TokenExpiry(token)
}

func setMultiplexerTokenCookieChunks(
	w http.ResponseWriter,
	r *http.Request,
	cluster string,
	chunks []string,
	baseURL string,
	sessionTTL int,
	expires ...time.Time,
) {
	secure := IsSecureContext(r)
	multiplexerCookiePath := getMultiplexerCookiePath(baseURL)

	multiplexerCluster := multiplexerCookieCluster(cluster)

	for i, chunk := range chunks {
		cookie := &http.Cookie{ //nolint:gosec // The websocket scope remains HttpOnly and SameSite=strict.
			Name:     fmt.Sprintf("headlamp-multiplexer-auth-%s.%d", multiplexerCluster, i),
			Value:    chunk,
			HttpOnly: true,
			Secure:   secure,
			SameSite: http.SameSiteStrictMode,
			Path:     multiplexerCookiePath,
			MaxAge:   sessionTTL,
		}
		if len(expires) > 0 && !expires[0].IsZero() {
			cookie.Expires = expires[0]
		}

		http.SetCookie(w, cookie)
	}

	if len(chunks) < maxAuthTokenChunks {
		clearMultiplexerAuthTokenChunkCookie(
			w, secure, multiplexerCookiePath, multiplexerCluster, len(chunks))
	}
}

// SetMultiplexerOwnerCookie binds a resolved stateless owner capability to a
// browser-only multiplexer handshake.
func SetMultiplexerOwnerCookie(
	w http.ResponseWriter,
	r *http.Request,
	cluster, ownerID, baseURL string,
	sessionTTL int,
) {
	secure := IsSecureContext(r)

	clusterHash := multiplexerCookieCluster(cluster)
	if current := GetMultiplexerOwnerCookie(r, cluster); current != ownerID {
		setAuthChanged(w, "1")
	}

	cookies := []*http.Cookie{
		{ //nolint:gosec // Secure follows the request protocol for local HTTP development.
			Name:     "headlamp-multiplexer-owner-" + clusterHash,
			Value:    ownerID,
			HttpOnly: true,
			Secure:   secure,
			SameSite: http.SameSiteStrictMode,
			Path:     getMultiplexerCookiePath(baseURL),
			MaxAge:   sessionTTL,
		},
		{ //nolint:gosec // Secure follows the request protocol for local HTTP development.
			Name:     "headlamp-cluster-owner-" + clusterHash,
			Value:    ownerID,
			HttpOnly: true,
			Secure:   secure,
			SameSite: http.SameSiteStrictMode,
			Path:     GetCookiePath(baseURL, cluster),
			MaxAge:   sessionTTL,
		},
	}

	for _, cookie := range cookies {
		http.SetCookie(w, cookie)
	}
}

// GetMultiplexerOwnerCookie returns the server-issued owner capability for a
// cluster, if the browser previously resolved that stateless connection.
func GetMultiplexerOwnerCookie(r *http.Request, cluster string) string {
	clusterHash := multiplexerCookieCluster(cluster)
	for _, name := range []string{
		"headlamp-cluster-owner-" + clusterHash,
		"headlamp-multiplexer-owner-" + clusterHash,
	} {
		if cookie, err := r.Cookie(name); err == nil {
			return cookie.Value
		}
	}

	return ""
}

// setAuthChanged tells the frontend which WebSocket credentials to reset: "1"
// for the request's cluster, "all" for every cluster. A "1" never narrows an
// "all" already set on the response.
func setAuthChanged(w http.ResponseWriter, value string) {
	if w.Header().Get(authChangeHeader) == "all" {
		return
	}

	w.Header().Set(authChangeHeader, value)
}

// ClearMultiplexerOwnerCookie removes both direct-route and multiplexer
// variants when a browser returns to a trusted global connection.
func ClearMultiplexerOwnerCookie(
	w http.ResponseWriter,
	r *http.Request,
	cluster, baseURL string,
) {
	clusterHash := multiplexerCookieCluster(cluster)
	secure := IsSecureContext(r)

	setAuthChanged(w, "1")

	for _, cookie := range []*http.Cookie{
		{ //nolint:gosec // Secure follows the request protocol for local HTTP development.
			Name:     "headlamp-multiplexer-owner-" + clusterHash,
			HttpOnly: true,
			Secure:   secure,
			SameSite: http.SameSiteStrictMode,
			Path:     getMultiplexerCookiePath(baseURL),
			MaxAge:   -1,
		},
		{ //nolint:gosec // Secure follows the request protocol for local HTTP development.
			Name:     "headlamp-cluster-owner-" + clusterHash,
			HttpOnly: true,
			Secure:   secure,
			SameSite: http.SameSiteStrictMode,
			Path:     GetCookiePath(baseURL, cluster),
			MaxAge:   -1,
		},
	} {
		http.SetCookie(w, cookie)
	}

	http.SetCookie(w, &http.Cookie{ //nolint:gosec // Secure follows the request protocol.
		Name:     "headlamp-multiplexer-reconnect-" + clusterHash,
		Value:    "true",
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteStrictMode,
		Path:     GetCookiePath(baseURL, cluster),
	})
}

// MultiplexerReconnectRequired reports a prior owner-cookie reset awaiting a
// fresh WebSocket handshake.
func MultiplexerReconnectRequired(r *http.Request, cluster string) bool {
	cookie, err := r.Cookie(
		"headlamp-multiplexer-reconnect-" + multiplexerCookieCluster(cluster))

	return err == nil && cookie.Value == "true"
}

// ClearMultiplexerReconnectCookie acknowledges a reconnect marker at bootstrap.
func ClearMultiplexerReconnectCookie(
	w http.ResponseWriter,
	r *http.Request,
	cluster, baseURL string,
) {
	http.SetCookie(w, &http.Cookie{ //nolint:gosec // Secure follows the request protocol.
		Name:     "headlamp-multiplexer-reconnect-" + multiplexerCookieCluster(cluster),
		HttpOnly: true,
		Secure:   IsSecureContext(r),
		SameSite: http.SameSiteStrictMode,
		Path:     GetCookiePath(baseURL, cluster),
		MaxAge:   -1,
	})
}

func setAuthTokenExpiryCookie(
	w http.ResponseWriter,
	secure bool,
	path, cluster string,
	expires time.Time,
) {
	http.SetCookie(w, &http.Cookie{ //nolint:gosec // Secure is derived from request context.
		Name:     "headlamp-auth-expiry-" + cluster,
		Value:    strconv.FormatInt(expires.Unix(), 10),
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteStrictMode,
		Path:     path,
		MaxAge:   int(time.Until(expires).Seconds()),
		Expires:  expires,
	})
}

func authTokenExpiryFromRequest(r *http.Request, cluster string) (time.Time, bool) {
	cookie, err := r.Cookie("headlamp-auth-expiry-" + SanitizeClusterName(cluster))
	if err != nil {
		return time.Time{}, false
	}

	seconds, err := strconv.ParseInt(cookie.Value, 10, 64)
	if err != nil || seconds <= 0 {
		return time.Time{}, false
	}

	return time.Unix(seconds, 0), true
}

// GetTokenFromCookie retrieves an authentication cookie for a specific cluster.
func GetTokenFromCookie(r *http.Request, cluster string) (string, error) {
	sanitizedCluster := SanitizeClusterName(cluster)
	if sanitizedCluster == "" {
		return "", errors.New("invalid cluster name")
	}

	// The WebSocket cookie is root/baseURL-scoped, while the ordinary cookie is
	// restricted to /clusters/<cluster>. Prefer the ordinary cookie on cluster
	// requests and use the multiplexer cookie when the request is /wsMultiplexer.
	for _, prefix := range []string{"headlamp-auth-", "headlamp-multiplexer-auth-"} {
		cookieCluster := sanitizedCluster
		if prefix == "headlamp-multiplexer-auth-" {
			cookieCluster = multiplexerCookieCluster(cluster)
		}

		if token := getChunkedAuthToken(r, prefix, cookieCluster); token != "" {
			return token, nil
		}
	}

	return "", nil
}

func getChunkedAuthToken(r *http.Request, prefix, sanitizedCluster string) string {
	var token strings.Builder

	for i := 0; i < maxAuthTokenChunks; i++ {
		cookie, err := r.Cookie(fmt.Sprintf("%s%s.%d", prefix, sanitizedCluster, i))
		if err != nil {
			break
		}

		if cookie.Value == "" {
			break
		}

		token.WriteString(cookie.Value)
	}

	return token.String()
}

// ReadClusterToken returns the cluster's own cookie token or, unless the
// cluster is logged out, its shared token and key. An own token wins over the
// shared one, except when the shared one is a newer login of the same user
// (supersedesOwnToken). sharedKey is "" for an own token; a nil resolve reads
// the own cookie only, like GetTokenFromCookie.
func ReadClusterToken(
	r *http.Request, cluster string, resolve SharedTokenKeyResolver,
) (token, sharedKey string, err error) {
	own, err := GetTokenFromCookie(r, cluster)
	if err != nil || resolve == nil || !hasCookieWithPrefix(r, sharedTokenCookiePrefix) {
		return own, "", err
	}

	// Without the marker name a logout cannot be seen, so nothing is shared.
	key, logoutMarker, ok := resolve(cluster)
	if !ok || logoutMarker == "" {
		return own, "", nil
	}

	if _, err := r.Cookie(logoutMarker); err == nil {
		return own, "", nil
	}

	shared := getChunkedAuthToken(r, sharedTokenCookiePrefix, key)
	if shared == "" || (own != "" && !supersedesOwnToken(shared, own)) {
		return own, "", nil
	}

	return shared, key, nil
}

// supersedesOwnToken reports whether shared was issued after own to the same
// issuer and subject. Own cookies left from an earlier login would otherwise
// hide a new broadcast login until they expire. Tokens that cannot be compared
// (opaque, or without these claims) never supersede. The claims are not
// verified: both tokens come from the same browser, and the API server
// verifies the chosen one.
func supersedesOwnToken(shared, own string) bool {
	sharedIssuer, sharedSubject, sharedIssuedAt, ok := tokenIdentity(shared)
	if !ok {
		return false
	}

	ownIssuer, ownSubject, ownIssuedAt, ok := tokenIdentity(own)

	return ok && sharedIssuer == ownIssuer && sharedSubject == ownSubject && sharedIssuedAt > ownIssuedAt
}

func tokenIdentity(token string) (issuer, subject string, issuedAt float64, ok bool) {
	claims, status, _ := parseClaimsFromToken(token)
	if status != 0 {
		return "", "", 0, false
	}

	issuer, _ = claims["iss"].(string)
	subject, _ = claims["sub"].(string)
	issuedAt, _ = claims["iat"].(float64)

	return issuer, subject, issuedAt, issuer != "" && subject != "" && issuedAt > 0
}

func hasCookieWithPrefix(r *http.Request, prefix string) bool {
	for _, cookie := range r.Cookies() {
		if strings.HasPrefix(cookie.Name, prefix) {
			return true
		}
	}

	return false
}

// ClearTokenCookie clears an authentication cookie for a specific cluster.
func ClearTokenCookie(w http.ResponseWriter, r *http.Request, cluster, baseURL string) {
	sanitizedCluster := SanitizeClusterName(cluster)
	if sanitizedCluster == "" {
		return
	}

	secure := IsSecureContext(r)
	multiplexerCluster := multiplexerCookieCluster(cluster)

	clearAuthTokenExpiryCookie(w, secure, GetCookiePath(baseURL, cluster), sanitizedCluster)

	// clear chunked cookies
	for i := 0; ; i++ {
		cookieName := fmt.Sprintf("headlamp-auth-%s.%d", sanitizedCluster, i)

		_, err := r.Cookie(cookieName)
		if err != nil {
			// No more cookies for this cluster
			break
		}

		// G124: Secure is set from IsSecureContext so localhost development still works;
		// HttpOnly and SameSite are set unconditionally.
		cookie := &http.Cookie{ //nolint:gosec // Secure attribute is dynamically set based on request context
			Name:     cookieName,
			Value:    "",
			HttpOnly: true,
			Secure:   secure,
			SameSite: http.SameSiteStrictMode,
			Path:     GetCookiePath(baseURL, cluster),
			MaxAge:   -1,
		}
		http.SetCookie(w, cookie)
		http.SetCookie(w, &http.Cookie{ //nolint:gosec // Mirror the cluster-cookie clearing operation.
			Name:     fmt.Sprintf("headlamp-multiplexer-auth-%s.%d", multiplexerCluster, i),
			Value:    "",
			HttpOnly: true,
			Secure:   secure,
			SameSite: http.SameSiteStrictMode,
			Path:     getMultiplexerCookiePath(baseURL),
			MaxAge:   -1,
		})
	}
}

// ClearTokenCookieBounded invalidates chunk zero and clears other visible chunks.
// Unsent suffixes expire naturally and cannot be read without chunk zero.
func ClearTokenCookieBounded(w http.ResponseWriter, r *http.Request, cluster, baseURL string) {
	sanitizedCluster := SanitizeClusterName(cluster)
	if sanitizedCluster == "" {
		return
	}

	secure := IsSecureContext(r)
	cookiePath := GetCookiePath(baseURL, cluster)
	multiplexerCookiePath := getMultiplexerCookiePath(baseURL)
	multiplexerCluster := multiplexerCookieCluster(cluster)

	clearAuthTokenExpiryCookie(w, secure, cookiePath, sanitizedCluster)

	for i := 0; i < maxAuthTokenChunks; i++ {
		standardName := fmt.Sprintf("headlamp-auth-%s.%d", sanitizedCluster, i)
		if _, err := r.Cookie(standardName); i == 0 || err == nil {
			clearAuthTokenChunkCookie(w, secure, cookiePath, sanitizedCluster, i)
		}

		multiplexerName := fmt.Sprintf("headlamp-multiplexer-auth-%s.%d", multiplexerCluster, i)
		if _, err := r.Cookie(multiplexerName); i == 0 || err == nil {
			clearMultiplexerAuthTokenChunkCookie(
				w, secure, multiplexerCookiePath, multiplexerCluster, i)
		}
	}
}

func clearAuthTokenExpiryCookie(w http.ResponseWriter, secure bool, path, cluster string) {
	http.SetCookie(w, &http.Cookie{ //nolint:gosec // Secure is derived from request context.
		Name:     "headlamp-auth-expiry-" + cluster,
		Value:    "",
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteStrictMode,
		Path:     path,
		MaxAge:   -1,
		Expires:  time.Unix(1, 0),
	})
}

// MarkLoggedOut keeps a cluster from reading the shared token until its next
// login or set-token. markerID is the cluster's LogoutMarkerID.
func MarkLoggedOut(w http.ResponseWriter, r *http.Request, markerID, baseURL string) {
	if markerID == "" {
		return
	}

	// G124: Secure is set from IsSecureContext so localhost development still works;
	// HttpOnly and SameSite are set unconditionally.
	http.SetCookie(w, &http.Cookie{ //nolint:gosec // Secure attribute is dynamically set based on request context
		Name:     LogoutMarkerName(markerID),
		Value:    "1",
		HttpOnly: true,
		Secure:   IsSecureContext(r),
		SameSite: http.SameSiteStrictMode,
		Path:     GetCookiePath(baseURL, ""),
		MaxAge:   logoutMarkerMaxAge,
	})
}

// ClearLogoutMarker lifts the logout marker set by MarkLoggedOut. Called when
// the user picks a new identity for the cluster (login, set-token). markerID
// is the cluster's LogoutMarkerID.
func ClearLogoutMarker(w http.ResponseWriter, r *http.Request, markerID, baseURL string) {
	if markerID == "" {
		return
	}

	clearAuthCookie(w, IsSecureContext(r), GetCookiePath(baseURL, ""), LogoutMarkerName(markerID))
}

// LogoutMarkerID returns what the logout marker of a context is derived from:
// its kubeconfig file and the name it has there, which a rename leaves alone,
// or its own name when it does not come from a file. A NUL joins the file and
// the name, so a context name that has one gets no ID.
func LogoutMarkerID(kCtx *kubeconfig.Context) string {
	if kCtx == nil {
		return ""
	}

	if kCtx.KubeConfigContextName != "" {
		return kCtx.KubeConfigPath + "\x00" + kCtx.KubeConfigContextName
	}

	if strings.Contains(kCtx.Name, "\x00") {
		return ""
	}

	return kCtx.Name
}

// LogoutMarkerName returns the logout marker cookie name for a marker ID, or
// "" without one. It hashes the full ID: the markers share one path, so names
// that sanitize alike (prod.eu, prodeu) must not share a marker.
func LogoutMarkerName(markerID string) string {
	if markerID == "" {
		return ""
	}

	sum := sha256.Sum256([]byte(markerID))

	return logoutMarkerPrefix + hex.EncodeToString(sum[:8])
}

// SharedTokenKey derives the shared cookie key for an OIDC issuer + client-id.
func SharedTokenKey(issuer, clientID string) string {
	sum := sha256.Sum256([]byte(issuer + "\x00" + clientID))
	return hex.EncodeToString(sum[:8])
}

// SetSharedTokenCookie stores a token once, under headlamp-auth~shared-<key>,
// for every cluster whose kubeconfig resolves to key, with its session expiry
// next to it, as SetTokenCookie does for a cluster's own token. Like
// SetTokenCookie, an empty token stores nothing.
func SetSharedTokenCookie(
	w http.ResponseWriter,
	r *http.Request,
	key, token, baseURL string,
	sessionTTL int,
) error {
	if !sharedTokenKeyRegex.MatchString(key) {
		return errors.New("invalid shared token key")
	}

	if token == "" {
		return nil
	}

	secure := IsSecureContext(r)
	// Scoped to <baseURL>/clusters/: visible to every cluster.
	cookiePath := GetCookiePath(baseURL, "")
	namePrefix := sharedTokenCookiePrefix + key

	chunks, sizeErr := boundedAuthTokenChunks(token)
	setAuthTokenChunks(w, secure, cookiePath, namePrefix, chunks, sessionTTL)

	if sizeErr != nil {
		return sizeErr
	}

	expires := time.Now().Add(time.Duration(sessionTTL) * time.Second)
	setRequestSessionExpiry(r, expires)

	http.SetCookie(w, &http.Cookie{ //nolint:gosec // Secure is derived from request context.
		Name:     namePrefix + sharedTokenExpirySuffix,
		Value:    strconv.FormatInt(expires.Unix(), 10),
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteStrictMode,
		Path:     cookiePath,
		MaxAge:   sessionTTL,
		Expires:  expires,
	})

	return nil
}

// sharedTokenSessionExpiry returns the session expiry stored with the shared
// token of key.
func sharedTokenSessionExpiry(r *http.Request, key string) (time.Time, bool) {
	cookie, err := r.Cookie(sharedTokenCookiePrefix + key + sharedTokenExpirySuffix)
	if err != nil {
		return time.Time{}, false
	}

	seconds, err := strconv.ParseInt(cookie.Value, 10, 64)
	if err != nil || seconds <= 0 {
		return time.Time{}, false
	}

	return time.Unix(seconds, 0), true
}

// joinSharedToken makes a cluster read the shared token: its own cookies are
// cleared so a stale private token cannot shadow it, its WebSocket cookie too so
// the next WebSocket bootstrap copies the shared token, and its logout marker is
// lifted.
func joinSharedToken(w http.ResponseWriter, r *http.Request, kCtx *kubeconfig.Context, baseURL string) {
	if SanitizeClusterName(kCtx.Name) == "" {
		return
	}

	ClearTokenCookieBounded(w, r, kCtx.Name, baseURL)
	ClearLogoutMarker(w, r, LogoutMarkerID(kCtx), baseURL)
}

// StripSharedTokenCookies removes the shared token cookies from the Cookie
// header, which the cluster proxy forwards to the API server. It runs even
// with token broadcast off, as browsers keep the cookies until they expire.
func StripSharedTokenCookies(r *http.Request) {
	lines := r.Header.Values("Cookie")
	kept := make([]string, 0, len(lines))
	stripped := false

	for _, line := range lines {
		pairs := make([]string, 0, strings.Count(line, ";")+1)

		for _, pair := range strings.Split(line, ";") {
			pair = strings.TrimSpace(pair)
			if pair == "" {
				continue
			}

			name, _, _ := strings.Cut(pair, "=")
			if strings.HasPrefix(name, sharedTokenCookiePrefix) {
				stripped = true
				continue
			}

			pairs = append(pairs, pair)
		}

		if len(pairs) > 0 {
			kept = append(kept, strings.Join(pairs, "; "))
		}
	}

	if !stripped {
		return
	}

	r.Header.Del("Cookie")

	for _, line := range kept {
		r.Header.Add("Cookie", line)
	}
}

func boundedAuthTokenChunks(token string) ([]string, error) {
	chunks := splitToken(token, chunkSize)
	if len(chunks) > maxAuthTokenChunks {
		return nil, fmt.Errorf("authentication token exceeds the %d-cookie storage limit", maxAuthTokenChunks)
	}

	return chunks, nil
}

func clearAuthTokenChunkCookie(w http.ResponseWriter, secure bool, cookiePath, sanitizedCluster string, index int) {
	clearAuthCookie(w, secure, cookiePath, fmt.Sprintf("%s.%d", authTokenCookiePrefix(sanitizedCluster), index))
}

func authTokenCookiePrefix(sanitizedCluster string) string {
	return "headlamp-auth-" + sanitizedCluster
}

// setAuthTokenChunks writes chunks as <namePrefix>.<i> cookies and clears the
// chunk following the last one.
func setAuthTokenChunks(
	w http.ResponseWriter,
	secure bool,
	cookiePath, namePrefix string,
	chunks []string,
	sessionTTL int,
) {
	for i, chunk := range chunks {
		// G124: Secure is set from IsSecureContext so localhost development still works;
		// HttpOnly and SameSite are set unconditionally.
		cookie := &http.Cookie{ //nolint:gosec // Secure attribute is dynamically set based on request context
			Name:     fmt.Sprintf("%s.%d", namePrefix, i),
			Value:    chunk,
			HttpOnly: true,
			Secure:   secure,
			SameSite: http.SameSiteStrictMode,
			Path:     cookiePath,
			MaxAge:   sessionTTL,
		}

		http.SetCookie(w, cookie)
	}

	if len(chunks) < maxAuthTokenChunks {
		clearAuthCookie(w, secure, cookiePath, fmt.Sprintf("%s.%d", namePrefix, len(chunks)))
	}
}

func clearAuthCookie(w http.ResponseWriter, secure bool, cookiePath, name string) {
	// G124: Secure is set from IsSecureContext so localhost development still works;
	// HttpOnly and SameSite are set unconditionally.
	cookie := &http.Cookie{ //nolint:gosec // Secure attribute is dynamically set based on request context
		Name:     name,
		Value:    "",
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteStrictMode,
		Path:     cookiePath,
		MaxAge:   -1,
	}
	http.SetCookie(w, cookie)
}

func clearMultiplexerAuthTokenChunkCookie(
	w http.ResponseWriter, secure bool, cookiePath, sanitizedCluster string, index int,
) {
	// G124: Secure is set from IsSecureContext so localhost development still works.
	http.SetCookie(w, &http.Cookie{ //nolint:gosec // Same trust and scope as the corresponding token cookie.
		Name:     fmt.Sprintf("headlamp-multiplexer-auth-%s.%d", sanitizedCluster, index),
		Value:    "",
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteStrictMode,
		Path:     cookiePath,
		MaxAge:   -1,
	})
}

// dynamicOwnerCookieName stores the signed owner session for shared stateless
// clusters.
const (
	dynamicOwnerCookieName           = "headlamp-dynamic-owner"
	dynamicOwnerGenerationCookieName = "headlamp-dynamic-owner-generation"
)

// SetDynamicOwnerCookie stores a server-signed owner session. It is scoped to
// the whole application so stateless cluster, config, and WebSocket requests
// all present it; it never contains a login token.
func SetDynamicOwnerCookie(w http.ResponseWriter, r *http.Request, value, baseURL string, maxAge int) {
	http.SetCookie(w, &http.Cookie{ //nolint:gosec // Secure follows the request protocol for local HTTP development.
		Name:     dynamicOwnerCookieName,
		Value:    value,
		HttpOnly: true,
		Secure:   IsSecureContext(r),
		SameSite: http.SameSiteStrictMode,
		Path:     getApplicationCookiePath(baseURL),
		MaxAge:   maxAge,
	})
}

// GetDynamicOwnerCookie returns the signed owner session, if any.
func GetDynamicOwnerCookie(r *http.Request) string {
	cookie, err := r.Cookie(dynamicOwnerCookieName)
	if err != nil {
		return ""
	}

	return cookie.Value
}

// SetDynamicOwnerGenerationCookie binds newly issued owner sessions to the
// browser credential generation that started them. It is not authorization.
func SetDynamicOwnerGenerationCookie(
	w http.ResponseWriter, r *http.Request, value, baseURL string, maxAge int,
) {
	http.SetCookie(w, &http.Cookie{ //nolint:gosec // Secure follows the request protocol for local HTTP development.
		Name:     dynamicOwnerGenerationCookieName,
		Value:    value,
		HttpOnly: true,
		Secure:   IsSecureContext(r),
		SameSite: http.SameSiteStrictMode,
		Path:     getApplicationCookiePath(baseURL),
		MaxAge:   maxAge,
	})
}

// GetDynamicOwnerGenerationCookie returns the browser credential generation.
func GetDynamicOwnerGenerationCookie(r *http.Request) string {
	cookie, err := r.Cookie(dynamicOwnerGenerationCookieName)
	if err != nil {
		return ""
	}

	return cookie.Value
}

// ClearDynamicOwnerCookie removes the signed owner session the request carries.
func ClearDynamicOwnerCookie(w http.ResponseWriter, r *http.Request, baseURL string) {
	if GetDynamicOwnerCookie(r) == "" {
		return
	}

	ExpireDynamicOwnerCookie(w, r, baseURL)
}

// ExpireDynamicOwnerCookie removes any signed owner session, including one
// that SameSite rules omitted from a cross-site login callback.
func ExpireDynamicOwnerCookie(w http.ResponseWriter, r *http.Request, baseURL string) {
	http.SetCookie(w, &http.Cookie{ //nolint:gosec // Secure follows the request protocol for local HTTP development.
		Name:     dynamicOwnerCookieName,
		Value:    "",
		HttpOnly: true,
		Secure:   IsSecureContext(r),
		SameSite: http.SameSiteStrictMode,
		Path:     getApplicationCookiePath(baseURL),
		MaxAge:   -1,
	})
}

// getApplicationCookiePath returns the cookie path covering the whole
// application under baseURL.
func getApplicationCookiePath(baseURL string) string {
	trimmed := strings.Trim(baseURL, "/")
	if trimmed == "" {
		return "/"
	}

	return "/" + trimmed
}

func getMultiplexerCookiePath(baseURL string) string {
	trimmed := strings.Trim(baseURL, "/")
	if trimmed == "" {
		return "/wsMultiplexer"
	}

	return "/" + trimmed + "/wsMultiplexer"
}

func multiplexerCookieCluster(cluster string) string {
	sum := sha256.Sum256([]byte(cluster))

	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// SetIDTokenCookie sets an ID token cookie for a specific cluster.
// This is used for OIDC RP-initiated logout (id_token_hint parameter).
// The cookie path is restricted to the cluster's oidc-logout endpoint.
// Large ID tokens are split into chunks to avoid exceeding per-cookie size limits (~4KB).
func SetIDTokenCookie(
	w http.ResponseWriter,
	r *http.Request,
	cluster, idToken, baseURL string,
	sessionTTL int,
) error {
	if cluster == "" || idToken == "" {
		return nil
	}

	sanitizedCluster := SanitizeClusterName(cluster)
	if sanitizedCluster == "" {
		return nil
	}

	secure := IsSecureContext(r)

	cookiePath := GetOIDCLogoutCookiePath(baseURL, cluster)

	chunks, sizeErr := boundedIDTokenChunks(idToken)

	for i, chunk := range chunks {
		// G124: Secure is set from IsSecureContext so localhost development still works;
		// HttpOnly and SameSite are set unconditionally.
		cookie := &http.Cookie{ //nolint:gosec // Secure attribute is dynamically set based on request context
			Name:     fmt.Sprintf("headlamp-id-token-%s.%d", sanitizedCluster, i),
			Value:    chunk,
			HttpOnly: true,
			Secure:   secure,
			SameSite: http.SameSiteStrictMode,
			Path:     cookiePath,
			MaxAge:   sessionTTL,
		}

		http.SetCookie(w, cookie)
	}

	if len(chunks) < maxIDTokenChunks {
		clearIDTokenChunkCookie(w, secure, cookiePath, sanitizedCluster, len(chunks))
	}

	return sizeErr
}

func boundedIDTokenChunks(idToken string) ([]string, error) {
	chunks := splitToken(idToken, chunkSize)
	if len(chunks) > maxIDTokenChunks {
		return nil, fmt.Errorf("ID token exceeds the %d-cookie storage limit", maxIDTokenChunks)
	}

	return chunks, nil
}

// GetIDTokenFromCookie retrieves the ID token cookie for a specific cluster.
// Supports chunked cookies for large ID tokens.
func GetIDTokenFromCookie(r *http.Request, cluster string) (string, error) {
	sanitizedCluster := SanitizeClusterName(cluster)
	if sanitizedCluster == "" {
		return "", errors.New("invalid cluster name")
	}

	// Check for chunked cookies
	var idToken strings.Builder

	for i := 0; i < maxIDTokenChunks; i++ {
		cookie, err := r.Cookie(fmt.Sprintf("headlamp-id-token-%s.%d", sanitizedCluster, i))
		if err != nil {
			break
		}

		if cookie.Value == "" {
			break
		}

		idToken.WriteString(cookie.Value)
	}

	if idToken.Len() > 0 {
		return idToken.String(), nil
	}

	return "", http.ErrNoCookie
}

// ClearIDTokenCookie clears the ID token cookie for a specific cluster.
// Chunk zero is always invalidated, even when the request path hides the cookies.
func ClearIDTokenCookie(w http.ResponseWriter, r *http.Request, cluster, baseURL string) {
	sanitizedCluster := SanitizeClusterName(cluster)
	if sanitizedCluster == "" {
		return
	}

	secure := IsSecureContext(r)

	cookiePath := GetOIDCLogoutCookiePath(baseURL, cluster)

	for index := 0; index < maxIDTokenChunks; index++ {
		if _, err := r.Cookie(fmt.Sprintf("headlamp-id-token-%s.%d", sanitizedCluster, index)); index > 0 && err != nil {
			continue
		}

		clearIDTokenChunkCookie(w, secure, cookiePath, sanitizedCluster, index)
	}
}

func clearIDTokenChunkCookie(
	w http.ResponseWriter,
	secure bool,
	cookiePath, sanitizedCluster string,
	index int,
) {
	// G124: Secure is set from IsSecureContext so localhost development still works;
	// HttpOnly and SameSite are set unconditionally.
	cookie := &http.Cookie{ //nolint:gosec // Secure attribute is dynamically set based on request context
		Name:     fmt.Sprintf("headlamp-id-token-%s.%d", sanitizedCluster, index),
		Value:    "",
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteStrictMode,
		Path:     cookiePath,
		MaxAge:   -1,
	}
	http.SetCookie(w, cookie)
}

// splitToken splits a token into chunks of a given size.
func splitToken(token string, size int) []string {
	var chunks []string

	for i := 0; i < len(token); i += size {
		end := i + size
		if end > len(token) {
			end = len(token)
		}

		chunks = append(chunks, token[i:end])
	}

	return chunks
}
