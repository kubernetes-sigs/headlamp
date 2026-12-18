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
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	// chunkSize is the size of each token chunk, less than 4KB because of the size limit.
	chunkSize        = 3800
	authChangeHeader = "X-Headlamp-Auth-Changed"
	// maxIDTokenChunks bounds the ID-token-for-logout cookie (see SetIDTokenCookie), the
	// separate, deployment-agnostic cookie namespace RP-initiated logout uses to remember the
	// id_token_hint across refreshes. It does not share maxTokenChunks/maxTrackedTokenChunks
	// below: those bound and trust-track the headlamp-auth-* session cookie this file's own
	// SetTokenCookie/ClearTokenCookie/tokenCookieMetadata machinery manages, which the ID-token
	// cookie is intentionally kept separate from.
	maxIDTokenChunks = 16
	// maxSanitizedClusterNamePrefixLen bounds the human-readable prefix SanitizeClusterName
	// keeps from the cluster name, before it appends the hash suffix that makes the result
	// unique. It does not bound the hash suffix itself.
	maxSanitizedClusterNamePrefixLen = 50
	// clusterNameHashBytes is the length of the hash suffix SanitizeClusterName appends, taken
	// from the front of a SHA-256 digest. At 128 bits, an accidental collision between two
	// different cluster names is not a practical concern (unlike a 32- or 64-bit checksum,
	// where the input space of arbitrary cluster names makes one essentially guaranteed over
	// enough distinct clusters); this is a cookie name, not a cryptographic commitment, so the
	// full 256 bits of SHA-256 would be unnecessary length for no further resistance that matters
	// here.
	clusterNameHashBytes = 16
	// authCookieNamePrefix and idTokenCookieNamePrefix are two of the prefixes every cookie
	// this package sets begins with. Anything forwarding a caller's own Cookie header to a
	// destination outside Headlamp's own cluster proxying (see FilterAuthCookies) uses both to
	// find Headlamp's own session cookies without also stripping cookies the caller attached
	// for its own purposes. multiplexerAuthCookieNamePrefix, below, is scoped to the
	// /wsMultiplexer path and so never reaches FilterAuthCookies' callers in the first place.
	authCookieNamePrefix = "headlamp-auth-"
	// idTokenCookieNamePrefix names the RP-initiated-logout ID-token cookie SetIDTokenCookie
	// sets (see id_token_hint): a second, separately-prefixed cookie family FilterAuthCookies
	// must also strip, since it carries a raw OIDC ID token just as sensitive as the auth cookie.
	idTokenCookieNamePrefix = "headlamp-id-token-" //nolint:gosec // Cookie name prefix, not a credential value
	// multiplexerAuthCookieNamePrefix is the WebSocket multiplexer's own, separately
	// root/baseURL-scoped copy of the chunked auth cookie (see setMultiplexerTokenCookieChunks
	// and GetTokenFromCookie): the ordinary cookie's path never matches /wsMultiplexer.
	multiplexerAuthCookieNamePrefix = "headlamp-multiplexer-auth-"
	chunkCountCookiePrefix          = authCookieNamePrefix + "chunks-"
	// cookieScopeCluster and cookieScopeDeployment are the two values the chunk-count
	// metadata's scope field can record (see SetTokenCookie and tokenCookieMetadata).
	cookieScopeCluster    = "cluster"
	cookieScopeDeployment = "deployment"
	// minClearedCookieChunks is the minimum number of chunk indices ClearTokenCookie always
	// clears, regardless of whether the current request's path can see that many chunks already
	// set. See ClearTokenCookie's doc comment for why visibility cannot be relied on here.
	//
	// It is set equal to maxTokenChunks -- not just a generous-looking guess -- because the two
	// must agree as a fallback for cookies issued before chunk-count metadata was introduced.
	// New cookies use their metadata to clear every chunk regardless of the request path.
	minClearedCookieChunks = maxTokenChunks
	// maxTokenChunks bounds how many chunks SetTokenCookie will ever split a token into when
	// useDeploymentScope applies -- about 19KB at chunkSize bytes each. This is tighter than
	// maxTrackedTokenChunks because ClearTokenCookie's floor (minClearedCookieChunks) must
	// guarantee full cleanup for a cookie whose scope can change between logins (narrow to wide
	// or back), which only a deployment-scoped cookie's cross-scope migration actually needs.
	maxTokenChunks = 5
	// maxTrackedTokenChunks bounds every chunk count this package will ever store or trust,
	// cluster-scoped tokens included -- about 76KB at chunkSize bytes each, comfortably past
	// the 64KiB docs/installation/in-cluster/oidc.md documents needing ingress buffer tuning
	// for. It serves two purposes that must share one number: it is the largest token
	// SetTokenCookie will accept for a cluster-scoped cookie (see its oversized-token check),
	// and it is the largest chunk count tokenCookieMetadata will trust from a cookie. If those
	// two disagreed, a token SetTokenCookie legitimately stored could record a chunk count its
	// own metadata read back as untrustworthy (see tokenCookieMetadata), silently losing the
	// exact-count guarantee for a token that was never rejected -- precisely the stale-tail
	// risk the metadata mechanism exists to close. It also bounds how many cleanup headers
	// ClearTokenCookie will generate from client-supplied cookies it cannot otherwise trust the
	// size of, which is the DoS concern this constant was first introduced for.
	maxTrackedTokenChunks = 20
	// maxLegacyAuthTokenChunks bounds readChunkedCookie's reassembly loop ONLY when reading the
	// legacy, pre-rollout cookie name (see legacySanitizedClusterName). Those cookies predate the
	// chunk-count metadata mechanism entirely -- metadata is never present for them -- and were
	// written by this package's previous implementation, whose own chunk cap was 32, not
	// maxTrackedTokenChunks's 20. A legacy session that happened to use 21-32 chunks is exactly
	// the case GetTokenFromCookie's legacy fallback exists to keep working across the upgrade
	// (see its doc comment); capping that read at the new, tighter maxTrackedTokenChunks would
	// silently truncate such a session's token on every request after the upgrade instead of
	// reassembling it, breaking authentication for no reason the metadata mechanism was meant to
	// guard against. It is still a small, fixed bound, so the DoS concern maxTrackedTokenChunks
	// exists for (see readChunkedCookie) is unaffected by the slightly higher ceiling.
	maxLegacyAuthTokenChunks = 32
)

// GetCookiePath returns the cookie path for an auth cookie. When useDeploymentScope is true, the
// cookie is scoped to the whole deployment rather than to this one cluster; otherwise it is
// scoped to this cluster alone, as every cookie was before --oidc-use-impersonation existed.
//
// The broader scope exists because some routes that must authenticate the OIDC identity for
// impersonation -- the WebSocket multiplexer and node drain -- are not themselves cluster-scoped
// paths, so a browser would never attach a per-cluster cookie to them. Callers pass true only
// when impersonation applies to this specific cluster, not unconditionally: with it, every
// request carries every cluster's token chunks, so applying it to every OIDC deployment
// (impersonation or not) would grow the Cookie header with each additional cluster a user logs
// into, risking "431 Request Header Fields Too Large" from an ingress or load balancer in front
// of Headlamp, in deployments that never asked for impersonation at all.
func GetCookiePath(baseURL, cluster string, useDeploymentScope bool) string {
	cluster = escapeCookiePathSegment(cluster)
	prefix := ""

	if baseURL != "" {
		prefix = "/" + strings.Trim(baseURL, "/")
	}

	if useDeploymentScope {
		return prefix + "/"
	}

	return prefix + "/clusters/" + cluster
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

// SanitizeClusterName returns a cookie-name-safe identifier for cluster. The human-readable
// part alone is not unique: punctuation is stripped and the result is truncated, so two
// differently named clusters (for example "prod.a" and "prod!a") can produce the same prefix.
// A hash of the full, original name is appended so two different clusters cannot collide on the
// same cookie name -- which matters because cookies now share one path (see GetCookiePath)
// instead of one per cluster, so a name collision would let one cluster's request read another
// cluster's token. An input that sanitizes to nothing (including the empty string) still
// returns "", preserving callers' existing "invalid cluster name" check.
func SanitizeClusterName(cluster string) string {
	// Only allow alphanumeric characters, hyphens, and underscores.
	reg := regexp.MustCompile(`[^a-zA-Z0-9\-_]`)
	sanitized := reg.ReplaceAllString(cluster, "")

	if sanitized == "" {
		return ""
	}

	if len(sanitized) > maxSanitizedClusterNamePrefixLen {
		sanitized = sanitized[:maxSanitizedClusterNamePrefixLen]
	}

	sum := sha256.Sum256([]byte(cluster))

	return fmt.Sprintf("%s-%x", sanitized, sum[:clusterNameHashBytes])
}

// hashSuffixPattern matches the shape SanitizeClusterName's output always has: some prefix,
// a hyphen, then exactly clusterNameHashBytes bytes of lowercase hex (see clusterNameHashBytes).
var hashSuffixPattern = regexp.MustCompile(`-[0-9a-f]{32}$`)

// legacySanitizedClusterName returns the cookie-name identifier this package used before
// SanitizeClusterName appended a hash suffix. It exists only so ClearTokenCookie can also clear
// a cookie a client's browser may still be holding under that earlier format.
//
// If cluster's name alone (with no hash suffix) already has the exact shape SanitizeClusterName's
// output has -- some prefix, a hyphen, then clusterNameHashBytes of hex -- this returns "" instead
// of that name. Without this check, a cluster deliberately named like another cluster's
// SanitizeClusterName output (say, B named "main-0d6e4079e36703ebd37c00722f5891d2") would have
// legacySanitizedClusterName(B) collide with SanitizeClusterName("main"): reading or clearing B's
// cookie would then read or clear "main"'s current cookie instead, across a cluster boundary this
// package exists to keep separate. Legitimate legacy cookies essentially never have this shape, so
// losing the legacy-cookie fallback for that one, specially-crafted name is an acceptable trade for
// closing the collision.
func legacySanitizedClusterName(cluster string) string {
	reg := regexp.MustCompile(`[^a-zA-Z0-9\-_]`)
	sanitized := reg.ReplaceAllString(cluster, "")

	if len(sanitized) > maxSanitizedClusterNamePrefixLen {
		sanitized = sanitized[:maxSanitizedClusterNamePrefixLen]
	}

	if hashSuffixPattern.MatchString(sanitized) {
		return ""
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

// SetTokenCookie sets an authentication cookie for a specific cluster. useDeploymentScope widens
// the cookie's path to the whole deployment instead of just this cluster; pass true only when
// impersonation applies to this cluster (see GetCookiePath).
//
// A non-nil error means no new cookie was set. In particular, oversized deployment-scoped tokens are
// rejected before ClearTokenCookie runs, so an existing cookie is left intact. Callers must not
// report a successful login/token-set when this returns an error, because the requested token did
// not take effect and the previous session (or no session at all) remains active.
func SetTokenCookie(
	w http.ResponseWriter, r *http.Request, cluster, token, baseURL string, sessionTTL int,
	useDeploymentScope bool,
) error {
	if cluster == "" || token == "" {
		return errors.New("cluster and token must not be empty")
	}

	sanitizedCluster := SanitizeClusterName(cluster)
	if sanitizedCluster == "" {
		return errors.New("invalid cluster name")
	}

	// if token is larger than maxCookieSize, split it into multiple cookies
	chunks := splitToken(token, chunkSize)

	// Deployment-scoped cookies get the tighter maxTokenChunks bound, since that is what
	// ClearTokenCookie's floor can unconditionally guarantee clearing for a cookie whose scope
	// can change between logins (see maxTokenChunks). Cluster-scoped cookies get the larger
	// maxTrackedTokenChunks bound instead of no bound at all: that is the most this package will
	// ever write chunk-count metadata for (see maxTrackedTokenChunks), so storing more here
	// would write metadata tokenCookieMetadata could not later trust, reintroducing the very
	// stale-tail risk the metadata exists to close -- just for an oversized cluster-scoped token
	// instead of a deployment-scoped one.
	maxChunksForScope := maxTrackedTokenChunks
	if useDeploymentScope {
		maxChunksForScope = maxTokenChunks
	}

	if len(chunks) > maxChunksForScope {
		// Rejected rather than stored: storing it partially (or with metadata this package
		// cannot later trust) would be worse than not storing it, since GetTokenFromCookie
		// would silently return a truncated, invalid token.
		return fmt.Errorf("OIDC token for cluster %q needs more cookie chunks than the %d this "+
			"package supports for its scope", cluster, maxChunksForScope)
	}

	ClearTokenCookie(w, r, cluster, baseURL)

	secure := IsSecureContext(r)
	path := GetCookiePath(baseURL, cluster, useDeploymentScope)
	expires := time.Now().Add(time.Duration(sessionTTL) * time.Second)
	setRequestSessionExpiry(r, expires)

	for i, chunk := range chunks {
		// G124: Secure is set from IsSecureContext so localhost development still works;
		// HttpOnly and SameSite are set unconditionally.
		cookie := &http.Cookie{ //nolint:gosec // Secure attribute is dynamically set based on request context
			Name:     fmt.Sprintf("%s%s.%d", authCookieNamePrefix, sanitizedCluster, i),
			Value:    chunk,
			HttpOnly: true,
			Secure:   secure,
			SameSite: http.SameSiteStrictMode,
			Path:     path,
			MaxAge:   sessionTTL,
		}

		http.SetCookie(w, cookie)
	}

	scope := cookieScopeCluster
	if useDeploymentScope {
		scope = cookieScopeDeployment
	}

	setMultiplexerTokenCookieChunks(w, r, cluster, chunks, baseURL, sessionTTL, expires)
	setAuthTokenExpiryCookie(w, secure, path, sanitizedCluster, expires)
	setChunkCountCookie(w, secure, path, sanitizedCluster, scope, len(chunks), sessionTTL)

	return nil
}

// setChunkCountCookie records how many chunks SetTokenCookie wrote and under which scope, so
// ClearTokenCookie and tokenCookieMetadata can trust an exact count for this login instead of
// blindly clearing or reading up to the package's widest bound.
//
// path matches the real chunks' own path (not unconditionally the deployment-wide one): a
// deployment that never uses --oidc-use-impersonation must not gain an extra deployment-wide
// cookie per cluster a user logs into, which is exactly the unconditional-width problem
// useDeploymentScope exists to avoid (see GetCookiePath). A narrow-scoped login's metadata is
// therefore itself narrow-scoped, falling back to the pre-metadata floor-and-visibility
// clearing for that cluster -- acceptable since maxTokenChunks's cap (and so the need for an
// exact count) is also only enforced when useDeploymentScope applies.
func setChunkCountCookie(
	w http.ResponseWriter, secure bool, path, sanitizedCluster, scope string, chunkCount, sessionTTL int,
) {
	// G124: Secure is set from IsSecureContext so localhost development still works;
	// HttpOnly and SameSite are set unconditionally.
	http.SetCookie(w, &http.Cookie{ //nolint:gosec // Secure attribute is dynamically set based on request context
		Name:     chunkCountCookieName(sanitizedCluster),
		Value:    fmt.Sprintf("%s:%d", scope, chunkCount),
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteStrictMode,
		Path:     path,
		MaxAge:   sessionTTL,
	})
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

	if len(chunks) < maxLegacyAuthTokenChunks {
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
		w.Header().Set(authChangeHeader, "1")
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
			Path:     GetCookiePath(baseURL, cluster, false),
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

// ClearMultiplexerOwnerCookie removes both direct-route and multiplexer
// variants when a browser returns to a trusted global connection.
func ClearMultiplexerOwnerCookie(
	w http.ResponseWriter,
	r *http.Request,
	cluster, baseURL string,
) {
	clusterHash := multiplexerCookieCluster(cluster)
	secure := IsSecureContext(r)

	w.Header().Set(authChangeHeader, "1")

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
			Path:     GetCookiePath(baseURL, cluster, false),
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
		Path:     GetCookiePath(baseURL, cluster, false),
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
		Path:     GetCookiePath(baseURL, cluster, false),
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

// IsDeploymentScopedTokenCookie reports whether the cookie metadata records a deployment-scoped
// session for cluster. The metadata doubles as a one-time migration marker for impersonation:
// once a cluster-scoped session has been promoted, subsequent requests do not reissue its token.
func IsDeploymentScopedTokenCookie(r *http.Request, cluster string) bool {
	sanitizedCluster := SanitizeClusterName(cluster)
	if sanitizedCluster == "" {
		return false
	}

	scope, _, ok := tokenCookieMetadata(r, sanitizedCluster)

	return ok && scope == cookieScopeDeployment
}

func chunkCountCookieName(sanitizedName string) string {
	return chunkCountCookiePrefix + sanitizedName
}

func tokenCookieMetadata(r *http.Request, sanitizedName string) (string, int, bool) {
	cookie, err := r.Cookie(chunkCountCookieName(sanitizedName))
	if err != nil {
		return "", 0, false
	}

	scope, count, ok := strings.Cut(cookie.Value, ":")
	if !ok || (scope != cookieScopeDeployment && scope != cookieScopeCluster) {
		return "", 0, false
	}

	chunks, err := strconv.Atoi(count)
	if err != nil || chunks < 1 || chunks > maxTrackedTokenChunks {
		return "", 0, false
	}

	return scope, chunks, true
}

// maxTrackedChunkCount returns the larger of the current and legacy cookie names' recorded
// chunk counts, or 0 if neither has metadata. ClearTokenCookie uses this, instead of either
// name's count alone, because either one could be the name actually in use.
func maxTrackedChunkCount(r *http.Request, sanitizedName, legacySanitizedName string) int {
	_, currentCount, currentHasMetadata := tokenCookieMetadata(r, sanitizedName)

	count := 0
	if currentHasMetadata {
		count = currentCount
	}

	if legacySanitizedName == "" {
		return count
	}

	_, legacyCount, legacyHasMetadata := tokenCookieMetadata(r, legacySanitizedName)
	if legacyHasMetadata && legacyCount > count {
		count = legacyCount
	}

	return count
}

// GetTokenFromCookie retrieves an authentication cookie for a specific cluster. If no cookie
// exists under the current, hash-suffixed name (see SanitizeClusterName), it falls back to the
// pre-rollout name: that hash suffix changed every cookie's name the moment this package started
// appending it, even for a deployment where impersonation is off and nothing about the cookie's
// path changed, so without this fallback every existing browser session would be logged out by
// the upgrade alone. ClearTokenCookie clears a legacy cookie once a fresh login is set, so this
// fallback is only ever needed for a session that predates that first login after the upgrade.
func GetTokenFromCookie(r *http.Request, cluster string) (string, error) {
	sanitizedCluster := SanitizeClusterName(cluster)
	if sanitizedCluster == "" {
		return "", errors.New("invalid cluster name")
	}

	// The WebSocket cookie is root/baseURL-scoped, while the ordinary cookie is
	// restricted to /clusters/<cluster>. Prefer the ordinary cookie on cluster
	// requests and use the multiplexer cookie when the request is /wsMultiplexer.
	for _, prefix := range []string{authCookieNamePrefix, multiplexerAuthCookieNamePrefix} {
		cookieCluster := sanitizedCluster
		if prefix == multiplexerAuthCookieNamePrefix {
			cookieCluster = multiplexerCookieCluster(cluster)
		}

		if token := readChunkedCookie(r, prefix, cookieCluster, maxTrackedTokenChunks); token != "" {
			return token, nil
		}
	}

	legacySanitized := legacySanitizedClusterName(cluster)
	if legacySanitized != "" {
		// maxLegacyAuthTokenChunks, not maxTrackedTokenChunks: see its own doc comment.
		if token := readChunkedCookie(r, authCookieNamePrefix, legacySanitized, maxLegacyAuthTokenChunks); token != "" {
			return token, nil
		}
	}

	return "", nil
}

// readChunkedCookie reassembles the chunks of one cookie name, as written by SetTokenCookie's
// chunking loop, returning "" if none are present. maxChunks bounds the loop; callers pass
// maxTrackedTokenChunks for the current cookie name and maxLegacyAuthTokenChunks for the legacy
// one (see that constant's doc comment for why they differ).
//
// The loop is bounded unconditionally, not only when hasMetadata: a legitimate token set by
// SetTokenCookie is never chunked past maxTrackedTokenChunks in the first place (see
// maxChunksForScope), so bounding the current name's read at that same number never truncates
// one. Without any bound, an unauthenticated caller with no metadata cookie at all -- so
// hasMetadata is false and the loop's only other exits are an r.Cookie miss or an empty value,
// both of which the caller fully controls by how many chunk cookies it sends -- could supply
// thousands of sequential, non-empty chunk cookies and force a correspondingly large number of
// r.Cookie lookups (each re-scanning the parsed Cookie header) before this package has verified
// anything about the caller at all.
//
// prefix distinguishes the ordinary cookie name from the WebSocket multiplexer's separate,
// root-scoped copy (see GetTokenFromCookie): chunk-count metadata is written once per
// SetTokenCookie call and applies to both, since they are always chunked from the same token.
func readChunkedCookie(r *http.Request, prefix, sanitizedName string, maxChunks int) string {
	var token strings.Builder

	_, count, hasMetadata := tokenCookieMetadata(r, sanitizedName)
	for i := 0; i < maxChunks; i++ {
		if hasMetadata && i >= count {
			break
		}

		cookie, err := r.Cookie(fmt.Sprintf("%s%s.%d", prefix, sanitizedName, i))
		if err != nil {
			if hasMetadata {
				return ""
			}

			break
		}

		if cookie.Value == "" {
			break
		}

		token.WriteString(cookie.Value)
	}

	return token.String()
}

// ClearTokenCookie clears an authentication cookie for a specific cluster, at both cookie name
// formats this package has used (see legacySanitizedClusterName) and both path scopes (see
// GetCookiePath). Since useDeploymentScope can differ between one login and the next -- an
// operator can turn --oidc-use-impersonation on or off, and the same cluster can be reached
// through a non-impersonated and an impersonated context -- a cookie may exist under either
// scope regardless of the current setting. Cookies are matched by name and path together, so a
// stale one would otherwise never be cleared; left behind, it would keep shadowing a freshly
// issued cookie of the same name, since browsers send the more path-specific of two same-named
// cookies first and GetTokenFromCookie reads only that first match.
//
// It cannot rely purely on r.Cookie() to discover how many chunks exist: that only sees cookies
// whose Path matches the CURRENT request's path, so a caller on a deployment-wide route (for
// example /oidc-callback, where a fresh login is set) can never see a stale cluster-scoped cookie.
// The chunk-count metadata records the exact count for new cookies, at the same path the real
// chunks themselves used (see SetTokenCookie), so it is visible wherever they would be; the
// minimum floor and visibility check also clean up cookies issued before metadata existed. The
// scan is capped at maxLegacyAuthTokenChunks (not the tighter maxTrackedTokenChunks) so visible
// client-supplied cookies cannot expand cleanup work or response headers beyond that bound,
// while still reaching every chunk a legacy, pre-rollout cookie (see legacySanitizedClusterName)
// could have been written with -- otherwise a legacy session above maxTrackedTokenChunks chunks
// would have its tail left behind on logout instead of cleared.
//
// The blind floor only applies to the cluster-scoped path, not the deployment-wide one. The
// deployment-wide path (see GetCookiePath) is always "/" under baseURL, which every Headlamp
// route -- including this one -- is itself mounted under, so a cookie set at that path is by
// construction always a prefix-match for the current request and therefore always visible to
// r.Cookie(), never blind the way a cluster-scoped cookie can be from a deployment-wide route.
// Floor-clearing it anyway would add response-header bytes on every single login (even a fresh
// one with nothing to clear at either scope) for a blind spot that path never actually has; with
// a sizeable ID token and its own logout-hint cookie in the same response, that unconditional
// floor could by itself push a login response past an upstream's response-header buffer.
func ClearTokenCookie(w http.ResponseWriter, r *http.Request, cluster, baseURL string) {
	sanitizedCluster := SanitizeClusterName(cluster)
	if sanitizedCluster == "" {
		return
	}

	legacySanitized := legacySanitizedClusterName(cluster)
	secure := IsSecureContext(r)
	deploymentPath := GetCookiePath(baseURL, cluster, true)
	clusterPath := GetCookiePath(baseURL, cluster, false)
	trackedChunkCount := maxTrackedChunkCount(r, sanitizedCluster, legacySanitized)

	clearAuthTokenChunkCookies(
		w, r, secure, sanitizedCluster, legacySanitized, deploymentPath, clusterPath,
		trackedChunkCount, multiplexerCookieCluster(cluster), getMultiplexerCookiePath(baseURL),
	)

	clear := func(name, path string) {
		// G124: Secure is set from IsSecureContext so localhost development still works;
		// HttpOnly and SameSite are set unconditionally.
		http.SetCookie(w, &http.Cookie{ //nolint:gosec // Secure attribute is dynamically set based on request context
			Name:     name,
			Value:    "",
			HttpOnly: true,
			Secure:   secure,
			SameSite: http.SameSiteStrictMode,
			Path:     path,
			MaxAge:   -1,
		})
	}

	metadataNames := []string{chunkCountCookieName(sanitizedCluster)}

	if legacySanitized != "" {
		if legacyMetadataName := chunkCountCookieName(legacySanitized); legacyMetadataName != metadataNames[0] {
			metadataNames = append(metadataNames, legacyMetadataName)
		}
	}

	metadataVisible := false

	for _, name := range metadataNames {
		if _, err := r.Cookie(name); err == nil {
			metadataVisible = true
			break
		}
	}

	// Cleared at both scopes, matching the write side's path (not unconditionally the
	// deployment-wide one): the metadata for a given login could be at either path depending
	// on whether that login used useDeploymentScope, the same reason the real chunks above
	// are cleared at both. As above, the deployment-wide path is skipped when nothing indicates
	// a metadata cookie could be there; the cluster-scoped path keeps its unconditional clear.
	for _, name := range metadataNames {
		if metadataVisible {
			clear(name, deploymentPath)
		}

		clear(name, clusterPath)
	}

	// Cleared at both scopes, for the same reason the metadata cookie above is: this cookie's
	// own name never varies by scope, only its path does, so a prior login could have left it
	// at either one. As above, the deployment-wide path is skipped when nothing indicates an
	// expiry cookie could be there; the cluster-scoped path keeps its unconditional clear.
	if _, err := r.Cookie("headlamp-auth-expiry-" + sanitizedCluster); err == nil {
		clearAuthTokenExpiryCookie(w, secure, deploymentPath, sanitizedCluster)
	}

	clearAuthTokenExpiryCookie(w, secure, clusterPath, sanitizedCluster)
}

// clearAuthTokenChunkCookies is ClearTokenCookie's own loop over every tracked or visible token
// chunk index, clearing the current name, the legacy-unsuffixed name, and the multiplexer's own
// separately-scoped copy at both the deployment-wide and cluster-scoped paths, following the
// same visibility/floor rules ClearTokenCookie's own doc comment explains.
func clearAuthTokenChunkCookies(
	w http.ResponseWriter, r *http.Request, secure bool,
	sanitizedCluster, legacySanitized, deploymentPath, clusterPath string,
	trackedChunkCount int,
	multiplexerCluster, multiplexerCookiePath string,
) {
	clear := func(name, path string) {
		// G124: Secure is set from IsSecureContext so localhost development still works;
		// HttpOnly and SameSite are set unconditionally.
		http.SetCookie(w, &http.Cookie{ //nolint:gosec // Secure attribute is dynamically set based on request context
			Name:     name,
			Value:    "",
			HttpOnly: true,
			Secure:   secure,
			SameSite: http.SameSiteStrictMode,
			Path:     path,
			MaxAge:   -1,
		})
	}

	for i := 0; i < maxLegacyAuthTokenChunks; i++ {
		currentName := fmt.Sprintf("%s%s.%d", authCookieNamePrefix, sanitizedCluster, i)

		names := []string{currentName}
		visible := false

		if _, err := r.Cookie(currentName); err == nil {
			visible = true
		}

		if legacySanitized != "" {
			legacyName := fmt.Sprintf("%s%s.%d", authCookieNamePrefix, legacySanitized, i)
			if _, err := r.Cookie(legacyName); err == nil {
				visible = true
			}

			if legacyName != currentName {
				names = append(names, legacyName)
			}
		}

		withinTracked := i < trackedChunkCount

		if i >= minClearedCookieChunks && !withinTracked && !visible {
			// Past the fallback floor and every tracked chunk, with nothing visible at this
			// index under either name. The cluster-scoped path's own floor ends here too: with
			// nothing visible and nothing tracked, there is nothing left to blindly clear there
			// either.
			break
		}

		for _, name := range names {
			// The deployment-wide path is never blind (see this function's doc comment), so it
			// only needs clearing when something actually indicates a cookie could be there.
			if visible || withinTracked {
				clear(name, deploymentPath)
			}

			// The cluster-scoped path can be blind from a deployment-wide route, so it keeps
			// the unconditional floor through minClearedCookieChunks regardless of visibility.
			clear(name, clusterPath)
		}

		// The multiplexer's own, separately root/baseURL-scoped cookie copy (see
		// setMultiplexerTokenCookieChunks) is never blind the way the cluster-scoped path can
		// be -- its path is always a prefix of every request this package handles -- so it only
		// needs clearing when something actually indicates a chunk could be there.
		multiplexerName := fmt.Sprintf("%s%s.%d", multiplexerAuthCookieNamePrefix, multiplexerCluster, i)
		if _, err := r.Cookie(multiplexerName); visible || withinTracked || err == nil {
			clear(multiplexerName, multiplexerCookiePath)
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

func clearAuthTokenChunkCookie(w http.ResponseWriter, secure bool, cookiePath, sanitizedCluster string, index int) {
	// G124: Secure is set from IsSecureContext so localhost development still works;
	// HttpOnly and SameSite are set unconditionally.
	cookie := &http.Cookie{ //nolint:gosec // Secure attribute is dynamically set based on request context
		Name:     fmt.Sprintf("headlamp-auth-%s.%d", sanitizedCluster, index),
		Value:    "",
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteStrictMode,
		Path:     cookiePath,
		MaxAge:   -1,
	}
	http.SetCookie(w, cookie)
}

// ClearTokenCookieBounded invalidates chunk zero and clears other visible chunks.
// Unsent suffixes expire naturally and cannot be read without chunk zero.
func ClearTokenCookieBounded(w http.ResponseWriter, r *http.Request, cluster, baseURL string) {
	sanitizedCluster := SanitizeClusterName(cluster)
	if sanitizedCluster == "" {
		return
	}

	secure := IsSecureContext(r)
	cookiePath := GetCookiePath(baseURL, cluster, false)
	multiplexerCookiePath := getMultiplexerCookiePath(baseURL)
	multiplexerCluster := multiplexerCookieCluster(cluster)

	clearAuthTokenExpiryCookie(w, secure, cookiePath, sanitizedCluster)

	for i := 0; i < maxLegacyAuthTokenChunks; i++ {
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

func boundedAuthTokenChunks(token string) ([]string, error) {
	chunks := splitToken(token, chunkSize)
	if len(chunks) > maxLegacyAuthTokenChunks {
		return nil, fmt.Errorf("authentication token exceeds the %d-cookie storage limit", maxLegacyAuthTokenChunks)
	}

	return chunks, nil
}

// FilterAuthCookies returns the cookies on r other than Headlamp's own auth cookies (see
// SetTokenCookie). It is for handlers that forward a caller's Cookie header to a destination
// outside Headlamp's own cluster proxying -- where Headlamp's session cookies must never be
// forwarded, since they are scoped to the whole deployment and can carry every cluster's token,
// but a caller's own, unrelated cookies for that destination may legitimately need to be.
func FilterAuthCookies(r *http.Request) []*http.Cookie {
	cookies := r.Cookies()
	filtered := make([]*http.Cookie, 0, len(cookies))

	for _, cookie := range cookies {
		if strings.HasPrefix(cookie.Name, authCookieNamePrefix) || strings.HasPrefix(cookie.Name, idTokenCookieNamePrefix) {
			continue
		}

		filtered = append(filtered, cookie)
	}

	return filtered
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
			Name:     fmt.Sprintf(idTokenCookieNamePrefix+"%s.%d", sanitizedCluster, i),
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

// GetIDTokenFromCookie retrieves the ID token cookie for a specific cluster. If no cookie exists
// under the current, hash-suffixed name (see SanitizeClusterName), it falls back to the
// pre-rollout name -- the same fallback GetTokenFromCookie uses for the auth cookie, and for the
// same reason: SanitizeClusterName's hash suffix changed every cookie name this package sets,
// including this ID-token-for-logout cookie's, so a session that logged in (and so received this
// cookie) before that rollout would otherwise have it silently unreadable after an upgrade, and
// RP-initiated logout would have no id_token_hint to send the provider.
// Supports chunked cookies for large ID tokens.
func GetIDTokenFromCookie(r *http.Request, cluster string) (string, error) {
	sanitizedCluster := SanitizeClusterName(cluster)
	if sanitizedCluster == "" {
		return "", errors.New("invalid cluster name")
	}

	if idToken := readIDTokenChunks(r, sanitizedCluster); idToken != "" {
		return idToken, nil
	}

	if legacySanitized := legacySanitizedClusterName(cluster); legacySanitized != "" {
		if idToken := readIDTokenChunks(r, legacySanitized); idToken != "" {
			return idToken, nil
		}
	}

	return "", http.ErrNoCookie
}

// readIDTokenChunks reassembles the id_token_hint chunks SetIDTokenCookie wrote under
// sanitizedName, returning "" if none are present.
func readIDTokenChunks(r *http.Request, sanitizedName string) string {
	var idToken strings.Builder

	for i := 0; i < maxIDTokenChunks; i++ {
		cookie, err := r.Cookie(fmt.Sprintf(idTokenCookieNamePrefix+"%s.%d", sanitizedName, i))
		if err != nil {
			break
		}

		if cookie.Value == "" {
			break
		}

		idToken.WriteString(cookie.Value)
	}

	return idToken.String()
}

// ClearIDTokenCookie clears the ID token cookie for a specific cluster, at both the current,
// hash-suffixed name and the pre-rollout legacy name (see legacySanitizedClusterName and
// GetIDTokenFromCookie's own fallback) -- the same two-name clearing ClearTokenCookie already
// does for the auth cookie, and for the same reason. Chunk zero is always invalidated for each
// name, even when the request path hides the cookies.
func ClearIDTokenCookie(w http.ResponseWriter, r *http.Request, cluster, baseURL string) {
	sanitizedCluster := SanitizeClusterName(cluster)
	if sanitizedCluster == "" {
		return
	}

	secure := IsSecureContext(r)
	cookiePath := GetOIDCLogoutCookiePath(baseURL, cluster)

	clearIDTokenChunks(w, r, secure, cookiePath, sanitizedCluster)

	legacySanitized := legacySanitizedClusterName(cluster)
	if legacySanitized != "" && legacySanitized != sanitizedCluster {
		clearIDTokenChunks(w, r, secure, cookiePath, legacySanitized)
	}
}

func clearIDTokenChunks(w http.ResponseWriter, r *http.Request, secure bool, cookiePath, sanitizedName string) {
	for index := 0; index < maxIDTokenChunks; index++ {
		if _, err := r.Cookie(fmt.Sprintf(idTokenCookieNamePrefix+"%s.%d", sanitizedName, index)); index > 0 && err != nil {
			continue
		}

		clearIDTokenChunkCookie(w, secure, cookiePath, sanitizedName, index)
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
		Name:     fmt.Sprintf(idTokenCookieNamePrefix+"%s.%d", sanitizedCluster, index),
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
