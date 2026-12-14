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

package auth_test

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/stretchr/testify/require"
)

func TestMultiplexerOwnerReplacementSignalsAuthenticationChange(t *testing.T) {
	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/shared/state", nil)
	// Use the helper's stable hash by issuing the old owner cookie through the
	// same API first, then replace it on the next request.
	first := httptest.NewRecorder()
	auth.SetMultiplexerOwnerCookie(first, request, "shared", "old-connection", "", 60)
	require.Equal(t, "1", first.Header().Get("X-Headlamp-Auth-Changed"))

	request = httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/shared/state", nil)
	for _, cookie := range first.Result().Cookies() {
		request.AddCookie(cookie)
	}

	second := httptest.NewRecorder()
	auth.SetMultiplexerOwnerCookie(second, request, "shared", "new-connection", "", 60)

	require.Equal(t, "1", second.Header().Get("X-Headlamp-Auth-Changed"))
}

const (
	localhost       = "localhost:3000"
	localhostOrigin = "http://localhost:3000"
)

func addRequestCookie(req *http.Request, name, value string) {
	//nolint:gosec // Request cookie fixture; response security attributes do not apply.
	req.AddCookie(&http.Cookie{Name: name, Value: value})
}

func TestSanitizeClusterName(t *testing.T) {
	tests := []struct {
		input    string
		expected string
	}{
		{"my-cluster", "my-cluster"},
		{"my_cluster", "my_cluster"},
		{"cluster123", "cluster123"},
		{"my-cluster@#$%", "my-cluster"},
		{"", ""},
		{"very-long-cluster-name-that-exceeds-fifty-characters-limit", "very-long-cluster-name-that-exceeds-fifty-characte"},
	}

	for _, test := range tests {
		result := auth.SanitizeClusterName(test.input)
		if result != test.expected {
			t.Errorf("SanitizeClusterName(%q) = %q, expected %q", test.input, result, test.expected)
		}
	}
}

var isSecureContextTests = []struct {
	name     string
	setupReq func() *http.Request
	expected bool
}{
	{
		name: "HTTPS request",
		setupReq: func() *http.Request {
			req := httptest.NewRequestWithContext(context.Background(), "GET", "https://example.com", nil)
			req.TLS = &tls.ConnectionState{}

			return req
		},
		expected: true,
	},
	{
		name: "HTTP with X-Forwarded-Proto https",
		setupReq: func() *http.Request {
			req := httptest.NewRequest("GET", "http://example.com", nil)
			req.Header.Set("X-Forwarded-Proto", "https")

			return req
		},
		expected: true,
	},
	{
		name: "HTTP with X-Forwarded-Proto uppercase HTTPS",
		setupReq: func() *http.Request {
			req := httptest.NewRequestWithContext(context.Background(), "GET", "http://example.com", nil)
			req.Header.Set("X-Forwarded-Proto", "HTTPS")

			return req
		},
		expected: true,
	},
	{
		name: "HTTP with X-Forwarded-Proto multi-hop https, http",
		setupReq: func() *http.Request {
			req := httptest.NewRequestWithContext(context.Background(), "GET", "http://example.com", nil)
			req.Header.Set("X-Forwarded-Proto", "https, http")

			return req
		},
		expected: true,
	},
	{
		name: "HTTP with X-Forwarded-Proto multi-hop https,https",
		setupReq: func() *http.Request {
			req := httptest.NewRequestWithContext(context.Background(), "GET", "http://example.com", nil)
			req.Header.Set("X-Forwarded-Proto", "https,https")

			return req
		},
		expected: true,
	},
	{
		name: "HTTP with X-Forwarded-Proto multi-hop http, https",
		setupReq: func() *http.Request {
			req := httptest.NewRequestWithContext(context.Background(), "GET", "http://example.com", nil)
			req.Header.Set("X-Forwarded-Proto", "http, https")

			return req
		},
		expected: false,
	},
	{
		name: "HTTP with X-Forwarded-Proto invalid scheme",
		setupReq: func() *http.Request {
			req := httptest.NewRequestWithContext(context.Background(), "GET", "http://example.com", nil)
			req.Header.Set("X-Forwarded-Proto", "ftp")

			return req
		},
		expected: false,
	},
	{
		name: "localhost HTTP",
		setupReq: func() *http.Request {
			req := httptest.NewRequest("GET", localhostOrigin, nil)
			req.Host = localhost

			return req
		},
		expected: false,
	},
	{
		name: "127.0.0.1 HTTP",
		setupReq: func() *http.Request {
			req := httptest.NewRequest("GET", "http://127.0.0.1:3000", nil)
			req.Host = "127.0.0.1:3000"

			return req
		},
		expected: false,
	},
	{
		name: "plain HTTP",
		setupReq: func() *http.Request {
			req := httptest.NewRequest("GET", "http://example.com", nil)
			req.Host = "example.com"

			return req
		},
		expected: false,
	},
}

func TestIsSecureContext(t *testing.T) {
	for _, test := range isSecureContextTests {
		t.Run(test.name, func(t *testing.T) {
			req := test.setupReq()
			result := auth.IsSecureContext(req)

			if result != test.expected {
				t.Errorf("IsSecureContext() = %v, expected %v", result, test.expected)
			}
		})
	}
}

var getForwardedProtoTests = []struct {
	name     string
	header   string
	expected string
}{
	{
		name:     "empty header",
		header:   "",
		expected: "",
	},
	{
		name:     "simple https",
		header:   "https",
		expected: "https",
	},
	{
		name:     "simple http",
		header:   "http",
		expected: "http",
	},
	{
		name:     "uppercase HTTPS",
		header:   "HTTPS",
		expected: "https",
	},
	{
		name:     "uppercase HTTP",
		header:   "HTTP",
		expected: "http",
	},
	{
		name:     "whitespace padding",
		header:   "  https  ",
		expected: "https",
	},
	{
		name:     "multi-value comma-separated https, http",
		header:   "https, http",
		expected: "https",
	},
	{
		name:     "multi-value comma-separated https,https",
		header:   "https,https",
		expected: "https",
	},
	{
		name:     "multi-value comma-separated http, https",
		header:   "http, https",
		expected: "http",
	},
	{
		name:     "multi-value with extra spaces",
		header:   "  https  , http, ws",
		expected: "https",
	},
	{
		name:     "unsupported scheme ftp",
		header:   "ftp",
		expected: "",
	},
	{
		name:     "unsupported scheme websocket",
		header:   "ws",
		expected: "",
	},
	{
		name:     "malformed value",
		header:   "javascript:alert(1)",
		expected: "",
	},
}

func TestGetForwardedProto(t *testing.T) {
	for _, tt := range getForwardedProtoTests {
		t.Run(tt.name, func(t *testing.T) {
			req := httptest.NewRequestWithContext(context.Background(), "GET", "http://example.com", nil)
			if tt.header != "" {
				req.Header.Set("X-Forwarded-Proto", tt.header)
			}

			result := auth.GetForwardedProto(req)
			require.Equal(t, tt.expected, result)
		})
	}

	t.Run("nil request", func(t *testing.T) {
		require.Equal(t, "", auth.GetForwardedProto(nil))
	})
}

func TestGetCookiePath(t *testing.T) {
	tests := []struct {
		name     string
		baseURL  string
		cluster  string
		wantPath string
	}{
		{
			name:     "empty base URL",
			baseURL:  "",
			cluster:  "test-cluster",
			wantPath: "/clusters/test-cluster",
		},
		{
			name:     "base URL without leading slash",
			baseURL:  "headlamp",
			cluster:  "test-cluster",
			wantPath: "/headlamp/clusters/test-cluster",
		},
		{
			name:     "base URL with leading slash",
			baseURL:  "/headlamp",
			cluster:  "test-cluster",
			wantPath: "/headlamp/clusters/test-cluster",
		},
		{
			name:     "base URL with trailing slash",
			baseURL:  "/headlamp/",
			cluster:  "test-cluster",
			wantPath: "/headlamp/clusters/test-cluster",
		},
		{
			name:     "slash-containing cluster",
			baseURL:  "/headlamp",
			cluster:  "team/cluster",
			wantPath: "/headlamp/clusters/team/cluster",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := auth.GetCookiePath(tt.baseURL, tt.cluster)
			if got != tt.wantPath {
				t.Errorf("getCookiePath() = %q, want %q", got, tt.wantPath)
			}
		})
	}
}

func TestClusterURLSegmentEncoding(t *testing.T) {
	for _, cluster := range []string{"team/cluster", "team/../prod", "dömäin/cluster", "~YWJj"} {
		encoded := auth.EncodeClusterForURL(cluster)
		if strings.Contains(encoded, "/") || encoded == "." || encoded == ".." {
			t.Errorf("Encoded cluster %q is not path-safe: %q", cluster, encoded)
		}

		decoded, err := auth.DecodeClusterFromURL(encoded)
		if err != nil {
			t.Fatalf("DecodeClusterFromURL(%q) failed: %v", encoded, err)
		}

		if decoded != cluster {
			t.Errorf("DecodeClusterFromURL(%q) = %q, want %q", encoded, decoded, cluster)
		}
	}
}

// The cluster segment is percent-encoded like browsers encode a URL path, and
// characters browsers send unencoded are kept as is.
func TestGetCookiePathPercentEncodesCluster(t *testing.T) {
	for _, tt := range []struct{ baseURL, cluster, wantPath string }{
		{"", "my cluster", "/clusters/my%20cluster"},
		{"/headlamp", "café", "/headlamp/clusters/caf%C3%A9"},
		{"", "prod:eu(1)!", "/clusters/prod:eu(1)!"},
	} {
		if got := auth.GetCookiePath(tt.baseURL, tt.cluster); got != tt.wantPath {
			t.Errorf("GetCookiePath(%q, %q) = %q, want %q", tt.baseURL, tt.cluster, got, tt.wantPath)
		}
	}
}

// Browsers match a cookie's Path against the percent-encoded request path, so
// the Set-Cookie Path must be encoded the same way for the cookie to come back.
func TestSetTokenCookiePathIsPercentEncoded(t *testing.T) {
	for cluster, wantPath := range map[string]string{
		"my cluster": "/clusters/my%20cluster",
		"café":       "/clusters/caf%C3%A9",
	} {
		req := httptest.NewRequestWithContext(context.Background(), "GET", localhost, nil)
		req.Host = localhost
		w := httptest.NewRecorder()

		require.NoError(t, auth.SetTokenCookie(w, req, cluster, "test-token", "", 100))

		for _, header := range w.Result().Header.Values("Set-Cookie") {
			if strings.HasPrefix(header, "headlamp-multiplexer-auth-") {
				require.Contains(t, header, "; Path=/wsMultiplexer;", "cluster %q", cluster)
			} else {
				require.Contains(t, header, "; Path="+wantPath+";", "cluster %q", cluster)
			}
		}
	}
}

//nolint:funlen // Verifies both cluster and multiplexer cookie issuance/readback together.
func TestSetAndGetAuthCookie(t *testing.T) {
	req := httptest.NewRequestWithContext(context.Background(), "GET", localhost, nil)
	req.Host = localhost
	w := httptest.NewRecorder()

	// Test setting a cookie
	testTTL := 100
	if err := auth.SetTokenCookie(w, req, "test-cluster", "test-token", "", testTTL); err != nil {
		t.Fatalf("SetTokenCookie failed: %v", err)
	}

	// Check if cookie was set
	cookies := w.Result().Cookies()
	if len(cookies) != 5 {
		t.Fatalf("Expected scoped and multiplexer token/cleanup cookies, got %d", len(cookies))
	}

	cookie := cookies[0]
	if cookie.Name != "headlamp-auth-test-cluster.0" {
		t.Errorf("Expected cookie name 'headlamp-auth-test-cluster.0', got %q", cookie.Name)
	}

	if cookie.Value != "test-token" {
		t.Errorf("Expected cookie value 'test-token', got %q", cookie.Value)
	}

	if !cookie.HttpOnly {
		t.Error("Expected HttpOnly to be true")
	}

	if cookie.SameSite != http.SameSiteStrictMode {
		t.Error("Expected SameSite to be SameSiteStrictMode")
	}

	if cookie.MaxAge != testTTL {
		t.Errorf("Expected MaxAge to be %d, got %d", testTTL, cookie.MaxAge)
	}

	var multiplexerCookie *http.Cookie

	for _, candidate := range cookies {
		if strings.HasPrefix(candidate.Name, "headlamp-multiplexer-auth-") &&
			candidate.MaxAge > 0 {
			multiplexerCookie = candidate
		}
	}

	require.NotNil(t, multiplexerCookie)
	require.Equal(t, "/wsMultiplexer", multiplexerCookie.Path)

	// Test getting the cookie
	req.AddCookie(cookie)

	token, err := auth.GetTokenFromCookie(req, "test-cluster")
	if err != nil {
		t.Fatalf("GetAuthCookie failed: %v", err)
	}

	if token != "test-token" {
		t.Errorf("Expected token 'test-token', got %q", token)
	}

	wsRequest := httptest.NewRequestWithContext(context.Background(), "GET", "/wsMultiplexer", nil)
	wsRequest.AddCookie(multiplexerCookie)
	wsToken, err := auth.GetTokenFromCookie(wsRequest, "test-cluster")
	require.NoError(t, err)
	require.Equal(t, "test-token", wsToken)
}

func TestMultiplexerAuthCookiesDoNotCollideForSanitizedClusters(t *testing.T) {
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	loginURL, err := url.Parse("https://headlamp.example/")
	require.NoError(t, err)
	wsURL, err := url.Parse("https://headlamp.example/wsMultiplexer")
	require.NoError(t, err)

	for cluster, token := range map[string]string{"team/a": "slash-token", "teama": "plain-token"} {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, loginURL.String(), nil)
		recorder := httptest.NewRecorder()
		require.NoError(t, auth.SetTokenCookie(recorder, req, cluster, token, "", 3600))
		jar.SetCookies(loginURL, recorder.Result().Cookies())
	}

	wsRequest := httptest.NewRequestWithContext(context.Background(), http.MethodGet, wsURL.String(), nil)
	for _, cookie := range jar.Cookies(wsURL) {
		wsRequest.AddCookie(cookie)
	}

	slashToken, err := auth.GetTokenFromCookie(wsRequest, "team/a")
	require.NoError(t, err)
	plainToken, err := auth.GetTokenFromCookie(wsRequest, "teama")
	require.NoError(t, err)
	require.Equal(t, "slash-token", slashToken)
	require.Equal(t, "plain-token", plainToken)

	clearResponse := httptest.NewRecorder()
	auth.ClearTokenCookieBounded(clearResponse, wsRequest, "team/a", "")
	jar.SetCookies(loginURL, clearResponse.Result().Cookies())

	remaining := httptest.NewRequestWithContext(context.Background(), http.MethodGet, wsURL.String(), nil)
	for _, cookie := range jar.Cookies(wsURL) {
		remaining.AddCookie(cookie)
	}

	plainToken, err = auth.GetTokenFromCookie(remaining, "teama")
	require.NoError(t, err)
	require.Equal(t, "plain-token", plainToken)
}

func TestMultiplexerBootstrapPreservesLoginExpiry(t *testing.T) {
	const cluster = "expiry"

	login := httptest.NewRequestWithContext(t.Context(), http.MethodGet, localhostOrigin, nil)
	loginResponse := httptest.NewRecorder()
	require.NoError(t, auth.SetTokenCookie(loginResponse, login, cluster, "token", "", 120))

	bootstrap := httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/clusters/"+cluster+"/multiplexer-auth", nil,
	)
	for _, cookie := range loginResponse.Result().Cookies() {
		bootstrap.AddCookie(cookie)
	}

	response := httptest.NewRecorder()
	require.NoError(t, auth.SetMultiplexerTokenCookie(response, bootstrap, cluster, "token", "", 120))
	socketCookie := firstCookie(response, "headlamp-multiplexer-auth-")
	require.NotNil(t, socketCookie)
	require.LessOrEqual(t, socketCookie.MaxAge, 120)
	require.Greater(t, socketCookie.MaxAge, 0)
	require.False(t, socketCookie.Expires.IsZero())

	legacy := httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/clusters/"+cluster+"/multiplexer-auth", nil,
	)
	legacyToken := "header." + base64.RawURLEncoding.EncodeToString(
		[]byte(fmt.Sprintf(`{"exp":%d}`, time.Now().Add(time.Minute).Unix())),
	) + ".signature"
	legacy.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-" + auth.SanitizeClusterName(cluster) + ".0",
		Value:    legacyToken,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	legacyResponse := httptest.NewRecorder()
	require.NoError(t, auth.SetMultiplexerTokenCookie(
		legacyResponse, legacy, cluster, legacyToken, "", 120,
	))
	legacySocketCookie := firstCookie(legacyResponse, "headlamp-multiplexer-auth-")
	require.NotNil(t, legacySocketCookie)
	require.Positive(t, legacySocketCookie.MaxAge)
	require.LessOrEqual(t, legacySocketCookie.MaxAge, 60)
	require.False(t, legacySocketCookie.Expires.IsZero())
}

func TestMultiplexerBootstrapUsesRefreshedRequestExpiry(t *testing.T) {
	const cluster = "refreshed-expiry"

	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil)
	request.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-expiry-" + auth.SanitizeClusterName(cluster),
		Value:    fmt.Sprint(time.Now().Add(5 * time.Second).Unix()),
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})
	require.NoError(t, auth.SetTokenCookie(
		httptest.NewRecorder(), request, cluster, "renewed", "", 300,
	))

	response := httptest.NewRecorder()
	require.NoError(t, auth.SetMultiplexerTokenCookie(
		response, request, cluster, "renewed", "", 300,
	))
	socketCookie := firstCookie(response, "headlamp-multiplexer-auth-")
	require.NotNil(t, socketCookie)
	require.Greater(t, socketCookie.MaxAge, 200)
}

func TestMultiplexerBootstrapSupportsLargeLoginTokens(t *testing.T) {
	const cluster = "large-token"

	token := strings.Repeat("a", 9000)
	login := httptest.NewRequestWithContext(t.Context(), http.MethodGet, localhostOrigin, nil)
	loginResponse := httptest.NewRecorder()
	require.NoError(t, auth.SetTokenCookie(loginResponse, login, cluster, token, "", 120))

	bootstrap := httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/clusters/"+cluster+"/multiplexer-auth", nil,
	)
	for _, cookie := range loginResponse.Result().Cookies() {
		bootstrap.AddCookie(cookie)
	}

	response := httptest.NewRecorder()
	require.NoError(t, auth.SetMultiplexerTokenCookie(response, bootstrap, cluster, token, "", 120))

	multiplexerChunks := 0

	for _, cookie := range response.Result().Cookies() {
		if strings.HasPrefix(cookie.Name, "headlamp-multiplexer-auth-") && cookie.Value != "" {
			multiplexerChunks++
		}
	}

	require.Greater(t, multiplexerChunks, 2)
}

func firstCookie(recorder *httptest.ResponseRecorder, prefix string) *http.Cookie {
	for _, cookie := range recorder.Result().Cookies() {
		if strings.HasPrefix(cookie.Name, prefix) && cookie.Value != "" {
			return cookie
		}
	}

	return nil
}

func TestGetAuthCookieChunked(t *testing.T) {
	req := httptest.NewRequestWithContext(context.Background(), "GET", localhostOrigin, nil)
	req.Host = localhost
	w := httptest.NewRecorder()

	// Create a long token that will be chunked
	longToken := strings.Repeat("a", 5000)

	// Test setting a cookie
	if err := auth.SetTokenCookie(w, req, "test-cluster", longToken, "", 86400); err != nil {
		t.Fatalf("SetTokenCookie failed: %v", err)
	}

	// Check if cookie was set
	cookies := w.Result().Cookies()
	if len(cookies) != 7 {
		t.Fatalf("Expected scoped and multiplexer chunks plus cleanup cookies, got %d", len(cookies))
	}

	// Test getting the cookie
	for _, cookie := range cookies {
		req.AddCookie(cookie)
	}

	token, err := auth.GetTokenFromCookie(req, "test-cluster")
	if err != nil {
		t.Fatalf("GetAuthCookie failed: %v", err)
	}

	if token != longToken {
		t.Errorf("Expected token to be %q, got %q", longToken, token)
	}
}

func TestSetAuthTokenCookieEnforcesBoundedChunks(t *testing.T) {
	req := httptest.NewRequestWithContext(context.Background(), "GET", localhostOrigin, nil)
	req.Host = localhost

	t.Run("accepts boundary", func(t *testing.T) {
		w := httptest.NewRecorder()
		token := strings.Repeat("a", 32*3800)

		if err := auth.SetTokenCookie(w, req, "test-cluster", token, "", 86400); err != nil {
			t.Fatalf("SetTokenCookie rejected boundary token: %v", err)
		}

		cookies := w.Result().Cookies()
		if len(cookies) != 65 {
			t.Fatalf("Expected bounded scoped and socket cookies plus expiry, got %d", len(cookies))
		}

		for _, cookie := range cookies {
			if strings.HasPrefix(cookie.Name, "headlamp-auth-expiry-") {
				continue
			}

			if strings.HasPrefix(cookie.Name, "headlamp-multiplexer-auth-") {
				require.Positive(t, cookie.MaxAge)
				require.NotEmpty(t, cookie.Value)

				continue
			}

			if cookie.Value == "" || cookie.MaxAge == -1 {
				t.Fatalf("Expected stored boundary chunk, got %#v", cookie)
			}
		}
	})

	t.Run("rejects oversized token without emitting cleanup cookies", func(t *testing.T) {
		w := httptest.NewRecorder()
		token := strings.Repeat("a", 32*3800+1)

		err := auth.SetTokenCookie(w, req, "test-cluster", token, "", 86400)
		require.Error(t, err)
		require.Empty(t, w.Result().Cookies(), "oversized token rejection must not emit Set-Cookie headers")
	})
}

func TestSetAuthTokenCookieRejectsOversizedWithoutClearingExisting(t *testing.T) {
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)

	target, err := url.Parse("https://headlamp.example" + auth.GetCookiePath("", "test-cluster"))
	require.NoError(t, err)

	muxTarget, err := url.Parse("https://headlamp.example/wsMultiplexer")
	require.NoError(t, err)

	seedReq := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "https://headlamp.example/", nil)
	seedW := httptest.NewRecorder()
	require.NoError(t, auth.SetTokenCookie(seedW, seedReq, "test-cluster", "existing-token", "", 86400))
	jar.SetCookies(target, seedW.Result().Cookies())
	jar.SetCookies(muxTarget, seedW.Result().Cookies())

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "https://headlamp.example/", nil)
	w := httptest.NewRecorder()

	err = auth.SetTokenCookie(w, req, "test-cluster", strings.Repeat("a", 32*3800+1), "", 86400)
	require.Error(t, err)

	cookies := w.Result().Cookies()
	require.Empty(t, cookies, "oversized token rejection must not emit Set-Cookie headers")

	muxErr := auth.SetMultiplexerTokenCookie(httptest.NewRecorder(), req, "test-cluster", "valid-token", "", 86400)
	require.ErrorIs(t, muxErr, auth.ErrAuthenticationSessionExpiryMissing,
		"failed SetTokenCookie must not record session expiry on the request")

	jar.SetCookies(target, cookies)
	jar.SetCookies(muxTarget, cookies)

	verifyReq := httptest.NewRequestWithContext(context.Background(), http.MethodGet, target.String(), nil)
	for _, cookie := range jar.Cookies(target) {
		verifyReq.AddCookie(cookie)
	}

	got, err := auth.GetTokenFromCookie(verifyReq, "test-cluster")
	require.NoError(t, err)
	require.Equal(t, "existing-token", got)

	muxVerifyReq := httptest.NewRequestWithContext(context.Background(), http.MethodGet, muxTarget.String(), nil)
	for _, cookie := range jar.Cookies(muxTarget) {
		muxVerifyReq.AddCookie(cookie)
	}

	gotMux, err := auth.GetTokenFromCookie(muxVerifyReq, "test-cluster")
	require.NoError(t, err)
	require.Equal(t, "existing-token", gotMux)
}

func TestGetAuthTokenCookieIgnoresChunksBeyondStorageLimit(t *testing.T) {
	req := httptest.NewRequestWithContext(context.Background(), "GET", localhostOrigin, nil)

	for i := 0; i < 32; i++ {
		addRequestCookie(req, fmt.Sprintf("headlamp-auth-test-cluster.%d", i), "a")
	}

	addRequestCookie(req, "headlamp-auth-test-cluster.32", "stale")

	token, err := auth.GetTokenFromCookie(req, "test-cluster")
	if err != nil {
		t.Fatalf("GetTokenFromCookie failed: %v", err)
	}

	if token != strings.Repeat("a", 32) {
		t.Fatalf("Expected only supported chunks, got %q", token)
	}
}

func TestGetAuthTokenCookieStopsAtTerminalChunk(t *testing.T) {
	req := httptest.NewRequestWithContext(context.Background(), "GET", localhostOrigin, nil)
	addRequestCookie(req, "headlamp-auth-test-cluster.0", "current")
	addRequestCookie(req, "headlamp-auth-test-cluster.1", "")
	addRequestCookie(req, "headlamp-auth-test-cluster.2", "stale")

	token, err := auth.GetTokenFromCookie(req, "test-cluster")
	if err != nil {
		t.Fatalf("GetTokenFromCookie failed: %v", err)
	}

	if token != "current" {
		t.Fatalf("Expected terminal chunk to hide stale suffix, got %q", token)
	}
}

func TestClearAuthCookie(t *testing.T) {
	req := httptest.NewRequestWithContext(context.Background(), "GET", localhostOrigin, nil)
	req.Host = localhost
	w := httptest.NewRecorder()

	// Set cookie
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-test-cluster.0",
		Value:    "test-token",
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
		Path:     "/",
		MaxAge:   86400, // 24 hours
	})

	// Clear a cookie
	auth.ClearTokenCookie(w, req, "test-cluster", "")

	// Check if cookie was set
	cookies := w.Result().Cookies()
	if len(cookies) != 3 {
		t.Fatalf("Expected expiry, scoped and multiplexer cleanup cookies, got %d", len(cookies))
	}

	// Test clearing the cookie
	auth.ClearTokenCookie(w, req, "test-cluster", "")

	// Check if cookie was cleared
	clearedCookies := w.Result().Cookies()
	if len(clearedCookies) != 3 {
		t.Fatalf("Expected 3 cleanup cookies, got %d", len(clearedCookies))
	}

	var cookie *http.Cookie

	for _, candidate := range clearedCookies {
		if candidate.Name == "headlamp-auth-test-cluster.0" {
			cookie = candidate
		}
	}

	require.NotNil(t, cookie)

	if cookie.Name != "headlamp-auth-test-cluster.0" {
		t.Errorf("Expected cookie name 'headlamp-auth-test-cluster.0', got %q", cookie.Name)
	}

	if cookie.Value != "" {
		t.Errorf("Expected cookie value to be empty, got %q", cookie.Value)
	}

	if cookie.MaxAge != -1 {
		t.Errorf("Expected MaxAge to be -1, got %d", cookie.MaxAge)
	}
}

func TestLogoutCookiesPreserveDesktopRewriteAttributes(t *testing.T) {
	req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, localhostOrigin, nil)

	w := httptest.NewRecorder()
	if err := auth.SetTokenCookie(w, req, "test-cluster", "short-token", "", 3600); err != nil {
		t.Fatal(err)
	}

	auth.ClearTokenCookieBounded(w, req, "test-cluster", "")

	if err := auth.SetIDTokenCookie(w, req, "test-cluster", "id-token", "", 3600); err != nil {
		t.Fatal(err)
	}

	auth.ClearIDTokenCookie(w, req, "test-cluster", "")

	for _, cookie := range w.Result().Cookies() {
		if cookie.SameSite != http.SameSiteStrictMode || !cookie.HttpOnly {
			t.Fatalf("Cookie %s bypasses desktop's Strict-to-None rewrite: %#v", cookie.Name, cookie)
		}
	}
}

func TestSetAndGetIDTokenCookie(t *testing.T) {
	req := httptest.NewRequestWithContext(context.Background(), "GET", localhost, nil)
	req.Host = localhost
	w := httptest.NewRecorder()

	testTTL := 100
	if err := auth.SetIDTokenCookie(w, req, "test-cluster", "test-id-token", "", testTTL); err != nil {
		t.Fatalf("SetIDTokenCookie failed: %v", err)
	}

	cookies := w.Result().Cookies()
	if len(cookies) < 1 {
		t.Fatalf("Expected at least 1 cookie, got %d", len(cookies))
	}

	cookie := cookies[0]
	if cookie.Name != "headlamp-id-token-test-cluster.0" {
		t.Errorf("Expected cookie name 'headlamp-id-token-test-cluster.0', got %q", cookie.Name)
	}

	if cookie.Value != "test-id-token" {
		t.Errorf("Expected cookie value 'test-id-token', got %q", cookie.Value)
	}

	if !cookie.HttpOnly {
		t.Error("Expected HttpOnly to be true")
	}

	if cookie.SameSite != http.SameSiteStrictMode {
		t.Error("Expected ID token cookie SameSite to be SameSiteStrictMode")
	}

	if cookie.MaxAge != testTTL {
		t.Errorf("Expected MaxAge to be %d, got %d", testTTL, cookie.MaxAge)
	}

	if cookie.Path != auth.GetOIDCLogoutCookiePath("", "test-cluster") {
		t.Errorf("Expected logout-only cookie path, got %q", cookie.Path)
	}

	req.AddCookie(cookie)

	idToken, err := auth.GetIDTokenFromCookie(req, "test-cluster")
	if err != nil {
		t.Fatalf("GetIDTokenFromCookie failed: %v", err)
	}

	if idToken != "test-id-token" {
		t.Errorf("Expected ID token 'test-id-token', got %q", idToken)
	}
}

func TestGetIDTokenCookieChunked(t *testing.T) {
	req := httptest.NewRequestWithContext(context.Background(), "GET", localhostOrigin, nil)
	req.Host = localhost
	w := httptest.NewRecorder()

	longIDToken := strings.Repeat("a", 5000)

	if err := auth.SetIDTokenCookie(w, req, "test-cluster", longIDToken, "", 86400); err != nil {
		t.Fatalf("SetIDTokenCookie failed: %v", err)
	}

	cookies := w.Result().Cookies()
	if len(cookies) < 2 {
		t.Fatalf("Expected at least 2 cookies for a chunked ID token, got %d", len(cookies))
	}

	for _, cookie := range cookies {
		req.AddCookie(cookie)
	}

	idToken, err := auth.GetIDTokenFromCookie(req, "test-cluster")
	if err != nil {
		t.Fatalf("GetIDTokenFromCookie failed: %v", err)
	}

	if idToken != longIDToken {
		t.Errorf("Expected ID token to be %d characters, got %d", len(longIDToken), len(idToken))
	}
}

func TestGetIDTokenCookieIgnoresChunksBeyondStorageLimit(t *testing.T) {
	req := httptest.NewRequestWithContext(context.Background(), "GET", localhostOrigin, nil)

	for i := 0; i < 16; i++ {
		addRequestCookie(req, fmt.Sprintf("headlamp-id-token-test-cluster.%d", i), "a")
	}

	addRequestCookie(req, "headlamp-id-token-test-cluster.16", "stale")

	idToken, err := auth.GetIDTokenFromCookie(req, "test-cluster")
	if err != nil {
		t.Fatalf("GetIDTokenFromCookie failed: %v", err)
	}

	if idToken != strings.Repeat("a", 16) {
		t.Fatalf("Expected only supported chunks, got %q", idToken)
	}
}

func TestGetIDTokenCookieStopsAtTerminalChunk(t *testing.T) {
	req := httptest.NewRequestWithContext(context.Background(), "GET", localhostOrigin, nil)
	addRequestCookie(req, "headlamp-id-token-test-cluster.0", "current")
	addRequestCookie(req, "headlamp-id-token-test-cluster.1", "")
	addRequestCookie(req, "headlamp-id-token-test-cluster.2", "stale")

	idToken, err := auth.GetIDTokenFromCookie(req, "test-cluster")
	if err != nil {
		t.Fatalf("GetIDTokenFromCookie failed: %v", err)
	}

	if idToken != "current" {
		t.Fatalf("Expected terminal chunk to hide stale suffix, got %q", idToken)
	}
}

func TestClearIDTokenCookie(t *testing.T) {
	req := httptest.NewRequestWithContext(context.Background(), "GET", localhostOrigin, nil)
	req.Host = localhost
	w := httptest.NewRecorder()

	req.AddCookie(&http.Cookie{
		Name:     "headlamp-id-token-test-cluster.0",
		Value:    "test-id-token",
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
		Path:     "/clusters/test-cluster",
		MaxAge:   86400,
	})

	auth.ClearIDTokenCookie(w, req, "test-cluster", "")

	cookies := w.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatalf("Expected chunk-zero invalidation, got %d cookies", len(cookies))
	}

	cookie := cookies[0]
	if cookie.Name != "headlamp-id-token-test-cluster.0" {
		t.Errorf("Expected cookie name 'headlamp-id-token-test-cluster.0', got %q", cookie.Name)
	}

	if cookie.Value != "" {
		t.Errorf("Expected cookie value to be empty, got %q", cookie.Value)
	}

	if cookie.MaxAge != -1 {
		t.Errorf("Expected MaxAge to be -1, got %d", cookie.MaxAge)
	}

	if cookie.Path != auth.GetOIDCLogoutCookiePath("", "test-cluster") {
		t.Errorf("Expected logout-only cookie path, got %q", cookie.Path)
	}
}

func TestClearIDTokenCookieChunked(t *testing.T) {
	req := httptest.NewRequestWithContext(context.Background(), "GET", localhostOrigin, nil)
	req.Host = localhost
	w := httptest.NewRecorder()

	//nolint:gosec // Test cookie used for local test request
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-id-token-test-cluster.0",
		Value:    "chunk0",
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
		Path:     "/clusters/test-cluster",
		MaxAge:   86400,
	})
	//nolint:gosec // Test cookie used for local test request
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-id-token-test-cluster.1",
		Value:    "chunk1",
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
		Path:     "/clusters/test-cluster",
		MaxAge:   86400,
	})
	auth.ClearIDTokenCookie(w, req, "test-cluster", "")

	cookies := w.Result().Cookies()
	if len(cookies) != 2 {
		t.Fatalf("Expected both visible chunks cleared, got %d cookies", len(cookies))
	}

	for _, cookie := range cookies {
		if cookie.Value != "" {
			t.Errorf("Expected cookie value to be empty, got %q", cookie.Value)
		}

		if cookie.MaxAge != -1 {
			t.Errorf("Expected MaxAge to be -1, got %d", cookie.MaxAge)
		}

		if cookie.Path != auth.GetOIDCLogoutCookiePath("", "test-cluster") {
			t.Errorf("Expected logout-only cookie path, got %q", cookie.Path)
		}
	}
}

func TestSetIDTokenCookieClearsAllSurplusChunks(t *testing.T) {
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatalf("Failed to create cookie jar: %v", err)
	}

	logoutURL, err := url.Parse(
		"https://headlamp.example" + auth.GetOIDCLogoutCookiePath("/headlamp", "test-cluster"),
	)
	if err != nil {
		t.Fatalf("Failed to parse logout URL: %v", err)
	}

	callbackURL, err := url.Parse("https://headlamp.example/headlamp/oidc-callback")
	if err != nil {
		t.Fatalf("Failed to parse callback URL: %v", err)
	}

	oldCookies := []*http.Cookie{
		newSecureTestCookie("headlamp-id-token-test-cluster.0", "old0", logoutURL.Path),
		newSecureTestCookie("headlamp-id-token-test-cluster.1", "old1", logoutURL.Path),
		newSecureTestCookie("headlamp-id-token-test-cluster.2", "old2", logoutURL.Path),
		newSecureTestCookie("headlamp-id-token-test-cluster.3", "old3", logoutURL.Path),
	}
	jar.SetCookies(logoutURL, oldCookies)

	req := httptest.NewRequestWithContext(context.Background(), "GET", callbackURL.String(), nil)

	req.Host = localhost
	for _, cookie := range jar.Cookies(callbackURL) {
		req.AddCookie(cookie)
	}

	if len(req.Cookies()) != 0 {
		t.Fatalf("Expected logout-scoped chunks to be absent at the callback path, got %#v", req.Cookies())
	}

	w := httptest.NewRecorder()

	if err := auth.SetIDTokenCookie(w, req, "test-cluster", "short-token", "/headlamp", 86400); err != nil {
		t.Fatalf("SetIDTokenCookie failed: %v", err)
	}

	cookies := w.Result().Cookies()
	if len(cookies) != 2 {
		t.Fatalf("Expected ID token chunk and terminal cleanup cookie, got %d", len(cookies))
	}

	terminalCookie := cookies[1]
	if terminalCookie.Name != "headlamp-id-token-test-cluster.1" ||
		terminalCookie.Value != "" || terminalCookie.MaxAge != -1 {
		t.Errorf("Expected terminal cleanup cookie, got %#v", terminalCookie)
	}

	if terminalCookie.Path != logoutURL.Path {
		t.Errorf("Expected terminal cookie path %q, got %q", logoutURL.Path, terminalCookie.Path)
	}
}

func TestSetIDTokenCookieRejectsMoreThanBoundedChunks(t *testing.T) {
	jar, err := cookiejar.New(nil)
	require.NoError(t, err)

	logoutURL, err := url.Parse("https://headlamp.example" + auth.GetOIDCLogoutCookiePath("", "test-cluster"))
	require.NoError(t, err)

	seedReq := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "https://headlamp.example/", nil)
	seedW := httptest.NewRecorder()
	require.NoError(t, auth.SetIDTokenCookie(seedW, seedReq, "test-cluster", "existing-id-token", "", 86400))
	jar.SetCookies(logoutURL, seedW.Result().Cookies())

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "https://headlamp.example/", nil)
	w := httptest.NewRecorder()

	err = auth.SetIDTokenCookie(w, req, "test-cluster", strings.Repeat("a", 100_000), "", 86400)
	require.Error(t, err)

	cookies := w.Result().Cookies()
	require.Empty(t, cookies, "oversized ID token rejection must not emit Set-Cookie headers")

	jar.SetCookies(logoutURL, cookies)

	verifyReq := httptest.NewRequestWithContext(context.Background(), http.MethodGet, logoutURL.String(), nil)
	for _, cookie := range jar.Cookies(logoutURL) {
		verifyReq.AddCookie(cookie)
	}

	got, err := auth.GetIDTokenFromCookie(verifyReq, "test-cluster")
	require.NoError(t, err)
	require.Equal(t, "existing-id-token", got)
}

func newSecureTestCookie(name, value, path string) *http.Cookie {
	return &http.Cookie{
		Name:     name,
		Value:    value,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
		Path:     path,
	}
}

func TestClearIDTokenCookieClearsChunksAcrossGaps(t *testing.T) {
	req := httptest.NewRequestWithContext(context.Background(), "GET", localhostOrigin, nil)
	req.Host = localhost
	//nolint:gosec // Test cookie used for local test request
	req.AddCookie(&http.Cookie{
		Name:  "headlamp-id-token-test-cluster.0",
		Value: "chunk0",
		Path:  auth.GetOIDCLogoutCookiePath("", "test-cluster"),
	})
	//nolint:gosec // Test cookie used for local test request
	req.AddCookie(&http.Cookie{
		Name:  "headlamp-id-token-test-cluster.2",
		Value: "chunk2",
		Path:  auth.GetOIDCLogoutCookiePath("", "test-cluster"),
	})

	w := httptest.NewRecorder()

	auth.ClearIDTokenCookie(w, req, "test-cluster", "")

	cookies := w.Result().Cookies()
	if len(cookies) != 2 {
		t.Fatalf("Expected both visible chunks cleared across gaps, got %d cookies", len(cookies))
	}

	for i, cookie := range cookies {
		expectedName := fmt.Sprintf("headlamp-id-token-test-cluster.%d", i*2)
		if cookie.Name != expectedName || cookie.MaxAge != -1 {
			t.Errorf("Expected cleared cookie %q, got %#v", expectedName, cookies[i])
		}
	}
}

//nolint:funlen // Exercises both auth and ID-token resize/clear lifecycles.
func TestLogoutInvalidationSurvivesTokenResizeAndRelogin(t *testing.T) {
	tests := []struct {
		name  string
		path  string
		set   func(http.ResponseWriter, *http.Request, string, string, string, int) error
		get   func(*http.Request, string) (string, error)
		clear func(http.ResponseWriter, *http.Request, string, string)
	}{
		{"auth", auth.GetCookiePath("", "main"), auth.SetTokenCookie, auth.GetTokenFromCookie, auth.ClearTokenCookieBounded},
		{
			"id", auth.GetOIDCLogoutCookiePath("", "main"),
			auth.SetIDTokenCookie, auth.GetIDTokenFromCookie, auth.ClearIDTokenCookie,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			jar, err := cookiejar.New(nil)
			require.NoError(t, err)
			target, err := url.Parse("https://headlamp.example" + tc.path)
			require.NoError(t, err)

			hiddenReq := httptest.NewRequestWithContext(context.Background(), http.MethodPost,
				"https://headlamp.example/oidc-callback", nil)

			for _, token := range []string{strings.Repeat("a", 12000), "short", strings.Repeat("b", 8000)} {
				w := httptest.NewRecorder()
				if err := tc.set(w, hiddenReq, "main", token, "", 3600); err != nil {
					t.Fatal(err)
				}

				jar.SetCookies(hiddenReq.URL, w.Result().Cookies())

				req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, target.String(), nil)
				for _, cookie := range jar.Cookies(target) {
					req.AddCookie(cookie)
				}

				got, err := tc.get(req, "main")
				if err != nil || got != token {
					t.Fatalf("token resize corrupted value: error=%v length=%d, want %d", err, len(got), len(token))
				}

				w = httptest.NewRecorder()
				tc.clear(w, hiddenReq, "main", "")

				expectedClears := 1
				if tc.name == "auth" {
					expectedClears = 3
				}

				require.Len(t, w.Result().Cookies(), expectedClears,
					"Hidden chunks require chunk-zero invalidation for each cookie scope")
				jar.SetCookies(hiddenReq.URL, w.Result().Cookies())

				req = httptest.NewRequestWithContext(context.Background(), http.MethodGet, target.String(), nil)
				for _, cookie := range jar.Cookies(target) {
					req.AddCookie(cookie)
				}

				if got, _ := tc.get(req, "main"); got != "" {
					t.Fatal("Remaining suffix cookies authenticated after logout")
				}
			}
		})
	}
}

func TestDynamicOwnerCookieIsApplicationScopedAndClearedOnlyWhenPresent(t *testing.T) {
	for _, test := range []struct{ baseURL, path string }{{"", "/"}, {"/headlamp/", "/headlamp"}} {
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "http://headlamp.example/", nil)
		response := httptest.NewRecorder()
		auth.SetDynamicOwnerCookie(response, request, "session-value", test.baseURL, 600)

		cookies := response.Result().Cookies()
		require.Len(t, cookies, 1)
		require.Equal(t, "headlamp-dynamic-owner", cookies[0].Name)
		require.Equal(t, "session-value", cookies[0].Value)
		require.Equal(t, test.path, cookies[0].Path)
		require.True(t, cookies[0].HttpOnly)
		require.Equal(t, http.SameSiteStrictMode, cookies[0].SameSite)
		require.Equal(t, 600, cookies[0].MaxAge)

		follow := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "http://headlamp.example/", nil)
		follow.AddCookie(cookies[0])
		require.Equal(t, "session-value", auth.GetDynamicOwnerCookie(follow))

		cleared := httptest.NewRecorder()
		auth.ClearDynamicOwnerCookie(cleared, follow, test.baseURL)

		clearCookies := cleared.Result().Cookies()
		require.Len(t, clearCookies, 1)
		require.Equal(t, test.path, clearCookies[0].Path)
		require.Negative(t, clearCookies[0].MaxAge)
	}

	plain := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "http://headlamp.example/", nil)
	require.Empty(t, auth.GetDynamicOwnerCookie(plain))

	untouched := httptest.NewRecorder()
	auth.ClearDynamicOwnerCookie(untouched, plain, "")
	require.Empty(t, untouched.Result().Cookies(), "clearing must not emit a cookie the browser does not hold")

	expired := httptest.NewRecorder()
	auth.ExpireDynamicOwnerCookie(expired, plain, "")
	require.Len(t, expired.Result().Cookies(), 1)
	require.Negative(t, expired.Result().Cookies()[0].MaxAge,
		"login callbacks must expire an owner cookie omitted by SameSite")

	generation := httptest.NewRecorder()
	auth.SetDynamicOwnerGenerationCookie(generation, plain, "browser-generation", "", 3600)
	generationCookie := generation.Result().Cookies()
	require.Len(t, generationCookie, 1)
	require.True(t, generationCookie[0].HttpOnly)
	require.Equal(t, http.SameSiteStrictMode, generationCookie[0].SameSite)

	plain.AddCookie(generationCookie[0])
	require.Equal(t, "browser-generation", auth.GetDynamicOwnerGenerationCookie(plain))
}

func TestMultiplexerOwnerCookieLifecycle(t *testing.T) {
	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "http://headlamp.example/", nil)
	issued := httptest.NewRecorder()
	auth.SetMultiplexerOwnerCookie(issued, request, "stateless", "connection-abc", "", 60)

	ownerCookies := issued.Result().Cookies()
	require.Len(t, ownerCookies, 2)
	require.ElementsMatch(t, []string{"/wsMultiplexer", "/clusters/stateless"},
		[]string{ownerCookies[0].Path, ownerCookies[1].Path})

	follow := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "http://headlamp.example/", nil)
	for _, cookie := range ownerCookies {
		follow.AddCookie(cookie)
	}

	require.Equal(t, "connection-abc", auth.GetMultiplexerOwnerCookie(follow, "stateless"))
	require.Empty(t, auth.GetMultiplexerOwnerCookie(follow, "other"))
	require.False(t, auth.MultiplexerReconnectRequired(follow, "stateless"))

	cleared := httptest.NewRecorder()
	auth.ClearMultiplexerOwnerCookie(cleared, follow, "stateless", "")
	require.Equal(t, "1", cleared.Header().Get("X-Headlamp-Auth-Changed"))

	var marker *http.Cookie

	for _, cookie := range cleared.Result().Cookies() {
		if strings.HasPrefix(cookie.Name, "headlamp-multiplexer-reconnect-") {
			marker = cookie
			continue
		}

		require.Negative(t, cookie.MaxAge, cookie.Name)
	}

	require.NotNil(t, marker)
	require.Equal(t, "true", marker.Value)

	reconnecting := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "http://headlamp.example/", nil)
	reconnecting.AddCookie(marker)
	require.True(t, auth.MultiplexerReconnectRequired(reconnecting, "stateless"))

	acknowledged := httptest.NewRecorder()
	auth.ClearMultiplexerReconnectCookie(acknowledged, reconnecting, "stateless", "")

	ack := acknowledged.Result().Cookies()
	require.Len(t, ack, 1)
	require.Equal(t, marker.Name, ack[0].Name)
	require.Negative(t, ack[0].MaxAge)
}
