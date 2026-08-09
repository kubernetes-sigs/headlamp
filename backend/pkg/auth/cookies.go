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
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	// chunkSize is the size of each token chunk, less than 4KB because of the size limit.
	chunkSize = 3800
	// maxIDTokenChunks bounds client-controlled chunk-count metadata.
	maxIDTokenChunks                  = 16
	maxAuthTokenChunks                = 32
	maxLegacyAuthCleanupChunks        = 2
	maxLegacyIDTokenCleanupChunks     = 1
	maxLegacyMultiplexerCleanupChunks = 3
	authChangeHeader                  = "X-Headlamp-Auth-Changed"
	cookieVersionMarker               = "headlamp-token-version:"
	loginCookieFamily                 = "login"
	loginMarkerRegistryCookiePrefix   = "hm."
	maxLoginMarkerRegistryEntries     = 3
	maxRegistryCleanupHeaders         = 16
	loginCutoffRetention              = 365 * 24 * time.Hour
)

type loginMarkerCutoff uint64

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
//
//nolint:funlen // Publishes matching cluster and multiplexer cookie state.
func SetTokenCookie(
	w http.ResponseWriter,
	r *http.Request,
	cluster, token, baseURL string,
	sessionTTL int,
) error {
	if token == "" || SanitizeClusterName(cluster) == "" {
		return nil
	}

	version := nextRefreshCookieVersion()
	authMarkerName := "headlamp-login-auth-" + EncodeClusterForURL(cluster)
	multiplexerMarkerName := "headlamp-login-multiplexer-" + EncodeClusterForURL(cluster)
	deferCleanup := hasLoginMarkerRegistryEntry(r, authMarkerName) ||
		hasLoginMarkerRegistryEntry(r, multiplexerMarkerName)

	if !deferCleanup {
		clearSupersededMarkerResetCookies(
			w,
			r,
			authMarkerName,
			refreshResetCookieName(SanitizeClusterName(cluster)),
			GetCookiePath(baseURL, cluster),
			version-1,
		)
		clearSupersededMarkerResetCookies(
			w,
			r,
			multiplexerMarkerName,
			multiplexerResetCookieName(cluster),
			getMultiplexerCookiePath(baseURL),
			version-1,
		)
	}

	clearSupersededLoginFamily(
		w,
		r,
		"headlamp-auth-"+SanitizeClusterName(cluster),
		"headlamp-login-auth-"+EncodeClusterForURL(cluster),
		GetCookiePath(baseURL, cluster),
	)

	err := setEncodedTokenCookie(
		w,
		r,
		fmt.Sprintf(
			"headlamp-auth-%s.login%020d",
			SanitizeClusterName(cluster),
			version,
		),
		token,
		sessionTTL,
		version,
		GetCookiePath(baseURL, cluster),
		maxAuthTokenChunks,
	)
	if !deferCleanup || hasLegacyAuthTokenCookies(r, cluster) {
		clearLegacyTokenCookies(w, r, cluster, baseURL)
	}

	if err == nil {
		setLoginFamilyMarker(
			w,
			r,
			authMarkerName,
			baseURL,
			version,
			len(splitToken(token)),
			sessionTTL,
			loginCookieFamily,
		)
	}

	secure := IsSecureContext(r)
	expires := time.Now().Add(time.Duration(sessionTTL) * time.Second)
	setRequestSessionExpiry(r, expires)

	chunks, sizeErr := boundedAuthTokenChunks(token)
	if err == nil && sizeErr == nil {
		options := []any{
			expires,
			true,
			loginMarkerCutoff(version - 1),
		}
		setMultiplexerTokenCookieChunks(w, r, cluster, chunks, baseURL, sessionTTL, version, options...)
	} else {
		clearMultiplexerAuthTokenChunkCookie(
			w, secure, getMultiplexerCookiePath(baseURL), multiplexerCookieCluster(cluster), 0,
		)
	}

	setLoginCutoffCookie(
		w,
		r,
		refreshResetCookieName(SanitizeClusterName(cluster)),
		version-1,
		GetCookiePath(baseURL, cluster),
	)
	setLoginCutoffCookie(
		w,
		r,
		multiplexerResetCookieName(cluster),
		version-1,
		getMultiplexerCookiePath(baseURL),
	)

	return errors.Join(err, sizeErr)
}

func setVersionedTokenCookie(
	w http.ResponseWriter,
	r *http.Request,
	cluster, token, baseURL string,
	sessionTTL int,
	version uint64,
) error {
	return setEncodedTokenCookie(
		w,
		r,
		fmt.Sprintf(
			"headlamp-auth-%s.v%020d",
			SanitizeClusterName(cluster),
			version,
		),
		token,
		sessionTTL,
		version,
		GetCookiePath(baseURL, cluster),
		maxAuthTokenChunks,
	)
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

	version := multiplexerCookieVersion(r, cluster)
	clearSupersededMultiplexerLoginCutoffs(w, r, cluster, baseURL)

	setMultiplexerTokenCookieChunks(
		w, r, cluster, chunks, baseURL, ttl, version, expiry,
	)

	return sizeErr
}

func multiplexerCookieVersion(r *http.Request, cluster string) uint64 {
	version := requestPreservedCookieMetadata(r).authVersion
	if version == 0 {
		multiplexerMarker := "headlamp-login-multiplexer-" + EncodeClusterForURL(cluster)
		for _, entry := range requestPreservedCookieMetadata(r).registry {
			if entry.Name == multiplexerMarker && entry.Version > version {
				version = entry.Version
			}
		}
	}

	if version == 0 {
		index := requestCookieIndex(r)

		resetVersion := tokenResetVersion(r, cluster)
		for _, candidate := range readVersionedTokenCandidates(
			index,
			"headlamp-auth-"+SanitizeClusterName(cluster),
			maxAuthTokenChunks,
		) {
			if candidate.version > resetVersion {
				version = candidate.version

				break
			}
		}
	}

	if version == 0 {
		return nextRefreshCookieVersion()
	}

	return version
}

//nolint:funlen // Cleans both socket and deferred login-family metadata.
func clearSupersededMultiplexerLoginCutoffs(
	w http.ResponseWriter,
	r *http.Request,
	cluster, baseURL string,
) {
	clearSupersededResetCookies(
		w,
		r,
		refreshResetCookieName(SanitizeClusterName(cluster)),
		resetCookieVersion(r, refreshResetCookieName(SanitizeClusterName(cluster))),
		GetCookiePath(baseURL, cluster),
	)
	clearSupersededResetCookies(
		w,
		r,
		multiplexerResetCookieName(cluster),
		resetCookieVersion(r, multiplexerResetCookieName(cluster)),
		getMultiplexerCookiePath(baseURL),
	)

	authMarker := "headlamp-login-auth-" + EncodeClusterForURL(cluster)

	authCutoff := latestLoginMarkerCutoff(r, authMarker)
	if authCutoff > 0 {
		clearSupersededMarkerResetCookies(
			w,
			r,
			authMarker,
			refreshResetCookieName(SanitizeClusterName(cluster)),
			GetCookiePath(baseURL, cluster),
			authCutoff,
		)
	}

	multiplexerMarker := "headlamp-login-multiplexer-" + EncodeClusterForURL(cluster)

	multiplexerCutoff := latestLoginMarkerCutoff(r, multiplexerMarker)
	if multiplexerCutoff > 0 {
		clearSupersededMarkerResetCookies(
			w,
			r,
			multiplexerMarker,
			multiplexerResetCookieName(cluster),
			getMultiplexerCookiePath(baseURL),
			multiplexerCutoff,
		)
	}

	idMarker := "headlamp-login-id-token-" + EncodeClusterForURL(cluster)

	idCutoff := latestLoginMarkerCutoff(r, idMarker)
	if idCutoff > 0 {
		clearSupersededMarkerResetCookies(
			w,
			r,
			idMarker,
			idTokenResetCookieName(cluster),
			GetOIDCLogoutCookiePath(baseURL, cluster),
			idCutoff,
		)
	}

	idVersion := latestLoginMarkerVersion(r, idMarker)
	if idVersion > 0 {
		clearSupersededLoginFamily(
			w,
			r,
			"headlamp-id-token-"+SanitizeClusterName(cluster),
			idMarker,
			GetOIDCLogoutCookiePath(baseURL, cluster),
			idVersion,
		)
	}
}

func resetCookieVersion(r *http.Request, name string) uint64 {
	index := requestCookieIndex(r)
	fixed, _ := strconv.ParseUint(index[name], 10, 64)

	return max(fixed, versionedResetCookieValue(index, name))
}

var (
	ErrAuthenticationSessionExpired       = errors.New("authentication session expired")
	ErrAuthenticationSessionExpiryMissing = errors.New("authentication session expiry is unavailable")
)

type (
	sessionExpiryContextKey struct{}
	oidcRefreshRequestKey   struct{}
	cookieMetadataKey       struct{}
	loginCutoffCleanupKey   struct{}
)

type preservedCookieMetadata struct {
	authVersion uint64
	markers     map[string]string
	registry    []loginMarkerRegistryEntry
}

type loginMarkerRegistryEntry struct {
	Name           string   `json:"n"`
	Family         string   `json:"f"`
	Version        uint64   `json:"v"`
	Chunks         int      `json:"c"`
	ExpiryUnix     int64    `json:"e,omitempty"`
	RetainUntil    int64    `json:"r,omitempty"`
	Cutoff         uint64   `json:"o,omitempty"`
	PreviousCutoff uint64   `json:"p,omitempty"`
	CleanupCutoffs []uint64 `json:"x,omitempty"`
}

func parseLoginMarkerRegistryValue(value string) []loginMarkerRegistryEntry {
	return capLoginMarkerRegistry(parseLoginMarkerRegistryValueUnbounded(value))
}

//nolint:funlen,gocognit,gocyclo // Supports the JSON and both compact registry wire formats.
func parseLoginMarkerRegistryValueUnbounded(value string) []loginMarkerRegistryEntry {
	raw, err := base64.RawURLEncoding.DecodeString(value)

	var entries []loginMarkerRegistryEntry
	if err == nil && json.Unmarshal(raw, &entries) == nil {
		return entries
	}

	for _, group := range strings.Split(value, "~") {
		parts := strings.Split(group, "!")
		if len(parts) < 2 {
			continue
		}

		encoded := parts[0]
		for _, record := range parts[1:] {
			fields := strings.Split(record, ":")
			if len(fields) < 6 || len(fields) > 8 {
				continue
			}

			name, ok := decodeLoginMarkerName(fields[0], encoded)
			if !ok {
				continue
			}

			version, versionErr := strconv.ParseUint(fields[2], 36, 64)
			chunks, chunksErr := strconv.ParseInt(fields[3], 36, 32)
			expiry, expiryErr := strconv.ParseInt(fields[4], 36, 64)
			retainUntil, retainErr := strconv.ParseInt(fields[5], 36, 64)

			var (
				cutoff           uint64
				cutoffErr        error
				previousCutoff   uint64
				cleanupCutoffs   []uint64
				cutoffHistoryErr error
			)

			switch {
			case len(fields) == 7 && strings.HasPrefix(fields[6], "p"):
				previousCutoff, cleanupCutoffs, cutoffHistoryErr = parseLoginCutoffHistory(
					strings.TrimPrefix(fields[6], "p"),
				)
				if fields[1] == "l" || fields[1] == loginCookieFamily {
					if version > 0 {
						cutoff = version - 1
					}
				}
			case len(fields) == 7:
				cutoff, cutoffErr = strconv.ParseUint(fields[6], 36, 64)
			case len(fields) == 8:
				cutoff, cutoffErr = strconv.ParseUint(fields[6], 36, 64)
				previousCutoff, cleanupCutoffs, cutoffHistoryErr = parseLoginCutoffHistory(fields[7])
			case fields[1] == "l" || fields[1] == loginCookieFamily:
				if version > 0 {
					cutoff = version - 1
				}
			}

			if versionErr != nil || chunksErr != nil || expiryErr != nil ||
				retainErr != nil || cutoffErr != nil || cutoffHistoryErr != nil {
				continue
			}

			entries = append(entries, loginMarkerRegistryEntry{
				Name:           name,
				Family:         fields[1],
				Version:        version,
				Chunks:         int(chunks),
				ExpiryUnix:     expiry,
				RetainUntil:    retainUntil,
				Cutoff:         cutoff,
				PreviousCutoff: previousCutoff,
				CleanupCutoffs: cleanupCutoffs,
			})
		}
	}

	// Decode the pre-group compact form for in-flight upgraded responses.
	for _, record := range strings.Split(value, "~") {
		fields := strings.Split(record, ":")
		if len(fields) != 6 {
			continue
		}

		name, ok := decodeLoginMarkerName(fields[0], fields[1])
		if !ok {
			continue
		}

		version, versionErr := strconv.ParseUint(fields[3], 36, 64)
		chunks, chunksErr := strconv.ParseInt(fields[4], 36, 32)
		expiry, expiryErr := strconv.ParseInt(fields[5], 36, 64)

		if versionErr != nil || chunksErr != nil || expiryErr != nil {
			continue
		}

		entries = append(entries, loginMarkerRegistryEntry{
			Name:       name,
			Family:     fields[2],
			Version:    version,
			Chunks:     int(chunks),
			ExpiryUnix: expiry,
		})
	}

	return entries
}

func capLoginMarkerRegistry(entries []loginMarkerRegistryEntry) []loginMarkerRegistryEntry {
	if len(entries) > maxLoginMarkerRegistryEntries {
		return entries[len(entries)-maxLoginMarkerRegistryEntries:]
	}

	return entries
}

func parseLoginCutoffHistory(value string) (uint64, []uint64, error) {
	parts := strings.Split(value, ".")

	cutoffs := make([]uint64, 0, len(parts))
	for _, part := range parts {
		cutoff, err := strconv.ParseUint(part, 36, 64)
		if err != nil {
			return 0, nil, err
		}

		cutoffs = append(cutoffs, cutoff)
	}

	previous := cutoffs[0]
	cutoffs = cutoffs[1:]
	slices.Sort(cutoffs)

	return previous, slices.Compact(cutoffs), nil
}

func encodeLoginCutoffHistory(cutoffs []uint64) string {
	encoded := make([]string, 0, len(cutoffs))
	for _, cutoff := range cutoffs {
		encoded = append(encoded, strconv.FormatUint(cutoff, 36))
	}

	return strings.Join(encoded, ".")
}

func loginCutoffHistory(entry loginMarkerRegistryEntry, exclude uint64) []uint64 {
	return mergeLoginCutoffHistory(exclude,
		[]uint64{entry.PreviousCutoff},
		entry.CleanupCutoffs,
		[]uint64{entry.Cutoff},
	)
}

func mergeLoginCutoffHistory(exclude uint64, histories ...[]uint64) []uint64 {
	cutoffs := make([]uint64, 0)

	for _, history := range histories {
		for _, cutoff := range history {
			if cutoff != 0 && cutoff != exclude {
				cutoffs = append(cutoffs, cutoff)
			}
		}
	}

	slices.Sort(cutoffs)

	return slices.Compact(cutoffs)
}

func encodeLoginMarkerRegistry(entries []loginMarkerRegistryEntry) string {
	groups := make(map[string][]string)
	order := make([]string, 0)

	for _, entry := range entries {
		kind, encoded, ok := encodeLoginMarkerName(entry.Name)
		if !ok {
			continue
		}

		if _, exists := groups[encoded]; !exists {
			order = append(order, encoded)
		}

		fields := []string{
			kind,
			entry.Family,
			strconv.FormatUint(entry.Version, 36),
			strconv.FormatInt(int64(entry.Chunks), 36),
			strconv.FormatInt(entry.ExpiryUnix, 36),
			strconv.FormatInt(entry.RetainUntil, 36),
		}

		compactLoginCutoff := (entry.Family == "l" || entry.Family == loginCookieFamily) &&
			entry.Cutoff == entry.Version-1 && entry.Version > 0
		if entry.Cutoff > 0 && !compactLoginCutoff {
			fields = append(fields, strconv.FormatUint(entry.Cutoff, 36))
		}

		history := loginCutoffHistory(entry, entry.Cutoff)

		switch {
		case len(history) > 0 && compactLoginCutoff:
			fields = append(fields, "p"+encodeLoginCutoffHistory(history))
		case len(history) > 0 && entry.Cutoff == 0:
			fields = append(fields, "0", encodeLoginCutoffHistory(history))
		case len(history) > 0:
			fields = append(fields, encodeLoginCutoffHistory(history))
		}

		groups[encoded] = append(groups[encoded], strings.Join(fields, ":"))
	}

	records := make([]string, 0, len(order))
	for _, encoded := range order {
		records = append(records, encoded+"!"+strings.Join(groups[encoded], "!"))
	}

	return strings.Join(records, "~")
}

func encodeLoginMarkerName(name string) (string, string, bool) {
	prefixes := []struct {
		kind   string
		prefix string
	}{
		{kind: "a", prefix: "headlamp-login-auth-"},
		{kind: "i", prefix: "headlamp-login-id-token-"},
		{kind: "m", prefix: "headlamp-login-multiplexer-"},
	}
	for _, candidate := range prefixes {
		encoded, found := strings.CutPrefix(name, candidate.prefix)
		if found {
			return candidate.kind, encoded, true
		}
	}

	return "", "", false
}

func decodeLoginMarkerName(kind, encoded string) (string, bool) {
	prefixes := map[string]string{
		"a": "headlamp-login-auth-",
		"i": "headlamp-login-id-token-",
		"m": "headlamp-login-multiplexer-",
	}

	prefix, ok := prefixes[kind]
	if !ok {
		return "", false
	}

	return prefix + encoded, true
}

func responseLoginMarkerRegistry(
	w http.ResponseWriter,
	r *http.Request,
	registryPrefix string,
) []loginMarkerRegistryEntry {
	entries := allLoginMarkerRegistryEntries(r, registryPrefix)
	entries = mergeLoginMarkerRegistryEntries(
		entries,
		requestPreservedCookieMetadata(r).registry,
	)
	latestVersion := uint64(0)

	for _, cookie := range r.Cookies() {
		versionText, found := strings.CutPrefix(cookie.Name, registryPrefix)
		if !found {
			continue
		}

		version, err := strconv.ParseUint(versionText, 10, 64)
		if err == nil && version > latestVersion {
			latestVersion = version
		}
	}

	for _, header := range w.Header().Values("Set-Cookie") {
		name, value, found := strings.Cut(header, "=")
		if !found {
			continue
		}

		versionText, found := strings.CutPrefix(name, registryPrefix)
		if !found {
			continue
		}

		version, err := strconv.ParseUint(versionText, 10, 64)
		if err != nil || version < latestVersion {
			continue
		}

		value, _, _ = strings.Cut(value, ";")
		entries = mergeLoginMarkerRegistryEntries(entries, parseLoginMarkerRegistryValue(value))
		latestVersion = version
	}

	return entries
}

func allLoginMarkerRegistryEntries(
	r *http.Request,
	registryPrefix ...string,
) []loginMarkerRegistryEntry {
	var entries []loginMarkerRegistryEntry

	for _, cookie := range r.Cookies() {
		prefix := loginMarkerRegistryCookiePrefix
		if len(registryPrefix) > 0 {
			prefix = registryPrefix[0]
		}

		if _, found := strings.CutPrefix(cookie.Name, prefix); found {
			entries = mergeLoginMarkerRegistryEntries(
				entries,
				parseLoginMarkerRegistryValue(cookie.Value),
			)
		}
	}

	return capLoginMarkerRegistry(entries)
}

func loginMarkerRegistryEntries(
	r *http.Request,
	markerName string,
) []loginMarkerRegistryEntry {
	registryPrefix, ok := loginMarkerRegistryPrefix(markerName)
	if !ok {
		return nil
	}

	var entries []loginMarkerRegistryEntry

	for _, cookie := range r.Cookies() {
		if _, found := strings.CutPrefix(cookie.Name, registryPrefix); !found {
			continue
		}

		for _, entry := range parseLoginMarkerRegistryValueUnbounded(cookie.Value) {
			if entry.Name == markerName {
				entries = append(entries, entry)
			}
		}
	}

	for _, entry := range requestPreservedCookieMetadata(r).registry {
		if entry.Name == markerName {
			entries = append(entries, entry)
		}
	}

	return capLoginMarkerRegistry(entries)
}

func hasLoginMarkerRegistryEntry(r *http.Request, markerName string) bool {
	return len(loginMarkerRegistryEntries(r, markerName)) > 0
}

func latestLoginMarkerCutoff(r *http.Request, markerName string) uint64 {
	var cutoff uint64

	for _, entry := range loginMarkerRegistryEntries(r, markerName) {
		cutoff = max(cutoff, entry.Cutoff)
	}

	return cutoff
}

func latestLoginMarkerVersion(r *http.Request, markerName string) uint64 {
	var version uint64

	for _, entry := range loginMarkerRegistryEntries(r, markerName) {
		version = max(version, entry.Version)
	}

	return version
}

func mergeLoginMarkerRegistryEntries(
	current, incoming []loginMarkerRegistryEntry,
) []loginMarkerRegistryEntry {
	merged := append([]loginMarkerRegistryEntry(nil), current...)
	positions := make(map[string]int, len(merged))

	for index, entry := range merged {
		positions[entry.Name] = index
	}

	for _, entry := range incoming {
		index, exists := positions[entry.Name]
		if !exists {
			positions[entry.Name] = len(merged)
			merged = append(merged, entry)

			continue
		}

		if entry.Version >= merged[index].Version {
			entry.RetainUntil = max(
				entry.RetainUntil,
				merged[index].RetainUntil,
			)

			incomingHistory := loginCutoffHistory(entry, 0)
			entry.Cutoff = max(entry.Cutoff, merged[index].Cutoff)
			entry.CleanupCutoffs = mergeLoginCutoffHistory(
				entry.Cutoff,
				incomingHistory,
				loginCutoffHistory(merged[index], entry.Cutoff),
			)
			entry.PreviousCutoff = 0
			merged[index] = entry
		}
	}

	return capLoginMarkerRegistry(merged)
}

func indexWithLoginMarkers(r *http.Request) map[string]string {
	index := requestCookieIndex(r)

	for _, cookie := range r.Cookies() {
		if _, found := strings.CutPrefix(cookie.Name, loginMarkerRegistryCookiePrefix); !found {
			continue
		}

		for _, entry := range parseLoginMarkerRegistryValue(cookie.Value) {
			name := fmt.Sprintf(
				"%s.%s%020d",
				entry.Name,
				entry.Family,
				entry.Version,
			)
			index[name] = fmt.Sprintf(
				"%s:%020d:%d:%d",
				entry.Family,
				entry.Version,
				entry.Chunks,
				entry.ExpiryUnix,
			)
		}
	}

	return index
}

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
	preserveCookieMetadata(r, cluster)

	if _, ok := r.Context().Value(sessionExpiryContextKey{}).(time.Time); ok {
		return true
	}

	expiry, ok := requestAuthTokenExpiry(r, cluster)
	if ok {
		setRequestSessionExpiry(r, expiry)
	}

	return ok
}

func preserveCookieMetadata(r *http.Request, cluster string) {
	index := indexWithLoginMarkers(r)
	resetVersion, _ := strconv.ParseUint(
		index[refreshResetCookieName(SanitizeClusterName(cluster))],
		10,
		64,
	)
	metadata := preservedCookieMetadata{markers: make(map[string]string)}

	for _, markerName := range []string{
		"headlamp-login-auth-" + EncodeClusterForURL(cluster),
		"headlamp-login-id-token-" + EncodeClusterForURL(cluster),
		"headlamp-login-multiplexer-" + EncodeClusterForURL(cluster),
	} {
		prefix, ok := loginMarkerRegistryPrefix(markerName)
		if !ok {
			continue
		}

		metadata.registry = mergeLoginMarkerRegistryEntries(
			metadata.registry,
			allLoginMarkerRegistryEntries(r, prefix),
		)
	}

	for _, candidate := range readVersionedTokenCandidates(
		index,
		"headlamp-auth-"+SanitizeClusterName(cluster),
		maxAuthTokenChunks,
	) {
		if candidate.version > resetVersion {
			metadata.authVersion = candidate.version

			break
		}
	}

	markerNames := []string{
		"headlamp-login-auth-" + EncodeClusterForURL(cluster),
		"headlamp-login-id-token-" + EncodeClusterForURL(cluster),
		"headlamp-login-multiplexer-" + EncodeClusterForURL(cluster),
	}
	for name, value := range index {
		for _, markerName := range markerNames {
			if name == markerName || strings.HasPrefix(name, markerName+".") {
				metadata.markers[name] = value
			}
		}
	}

	*r = *r.WithContext(context.WithValue(r.Context(), cookieMetadataKey{}, metadata))
}

func requestPreservedCookieMetadata(r *http.Request) preservedCookieMetadata {
	metadata, _ := r.Context().Value(cookieMetadataKey{}).(preservedCookieMetadata)

	return metadata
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

//nolint:funlen // Coordinates generation cleanup, cookie writes, and metadata scopes.
func setMultiplexerTokenCookieChunks(
	w http.ResponseWriter,
	r *http.Request,
	cluster string,
	chunks []string,
	baseURL string,
	sessionTTL int,
	version uint64,
	options ...any,
) {
	var (
		expires           time.Time
		registryVersion   uint64
		loginCutoff       uint64
		skipLegacyCleanup bool
	)

	for _, option := range options {
		switch value := option.(type) {
		case time.Time:
			expires = value
		case uint64:
			registryVersion = value
		case bool:
			skipLegacyCleanup = value
		case loginMarkerCutoff:
			loginCutoff = uint64(value)
		}
	}

	secure := IsSecureContext(r)
	multiplexerCookiePath := getMultiplexerCookiePath(baseURL)

	multiplexerCluster := multiplexerCookieCluster(cluster)

	markerName := "headlamp-login-multiplexer-" + EncodeClusterForURL(cluster)
	clearSupersededLoginFamily(
		w,
		r,
		"headlamp-multiplexer-auth-"+multiplexerCluster,
		markerName,
		multiplexerCookiePath,
		version,
	)

	prefix := fmt.Sprintf(
		"headlamp-multiplexer-auth-%s.v%020d",
		multiplexerCluster,
		version,
	)

	for i, chunk := range chunks {
		if i == 0 {
			chunk = cookieVersionMarker + fmt.Sprintf("%020d:", version) + chunk
		}

		cookie := &http.Cookie{ //nolint:gosec // The websocket scope remains HttpOnly and SameSite=strict.
			Name:     fmt.Sprintf("%s.%d", prefix, i),
			Value:    chunk,
			HttpOnly: true,
			Secure:   secure,
			SameSite: http.SameSiteStrictMode,
			Path:     multiplexerCookiePath,
			MaxAge:   sessionTTL,
		}
		if !expires.IsZero() {
			cookie.Expires = expires
		}

		http.SetCookie(w, cookie)
	}

	if !skipLegacyCleanup {
		clearLegacyMultiplexerCookies(w, r, cluster, baseURL)
	}

	setLoginFamilyMarker(
		w,
		r,
		markerName,
		baseURL,
		version,
		len(chunks),
		sessionTTL,
		"v",
		registryVersion,
		loginMarkerCutoff(loginCutoff),
	)
}

func authTokenExpiryFromRequest(r *http.Request, cluster string) (time.Time, bool) {
	cookie, err := r.Cookie("headlamp-auth-expiry-" + SanitizeClusterName(cluster))
	if err == nil {
		seconds, parseErr := strconv.ParseInt(cookie.Value, 10, 64)
		if parseErr == nil && seconds > 0 {
			return time.Unix(seconds, 0), true
		}
	}

	index := indexWithLoginMarkers(r)
	markerName := "headlamp-login-auth-" + EncodeClusterForURL(cluster)

	var expiry time.Time

	var authVersion uint64

	for name, value := range index {
		if name != markerName && !strings.HasPrefix(name, markerName+".") {
			continue
		}

		parts := strings.Split(value, ":")
		if len(parts) < 4 {
			continue
		}

		version, versionErr := strconv.ParseUint(parts[1], 10, 64)

		seconds, parseErr := strconv.ParseInt(parts[3], 10, 64)
		if versionErr == nil &&
			parseErr == nil &&
			(version > authVersion || expiry.IsZero()) {
			authVersion = version
			expiry = time.Unix(seconds, 0)
		}
	}

	return expiry, !expiry.IsZero()
}

// GetTokenFromCookie retrieves an authentication cookie for a specific cluster.
//
//nolint:funlen // Selects cluster and scoped multiplexer cookie generations.
func GetTokenFromCookie(r *http.Request, cluster string) (string, error) {
	sanitizedCluster := SanitizeClusterName(cluster)
	if sanitizedCluster == "" {
		return "", errors.New("invalid cluster name")
	}

	index := requestCookieIndex(r)
	resetVersion := tokenResetVersion(r, cluster)

	candidates := readVersionedTokenCandidates(
		index,
		"headlamp-auth-"+sanitizedCluster,
		maxAuthTokenChunks,
	)
	for _, candidate := range candidates {
		if candidate.version > resetVersion {
			return candidate.token, nil
		}
	}

	multiplexerIndex := requestCookieIndex(r)

	multiplexerResetVersion, _ := strconv.ParseUint(
		multiplexerIndex[multiplexerResetCookieName(cluster)],
		10,
		64,
	)

	multiplexerResetVersion = max(
		multiplexerResetVersion,
		versionedResetCookieValue(multiplexerIndex, multiplexerResetCookieName(cluster)),
		tokenResetVersion(r, cluster),
	)
	for _, candidate := range readVersionedTokenCandidates(
		multiplexerIndex,
		"headlamp-multiplexer-auth-"+multiplexerCookieCluster(cluster),
		maxAuthTokenChunks,
	) {
		if candidate.version > multiplexerResetVersion {
			return candidate.token, nil
		}
	}

	if multiplexerResetVersion > 0 {
		return "", nil
	}

	multiplexer := readTokenChunksFromIndex(
		multiplexerIndex,
		"headlamp-multiplexer-auth-"+multiplexerCookieCluster(cluster),
		maxAuthTokenChunks,
	)
	if multiplexer != "" {
		return multiplexer, nil
	}

	if resetVersion > 0 {
		return "", nil
	}

	legacy := readTokenChunksFromIndex(
		index,
		"headlamp-auth-"+sanitizedCluster,
		maxAuthTokenChunks,
	)
	if legacy != "" {
		return legacy, nil
	}

	return "", nil
}

func requestCookieIndex(r *http.Request) map[string]string {
	index := make(map[string]string)
	for _, cookie := range r.Cookies() {
		if _, exists := index[cookie.Name]; !exists {
			index[cookie.Name] = cookie.Value
		}
	}

	return index
}

func readTokenChunksFromIndex(
	index map[string]string,
	prefix string,
	maxChunks int,
) string {
	var token strings.Builder

	for i := 0; i < maxChunks; i++ {
		value, exists := index[fmt.Sprintf("%s.%d", prefix, i)]
		if !exists || value == "" {
			break
		}

		token.WriteString(value)
	}

	return token.String()
}

type versionedTokenCandidate struct {
	version uint64
	token   string
}

func readVersionedTokenCandidates(
	index map[string]string,
	prefix string,
	maxChunks int,
) []versionedTokenCandidate {
	candidates := make([]versionedTokenCandidate, 0)
	seenFamilies := make(map[string]struct{})

	for cookieName := range index {
		if !strings.HasPrefix(cookieName, prefix+".") ||
			!strings.HasSuffix(cookieName, ".0") {
			continue
		}

		chunkPrefix := strings.TrimSuffix(cookieName, ".0")
		if _, seen := seenFamilies[chunkPrefix]; seen {
			continue
		}

		seenFamilies[chunkPrefix] = struct{}{}
		encoded := index[chunkPrefix+".0"]

		version, firstChunk, ok := decodeRingTokenChunk(encoded)
		if !ok {
			continue
		}

		indexCopy := make(map[string]string, maxChunks)
		for i := 0; i < maxChunks; i++ {
			key := fmt.Sprintf("%s.%d", chunkPrefix, i)
			indexCopy[key] = index[key]
		}

		indexCopy[chunkPrefix+".0"] = firstChunk

		token := readTokenChunksFromIndex(indexCopy, chunkPrefix, maxChunks)
		if token != "" {
			candidates = append(candidates, versionedTokenCandidate{
				version: version,
				token:   token,
			})
		}
	}

	slices.SortFunc(candidates, func(left, right versionedTokenCandidate) int {
		return cmp.Compare(right.version, left.version)
	})

	return candidates
}

func setEncodedTokenCookie(
	w http.ResponseWriter,
	r *http.Request,
	prefix, token string,
	sessionTTL int,
	version uint64,
	cookiePath string,
	maxChunks int,
) error {
	chunks := splitToken(token)

	sizeErr := error(nil)
	if len(chunks) > maxChunks {
		sizeErr = fmt.Errorf("token exceeds the %d-cookie storage limit", maxChunks)
		chunks = nil
	}

	secure := IsSecureContext(r)

	for index, chunk := range chunks {
		if index == 0 {
			chunk = cookieVersionMarker + fmt.Sprintf("%020d:", version) + chunk
		}

		http.SetCookie(w, &http.Cookie{ //nolint:gosec // Secure follows the request.
			Name:     fmt.Sprintf("%s.%d", prefix, index),
			Value:    chunk,
			HttpOnly: true,
			Secure:   secure,
			SameSite: http.SameSiteStrictMode,
			Path:     cookiePath,
			MaxAge:   sessionTTL,
		})
	}

	if sizeErr != nil {
		clearCookiePrefixChunk(w, secure, cookiePath, prefix, 0)
	}

	return sizeErr
}

func decodeRingTokenChunk(value string) (uint64, string, bool) {
	encoded, ok := strings.CutPrefix(value, cookieVersionMarker)
	if !ok || len(encoded) < 21 || encoded[20] != ':' {
		return 0, "", false
	}

	version, err := strconv.ParseUint(encoded[:20], 10, 64)

	return version, encoded[21:], err == nil
}

// ClearTokenCookie clears an authentication cookie for a specific cluster.
func ClearTokenCookie(w http.ResponseWriter, r *http.Request, cluster, baseURL string) {
	ClearTokenCookieBounded(w, r, cluster, baseURL)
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

	clearAuthTokenExpiryCookie(w, secure, cookiePath, sanitizedCluster)

	legacyPrefix := "headlamp-auth-" + sanitizedCluster

	for i := 0; i < maxAuthTokenChunks; i++ {
		if _, err := r.Cookie(fmt.Sprintf("%s.%d", legacyPrefix, i)); i > 0 && err != nil {
			continue
		}

		clearAuthTokenChunkCookie(w, secure, cookiePath, legacyPrefix, i)
	}

	prefix := legacyPrefix + "."
	for _, cookie := range r.Cookies() {
		name := strings.TrimPrefix(cookie.Name, prefix)
		if name == cookie.Name ||
			(!strings.HasPrefix(name, "v") &&
				!strings.HasPrefix(name, "s") &&
				!strings.HasPrefix(name, loginCookieFamily) &&
				!strings.HasPrefix(name, "current")) {
			continue
		}

		clearAuthCookieName(w, secure, cookiePath, cookie.Name)
	}

	setRefreshResetCookie(w, r, cluster, baseURL)
	setMultiplexerResetCookie(w, r, cluster, baseURL)
	clearLoginMarkerCredentialFamilies(w, r, cluster, baseURL)
	clearLoginMarkerRegistryCookies(w, r, cluster, baseURL)
}

func clearLoginMarkerCredentialFamilies(
	w http.ResponseWriter,
	r *http.Request,
	cluster, baseURL string,
) {
	clearSupersededLoginFamily(
		w,
		r,
		"headlamp-auth-"+SanitizeClusterName(cluster),
		"headlamp-login-auth-"+EncodeClusterForURL(cluster),
		GetCookiePath(baseURL, cluster),
	)
	clearSupersededLoginFamily(
		w,
		r,
		"headlamp-id-token-"+SanitizeClusterName(cluster),
		"headlamp-login-id-token-"+EncodeClusterForURL(cluster),
		GetOIDCLogoutCookiePath(baseURL, cluster),
	)
	clearSupersededLoginFamily(
		w,
		r,
		"headlamp-multiplexer-auth-"+multiplexerCookieCluster(cluster),
		"headlamp-login-multiplexer-"+EncodeClusterForURL(cluster),
		getMultiplexerCookiePath(baseURL),
	)
}

func clearOlderVersionedTokenCookies(
	w http.ResponseWriter,
	r *http.Request,
	cluster, baseURL string,
	currentVersion uint64,
) {
	sanitizedCluster := SanitizeClusterName(cluster)
	secure := IsSecureContext(r)
	cookiePath := GetCookiePath(baseURL, cluster)
	prefix := "headlamp-auth-" + sanitizedCluster + "."

	for _, cookie := range r.Cookies() {
		name := strings.TrimPrefix(cookie.Name, prefix)

		versionText, _, ok := strings.Cut(name, ".")
		if name == cookie.Name || !ok ||
			(!strings.HasPrefix(versionText, "v") &&
				!strings.HasPrefix(versionText, loginCookieFamily)) {
			continue
		}

		versionText = strings.TrimPrefix(versionText, "v")
		versionText = strings.TrimPrefix(versionText, loginCookieFamily)

		version, err := strconv.ParseUint(versionText, 10, 64)
		if err == nil && version < currentVersion {
			clearAuthCookieName(w, secure, cookiePath, cookie.Name)
		}
	}

	clearLegacyTokenCookies(w, r, cluster, baseURL)
}

func clearLegacyTokenCookies(
	w http.ResponseWriter,
	r *http.Request,
	cluster, baseURL string,
) {
	sanitizedCluster := SanitizeClusterName(cluster)
	path := GetCookiePath(baseURL, cluster)
	prefix := "headlamp-auth-" + sanitizedCluster

	for i := 0; i < maxLegacyAuthCleanupChunks; i++ {
		clearLegacyCookieName(w, r, path, fmt.Sprintf("%s.%d", prefix, i))
	}

	clearLegacyCookieName(w, r, path, "headlamp-auth-expiry-"+sanitizedCluster)

	for _, cookie := range r.Cookies() {
		name := strings.TrimPrefix(cookie.Name, prefix+".")
		if name == cookie.Name {
			continue
		}

		index, err := strconv.Atoi(name)
		if err == nil && index >= maxLegacyAuthCleanupChunks && index < maxAuthTokenChunks {
			clearLegacyCookieName(w, r, path, cookie.Name)
		}
	}
}

func hasLegacyAuthTokenCookies(r *http.Request, cluster string) bool {
	prefix := "headlamp-auth-" + SanitizeClusterName(cluster)
	for _, cookie := range r.Cookies() {
		if cookie.Name == "headlamp-auth-expiry-"+SanitizeClusterName(cluster) ||
			hasLegacyChunkName(cookie.Name, prefix, maxAuthTokenChunks) {
			return true
		}
	}

	return false
}

func hasLegacyIDTokenCookies(r *http.Request, cluster string) bool {
	return slices.ContainsFunc(r.Cookies(), func(cookie *http.Cookie) bool {
		return hasLegacyChunkName(
			cookie.Name,
			"headlamp-id-token-"+SanitizeClusterName(cluster),
			maxIDTokenChunks,
		)
	})
}

func hasLegacyChunkName(name, prefix string, limit int) bool {
	index, found := strings.CutPrefix(name, prefix+".")
	if !found {
		return false
	}

	chunk, err := strconv.Atoi(index)

	return err == nil && chunk >= 0 && chunk < limit
}

func clearAuthTokenExpiryCookie(w http.ResponseWriter, secure bool, path, cluster string) {
	if registryCleanupHeaders(w) >= maxRegistryCleanupHeaders {
		return
	}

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

func boundedAuthTokenChunks(token string) ([]string, error) {
	chunks := splitToken(token)
	if len(chunks) > maxAuthTokenChunks {
		return nil, fmt.Errorf("authentication token exceeds the %d-cookie storage limit", maxAuthTokenChunks)
	}

	return chunks, nil
}

func setRefreshResetCookie(
	w http.ResponseWriter,
	r *http.Request,
	cluster, baseURL string,
) {
	setRefreshResetCookieAt(w, r, cluster, baseURL, nextRefreshCookieVersion())
}

func setRefreshResetCookieAt(
	w http.ResponseWriter,
	r *http.Request,
	cluster, baseURL string,
	version uint64,
) {
	sanitizedCluster := SanitizeClusterName(cluster)
	if sanitizedCluster == "" {
		return
	}

	name := refreshResetCookieName(sanitizedCluster)
	dataPaths := []string{GetCookiePath(baseURL, cluster)}
	cleanupPath := GetOIDCLogoutCookiePath(baseURL, cluster)

	clearSupersededResetCookies(w, r, name, version, dataPaths...)
	setResetCookieAtPaths(w, r, name, version, cleanupPath, dataPaths...)
}

func tokenResetVersion(r *http.Request, cluster string) uint64 {
	index := indexWithLoginMarkers(r)
	fixed, _ := strconv.ParseUint(
		index[refreshResetCookieName(SanitizeClusterName(cluster))],
		10,
		64,
	)
	version := max(
		fixed,
		versionedResetCookieValue(index, refreshResetCookieName(SanitizeClusterName(cluster))),
	)

	markerVersion := loginMarkerResetVersion(
		index,
		"headlamp-login-auth-"+EncodeClusterForURL(cluster),
	)
	if markerVersion > version {
		return markerVersion
	}

	return version
}

func requestRefreshCookieEpoch(r *http.Request, cluster string) uint64 {
	epoch := max(
		tokenResetVersion(r, cluster),
		idTokenResetVersion(r, cluster),
		requestPreservedCookieMetadata(r).authVersion,
	)

	markerNames := []string{
		"headlamp-login-auth-" + EncodeClusterForURL(cluster),
		"headlamp-login-id-token-" + EncodeClusterForURL(cluster),
		"headlamp-login-multiplexer-" + EncodeClusterForURL(cluster),
	}
	for _, markerName := range markerNames {
		registryPrefix, ok := loginMarkerRegistryPrefix(markerName)
		if !ok {
			continue
		}

		for _, entry := range allLoginMarkerRegistryEntries(r, registryPrefix) {
			if entry.Name == markerName && entry.Version > epoch {
				epoch = entry.Version
			}
		}
	}

	return epoch
}

func versionedResetCookieValue(index map[string]string, fixedName string) uint64 {
	version := uint64(0)
	prefix := fixedName + ".v"

	for name := range index {
		if !strings.HasPrefix(name, prefix) {
			continue
		}

		versionText, _ := strings.CutPrefix(name, prefix)

		candidate, err := strconv.ParseUint(versionText, 10, 64)
		if err == nil && candidate > version {
			version = candidate
		}
	}

	return version
}

func loginMarkerResetVersion(index map[string]string, markerName string) uint64 {
	var resetVersion uint64

	for name, value := range index {
		if name != markerName && !strings.HasPrefix(name, markerName+".") {
			continue
		}

		family, versionAndChunks, found := strings.Cut(value, ":")
		versionText, _, chunksFound := strings.Cut(versionAndChunks, ":")
		version, err := strconv.ParseUint(versionText, 10, 64)

		if family != "l" && family != loginCookieFamily && family != "v" {
			continue
		}

		if found && chunksFound && err == nil && version > resetVersion+1 {
			resetVersion = version - 1
		}
	}

	return resetVersion
}

func refreshResetCookieName(sanitizedCluster string) string {
	return "headlamp-reset-auth-" + sanitizedCluster
}

func clearAuthCookieName(
	w http.ResponseWriter,
	secure bool,
	cookiePath, name string,
) {
	if registryCleanupHeaders(w) >= maxRegistryCleanupHeaders {
		return
	}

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

func clearAuthTokenChunkCookie(w http.ResponseWriter, secure bool, cookiePath, prefix string, index int) {
	if registryCleanupHeaders(w) >= maxRegistryCleanupHeaders {
		return
	}

	// G124: Secure is set from IsSecureContext so localhost development still works;
	// HttpOnly and SameSite are set unconditionally.
	cookie := &http.Cookie{ //nolint:gosec // Secure attribute is dynamically set based on request context
		Name:     fmt.Sprintf("%s.%d", prefix, index),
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
	if registryCleanupHeaders(w) >= maxRegistryCleanupHeaders {
		return
	}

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

func multiplexerResetCookieName(cluster string) string {
	return "headlamp-reset-multiplexer-" + EncodeClusterForURL(cluster)
}

func setMultiplexerResetCookie(
	w http.ResponseWriter,
	r *http.Request,
	cluster, baseURL string,
) {
	setMultiplexerResetCookieAt(
		w,
		r,
		cluster,
		baseURL,
		nextRefreshCookieVersion(),
	)
}

func setMultiplexerResetCookieAt(
	w http.ResponseWriter,
	r *http.Request,
	cluster, baseURL string,
	version uint64,
) {
	name := multiplexerResetCookieName(cluster)
	dataPaths := []string{getMultiplexerCookiePath(baseURL)}
	cleanupPath := GetOIDCLogoutCookiePath(baseURL, cluster)

	clearSupersededResetCookies(w, r, name, version, dataPaths...)
	setResetCookieAtPaths(w, r, name, version, cleanupPath, dataPaths...)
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
//
//nolint:funlen // Publishes matching ID-token and login-cutoff state.
func SetIDTokenCookie(
	w http.ResponseWriter,
	r *http.Request,
	cluster, idToken, baseURL string,
	sessionTTL int,
) error {
	if idToken == "" || SanitizeClusterName(cluster) == "" {
		return nil
	}

	version := nextRefreshCookieVersion()
	markerName := "headlamp-login-id-token-" + EncodeClusterForURL(cluster)
	deferCleanup := hasLoginMarkerRegistryEntry(r, markerName)

	if !deferCleanup {
		clearSupersededMarkerResetCookies(
			w,
			r,
			markerName,
			idTokenResetCookieName(cluster),
			GetOIDCLogoutCookiePath(baseURL, cluster),
			version-1,
		)
	}

	clearSupersededLoginFamily(
		w,
		r,
		"headlamp-id-token-"+SanitizeClusterName(cluster),
		markerName,
		GetOIDCLogoutCookiePath(baseURL, cluster),
	)

	err := setEncodedTokenCookie(
		w,
		r,
		fmt.Sprintf(
			"headlamp-id-token-%s.login%020d",
			SanitizeClusterName(cluster),
			version,
		),
		idToken,
		sessionTTL,
		version,
		GetOIDCLogoutCookiePath(baseURL, cluster),
		maxIDTokenChunks,
	)

	if !deferCleanup || hasLegacyIDTokenCookies(r, cluster) {
		clearLegacyIDTokenCookies(w, r, cluster, baseURL)
	}

	if err == nil {
		setLoginFamilyMarker(
			w,
			r,
			markerName,
			baseURL,
			version,
			len(splitToken(idToken)),
			sessionTTL,
			loginCookieFamily,
		)
	}

	setLoginCutoffCookie(
		w,
		r,
		idTokenResetCookieName(cluster),
		version-1,
		GetOIDCLogoutCookiePath(baseURL, cluster),
	)

	return err
}

func setLoginCutoffCookie(
	w http.ResponseWriter,
	r *http.Request,
	name string,
	version uint64,
	path string,
) {
	http.SetCookie(w, &http.Cookie{ //nolint:gosec // Cookie cutoff metadata is not a credential.
		Name:     fmt.Sprintf("%s.v%020d", name, version),
		Value:    "",
		HttpOnly: true,
		Secure:   IsSecureContext(r),
		SameSite: http.SameSiteStrictMode,
		Path:     path,
		MaxAge:   int(loginCutoffRetention / time.Second),
	})
}

func clearSupersededLoginFamily(
	w http.ResponseWriter,
	r *http.Request,
	cookiePrefix, markerName, cookiePath string,
	preserveVersions ...uint64,
) {
	index := indexWithLoginMarkers(r)
	markers := requestPreservedCookieMetadata(r).markers
	secure := IsSecureContext(r)

	for name, value := range markers {
		if name == markerName || strings.HasPrefix(name, markerName+".") {
			index[name] = value
		}
	}

	for name, value := range index {
		if name != markerName && !strings.HasPrefix(name, markerName+".") {
			continue
		}

		family, versionAndChunks, found := strings.Cut(value, ":")
		versionText, chunkText, chunksFound := strings.Cut(versionAndChunks, ":")
		chunkText, _, _ = strings.Cut(chunkText, ":")
		version, versionErr := strconv.ParseUint(versionText, 10, 64)

		chunks, chunkErr := strconv.Atoi(chunkText)

		if family == "l" {
			family = loginCookieFamily
		}

		if !found || !chunksFound || versionErr != nil || chunkErr != nil ||
			(family != loginCookieFamily && family != "v") ||
			chunks < 1 || chunks > maxAuthTokenChunks {
			continue
		}

		if len(preserveVersions) > 0 && version == preserveVersions[0] {
			continue
		}

		familyPrefix := fmt.Sprintf("%s.%s%020d", cookiePrefix, family, version)

		for i := 0; i < chunks; i++ {
			if registryCleanupHeaders(w) >= maxRegistryCleanupHeaders {
				return
			}

			clearAuthCookieName(w, secure, cookiePath, fmt.Sprintf("%s.%d", familyPrefix, i))
		}
	}
}

func clearSupersededMarkerResetCookies(
	w http.ResponseWriter,
	r *http.Request,
	markerName, resetName, cookiePath string,
	currentCutoff uint64,
) {
	for _, entry := range loginMarkerRegistryEntries(r, markerName) {
		for _, cutoff := range loginCutoffHistory(entry, currentCutoff) {
			before := registryCleanupHeaders(w)
			clearAuthCookieName(
				w,
				IsSecureContext(r),
				cookiePath,
				fmt.Sprintf(
					"%s.v%020d",
					resetName,
					cutoff,
				),
			)

			if registryCleanupHeaders(w) > before {
				recordCompletedLoginCutoffCleanup(r, markerName, cutoff)
			}
		}
	}
}

func recordCompletedLoginCutoffCleanup(
	r *http.Request,
	markerName string,
	cutoff uint64,
) {
	completed, _ := r.Context().Value(loginCutoffCleanupKey{}).(map[string]map[uint64]struct{})
	if completed == nil {
		completed = make(map[string]map[uint64]struct{})
	}

	cutoffs := completed[markerName]
	if cutoffs == nil {
		cutoffs = make(map[uint64]struct{})
		completed[markerName] = cutoffs
	}

	cutoffs[cutoff] = struct{}{}
	*r = *r.WithContext(context.WithValue(r.Context(), loginCutoffCleanupKey{}, completed))
}

func retireCompletedLoginCutoffHistory(
	r *http.Request,
	entries []loginMarkerRegistryEntry,
) []loginMarkerRegistryEntry {
	completed, _ := r.Context().Value(loginCutoffCleanupKey{}).(map[string]map[uint64]struct{})
	if len(completed) == 0 {
		return entries
	}

	for index := range entries {
		entry := &entries[index]

		cutoffs := completed[entry.Name]
		if len(cutoffs) == 0 {
			continue
		}

		history := loginCutoffHistory(*entry, entry.Cutoff)

		pending := history[:0]
		for _, cutoff := range history {
			if _, retired := cutoffs[cutoff]; !retired {
				pending = append(pending, cutoff)
			}
		}

		entry.PreviousCutoff = 0

		entry.CleanupCutoffs = append([]uint64(nil), pending...)
	}

	return entries
}

func registryCleanupHeaders(w http.ResponseWriter) int {
	count := 0

	for _, value := range w.Header().Values("Set-Cookie") {
		if strings.Contains(value, "Max-Age=0") {
			count++
		}
	}

	return count
}

func hasVersionedAuthTokenCookie(r *http.Request, cluster string) bool {
	return len(readVersionedTokenCandidates(
		requestCookieIndex(r),
		"headlamp-auth-"+SanitizeClusterName(cluster),
		maxAuthTokenChunks,
	)) > 0
}

func removeMultiplexerCookieFamily(header http.Header, cluster string) {
	dataPrefix := "headlamp-multiplexer-auth-" + multiplexerCookieCluster(cluster)
	registryPrefix, _ := loginMarkerRegistryPrefix(
		"headlamp-login-multiplexer-" + EncodeClusterForURL(cluster),
	)

	header["Set-Cookie"] = slices.DeleteFunc(
		header["Set-Cookie"],
		func(value string) bool {
			name := setCookieName(value)

			return name == dataPrefix ||
				strings.HasPrefix(name, dataPrefix+".") ||
				(registryPrefix != "" && strings.HasPrefix(name, registryPrefix))
		},
	)
}

//nolint:funlen,gocognit,gocyclo // Coordinates bounded marker registry and legacy marker cleanup.
func setLoginFamilyMarker(
	w http.ResponseWriter,
	r *http.Request,
	name, baseURL string,
	version uint64,
	chunks, sessionTTL int,
	family string,
	registryOptions ...any,
) {
	registryPrefix, ok := loginMarkerRegistryPrefix(name)
	if !ok {
		return
	}

	markerCookieName := fmt.Sprintf("%s.%s%020d", name, family, version)
	preserved := requestPreservedCookieMetadata(r).markers

	storedFamily := family
	if storedFamily == loginCookieFamily {
		storedFamily = "l"
	}

	expiryUnix := loginMarkerExpiry(name, sessionTTL)

	entries := responseLoginMarkerRegistry(w, r, registryPrefix)

	entry := loginMarkerRegistryEntry{
		Name:       name,
		Family:     storedFamily,
		Version:    version,
		Chunks:     chunks,
		ExpiryUnix: expiryUnix,
	}
	if family == loginCookieFamily && version > 0 {
		entry.Cutoff = version - 1
	}

	registryVersion := uint64(0)

	for _, option := range registryOptions {
		switch value := option.(type) {
		case uint64:
			registryVersion = value
		case loginMarkerCutoff:
			entry.Cutoff = uint64(value)
		}
	}

	updated := mergeLoginMarkerRegistryEntries(entries, []loginMarkerRegistryEntry{entry})
	updated = retireCompletedLoginCutoffHistory(r, updated)

	values := w.Header().Values("Set-Cookie")
	w.Header().Del("Set-Cookie")

	for _, value := range values {
		name, _, found := strings.Cut(value, "=")

		_, registry := strings.CutPrefix(name, registryPrefix)
		if !found || !registry {
			w.Header().Add("Set-Cookie", value)
		}
	}

	if registryVersion == 0 {
		registryVersion = version
	}

	registryExpiry := time.Now().Add(loginCutoffRetention)

	for _, entry := range updated {
		retainUntil := entry.RetainUntil
		if retainUntil == 0 {
			retainUntil = entry.ExpiryUnix
		}

		expiry := time.Unix(retainUntil, 0)
		if expiry.After(registryExpiry) {
			registryExpiry = expiry
		}
	}

	registryTTL := sessionTTL
	if !registryExpiry.IsZero() {
		registryTTL = max(1, int(time.Until(registryExpiry).Seconds()))
	}

	registryPaths := []string{"/" + strings.Trim(baseURL, "/")}
	if registryPaths[0] != "/" {
		registryPaths[0] += "/"
	}

	for _, registryPath := range registryPaths {
		http.SetCookie(w, &http.Cookie{ //nolint:gosec // Per-cluster bounded cleanup metadata.
			Name:     fmt.Sprintf("%s%020d", registryPrefix, registryVersion),
			Value:    encodeLoginMarkerRegistry(updated),
			HttpOnly: true,
			Secure:   IsSecureContext(r),
			SameSite: http.SameSiteLaxMode,
			Path:     registryPath,
			MaxAge:   registryTTL,
		})
	}

	for _, cookie := range r.Cookies() {
		versionText, found := strings.CutPrefix(cookie.Name, registryPrefix)
		if !found {
			continue
		}

		oldVersion, err := strconv.ParseUint(versionText, 10, 64)
		if err == nil && oldVersion < registryVersion {
			for _, registryPath := range registryPaths {
				clearAuthCookieName(w, IsSecureContext(r), registryPath, cookie.Name)
			}
		}
	}

	for oldName := range requestCookieIndex(r) {
		if oldName != markerCookieName &&
			(oldName == name || strings.HasPrefix(oldName, name+".")) {
			for _, registryPath := range registryPaths {
				clearAuthCookieName(w, IsSecureContext(r), registryPath, oldName)
			}
		}
	}

	for oldName := range preserved {
		if oldName != markerCookieName &&
			(oldName == name || strings.HasPrefix(oldName, name+".")) {
			for _, registryPath := range registryPaths {
				clearAuthCookieName(w, IsSecureContext(r), registryPath, oldName)
			}
		}
	}
}

func loginMarkerExpiry(name string, sessionTTL int) int64 {
	if sessionTTL <= 0 || !strings.HasPrefix(name, "headlamp-login-auth-") {
		return 0
	}

	return time.Now().Add(time.Duration(sessionTTL) * time.Second).Unix()
}

func loginMarkerRegistryPrefix(name string) (string, bool) {
	for _, prefix := range []string{
		"headlamp-login-auth-",
		"headlamp-login-id-token-",
		"headlamp-login-multiplexer-",
	} {
		encoded, found := strings.CutPrefix(name, prefix)
		if !found {
			continue
		}

		if _, err := DecodeClusterFromURL(encoded); err != nil {
			return "", false
		}

		sum := sha256.Sum256([]byte(encoded))
		hash := base64.RawURLEncoding.EncodeToString(sum[:8])

		return loginMarkerRegistryCookiePrefix + hash + ".v", true
	}

	return "", false
}

func setVersionedIDTokenCookie(
	w http.ResponseWriter,
	r *http.Request,
	cluster, idToken, baseURL string,
	sessionTTL int,
	version uint64,
) error {
	return setEncodedTokenCookie(
		w,
		r,
		fmt.Sprintf(
			"headlamp-id-token-%s.v%020d",
			SanitizeClusterName(cluster),
			version,
		),
		idToken,
		sessionTTL,
		version,
		GetOIDCLogoutCookiePath(baseURL, cluster),
		maxIDTokenChunks,
	)
}

// GetIDTokenFromCookie retrieves the ID token cookie for a specific cluster.
// Supports chunked cookies for large ID tokens.
func GetIDTokenFromCookie(r *http.Request, cluster string) (string, error) {
	sanitizedCluster := SanitizeClusterName(cluster)
	if sanitizedCluster == "" {
		return "", errors.New("invalid cluster name")
	}

	index := requestCookieIndex(r)
	resetVersion := idTokenResetVersion(r, cluster)

	for _, candidate := range readVersionedTokenCandidates(
		index,
		"headlamp-id-token-"+sanitizedCluster,
		maxIDTokenChunks,
	) {
		if candidate.version > resetVersion {
			return candidate.token, nil
		}
	}

	if resetVersion > 0 {
		return "", http.ErrNoCookie
	}

	if token := readTokenChunksFromIndex(
		index,
		"headlamp-id-token-"+sanitizedCluster,
		maxIDTokenChunks,
	); token != "" {
		return token, nil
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

	prefix := "headlamp-id-token-" + sanitizedCluster + "."
	for _, cookie := range r.Cookies() {
		if strings.HasPrefix(cookie.Name, prefix+"v") ||
			strings.HasPrefix(cookie.Name, prefix+"s") ||
			strings.HasPrefix(cookie.Name, prefix+loginCookieFamily) ||
			strings.HasPrefix(cookie.Name, prefix+"current") {
			clearAuthCookieName(w, secure, cookiePath, cookie.Name)
		}
	}

	setIDTokenResetCookie(w, r, cluster, baseURL)
	clearLoginMarkerRegistryCookies(w, r, cluster, baseURL)
}

func clearLoginMarkerRegistryCookies(
	w http.ResponseWriter,
	r *http.Request,
	cluster, baseURL string,
) {
	registryPath := "/" + strings.Trim(baseURL, "/")
	if registryPath != "/" {
		registryPath += "/"
	}

	prefixes := map[string]struct{}{}

	for _, markerName := range []string{
		"headlamp-login-auth-" + EncodeClusterForURL(cluster),
		"headlamp-login-id-token-" + EncodeClusterForURL(cluster),
		"headlamp-login-multiplexer-" + EncodeClusterForURL(cluster),
	} {
		if prefix, ok := loginMarkerRegistryPrefix(markerName); ok {
			prefixes[prefix] = struct{}{}
		}
	}

	for _, cookie := range r.Cookies() {
		for prefix := range prefixes {
			version, found := strings.CutPrefix(cookie.Name, prefix)
			if !found {
				continue
			}

			if _, err := strconv.ParseUint(version, 10, 64); err != nil {
				continue
			}

			clearAuthCookieName(w, IsSecureContext(r), registryPath, cookie.Name)

			break
		}
	}
}

func clearOlderVersionedIDTokenCookies(
	w http.ResponseWriter,
	r *http.Request,
	cluster, baseURL string,
	currentVersion uint64,
) {
	sanitizedCluster := SanitizeClusterName(cluster)
	prefix := "headlamp-id-token-" + sanitizedCluster + "."
	legacyPrefix := "headlamp-id-token-" + sanitizedCluster + "."
	path := GetOIDCLogoutCookiePath(baseURL, cluster)
	secure := IsSecureContext(r)

	for _, cookie := range r.Cookies() {
		legacyName := strings.TrimPrefix(cookie.Name, legacyPrefix)
		if legacyName != cookie.Name {
			if _, err := strconv.Atoi(legacyName); err == nil {
				clearAuthCookieName(w, secure, path, cookie.Name)
			}
		}

		versionText := strings.TrimPrefix(cookie.Name, prefix)
		if versionText == cookie.Name {
			continue
		}

		versionText, _, _ = strings.Cut(versionText, ".")

		versionText = strings.TrimPrefix(versionText, "v")
		versionText = strings.TrimPrefix(versionText, loginCookieFamily)

		version, err := strconv.ParseUint(versionText, 10, 64)
		if err == nil && version < currentVersion {
			clearAuthCookieName(w, secure, path, cookie.Name)
		}
	}
}

func clearLegacyIDTokenCookies(
	w http.ResponseWriter,
	r *http.Request,
	cluster, baseURL string,
) {
	sanitizedCluster := SanitizeClusterName(cluster)
	path := GetOIDCLogoutCookiePath(baseURL, cluster)
	prefix := "headlamp-id-token-" + sanitizedCluster

	for i := 0; i < maxLegacyIDTokenCleanupChunks; i++ {
		clearLegacyCookieName(w, r, path, fmt.Sprintf("%s.%d", prefix, i))
	}

	for _, cookie := range r.Cookies() {
		name := strings.TrimPrefix(cookie.Name, prefix+".")
		if name == cookie.Name {
			continue
		}

		index, err := strconv.Atoi(name)
		if err == nil && index >= maxLegacyIDTokenCleanupChunks && index < maxIDTokenChunks {
			clearLegacyCookieName(w, r, path, cookie.Name)
		}
	}
}

func clearLegacyMultiplexerCookies(
	w http.ResponseWriter,
	r *http.Request,
	cluster, baseURL string,
) {
	prefix := "headlamp-multiplexer-auth-" + multiplexerCookieCluster(cluster)
	path := getMultiplexerCookiePath(baseURL)

	for i := 0; i < maxLegacyMultiplexerCleanupChunks; i++ {
		clearLegacyCookieName(w, r, path, fmt.Sprintf("%s.%d", prefix, i))
	}

	for _, cookie := range r.Cookies() {
		name := strings.TrimPrefix(cookie.Name, prefix+".")
		if name == cookie.Name {
			continue
		}

		index, err := strconv.Atoi(name)
		if err == nil && index >= maxLegacyMultiplexerCleanupChunks && index < maxAuthTokenChunks {
			clearLegacyCookieName(w, r, path, cookie.Name)
		}
	}
}

func clearLegacyCookieName(
	w http.ResponseWriter,
	_ *http.Request,
	path, name string,
) {
	if registryCleanupHeaders(w) >= maxRegistryCleanupHeaders {
		return
	}

	http.SetCookie(w, &http.Cookie{ //nolint:gosec // Compact tombstones are matched by name and path.
		Name:     name,
		Value:    "",
		SameSite: http.SameSiteLaxMode,
		Path:     path,
		MaxAge:   -1,
	})
}

func setIDTokenResetCookie(
	w http.ResponseWriter,
	r *http.Request,
	cluster, baseURL string,
) {
	setIDTokenResetCookieAt(w, r, cluster, baseURL, nextRefreshCookieVersion())
}

func setIDTokenResetCookieAt(
	w http.ResponseWriter,
	r *http.Request,
	cluster, baseURL string,
	version uint64,
) {
	sanitizedCluster := SanitizeClusterName(cluster)
	if sanitizedCluster == "" {
		return
	}

	paths := []string{
		GetOIDCLogoutCookiePath(baseURL, cluster),
		GetCookiePath(baseURL, cluster),
	}
	name := idTokenResetCookieName(cluster)
	cleanupPath := GetOIDCLogoutCookiePath(baseURL, cluster)

	clearSupersededResetCookies(w, r, name, version, paths...)
	setResetCookieAtPaths(w, r, name, version, cleanupPath, paths...)
}

func clearSupersededResetCookies(
	w http.ResponseWriter,
	r *http.Request,
	name string,
	version uint64,
	paths ...string,
) {
	for _, cookie := range r.Cookies() {
		versionText, found := strings.CutPrefix(cookie.Name, name+".v")
		if !found {
			continue
		}

		oldVersion, err := strconv.ParseUint(versionText, 10, 64)
		if err != nil || oldVersion >= version {
			continue
		}

		for _, path := range paths {
			clearAuthCookieName(w, IsSecureContext(r), path, cookie.Name)
		}
	}

	if cookie, err := r.Cookie(name); err == nil {
		oldVersion, parseErr := strconv.ParseUint(cookie.Value, 10, 64)
		if parseErr == nil && oldVersion < version {
			for _, path := range paths {
				clearAuthCookieName(
					w,
					IsSecureContext(r),
					path,
					fmt.Sprintf("%s.v%020d", name, oldVersion),
				)
			}
		}
	}
}

func setResetCookieAtPaths(
	w http.ResponseWriter,
	r *http.Request,
	name string,
	version uint64,
	cleanupPath string,
	paths ...string,
) {
	http.SetCookie(w, &http.Cookie{ //nolint:gosec // Reset metadata is not a credential.
		Name:     name,
		Value:    fmt.Sprintf("%020d", version),
		HttpOnly: true,
		Secure:   IsSecureContext(r),
		SameSite: http.SameSiteStrictMode,
		Path:     cleanupPath,
		MaxAge:   365 * 24 * 60 * 60,
	})

	for _, path := range paths {
		http.SetCookie(w, &http.Cookie{ //nolint:gosec // Immutable reset metadata is not a credential.
			Name:     fmt.Sprintf("%s.v%020d", name, version),
			Value:    fmt.Sprintf("%020d", version),
			HttpOnly: true,
			Secure:   IsSecureContext(r),
			SameSite: http.SameSiteStrictMode,
			Path:     path,
			MaxAge:   365 * 24 * 60 * 60,
		})
	}
}

func idTokenResetCookieName(cluster string) string {
	return "headlamp-reset-id-token-" + EncodeClusterForURL(cluster)
}

func idTokenResetVersion(r *http.Request, cluster string) uint64 {
	index := indexWithLoginMarkers(r)
	fixed, _ := strconv.ParseUint(
		index[idTokenResetCookieName(cluster)],
		10,
		64,
	)
	version := max(
		fixed,
		versionedResetCookieValue(index, idTokenResetCookieName(cluster)),
	)

	markerVersion := loginMarkerResetVersion(
		index,
		"headlamp-login-id-token-"+EncodeClusterForURL(cluster),
	)
	if markerVersion > version {
		return markerVersion
	}

	return version
}

func clearIDTokenChunkCookie(
	w http.ResponseWriter,
	secure bool,
	cookiePath, sanitizedCluster string,
	index int,
) {
	if registryCleanupHeaders(w) >= maxRegistryCleanupHeaders {
		return
	}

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

func clearCookiePrefixChunk(
	w http.ResponseWriter,
	secure bool,
	cookiePath, prefix string,
	index int,
) bool {
	if registryCleanupHeaders(w) >= maxRegistryCleanupHeaders {
		return false
	}

	// G124: Secure is set from IsSecureContext so localhost development still works.
	cookie := &http.Cookie{ //nolint:gosec // Secure follows the current request.
		Name:     fmt.Sprintf("%s.%d", prefix, index),
		Value:    "",
		HttpOnly: true,
		Secure:   secure,
		SameSite: http.SameSiteStrictMode,
		Path:     cookiePath,
		MaxAge:   -1,
	}
	http.SetCookie(w, cookie)

	return true
}

// splitToken splits a token into chunks of a given size.
func splitToken(token string) []string {
	var chunks []string

	for i := 0; i < len(token); i += chunkSize {
		end := i + chunkSize
		if end > len(token) {
			end = len(token)
		}

		chunks = append(chunks, token[i:end])
	}

	return chunks
}
