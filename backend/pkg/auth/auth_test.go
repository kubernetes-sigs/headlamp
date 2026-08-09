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
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"golang.org/x/oauth2"
)

const refreshNew = "REFRESH_NEW"

var discoveryTokenID atomic.Uint64

type observedDoneContext struct {
	context.Context
	observed chan struct{}
	once     sync.Once
}

func (c *observedDoneContext) Done() <-chan struct{} {
	c.once.Do(func() { close(c.observed) })

	return c.Context.Done()
}

func TestDecodeBase64JSON(t *testing.T) {
	tests := []struct {
		name        string
		input       string
		want        map[string]interface{}
		expectError bool
	}{
		{
			name:  "valid base64 JSON",
			input: "eyJ1c2VyIjoiam9obiIsImFnZSI6MzB9", // {"user":"john","age":30}
			want: map[string]interface{}{
				"user": "john",
				"age":  float64(30),
			},
			expectError: false,
		},
		{
			name:        "invalid base64 string",
			input:       "invalid_base64",
			want:        nil,
			expectError: true,
		},
		{
			name:        "valid base64 but invalid JSON",
			input:       "aW52YWxpZF9qc29u", // "invalid_json"
			want:        nil,
			expectError: true,
		},
		{
			name:        "empty JSON object",
			input:       "e30", // {}
			want:        map[string]interface{}{},
			expectError: false,
		},
		{
			name:        "empty string",
			input:       "",
			want:        nil,
			expectError: true,
		},
		{
			name: "URL-safe base64 with special characters",
			// {"url":"https://example.org/?q=123&r=abc","data":"test+/_-"}
			input: "eyJ1cmwiOiJodHRwczovL2V4YW1wbGUub3JnLz9xPTEyMyZyPWFiYyIsImRhdGEiOiJ0ZXN0Ky9fLSJ9",
			want: map[string]interface{}{
				"url":  "https://example.org/?q=123&r=abc",
				"data": "test+/_-",
			},
			expectError: false,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := auth.DecodeBase64JSON(tt.input)
			if (err != nil) != tt.expectError {
				t.Errorf("DecodeBase64JSON() error = %v, expectError %v", err, tt.expectError)
				return
			}

			if !reflect.DeepEqual(got, tt.want) {
				t.Errorf("DecodeBase64JSON() got = %v, want %v", got, tt.want)
			}
		})
	}
}

var parseClusterAndTokenTests = []struct {
	name        string
	url         string
	authHeader  string
	wantCluster string
	wantToken   string
	cookies     []*http.Cookie
}{
	{
		name:        "standard case",
		url:         "/clusters/test-cluster/api",
		authHeader:  "Bearer test-token",
		wantCluster: "test-cluster",
		wantToken:   "test-token",
	},
	{
		name:        "lowercase bearer",
		url:         "/clusters/abc/api",
		authHeader:  "bearer token-lowercase",
		wantCluster: "abc",
		wantToken:   "token-lowercase",
	},
	{
		name:        "uppercase bearer",
		url:         "/clusters/xyz/api",
		authHeader:  "BEARER token-upper",
		wantCluster: "xyz",
		wantToken:   "token-upper",
	},
	{
		name:        "extra spaces before bearer",
		url:         "/clusters/extra/api",
		authHeader:  "   Bearer  spaced-token",
		wantCluster: "extra",
		wantToken:   "spaced-token",
	},
	{
		name:        "not a clusters path",
		url:         "/no-clusters-prefix/api",
		authHeader:  "Bearer test-token",
		wantCluster: "",
		wantToken:   "test-token",
	},
	{
		name:        "multiple bearer tokens",
		url:         "/clusters/test/api",
		authHeader:  "Bearer xxx, Bearer yyy",
		wantCluster: "test",
		wantToken:   "",
	},
	{
		name:        "no cluster in path",
		url:         "/clusters/",
		authHeader:  "Bearer some-token",
		wantCluster: "",
		wantToken:   "some-token",
	},
	{
		name:        "cookie fallback when header missing",
		url:         "/clusters/cookie-cluster/api",
		wantCluster: "cookie-cluster",
		wantToken:   "cookie-token",
		cookies: []*http.Cookie{
			{
				Name:  "headlamp-auth-cookie-cluster.0",
				Value: "cookie-token",
			},
		},
	},
}

func TestBearerTokenValue(t *testing.T) {
	tests := []struct {
		name   string
		header string
		want   string
	}{
		{
			name:   "raw token",
			header: "raw-token",
			want:   "raw-token",
		},
		{
			name:   "bearer token",
			header: "Bearer raw-token",
			want:   "raw-token",
		},
		{
			name:   "case insensitive bearer token",
			header: "bearer raw-token",
			want:   "raw-token",
		},
		{
			name:   "uppercase bearer token",
			header: "BEARER raw-token",
			want:   "raw-token",
		},
		{
			name:   "trim whitespace",
			header: "  Bearer   raw-token  ",
			want:   "raw-token",
		},
		{
			name:   "tab separated bearer token",
			header: "Bearer\traw-token",
			want:   "raw-token",
		},
		{
			name:   "only bearer keyword is raw token",
			header: "Bearer",
			want:   "Bearer",
		},
		{
			name:   "bearer scheme without credentials",
			header: "Bearer ",
			want:   "",
		},
		{
			name:   "bearer-like raw token",
			header: "bearer",
			want:   "bearer",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			assert.Equal(t, tt.want, auth.BearerTokenValue(tt.header))
		})
	}
}

func TestParseClusterAndToken(t *testing.T) {
	for _, tt := range parseClusterAndTokenTests {
		t.Run(tt.name, func(t *testing.T) {
			req, err := http.NewRequestWithContext(context.Background(), "GET", tt.url, nil)
			if err != nil {
				t.Fatalf("ParseClusterAndToken() error = %v", err)
			}

			if tt.authHeader != "" {
				req.Header.Set("Authorization", tt.authHeader)
			}

			for _, cookie := range tt.cookies {
				req.AddCookie(cookie)
			}

			cluster, token := auth.ParseClusterAndToken(req)
			if cluster != tt.wantCluster {
				t.Errorf("ParseClusterAndToken() got cluster %q, want %q", cluster, tt.wantCluster)
			}

			if token != tt.wantToken {
				t.Errorf("ParseClusterAndToken() got token = %q, want %q", token, tt.wantToken)
			}
		})
	}
}

func TestStripBaseURL(t *testing.T) {
	tests := []struct {
		name    string
		path    string
		baseURL string
		want    string
	}{
		{"no base URL", "/clusters/main/api", "", "/clusters/main/api"},
		{"strips base URL", "/dev/headlamp/clusters/main/api", "/dev/headlamp", "/clusters/main/api"},
		{"base URL with trailing slash", "/dev/headlamp/clusters/main/api", "/dev/headlamp/", "/clusters/main/api"},
		{"path is the base URL", "/dev/headlamp", "/dev/headlamp", "/"},
		{"only matches on a segment boundary", "/dev/hlx/clusters/main/api", "/dev/hl", "/dev/hlx/clusters/main/api"},
		{"path outside base URL", "/clusters/main/api", "/dev/headlamp", "/clusters/main/api"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			assert.Equal(t, tt.want, auth.StripBaseURL(tt.path, tt.baseURL))
		})
	}
}

func TestParseClusterAndTokenWithBaseURL(t *testing.T) {
	const baseURL = "/dev/internal/headlamp"

	tests := []struct {
		name        string
		url         string
		wantCluster string
		wantToken   string
	}{
		{"cluster request under base URL", baseURL + "/clusters/main/api/v1/pods", "main", "cookie-token"},
		{"request outside base URL", "/other/clusters/main/api/v1/pods", "", ""},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, tt.url, nil)
			req.AddCookie(&http.Cookie{
				Name:     fmt.Sprintf("headlamp-auth-%s.0", auth.SanitizeClusterName("main")),
				Value:    "cookie-token",
				HttpOnly: true,
				Secure:   true,
				SameSite: http.SameSiteStrictMode,
			})

			cluster, token := auth.ParseClusterAndTokenWithBaseURL(req, baseURL)
			assert.Equal(t, tt.wantCluster, cluster)
			assert.Equal(t, tt.wantToken, token)
		})
	}
}

var berlinLocation = func() *time.Location {
	loc, err := time.LoadLocation("Europe/Berlin")
	if err != nil {
		panic(err)
	}

	return loc
}()

var getExpiryUnixTimeUTCTests = []struct {
	name         string
	tokenPayload map[string]interface{}
	want         time.Time
	wantDate     time.Time // a time in a different format to cross check
	expectError  bool
}{
	{
		name: "valid expiry time",
		tokenPayload: map[string]interface{}{
			"exp": float64(1609459200), // 2021-01-01 00:00:00 UTC
		},
		want:        time.Unix(1609459200, 0).UTC(),
		wantDate:    time.Date(2021, 1, 1, 0, 0, 0, 0, time.UTC),
		expectError: false,
	},
	{
		name: "cross check UTC handling is working, compare to UTC + 1 TZ",
		tokenPayload: map[string]interface{}{
			"exp": float64(1609459200), // 2021-01-01 00:00:00 UTC
		},
		want:        time.Unix(1609459200, 0).UTC(),
		wantDate:    time.Date(2021, 1, 1, 1, 0, 0, 0, berlinLocation), // 2021-01-01 01:00:00 CET
		expectError: false,
	},
	{
		name: "missing exp field",
		tokenPayload: map[string]interface{}{
			"other_field": "value",
		},
		want:        time.Time{},
		wantDate:    time.Time{},
		expectError: true,
	},
	{
		name: "invalid exp field type - string",
		tokenPayload: map[string]interface{}{
			"exp": "1609459200",
		},
		want:        time.Time{},
		wantDate:    time.Time{},
		expectError: true,
	},
	{
		name: "invalid exp field type - bool",
		tokenPayload: map[string]interface{}{
			"exp": true,
		},
		want:        time.Time{},
		wantDate:    time.Time{},
		expectError: true,
	},
	{
		name: "zero value for exp field",
		tokenPayload: map[string]interface{}{
			"exp": float64(0),
		},
		want:        time.Unix(0, 0).UTC(), // 1970-01-01 00:00:00 UTC
		wantDate:    time.Date(1970, 1, 1, 0, 0, 0, 0, time.UTC),
		expectError: false,
	},
	{
		name: "future expiry time",
		tokenPayload: map[string]interface{}{
			"exp": float64(32503680000), // 3000-01-01 00:00:00 UTC
		},
		want:        time.Unix(32503680000, 0).UTC(),
		wantDate:    time.Date(3000, 1, 1, 0, 0, 0, 0, time.UTC),
		expectError: false,
	},
}

func TestGetExpiryUnixTimeUTC(t *testing.T) {
	for _, tt := range getExpiryUnixTimeUTCTests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := auth.GetExpiryUnixTimeUTC(tt.tokenPayload)
			if (err != nil) != tt.expectError {
				t.Errorf("GetExpiryUnixTimeUTC() error = %v, expectError %v", err, tt.expectError)
				return
			}

			if !got.Equal(tt.want) {
				t.Errorf("GetExpiryUnixTimeUTC() got = %v, want %v", got, tt.want)
				return
			}

			// An extra check, to see if wantDate is also right.
			// To check we didn't typo entering the unix dates.
			// It also shows that there is not an error converting to UTC.
			if !got.Equal(tt.wantDate) {
				t.Errorf("GetExpiryUnixTimeUTC() got date = %v, wantDate %v", got, tt.wantDate)
				return
			}
		})
	}
}

const headerBase64 = "eyJhbGciOiJub25lIiwidHlwIjoiSldUIn0"

func makeJWTWithPayload(t *testing.T, payload map[string]interface{}) string {
	t.Helper()

	payloadBytes, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("failed to marshal payload: %v", err)
	}

	payloadBase64 := base64.RawURLEncoding.EncodeToString(payloadBytes)

	// 3 segments: header.payload.signature (signature)
	return headerBase64 + "." + payloadBase64 + "."
}

func TestIsTokenAboutToExpire_Window(t *testing.T) {
	now := time.Now()
	tests := []struct {
		name string
		exp  time.Time
		want bool
	}{
		{"within window", now.Add(auth.JWTExpirationTTL / 2), true},
		{"beyond window", now.Add(auth.JWTExpirationTTL + 30*time.Second), false},
		{"already expired", now.Add(-5 * time.Second), true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			token := makeJWTWithPayload(t, map[string]interface{}{"exp": float64(tt.exp.Unix())})
			if got := auth.IsTokenAboutToExpire(token); got != tt.want {
				t.Fatalf("IsTokenAboutToExpire() = %v, want %v (exp=%v, now=%v)",
					got, tt.want, tt.exp.UTC(), now.UTC())
			}
		})
	}
}

func TestIsTokenAboutToExpire_InvalidInputs(t *testing.T) {
	tests := []struct {
		name  string
		token string
	}{
		{"not three parts", "not-a-jwt"},
		{"invalid base64 payload", headerBase64 + ".%%%." + "."},
		{"missing exp", makeJWTWithPayload(t, map[string]interface{}{})},
		{"non-numeric exp", makeJWTWithPayload(t, map[string]interface{}{"exp": "1609459200"})},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := auth.IsTokenAboutToExpire(tt.token); got {
				t.Fatalf("IsTokenAboutToExpire() = true, want false for %s", tt.name)
			}
		})
	}
}

type cacheStub struct{}

func (cacheStub) Delete(ctx context.Context, k string) error {
	return nil
}

func (cacheStub) Get(ctx context.Context, k string) (interface{}, error) {
	return nil, nil
}

func (cacheStub) UpdateIf(context.Context, string, interface{}, func(interface{}) bool) error {
	return cache.ErrNotFound
}

func (cacheStub) GetAll(ctx context.Context, _ cache.Matcher) (map[string]interface{}, error) {
	return map[string]interface{}{}, nil
}

func (cacheStub) UpdateTTL(ctx context.Context, k string, ttl time.Duration) error {
	return nil
}

func (cacheStub) SetOnEvicted(callback func(key string, value interface{})) {
	// No-op for stub
}

func (cacheStub) Close() error {
	return nil
}

type fakeCache struct {
	cacheStub
	store    map[string]interface{}
	setCalls []struct {
		key string
		val interface{}
	}
	setWithTTLCalls []struct {
		key string
		val interface{}
		ttl time.Duration
	}
	deleteCalls    []string
	updateTTLCalls []struct {
		key string
		ttl time.Duration
	}
	errOnGet, errOnSet, errOnSetWithTTL error
}

var _ cache.Cache[interface{}] = (*fakeCache)(nil)

func seedRefreshOwner(f *fakeCache, token, clientID, issuerURL string) {
	if f.store == nil {
		f.store = make(map[string]interface{})
	}

	f.store["oidc-token-owner-"+token] = clientID + "\x00" + issuerURL
}

func TestCacheOIDCRefreshOwnerUsesSessionTTL(t *testing.T) {
	tokenCache := &fakeCache{store: make(map[string]interface{})}

	require.NoError(t, auth.CacheOIDCRefreshOwner(
		t.Context(), tokenCache, "token", "client", "https://issuer.example", 90*time.Second,
	))
	require.Len(t, tokenCache.setWithTTLCalls, 1)
	assert.Equal(t, 90*time.Second, tokenCache.setWithTTLCalls[0].ttl)
}

func (f *fakeCache) Get(_ context.Context, key string) (interface{}, error) {
	if f.errOnGet != nil {
		return nil, f.errOnGet
	}

	if f.store == nil {
		return nil, nil
	}

	return f.store[key], nil
}

func (f *fakeCache) storeSet(key string, val interface{}) {
	if f.store == nil {
		f.store = map[string]interface{}{}
	}

	f.store[key] = val
}

func (f *fakeCache) Set(_ context.Context, key string, val interface{}) error {
	f.setCalls = append(f.setCalls, struct {
		key string
		val interface{}
	}{key, val})

	f.storeSet(key, val)

	return f.errOnSet
}

func (f *fakeCache) UpdateIf(ctx context.Context, key string, val interface{}, matches func(interface{}) bool) error {
	if f.errOnGet != nil {
		return f.errOnGet
	}

	current, ok := f.store[key]
	if !ok {
		return cache.ErrNotFound
	}

	if !matches(current) {
		return errors.New("cache entry changed")
	}

	if err := f.Set(ctx, key, val); err != nil {
		return err
	}

	f.store[key] = val

	return nil
}

func (f *fakeCache) SetWithTTL(_ context.Context, key string, val interface{}, ttl time.Duration) error {
	f.setWithTTLCalls = append(f.setWithTTLCalls, struct {
		key string
		val interface{}
		ttl time.Duration
	}{key, val, ttl})

	f.storeSet(key, val)

	return f.errOnSetWithTTL
}

func (f *fakeCache) Delete(_ context.Context, key string) error {
	f.deleteCalls = append(f.deleteCalls, key)
	return nil
}

func (f *fakeCache) UpdateTTL(_ context.Context, key string, ttl time.Duration) error {
	f.updateTTLCalls = append(f.updateTTLCalls, struct {
		key string
		ttl time.Duration
	}{key, ttl})

	return nil
}

func tokenWithExtra(tokenType, tokenValue string) *oauth2.Token {
	token := &oauth2.Token{RefreshToken: refreshNew}
	if tokenType != "" {
		token = token.WithExtra(map[string]interface{}{tokenType: tokenValue})
	}

	return token
}

func TestCacheRefreshedToken_Success(t *testing.T) {
	fc := &fakeCache{}
	tok := tokenWithExtra("id_token", "NEW")

	err := auth.CacheRefreshedToken(tok, "id_token", "OLD", "REFRESH_OLD", fc)
	if err != nil {
		t.Fatalf("CacheRefreshedToken() unexpected error: %v", err)
	}

	if len(fc.setCalls) != 1 {
		t.Fatalf("expected 1 Set call, got %d", len(fc.setCalls))
	}

	if fc.setCalls[0].key != "oidc-token-NEW" {
		t.Errorf("new token key = %q, want %q", fc.setCalls[0].key, "oidc-token-NEW")
	}

	if fc.setCalls[0].val != "REFRESH_NEW" {
		t.Errorf("new token value = %v, want %v", fc.setCalls[0].val, "REFRESH_NEW")
	}

	if len(fc.setWithTTLCalls) != 1 {
		t.Fatalf("expected 1 SetWithTTL call, got %d", len(fc.setWithTTLCalls))
	}

	call := fc.setWithTTLCalls[0]
	if call.key != "oidc-token-OLD" {
		t.Errorf("old token key = %q, want %q", call.key, "oidc-token-OLD")
	}

	if call.val != "REFRESH_OLD" {
		t.Errorf("old token value = %v, want %v", call.val, "REFRESH_OLD")
	}

	if call.ttl != 10*time.Second {
		t.Errorf("ttl = %v, want %v", call.ttl, 10*time.Second)
	}
}

func TestCacheRefreshedToken_NoExtra_NoOp(t *testing.T) {
	fc := &fakeCache{}
	tok := tokenWithExtra("", "") // no extra set → Extra(tokenType) not ok

	err := auth.CacheRefreshedToken(tok, "id_token", "OLD", "REFRESH_OLD", fc)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	if len(fc.setCalls) != 0 || len(fc.setWithTTLCalls) != 0 {
		t.Fatalf("expected no cache writes, got Set=%d, SetWithTTL=%d",
			len(fc.setCalls), len(fc.setWithTTLCalls))
	}
}

func TestCacheRefreshedToken_ExtraNotString_NoOp(t *testing.T) {
	fc := &fakeCache{}
	tok := (&oauth2.Token{RefreshToken: "REFRESH_NEW"}).WithExtra(
		map[string]interface{}{"id_token": 123}, // not a string → type assertion fails
	)

	err := auth.CacheRefreshedToken(tok, "id_token", "OLD", "REFRESH_OLD", fc)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}

	if len(fc.setCalls) != 0 || len(fc.setWithTTLCalls) != 0 {
		t.Fatalf("expected no cache writes, got Set=%d, SetWithTTL=%d",
			len(fc.setCalls), len(fc.setWithTTLCalls))
	}
}

func TestCacheRefreshedToken_SetError_StopsEarly(t *testing.T) {
	fc := &fakeCache{errOnSet: errors.New("boom")}
	tok := tokenWithExtra("id_token", "NEW")

	err := auth.CacheRefreshedToken(tok, "id_token", "OLD", "REFRESH_OLD", fc)
	if err == nil {
		t.Fatal("expected error, got nil")
	}

	if len(fc.setWithTTLCalls) != 0 {
		t.Fatalf("expected no SetWithTTL after Set error, got %d calls", len(fc.setWithTTLCalls))
	}
}

func TestCacheRefreshedToken_SetWithTTLError_Propagates(t *testing.T) {
	fc := &fakeCache{errOnSetWithTTL: errors.New("late-boom")}
	tok := tokenWithExtra("id_token", "NEW")

	err := auth.CacheRefreshedToken(tok, "id_token", "OLD", "REFRESH_OLD", fc)
	if err == nil {
		t.Fatal("expected error, got nil")
	}

	if len(fc.setCalls) != 1 || len(fc.setWithTTLCalls) != 1 {
		t.Fatalf("expected both Set and SetWithTTL to be called once; got Set=%d, SetWithTTL=%d",
			len(fc.setCalls), len(fc.setWithTTLCalls))
	}
}

// helper: minimal OAuth2 token endpoint responding with JSON
func newTokenServerJSON(t *testing.T, status int, body any) *httptest.Server {
	t.Helper()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)

		if err := json.NewEncoder(w).Encode(body); err != nil {
			t.Fatalf("encode response: %v", err)
		}
	}))
	t.Cleanup(srv.Close)

	return srv
}

func newOIDCProviderServer(t *testing.T, issuerURL string, tokenHandler http.HandlerFunc) *httptest.Server {
	t.Helper()

	mux := http.NewServeMux()
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)

	mux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")

		issuer := issuerURL
		if issuer == "" {
			issuer = srv.URL
		}

		cfg := map[string]any{
			"issuer":         issuer,
			"token_endpoint": srv.URL + "/token",
			"jwks_uri":       srv.URL + "/jwks",
		}
		if err := json.NewEncoder(w).Encode(cfg); err != nil {
			t.Fatalf("encode discovery: %v", err)
		}
	})

	mux.HandleFunc("/jwks", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")

		if _, err := w.Write([]byte(`{"keys":[]}`)); err != nil {
			t.Fatalf("write jwks: %v", err)
		}
	})

	if tokenHandler != nil {
		mux.HandleFunc("/token", tokenHandler)
	} else {
		mux.HandleFunc("/token", func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusInternalServerError)
		})
	}

	return srv
}

func findAuthCookie(resp *http.Response, cluster string) (string, bool) {
	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/", nil)
	prefix := "headlamp-auth-" + auth.SanitizeClusterName(cluster) + "."

	for _, cookie := range resp.Cookies() {
		if strings.HasPrefix(cookie.Name, prefix) && cookie.MaxAge >= 0 {
			req.AddCookie(cookie)
		}
	}

	token, err := auth.GetTokenFromCookie(req, cluster)

	return token, err == nil && token != ""
}

func findIDTokenCookie(resp *http.Response, cluster string) (string, bool) {
	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/", nil)
	prefix := "headlamp-id-token-" + auth.SanitizeClusterName(cluster) + "."

	for _, cookie := range resp.Cookies() {
		if strings.HasPrefix(cookie.Name, prefix) && cookie.MaxAge >= 0 {
			req.AddCookie(cookie)
		}
	}

	token, err := auth.GetIDTokenFromCookie(req, cluster)

	return token, err == nil && token != ""
}

var oauthSuccessBody = map[string]any{
	"access_token":  "AT",
	"token_type":    "Bearer",
	"expires_in":    3600,
	"refresh_token": refreshNew,
	"id_token":      "NEW",
}

func TestGetNewToken_Success(t *testing.T) {
	srv := newTokenServerJSON(t, http.StatusOK, oauthSuccessBody)

	// Seed cache with old token -> old refresh mapping
	fc := &fakeCache{store: map[string]interface{}{"oidc-token-OLD": "REFRESH_OLD"}}

	newTok, err := auth.GetNewToken("cid", "secret", fc, "id_token", "OLD", srv.URL, context.Background(), time.Hour)
	if err != nil {
		t.Fatalf("GetNewToken unexpected error: %v", err)
	}

	if newTok.AccessToken != "AT" {
		t.Fatalf("access_token = %q, want %q", newTok.AccessToken, "AT")
	}

	if newTok.RefreshToken != refreshNew {
		t.Fatalf("refresh_token = %q, want %q", newTok.RefreshToken, refreshNew)
	}

	if idt, _ := newTok.Extra("id_token").(string); idt != "NEW" {
		t.Fatalf("id_token extra = %q, want %q", idt, "NEW")
	}

	// CacheRefreshedToken side-effects, plus the recent-refresh-outcome write
	// keyed by the old token (see refreshedTokenKeyPrefix).
	if len(fc.setCalls) != 1 || len(fc.setWithTTLCalls) != 5 {
		t.Fatalf("expected Set=1, SetWithTTL=5; got Set=%d, SetWithTTL=%d",
			len(fc.setCalls), len(fc.setWithTTLCalls))
	}

	if fc.setCalls[0].key != "oidc-token-NEW" || fc.setCalls[0].val != refreshNew {
		t.Fatalf("Set call = {%q,%v}, want {%q,%q}",
			fc.setCalls[0].key, fc.setCalls[0].val, "oidc-token-NEW", refreshNew)
	}

	idTokenCall := fc.setWithTTLCalls[0]
	if idTokenCall.key != "oidc-id-token-NEW" || idTokenCall.val != "NEW" || idTokenCall.ttl <= 0 {
		t.Fatalf("ID token SetWithTTL call = {%q,%v,%v}", idTokenCall.key, idTokenCall.val, idTokenCall.ttl)
	}

	call := fc.setWithTTLCalls[1]
	if call.key != "oidc-token-OLD" || call.val != "REFRESH_OLD" || call.ttl != 10*time.Second {
		t.Fatalf("SetWithTTL = {%q,%v,%v}, want {%q,%q,%v}",
			call.key, call.val, call.ttl, "oidc-token-OLD", "REFRESH_OLD", 10*time.Second)
	}

	assert.Empty(t, fc.deleteCalls)
	require.Len(t, fc.updateTTLCalls, 3)
	assert.Equal(t, "oidc-id-token-OLD", fc.updateTTLCalls[0].key)
	assert.Equal(t, 10*time.Second, fc.updateTTLCalls[0].ttl)
	assert.Equal(t, "oidc-refresh-chain-OLD", fc.updateTTLCalls[1].key)
	assert.Equal(t, 10*time.Second, fc.updateTTLCalls[1].ttl)
	assert.Equal(t, "oidc-recovery-token-OLD", fc.updateTTLCalls[2].key)
	assert.Equal(t, 10*time.Second, fc.updateTTLCalls[2].ttl)

	refreshCall := fc.setWithTTLCalls[3]
	if refreshCall.key != "oidc-refreshed-token-OLD" || refreshCall.ttl != 10*time.Second {
		t.Fatalf("SetWithTTL = {%q,%v,%v}, want key %q, ttl %v",
			refreshCall.key, refreshCall.val, refreshCall.ttl, "oidc-refreshed-token-OLD", 10*time.Second)
	}

	assert.NotNil(t, refreshCall.val)
	assert.Equal(t, "oidc-recovery-token-OLD", fc.setWithTTLCalls[4].key)
}

func TestGetNewToken_IDTokenOmittedRetainsRotatedRefreshToken(t *testing.T) {
	srv := newTokenServerJSON(t, http.StatusOK, map[string]any{
		"access_token":  "AT",
		"token_type":    "Bearer",
		"expires_in":    3600,
		"refresh_token": refreshNew,
	})
	fc := &fakeCache{store: map[string]interface{}{
		"oidc-token-OLD":    "REFRESH_OLD",
		"oidc-id-token-OLD": "OLD",
	}}

	newTok, err := auth.GetNewToken("cid", "secret", fc, "id_token", "OLD", srv.URL, context.Background(), time.Hour)
	require.NoError(t, err)
	assert.Equal(t, "OLD", newTok.Extra("id_token"))

	require.Len(t, fc.setCalls, 1)
	assert.Equal(t, "oidc-token-OLD", fc.setCalls[0].key)
	assert.Equal(t, refreshNew, fc.setCalls[0].val)
	require.Len(t, fc.setWithTTLCalls, 4)
	assert.Equal(t, "oidc-id-token-OLD", fc.setWithTTLCalls[0].key)
	assert.Equal(t, "oidc-refresh-chain-OLD", fc.setWithTTLCalls[1].key)
	assert.Equal(t, "oidc-refreshed-token-OLD", fc.setWithTTLCalls[2].key)
	assert.NotNil(t, fc.setWithTTLCalls[2].val)
	assert.Equal(t, "oidc-recovery-token-OLD", fc.setWithTTLCalls[3].key)
	assert.Empty(t, fc.deleteCalls)
}

func TestGetNewToken_PreHTTPFailures(t *testing.T) {
	for _, tc := range []struct {
		name   string
		cache  *fakeCache
		expect string
	}{
		{
			"cache get error",
			&fakeCache{errOnGet: errors.New("boom")},
			"getting refresh token",
		},
		{
			"refresh token wrong type",
			&fakeCache{store: map[string]interface{}{"oidc-token-OLD": 123}},
			"failed to get refresh token",
		},
		{
			"missing refresh token",
			&fakeCache{store: map[string]interface{}{}},
			"failed to get refresh token",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// Fails before HTTP; no server needed.
			_, err := auth.GetNewToken(
				"cid", "secret", tc.cache, "id_token", "OLD", "http://127.0.0.1", context.Background(), time.Hour)
			if err == nil || !strings.Contains(err.Error(), tc.expect) {
				t.Fatalf("want error containing %q, got %v", tc.expect, err)
			}
		})
	}
}

func TestGetNewToken_EndpointFailures(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status int
		body   any
	}{
		{"http 400 invalid_grant", http.StatusBadRequest, map[string]any{"error": "invalid_grant"}},
		{"200 ok but missing access_token", http.StatusOK, map[string]any{
			"token_type": "Bearer", "refresh_token": refreshNew, "id_token": "NEW",
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := newTokenServerJSON(t, tc.status, tc.body)
			fc := &fakeCache{store: map[string]interface{}{"oidc-token-OLD": "REFRESH_OLD"}}

			if _, err := auth.GetNewToken(
				"cid", "secret", fc, "id_token", "OLD", srv.URL, context.Background(), time.Hour); err == nil {
				t.Fatal("expected error, got nil")
			}
		})
	}
}

func TestGetNewToken_CacheUpdateErrors(t *testing.T) {
	for _, tc := range []struct {
		name      string
		setErr    error
		setTTLErr error
	}{
		{"Set error", errors.New("cache-set-broke"), nil},
		{"SetWithTTL error", nil, errors.New("cache-ttl-broke")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := newTokenServerJSON(t, http.StatusOK, oauthSuccessBody)
			fc := &fakeCache{
				store:           map[string]interface{}{"oidc-token-OLD": "REFRESH_OLD"},
				errOnSet:        tc.setErr,
				errOnSetWithTTL: tc.setTTLErr,
			}

			if _, err := auth.GetNewToken(
				"cid", "secret", fc, "id_token", "OLD", srv.URL, context.Background(), time.Hour); err == nil {
				t.Fatal("expected error containing 'caching refreshed token', got nil")
			}
		})
	}
}

// newCallCountingTokenServer returns a fake OAuth2 token endpoint that always
// succeeds and a counter tracking how many times it was hit.
func newCallCountingTokenServer(t *testing.T) (srv *httptest.Server, callCount func() int) {
	t.Helper()

	var (
		mu    sync.Mutex
		calls int
	)

	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		calls++
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		assert.NoError(t, json.NewEncoder(w).Encode(oauthSuccessBody))
	}))
	t.Cleanup(srv.Close)

	callCount = func() int {
		mu.Lock()
		defer mu.Unlock()

		return calls
	}

	return srv, callCount
}

// TestGetNewToken_ConcurrentRefresh_Deduplicates reproduces the OIDC
// token-refresh race: many requests observing the same near-expiry token used
// to each independently exchange the same cached refresh token with the IdP.
// On providers with refresh-token rotation this fails for everyone but the
// first exchange. GetNewToken must collapse concurrent callers sharing the
// same token into a single upstream refresh.
func TestGetNewToken_ConcurrentRefresh_Deduplicates(t *testing.T) {
	srv, callCount := newCallCountingTokenServer(t)

	fc := &fakeCache{store: map[string]interface{}{"oidc-token-OLD": "REFRESH_OLD"}}

	const concurrency = 20

	var (
		wg    sync.WaitGroup
		ready sync.WaitGroup
		start = make(chan struct{})
	)

	results := make([]*oauth2.Token, concurrency)
	errs := make([]error, concurrency)

	ready.Add(concurrency)

	for i := 0; i < concurrency; i++ {
		wg.Add(1)

		go func(i int) {
			defer wg.Done()

			ready.Done()
			<-start // release every goroutine at once to maximize overlap

			results[i], errs[i] = auth.GetNewToken(
				"cid", "secret", fc, "id_token", "OLD", srv.URL, context.Background(), time.Hour,
			)
		}(i)
	}

	ready.Wait()
	close(start)
	wg.Wait()

	assert.Equal(t, 1, callCount(), "expected exactly one upstream refresh call for concurrent requests")

	for i, err := range errs {
		require.NoErrorf(t, err, "goroutine %d", i)
		require.NotNilf(t, results[i], "goroutine %d", i)
		assert.Equal(t, refreshNew, results[i].RefreshToken, "goroutine %d", i)
	}

	require.Len(t, fc.setCalls, 1, "expected exactly one cache write for the new refresh token")
	require.Len(t, fc.setWithTTLCalls, 5,
		"expected writes for ID token, recovery, refresh chain, retired refresh, and recent outcome")
}

//nolint:funlen // Coordinates leader cancellation while the shared endpoint remains blocked.
func TestGetNewToken_LeaderCancellationDoesNotCancelSharedRefresh(t *testing.T) {
	var (
		callMu sync.Mutex
		calls  int
	)

	entered := make(chan struct{})
	release := make(chan struct{})

	var releaseOnce sync.Once

	releaseEndpoint := func() {
		releaseOnce.Do(func() { close(release) })
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		callMu.Lock()
		calls++
		callMu.Unlock()
		close(entered)
		<-release

		w.Header().Set("Content-Type", "application/json")
		assert.NoError(t, json.NewEncoder(w).Encode(oauthSuccessBody))
	}))

	t.Cleanup(func() {
		releaseEndpoint()
		srv.Close()
	})

	fc := &fakeCache{store: map[string]interface{}{"oidc-token-OLD": "REFRESH_OLD"}}
	leaderCtx, cancelLeader := context.WithCancel(context.Background())
	leaderDone := make(chan error, 1)

	go func() {
		_, err := auth.GetNewToken(
			"cid", "secret", fc, "id_token", "OLD", srv.URL, leaderCtx, time.Hour,
		)
		leaderDone <- err
	}()

	<-entered

	followerReady := make(chan struct{})
	followerDone := make(chan error, 1)

	go func() {
		close(followerReady)

		_, err := auth.GetNewToken(
			"cid", "secret", fc, "id_token", "OLD", srv.URL, context.Background(), time.Hour,
		)
		followerDone <- err
	}()

	<-followerReady
	time.Sleep(20 * time.Millisecond)
	cancelLeader()

	select {
	case err := <-leaderDone:
		require.ErrorIs(t, err, context.Canceled)
	case <-time.After(time.Second):
		t.Fatal("canceled leader did not return while the shared exchange was blocked")
	}

	releaseEndpoint()
	require.NoError(t, <-followerDone)

	callMu.Lock()
	assert.Equal(t, 1, calls, "canceling the leader must retain one shared token exchange")
	callMu.Unlock()
}

func TestGetNewToken_AlreadyCanceledCallerDoesNotStartRefresh(t *testing.T) {
	var calls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		assert.NoError(t, json.NewEncoder(w).Encode(oauthSuccessBody))
	}))
	t.Cleanup(srv.Close)

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	fc := &fakeCache{store: map[string]interface{}{"oidc-token-OLD": "REFRESH_OLD"}}

	_, err := auth.GetNewToken(
		"cid", "secret", fc, "id_token", "OLD", srv.URL, ctx, time.Hour,
	)
	require.ErrorIs(t, err, context.Canceled)
	assert.Zero(t, calls.Load())
}

// TestGetNewToken_ReusesRecentRefreshForSameOldToken reproduces the race
// flagged in review: the middleware can observe an about-to-expire token,
// then only reach GetNewToken after a concurrent request already refreshed
// that same token and the singleflight group for it has resolved (and
// forgotten the key). Without reusing the just-completed refresh, this
// second call would retry the IdP exchange using the now-retired refresh
// token, which fails outright on IdPs that rotate refresh tokens on use.
func TestGetNewToken_ReusesRecentRefreshForSameOldToken(t *testing.T) {
	srv, callCount := newCallCountingTokenServer(t)

	fc := &fakeCache{store: map[string]interface{}{"oidc-token-OLD": "REFRESH_OLD"}}

	first, err := auth.GetNewToken(
		"cid", "secret", fc, "id_token", "OLD", srv.URL, context.Background(), time.Hour,
	)
	require.NoError(t, err)
	require.Equal(t, 1, callCount(), "expected the first call to hit the IdP")

	// A second, non-overlapping call for the same old token (e.g. a request
	// that checked the token before the refresh above, but only reached
	// GetNewToken afterwards) must not attempt another exchange with the
	// now-retired refresh token.
	second, err := auth.GetNewToken(
		"cid", "secret", fc, "id_token", "OLD", srv.URL, context.Background(), time.Hour,
	)
	require.NoError(t, err)

	assert.Equal(t, 1, callCount(), "expected the recent-refresh result to be reused, not a second IdP call")
	assert.Same(t, first, second)
}

func TestGetNewToken_ExpiredRecentRefreshUsesSuccessorRefreshToken(t *testing.T) {
	srv, callCount := newCallCountingTokenServer(t)

	expired := (&oauth2.Token{
		AccessToken:  "ACCESS_EXPIRED",
		RefreshToken: "REFRESH_EXPIRED",
		Expiry:       time.Now().Add(-time.Minute),
	}).WithExtra(map[string]interface{}{"id_token": "ID_EXPIRED"})
	fc := &fakeCache{store: map[string]interface{}{
		"oidc-refreshed-token-OLD":     expired,
		"oidc-token-ACCESS_EXPIRED":    "REFRESH_SUCCESSOR",
		"oidc-id-token-ACCESS_EXPIRED": "ID_EXPIRED",
		"oidc-token-OLD":               "CONSUMED_REFRESH",
	}}

	refreshed, err := auth.GetNewToken(
		"cid",
		"secret",
		fc,
		"access_token",
		"OLD",
		srv.URL,
		context.Background(),
		time.Hour,
	)
	require.NoError(t, err)
	assert.Equal(t, "AT", refreshed.AccessToken)
	assert.Equal(t, 1, callCount(), "the successor's refresh token should be exchanged once")
	assert.NotContains(t, fc.setCalls, struct {
		key string
		val interface{}
	}{"oidc-token-OLD", refreshNew})
}

func TestGetNewToken_ExpiredRecentIDTokenUsesSuccessorRefreshToken(t *testing.T) {
	srv, callCount := newCallCountingTokenServer(t)
	expiredIDToken := makeJWTWithPayload(t, map[string]interface{}{
		"exp": float64(time.Now().Add(-time.Minute).Unix()),
	})
	expired := (&oauth2.Token{
		AccessToken: "ACCESS_STILL_VALID",
		Expiry:      time.Now().Add(time.Hour),
	}).WithExtra(map[string]interface{}{"id_token": expiredIDToken})
	fc := &fakeCache{store: map[string]interface{}{
		"oidc-refreshed-token-OLD":     expired,
		"oidc-token-" + expiredIDToken: "REFRESH_SUCCESSOR",
	}}

	refreshed, err := auth.GetNewToken(
		"cid", "secret", fc, "id_token", "OLD", srv.URL, context.Background(), time.Hour,
	)
	require.NoError(t, err)
	assert.Equal(t, "NEW", refreshed.Extra("id_token"))
	assert.Equal(t, 1, callCount(), "the successor's refresh token should be exchanged once")
}

//nolint:funlen // Regression test coordinates both token generations at the blocked IdP exchange.
func TestGetNewToken_ExpiredRecentRefreshJoinsSuccessorSingleflight(t *testing.T) {
	var (
		mu    sync.Mutex
		calls int
	)

	entered := make(chan struct{}, 2)
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		calls++
		mu.Unlock()

		entered <- struct{}{}

		<-release

		w.Header().Set("Content-Type", "application/json")
		assert.NoError(t, json.NewEncoder(w).Encode(oauthSuccessBody))
	}))
	t.Cleanup(srv.Close)

	expired := &oauth2.Token{
		AccessToken: "ACCESS_EXPIRED",
		Expiry:      time.Now().Add(-time.Minute),
	}
	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

	ctx := context.Background()
	require.NoError(t, tokenCache.Set(ctx, "oidc-refreshed-token-OLD", expired))
	require.NoError(t, tokenCache.Set(ctx, "oidc-token-ACCESS_EXPIRED", "REFRESH_SUCCESSOR"))

	const callers = 2

	tokens := []string{"OLD", "ACCESS_EXPIRED"}
	results := make([]*oauth2.Token, callers)
	errs := make([]error, callers)
	start := make(chan struct{})

	var wg sync.WaitGroup

	for i := range callers {
		wg.Add(1)

		go func(i int) {
			defer wg.Done()

			<-start

			results[i], errs[i] = auth.GetNewToken(
				"cid",
				"secret",
				tokenCache,
				"access_token",
				tokens[i],
				srv.URL,
				context.Background(),
				time.Hour,
			)
		}(i)
	}

	close(start)
	<-entered
	time.Sleep(50 * time.Millisecond)

	mu.Lock()
	assert.Equal(t, 1, calls, "old and successor callers must share one IdP exchange")
	mu.Unlock()

	close(release)
	wg.Wait()

	for i := range callers {
		require.NoError(t, errs[i])
		require.NotNil(t, results[i])
		assert.Equal(t, "AT", results[i].AccessToken)
	}
}

// TestGetNewToken_SequentialRefreshesAfterDeduplication ensures the dedup key
// is forgotten once its refresh completes, so a later, independent refresh
// cycle (e.g. the next time the token nears expiry) still hits the IdP rather
// than being permanently memoized.
func TestGetNewToken_SequentialRefreshesAfterDeduplication(t *testing.T) {
	srv, callCount := newCallCountingTokenServer(t)

	fc := &fakeCache{store: map[string]interface{}{"oidc-token-OLD": "REFRESH_OLD"}}

	_, err := auth.GetNewToken(
		"cid", "secret", fc, "id_token", "OLD", srv.URL, context.Background(), time.Hour,
	)
	require.NoError(t, err)

	// Simulate the next refresh cycle: the new token is now the one nearing
	// expiry, with its own refresh token cached under its own key.
	fc.store["oidc-token-NEW"] = refreshNew

	_, err = auth.GetNewToken(
		"cid", "secret", fc, "id_token", "NEW", srv.URL, context.Background(), time.Hour,
	)
	require.NoError(t, err)

	assert.Equal(t, 2, callCount(), "expected a fresh upstream call for each independent refresh cycle")
}

func TestRefreshAndCacheNewToken_Success(t *testing.T) {
	const (
		oldToken = "OLD"
		oldKey   = "oidc-token-" + oldToken
	)

	fc := &fakeCache{store: map[string]interface{}{oldKey: "REFRESH_OLD"}}
	srv := newOIDCProviderServer(t, "", func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, 1024*1024)
		require.NoError(t, r.ParseForm())
		require.Equal(t, "refresh_token", r.PostForm.Get("grant_type"))
		require.Equal(t, "REFRESH_OLD", r.PostForm.Get("refresh_token"))

		authHeader := r.Header.Get("Authorization")
		require.True(t, strings.HasPrefix(authHeader, "Basic "), "expected Basic Authorization header")

		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(oauthSuccessBody))
	})

	config := &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"}
	seedRefreshOwner(fc, oldToken, config.ClientID, srv.URL)
	tok, err := auth.RefreshAndCacheNewToken(
		context.Background(), config, fc, "id_token", oldToken, srv.URL, "", time.Hour)
	require.NoError(t, err)
	assert.NotNil(t, tok)
	assert.Equal(t, refreshNew, tok.RefreshToken)

	require.Len(t, fc.setCalls, 1)
	assert.Equal(t, "oidc-token-NEW", fc.setCalls[0].key)
	assert.Equal(t, refreshNew, fc.setCalls[0].val)

	require.Len(t, fc.setWithTTLCalls, 6)
	assert.Equal(t, "oidc-id-token-NEW", fc.setWithTTLCalls[0].key)
	assert.Equal(t, "NEW", fc.setWithTTLCalls[0].val)
	assert.Positive(t, fc.setWithTTLCalls[0].ttl)
	assert.Equal(t, oldKey, fc.setWithTTLCalls[1].key)
	assert.Equal(t, "REFRESH_OLD", fc.setWithTTLCalls[1].val)
	assert.Equal(t, 10*time.Second, fc.setWithTTLCalls[1].ttl)
	assert.Equal(t, "oidc-refresh-chain-NEW", fc.setWithTTLCalls[2].key)
	assert.Equal(t, "oidc-refreshed-token-"+oldToken, fc.setWithTTLCalls[3].key)
	assert.Equal(t, "oidc-recovery-token-"+oldToken, fc.setWithTTLCalls[4].key)
	assert.Equal(t, "oidc-token-owner-NEW", fc.setWithTTLCalls[5].key)
	assert.Equal(t, "cid\x00"+srv.URL, fc.setWithTTLCalls[5].val)
	assert.Equal(t, time.Hour, fc.setWithTTLCalls[5].ttl)
	assert.Empty(t, fc.deleteCalls)
	require.Len(t, fc.updateTTLCalls, 4)
	assert.Equal(t, "oidc-id-token-"+oldToken, fc.updateTTLCalls[0].key)
	assert.Equal(t, 10*time.Second, fc.updateTTLCalls[0].ttl)
	assert.Equal(t, "oidc-refresh-chain-"+oldToken, fc.updateTTLCalls[1].key)
	assert.Equal(t, 10*time.Second, fc.updateTTLCalls[1].ttl)
	assert.Equal(t, "oidc-recovery-token-"+oldToken, fc.updateTTLCalls[2].key)
	assert.Equal(t, 10*time.Second, fc.updateTTLCalls[2].ttl)
	assert.Equal(t, "oidc-token-owner-"+oldToken, fc.updateTTLCalls[3].key)
	assert.Equal(t, 10*time.Second, fc.updateTTLCalls[3].ttl)
}

//nolint:funlen // Coordinates concurrent callers and a blocked discovery endpoint.
func TestRefreshAndCacheNewToken_DeduplicatesDiscovery(t *testing.T) {
	var (
		mu             sync.Mutex
		discoveryCalls int
		tokenCalls     int
	)

	discoveryEntered := make(chan struct{})
	releaseDiscovery := make(chan struct{})

	var releaseOnce sync.Once

	releaseEndpoint := func() {
		releaseOnce.Do(func() { close(releaseDiscovery) })
	}

	mux := http.NewServeMux()
	srv := httptest.NewServer(mux)

	t.Cleanup(func() {
		releaseEndpoint()
		srv.Close()
	})

	mux.HandleFunc("/.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		discoveryCalls++
		mu.Unlock()
		close(discoveryEntered)
		<-releaseDiscovery

		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
			"issuer":         srv.URL,
			"token_endpoint": srv.URL + "/token",
			"jwks_uri":       srv.URL + "/jwks",
		}))
	})
	mux.HandleFunc("/token", func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		tokenCalls++
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(oauthSuccessBody))
	})

	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })
	token := fmt.Sprintf("DEDUP-DISCOVERY-%d", discoveryTokenID.Add(1))
	require.NoError(t, tokenCache.Set(context.Background(), "oidc-token-"+token, "REFRESH_OLD"))
	require.NoError(t, auth.CacheOIDCRefreshOwner(
		context.Background(), tokenCache, token, "cid", srv.URL, time.Hour,
	))

	config := &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"}
	errs := make(chan error, 2)

	go func() {
		_, err := auth.RefreshAndCacheNewToken(
			context.Background(),
			config,
			tokenCache,
			"id_token",
			token,
			srv.URL,
			"",
			time.Hour,
		)
		errs <- err
	}()

	<-discoveryEntered

	followerCtx := &observedDoneContext{
		Context:  context.Background(),
		observed: make(chan struct{}),
	}
	go func() {
		_, err := auth.RefreshAndCacheNewToken(
			followerCtx,
			config,
			tokenCache,
			"id_token",
			token,
			srv.URL,
			"",
			time.Hour,
		)
		errs <- err
	}()

	<-followerCtx.observed

	select {
	case err := <-errs:
		t.Fatalf("follower completed while the shared discovery was blocked: %v", err)
	default:
	}

	mu.Lock()
	require.Equal(t, 1, discoveryCalls, "follower must have joined the in-flight discovery")
	require.Equal(t, 0, tokenCalls, "token exchange must remain blocked behind discovery")
	mu.Unlock()

	releaseEndpoint()

	require.NoError(t, <-errs)
	require.NoError(t, <-errs)

	mu.Lock()
	assert.Equal(t, 1, discoveryCalls)
	assert.Equal(t, 1, tokenCalls)
	mu.Unlock()
}

func TestRefreshAndCacheNewToken_UsesCachedResultBeforeDiscovery(t *testing.T) {
	var discoveryCalls atomic.Int32

	validIDToken := makeJWTWithPayload(t, map[string]interface{}{
		"exp": float64(time.Now().Add(time.Hour).Unix()),
	})
	cached := (&oauth2.Token{
		AccessToken:  "ACCESS_CACHED",
		RefreshToken: "REFRESH_CACHED",
		Expiry:       time.Now().Add(time.Hour),
	}).WithExtra(map[string]interface{}{"id_token": validIDToken})
	fc := &fakeCache{store: map[string]interface{}{
		"oidc-refreshed-token-OLD": cached,
	}}
	config := &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		discoveryCalls.Add(1)
		http.Error(w, "discovery should not run", http.StatusInternalServerError)
	}))
	t.Cleanup(srv.Close)

	refreshed, err := auth.RefreshAndCacheNewToken(
		context.Background(),
		config,
		fc,
		"id_token",
		"OLD",
		srv.URL,
		"",
		time.Hour,
	)
	require.NoError(t, err)
	assert.Equal(t, validIDToken, refreshed.Extra("id_token"))
	assert.Zero(t, discoveryCalls.Load())
}

func TestRefreshAndCacheNewToken_ValidatorIssuerOverride(t *testing.T) {
	const (
		oldToken     = "OLD"
		oldKey       = "oidc-token-" + oldToken
		issuerURL    = "https://issuer.example.com"
		refreshToken = "REFRESH_OLD"
	)

	fc := &fakeCache{store: map[string]interface{}{oldKey: refreshToken}}
	srv := newOIDCProviderServer(t, issuerURL, func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, 1024*1024)
		require.NoError(t, r.ParseForm())
		require.Equal(t, "refresh_token", r.PostForm.Get("grant_type"))
		require.Equal(t, refreshToken, r.PostForm.Get("refresh_token"))

		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(oauthSuccessBody))
	})

	config := &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"}
	seedRefreshOwner(fc, oldToken, config.ClientID, srv.URL)
	_, err := auth.RefreshAndCacheNewToken(context.Background(), config, fc, "id_token", oldToken, srv.URL, "", time.Hour)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "did not match")

	tok, err := auth.RefreshAndCacheNewToken(
		context.Background(), config, fc, "id_token", oldToken, srv.URL, issuerURL, time.Hour)
	require.NoError(t, err)
	assert.NotNil(t, tok)
	assert.Equal(t, refreshNew, tok.RefreshToken)
}

func TestRefreshAndCacheNewToken_ProviderError(t *testing.T) {
	config := &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "no discovery", http.StatusInternalServerError)
	}))
	t.Cleanup(srv.Close)

	fc := &fakeCache{store: map[string]interface{}{"oidc-token-OLD": "REFRESH_OLD"}}
	seedRefreshOwner(fc, "OLD", config.ClientID, srv.URL)
	_, err := auth.RefreshAndCacheNewToken(
		context.Background(), config, fc, "id_token", "OLD", srv.URL, "", time.Hour,
	)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "getting provider")
}

func TestRefreshAndCacheNewTokenRejectsUntrustedIssuerBeforeDiscovery(t *testing.T) {
	const oldToken = "OLD"

	var requests atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		requests.Add(1)
		http.Error(w, "must not be contacted", http.StatusInternalServerError)
	}))
	t.Cleanup(srv.Close)

	fc := &fakeCache{store: map[string]interface{}{"oidc-token-" + oldToken: "REFRESH_OLD"}}
	seedRefreshOwner(fc, oldToken, "trusted-client", "https://trusted.example")
	_, err := auth.RefreshAndCacheNewToken(
		context.Background(),
		&kubeconfig.OidcConfig{ClientID: "trusted-client"},
		fc,
		"id_token",
		oldToken,
		srv.URL,
		"",
		time.Hour,
	)
	require.ErrorContains(t, err, "not owned by this issuer and client")
	assert.Zero(t, requests.Load())
}

func TestRefreshAndCacheNewToken_TokenError(t *testing.T) {
	const oldToken = "OLD"

	fc := &fakeCache{store: map[string]interface{}{"oidc-token-" + oldToken: "REFRESH_OLD"}}
	srv := newOIDCProviderServer(t, "", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusInternalServerError)
		_ = json.NewEncoder(w).Encode(map[string]any{"error": "server_error"})
	})

	config := &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"}
	seedRefreshOwner(fc, oldToken, config.ClientID, srv.URL)
	_, err := auth.RefreshAndCacheNewToken(context.Background(), config, fc, "id_token", oldToken, srv.URL, "", time.Hour)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "refreshing token")
	assert.Len(t, fc.setCalls, 0)
	assert.Len(t, fc.setWithTTLCalls, 0)
}

func TestRefreshAndSetToken_DefaultsToIDToken(t *testing.T) {
	const (
		oldToken = "OLD"
		cluster  = "test"
	)

	fc := &fakeCache{store: map[string]interface{}{"oidc-token-" + oldToken: "REFRESH_OLD"}}

	srv := newOIDCProviderServer(t, "", func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
		require.NoError(t, r.ParseForm())
		require.Equal(t, "refresh_token", r.PostForm.Get("grant_type"))
		require.Equal(t, "REFRESH_OLD", r.PostForm.Get("refresh_token"))

		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(oauthSuccessBody))
	})
	seedRefreshOwner(fc, oldToken, "cid", srv.URL)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/"+cluster, nil)
	rr := httptest.NewRecorder()

	auth.RefreshAndSetToken(auth.RefreshAndSetTokenParams{
		Ctx:              context.Background(),
		OIDCAuthConfig:   &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret", IdpIssuerURL: srv.URL},
		Cache:            fc,
		Token:            oldToken,
		Cluster:          cluster,
		Writer:           rr,
		Request:          req,
		TelemetryHandler: &telemetry.RequestHandler{},
		OIDCIdpIssuerURL: "https://unused-global-issuer.example",
		BaseURL:          "",
	})

	resp := rr.Result()

	defer func() { _ = resp.Body.Close() }()

	cookieVal, ok := findAuthCookie(resp, cluster)
	require.True(t, ok, "expected auth cookie to be set")
	assert.Equal(t, "NEW", cookieVal)

	idToken, ok := findIDTokenCookie(resp, cluster)
	require.True(t, ok, "expected refreshed ID token cookie to be set")
	assert.Equal(t, "NEW", idToken)
}

func TestRefreshAndSetToken_ImmediateFollowerUpdatesAuthorization(t *testing.T) {
	const (
		oldToken = "OLD"
		cluster  = "immediate-follower"
	)

	fc := &fakeCache{store: map[string]interface{}{"oidc-token-" + oldToken: "REFRESH_OLD"}}
	srv := newOIDCProviderServer(t, "", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(oauthSuccessBody))
	})
	config := &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"}
	seedRefreshOwner(fc, oldToken, config.ClientID, srv.URL)

	for range 2 {
		req := httptest.NewRequestWithContext(
			context.Background(),
			http.MethodGet,
			"/clusters/"+cluster,
			nil,
		)
		rec := httptest.NewRecorder()

		auth.RefreshAndSetToken(auth.RefreshAndSetTokenParams{
			Ctx:              context.Background(),
			OIDCAuthConfig:   config,
			Cache:            fc,
			Token:            oldToken,
			Cluster:          cluster,
			Writer:           rec,
			Request:          req,
			TelemetryHandler: &telemetry.RequestHandler{},
			OIDCIdpIssuerURL: srv.URL,
		})

		assert.Equal(t, "Bearer NEW", req.Header.Get("Authorization"))
	}
}

func TestRefreshAndSetToken_UsesAccessToken(t *testing.T) {
	const (
		oldToken = "OLD"
		cluster  = "test"
	)

	fc := &fakeCache{store: map[string]interface{}{"oidc-token-" + oldToken: "REFRESH_OLD"}}

	tokenBody := map[string]any{
		"access_token":  "ACCESS_NEW",
		"token_type":    "Bearer",
		"expires_in":    3600,
		"refresh_token": refreshNew,
		"id_token":      "ID_NEW",
	}

	srv := newOIDCProviderServer(t, "", func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
		require.NoError(t, r.ParseForm())
		require.Equal(t, "REFRESH_OLD", r.PostForm.Get("refresh_token"))

		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(tokenBody))
	})
	seedRefreshOwner(fc, oldToken, "cid", srv.URL)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/"+cluster, nil)
	rr := httptest.NewRecorder()

	auth.RefreshAndSetToken(auth.RefreshAndSetTokenParams{
		Ctx:                context.Background(),
		OIDCAuthConfig:     &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"},
		Cache:              fc,
		Token:              oldToken,
		Cluster:            cluster,
		Writer:             rr,
		Request:            req,
		TelemetryHandler:   &telemetry.RequestHandler{},
		OIDCUseAccessToken: true,
		OIDCIdpIssuerURL:   srv.URL,
		BaseURL:            "",
		SessionTTL:         90,
	})

	resp := rr.Result()

	defer func() { _ = resp.Body.Close() }()

	cookieVal, ok := findAuthCookie(resp, cluster)
	require.True(t, ok, "expected auth cookie to be set")
	assert.Equal(t, "ACCESS_NEW", cookieVal)
	assert.Equal(t, "Bearer ACCESS_NEW", req.Header.Get("Authorization"))
	assert.Equal(t, "1", resp.Header.Get("X-Headlamp-Auth-Changed"))

	idToken, ok := findIDTokenCookie(resp, cluster)
	require.True(t, ok, "expected refreshed ID token cookie to be set")
	assert.Equal(t, "ID_NEW", idToken)
	assert.Equal(t, 90*time.Second, fc.setWithTTLCalls[0].ttl)
}

//nolint:funlen // Verifies the complete concurrent refresh, cookie, and notification lifecycle.
func TestRefreshAndSetTokenCoalescesConcurrentCredentialNotifications(t *testing.T) {
	const (
		oldToken = "OLD-CONCURRENT"
		cluster  = "concurrent-refresh"
	)

	fc := &fakeCache{store: map[string]interface{}{"oidc-token-" + oldToken: "REFRESH_OLD"}}

	var exchanges atomic.Int32

	exchangeStarted := make(chan struct{})
	releaseExchange := make(chan struct{})
	srv := newOIDCProviderServer(t, "", func(w http.ResponseWriter, r *http.Request) {
		exchanges.Add(1)

		select {
		case <-exchangeStarted:
		default:
			close(exchangeStarted)
		}

		<-releaseExchange
		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(oauthSuccessBody))
	})
	seedRefreshOwner(fc, oldToken, "cid", srv.URL)

	params := auth.RefreshAndSetTokenParams{
		Ctx:              context.Background(),
		OIDCAuthConfig:   &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"},
		Cache:            fc,
		Token:            oldToken,
		Cluster:          cluster,
		TelemetryHandler: &telemetry.RequestHandler{},
		OIDCIdpIssuerURL: srv.URL,
		SessionTTL:       90,
	}
	recorders := []*httptest.ResponseRecorder{httptest.NewRecorder(), httptest.NewRecorder()}
	requests := []*http.Request{
		httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/"+cluster, nil),
		httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/"+cluster, nil),
	}

	var wg sync.WaitGroup
	wg.Add(2)

	for i := range 2 {
		go func() {
			defer wg.Done()

			requestParams := params
			requestParams.Writer = recorders[i]
			requestParams.Request = requests[i]
			auth.RefreshAndSetToken(requestParams)
		}()
	}

	<-exchangeStarted
	time.Sleep(25 * time.Millisecond)
	close(releaseExchange)
	wg.Wait()

	require.EqualValues(t, 1, exchanges.Load())

	notifications := 0
	cookieDeliveries := 0

	for i, recorder := range recorders {
		assert.Equal(t, "Bearer NEW", requests[i].Header.Get("Authorization"))

		if recorder.Header().Get("X-Headlamp-Auth-Changed") == "1" {
			notifications++
		}

		_, ok := findAuthCookie(recorder.Result(), cluster)
		if ok {
			cookieDeliveries++
		}
	}

	assert.Equal(t, 1, notifications)
	assert.Equal(t, 1, cookieDeliveries)
}

//nolint:funlen // The regression test covers the complete refresh and cookie/cache lifecycle.
func TestRefreshAndSetToken_AccessTokenWithoutIDTokenPreservesLogoutCookie(t *testing.T) {
	const (
		oldToken = "OLD"
		cluster  = "access-token-without-id-token"
	)

	fc := &fakeCache{store: map[string]interface{}{
		"oidc-token-" + oldToken:    "REFRESH_OLD",
		"oidc-id-token-" + oldToken: "ID_ORIGINAL",
	}}

	tokenBody := map[string]any{
		"access_token":  "ACCESS_NEW",
		"token_type":    "Bearer",
		"expires_in":    3600,
		"refresh_token": refreshNew,
	}

	srv := newOIDCProviderServer(t, "", func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, 1<<20)
		require.NoError(t, r.ParseForm())
		require.Equal(t, "REFRESH_OLD", r.PostForm.Get("refresh_token"))

		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(tokenBody))
	})
	seedRefreshOwner(fc, oldToken, "cid", srv.URL)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/"+cluster, nil)
	rr := httptest.NewRecorder()

	auth.RefreshAndSetToken(auth.RefreshAndSetTokenParams{
		Ctx:                context.Background(),
		OIDCAuthConfig:     &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"},
		Cache:              fc,
		Token:              oldToken,
		Cluster:            cluster,
		Writer:             rr,
		Request:            req,
		TelemetryHandler:   &telemetry.RequestHandler{},
		OIDCUseAccessToken: true,
		OIDCIdpIssuerURL:   srv.URL,
		BaseURL:            "",
	})

	resp := rr.Result()

	defer func() { _ = resp.Body.Close() }()

	cookieVal, ok := findAuthCookie(resp, cluster)
	require.True(t, ok, "expected auth cookie to be set")
	assert.Equal(t, "ACCESS_NEW", cookieVal)

	idToken, ok := findIDTokenCookie(resp, cluster)
	require.True(t, ok, "expected cached ID token cookie to be renewed")
	assert.Equal(t, "ID_ORIGINAL", idToken)

	require.NotEmpty(t, fc.setWithTTLCalls)
	idTokenCacheCall := fc.setWithTTLCalls[0]
	assert.Equal(t, "oidc-id-token-ACCESS_NEW", idTokenCacheCall.key)
	assert.Equal(t, "ID_ORIGINAL", idTokenCacheCall.val)
	assert.Equal(t, 24*time.Hour, idTokenCacheCall.ttl)
	assert.Empty(t, fc.deleteCalls)
	require.Len(t, fc.updateTTLCalls, 4)
	assert.Equal(t, "oidc-id-token-"+oldToken, fc.updateTTLCalls[0].key)
	assert.Equal(t, 10*time.Second, fc.updateTTLCalls[0].ttl)
	assert.Equal(t, "oidc-refresh-chain-"+oldToken, fc.updateTTLCalls[1].key)
	assert.Equal(t, 10*time.Second, fc.updateTTLCalls[1].ttl)
	assert.Equal(t, "oidc-token-owner-"+oldToken, fc.updateTTLCalls[2].key)
	assert.Equal(t, 10*time.Second, fc.updateTTLCalls[2].ttl)
	assert.Equal(t, "oidc-recovery-token-"+oldToken, fc.updateTTLCalls[3].key)
	assert.Equal(t, 10*time.Second, fc.updateTTLCalls[3].ttl)
}

func TestTwoRefreshesFromOldAccessTokenRetainLogoutHint(t *testing.T) {
	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

	ctx := context.Background()
	require.NoError(t, tokenCache.Set(ctx, "oidc-token-OLD", "REFRESH_OLD"))
	require.NoError(t, auth.CacheIDToken(ctx, tokenCache, "OLD", "ID_ORIGINAL", time.Hour))

	srv := newTokenServerJSON(t, http.StatusOK, map[string]any{
		"access_token": "ACCESS_NEW", "token_type": "Bearer",
		"expires_in": 3600, "refresh_token": refreshNew,
	})

	for range 2 {
		token, err := auth.GetNewToken("cid", "secret", tokenCache, "access_token", "OLD", srv.URL, ctx, time.Hour)
		require.NoError(t, err)
		assert.Equal(t, "ID_ORIGINAL", token.Extra("id_token"))

		hint, err := tokenCache.Get(ctx, "oidc-id-token-ACCESS_NEW")
		require.NoError(t, err)
		assert.Equal(t, "ID_ORIGINAL", hint)
	}

	hint, err := tokenCache.Get(ctx, "oidc-id-token-OLD")
	require.NoError(t, err)
	assert.Equal(t, "ID_ORIGINAL", hint)
}

func TestAccessTokenExpiryDoesNotExpireSessionLogoutHint(t *testing.T) {
	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

	ctx := context.Background()
	require.NoError(t, tokenCache.Set(ctx, "oidc-token-OLD", "REFRESH_OLD"))
	require.NoError(t, auth.CacheIDToken(ctx, tokenCache, "OLD", "ID_ORIGINAL", time.Hour))

	srv := newTokenServerJSON(t, http.StatusOK, map[string]any{
		"access_token": "ACCESS_NEW", "token_type": "Bearer",
		"expires_in": 1, "refresh_token": refreshNew,
	})

	token, err := auth.GetNewToken("cid", "secret", tokenCache, "access_token", "OLD", srv.URL, ctx, time.Hour)
	require.NoError(t, err)
	assert.Equal(t, "ID_ORIGINAL", token.Extra("id_token"))
	time.Sleep(time.Until(token.Expiry) + 10*time.Millisecond)
	require.False(t, token.Valid())

	token, err = auth.GetNewToken("cid", "secret", tokenCache, "access_token", "ACCESS_NEW", srv.URL, ctx, time.Hour)
	require.NoError(t, err)
	assert.Equal(t, "ID_ORIGINAL", token.Extra("id_token"))
}

func TestRefreshAndSetToken_ErrorDoesNotSetCookie(t *testing.T) {
	const (
		oldToken = "OLD"
		cluster  = "test"
	)

	fc := &fakeCache{store: map[string]interface{}{"oidc-token-" + oldToken: "REFRESH_OLD"}}

	srv := newOIDCProviderServer(t, "", func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "token refresh failed", http.StatusInternalServerError)
	})

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/"+cluster, nil)
	rr := httptest.NewRecorder()

	auth.RefreshAndSetToken(auth.RefreshAndSetTokenParams{
		Ctx:              context.Background(),
		OIDCAuthConfig:   &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"},
		Cache:            fc,
		Token:            oldToken,
		Cluster:          cluster,
		Writer:           rr,
		Request:          req,
		TelemetryHandler: &telemetry.RequestHandler{},
		OIDCIdpIssuerURL: srv.URL,
		BaseURL:          "",
	})

	resp := rr.Result()

	defer func() { _ = resp.Body.Close() }()

	_, ok := findAuthCookie(resp, cluster)
	assert.False(t, ok, "expected no auth cookie to be set on error")
}

// TestRefreshTokenIfNeeded_SkipsWhenNotExpiring verifies that the expiry
// decision now made inside RefreshTokenIfNeeded still behaves like the old
// middleware-side IsTokenAboutToExpire check: a token that isn't close to
// expiry is left untouched, with no IdP call and no cookie write.
func TestRefreshTokenIfNeeded_SkipsWhenNotExpiring(t *testing.T) {
	const cluster = "test"

	token := makeJWTWithPayload(t, map[string]interface{}{
		"exp": float64(time.Now().Add(auth.JWTExpirationTTL + time.Hour).Unix()),
	})

	tokenEndpointCalled := false
	srv := newOIDCProviderServer(t, "", func(_ http.ResponseWriter, _ *http.Request) {
		tokenEndpointCalled = true
	})

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/"+cluster, nil)
	rr := httptest.NewRecorder()

	refreshed := auth.RefreshTokenIfNeeded(auth.RefreshAndSetTokenParams{
		Ctx:              context.Background(),
		OIDCAuthConfig:   &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"},
		Cache:            &fakeCache{},
		Token:            token,
		Cluster:          cluster,
		Writer:           rr,
		Request:          req,
		TelemetryHandler: &telemetry.RequestHandler{},
		OIDCIdpIssuerURL: srv.URL,
		BaseURL:          "",
	})

	assert.False(t, refreshed, "expected no refresh attempt for a token that isn't about to expire")
	assert.False(t, tokenEndpointCalled, "token endpoint should not be called for a token that isn't about to expire")

	resp := rr.Result()
	defer func() { _ = resp.Body.Close() }()

	_, ok := findAuthCookie(resp, cluster)
	assert.False(t, ok, "expected no auth cookie to be set")
}

// TestRefreshTokenIfNeeded_RefreshesWhenExpiring verifies that a token close
// to expiry is refreshed and the auth cookie updated, matching what the
// middleware used to get from IsTokenAboutToExpire + RefreshAndSetToken.
func TestRefreshTokenIfNeeded_RefreshesWhenExpiring(t *testing.T) {
	const cluster = "test"

	token := makeJWTWithPayload(t, map[string]interface{}{
		"exp": float64(time.Now().Add(auth.JWTExpirationTTL / 2).Unix()),
	})

	fc := &fakeCache{store: map[string]interface{}{"oidc-token-" + token: "REFRESH_OLD"}}

	srv := newOIDCProviderServer(t, "", func(w http.ResponseWriter, r *http.Request) {
		assert.NoError(t, r.ParseForm())
		assert.Equal(t, "REFRESH_OLD", r.PostForm.Get("refresh_token"))

		w.Header().Set("Content-Type", "application/json")
		assert.NoError(t, json.NewEncoder(w).Encode(oauthSuccessBody))
	})
	seedRefreshOwner(fc, token, "cid", srv.URL)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/"+cluster, nil)
	rr := httptest.NewRecorder()

	refreshed := auth.RefreshTokenIfNeeded(auth.RefreshAndSetTokenParams{
		Ctx:              context.Background(),
		OIDCAuthConfig:   &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"},
		Cache:            fc,
		Token:            token,
		Cluster:          cluster,
		Writer:           rr,
		Request:          req,
		TelemetryHandler: &telemetry.RequestHandler{},
		OIDCIdpIssuerURL: srv.URL,
		BaseURL:          "",
	})

	assert.True(t, refreshed, "expected a refresh attempt for a token about to expire")

	resp := rr.Result()
	defer func() { _ = resp.Body.Close() }()

	cookieVal, ok := findAuthCookie(resp, cluster)
	require.True(t, ok, "expected auth cookie to be set")
	assert.Equal(t, "NEW", cookieVal)
}

// TestConfigureTLSContext_NoConfig tests when both skipTLSVerify and caCert are not set.
func TestConfigureTLSContext_NoConfig(t *testing.T) {
	baseCtx := context.Background()
	resultCtx := auth.ConfigureTLSContext(baseCtx, nil, nil)

	// Context should remain unchanged when no TLS configuration is provided
	assert.Equal(t, baseCtx, resultCtx, "Context should remain unchanged when no TLS configuration is provided")
}

// TestConfigureTLSContext_SkipTLS tests when skipTLSVerify is set to true.
// The OIDC library would use this context to make requests
// We can't directly extract the client, but we can verify the behavior
// by checking that the context was modified (indicating TLS config was applied).
func TestConfigureTLSContext_SkipTLS(t *testing.T) {
	// Create a test server that requires TLS
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, err := w.Write([]byte("TLS connection successful"))
		require.NoError(t, err)
	}))
	defer server.Close()

	baseCtx := context.Background()
	skipTLSVerify := true
	resultCtx := auth.ConfigureTLSContext(baseCtx, &skipTLSVerify, nil)

	// Context should be modified when skipTLSVerify is true
	assert.NotEqual(t, baseCtx, resultCtx, "Context should be modified when skipTLSVerify is true")

	// Test that the configured context can make TLS requests with skip verification
	// This verifies that the TLS configuration was actually applied
	_, err := http.NewRequestWithContext(resultCtx, "GET", server.URL, nil)
	require.NoError(t, err)
}

// TestConfigureTLSContext_CACert tests when caCert is provided.
func TestConfigureTLSContext_CACert(t *testing.T) {
	// Read the pre-generated CA certificate from testdata
	caCertBytes, err := os.ReadFile("../../cmd/headlamp_testdata/ca.crt")
	require.NoError(t, err)

	// Test the configureTLSContext function with the CA certificate
	baseCtx := context.Background()
	caCert := string(caCertBytes)
	resultCtx := auth.ConfigureTLSContext(baseCtx, nil, &caCert)

	// Context should be modified when caCert is provided
	assert.NotEqual(t, baseCtx, resultCtx, "Context should be modified when caCert is provided")

	// Verify that the CA certificate was parsed correctly by checking if it's valid PEM
	block, _ := pem.Decode([]byte(caCert))
	assert.NotNil(t, block, "CA certificate should be valid PEM format")
	assert.Equal(t, "CERTIFICATE", block.Type, "CA certificate should be of type CERTIFICATE")

	// Parse the CA certificate to verify it's valid
	caCertParsed, err := x509.ParseCertificate(block.Bytes)
	require.NoError(t, err)
	assert.True(t, caCertParsed.IsCA, "Generated certificate should be a CA certificate")
}

// TestConfigureTLSContext_EmptyCACert verifies that a non-nil pointer
// to an empty string is treated the same as nil (no custom CA configured).
func TestConfigureTLSContext_EmptyCACert(t *testing.T) {
	baseCtx := context.Background()
	emptyCert := ""
	resultCtx := auth.ConfigureTLSContext(baseCtx, nil, &emptyCert)
	assert.Equal(t, baseCtx, resultCtx, "Context should not be modified when caCert is empty")
}

// TestConfigureTLSContext_SkipTLS_PreservesDefaults verifies that cloning
// http.DefaultTransport preserves proxy and timeout settings.
func TestConfigureTLSContext_SkipTLS_PreservesDefaults(t *testing.T) {
	skipTLSVerify := true
	resultCtx := auth.ConfigureTLSContext(context.Background(), &skipTLSVerify, nil)

	client, ok := resultCtx.Value(oauth2.HTTPClient).(*http.Client)
	require.True(t, ok, "context should contain an *http.Client")

	tr, ok := client.Transport.(*http.Transport)
	require.True(t, ok, "transport should be *http.Transport")

	defaultTr, ok := http.DefaultTransport.(*http.Transport)
	require.True(t, ok, "http.DefaultTransport should be *http.Transport")

	assert.NotNil(t, tr.Proxy, "transport.Proxy should be preserved from DefaultTransport")
	assert.Equal(t, defaultTr.TLSHandshakeTimeout, tr.TLSHandshakeTimeout, "TLSHandshakeTimeout should be preserved")
	assert.Equal(t, defaultTr.IdleConnTimeout, tr.IdleConnTimeout, "IdleConnTimeout should be preserved")
	assert.True(t, tr.TLSClientConfig.InsecureSkipVerify, "InsecureSkipVerify should be true")
}

// TestConfigureTLSContext_CACert_PreservesDefaults verifies the caCert branch
// also preserves default transport settings.
func TestConfigureTLSContext_CACert_PreservesDefaults(t *testing.T) {
	caCertBytes, err := os.ReadFile("../../cmd/headlamp_testdata/ca.crt")
	require.NoError(t, err)

	caCert := string(caCertBytes)
	resultCtx := auth.ConfigureTLSContext(context.Background(), nil, &caCert)

	client, ok := resultCtx.Value(oauth2.HTTPClient).(*http.Client)
	require.True(t, ok, "context should contain an *http.Client")

	tr, ok := client.Transport.(*http.Transport)
	require.True(t, ok, "transport should be *http.Transport")

	defaultTr, ok := http.DefaultTransport.(*http.Transport)
	require.True(t, ok, "http.DefaultTransport should be *http.Transport")

	assert.NotNil(t, tr.Proxy, "transport.Proxy should be preserved from DefaultTransport")
	assert.Equal(t, defaultTr.TLSHandshakeTimeout, tr.TLSHandshakeTimeout, "TLSHandshakeTimeout should be preserved")
	assert.Equal(t, defaultTr.IdleConnTimeout, tr.IdleConnTimeout, "IdleConnTimeout should be preserved")
	assert.NotNil(t, tr.TLSClientConfig.RootCAs, "RootCAs should be set")
}

func TestConfigureTLSContextPreservesClonedMinimumVersion(t *testing.T) {
	original := http.DefaultTransport
	base := original.(*http.Transport).Clone()
	base.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS13}
	http.DefaultTransport = base

	t.Cleanup(func() {
		http.DefaultTransport = original
	})

	skipTLSVerify := true
	ctx := auth.ConfigureTLSContext(context.Background(), &skipTLSVerify, nil)
	client, ok := ctx.Value(oauth2.HTTPClient).(*http.Client)
	require.True(t, ok)
	transport, ok := client.Transport.(*http.Transport)
	require.True(t, ok)
	assert.Equal(t, uint16(tls.VersionTLS13), transport.TLSClientConfig.MinVersion)
}

func TestConfigureTLSContextConnectsToTLS12OnlyOIDCProvider(t *testing.T) {
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	}))
	//nolint:gosec // Intentionally only accepts TLS 1.2 to verify backwards compatibility.
	server.TLS = &tls.Config{MinVersion: tls.VersionTLS12, MaxVersion: tls.VersionTLS12}
	server.StartTLS()
	t.Cleanup(server.Close)

	skipTLSVerify := true
	ctx := auth.ConfigureTLSContext(context.Background(), &skipTLSVerify, nil)
	client := ctx.Value(oauth2.HTTPClient).(*http.Client)
	request, err := http.NewRequestWithContext(context.Background(), http.MethodGet, server.URL, nil)
	require.NoError(t, err)
	response, err := client.Do(request)
	require.NoError(t, err)

	t.Cleanup(func() {
		require.NoError(t, response.Body.Close())
	})

	assert.Equal(t, http.StatusNoContent, response.StatusCode)
}

func makeTestToken(t *testing.T, claims map[string]interface{}) string {
	// helper to build unsigned JWT-like string for tests
	header := map[string]string{"alg": "none", "typ": "JWT"}
	headerJSON, err := json.Marshal(header)
	require.NoError(t, err)
	claimsJSON, err := json.Marshal(claims)
	require.NoError(t, err)

	return fmt.Sprintf("%s.%s.signature",
		base64.RawURLEncoding.EncodeToString(headerJSON),
		base64.RawURLEncoding.EncodeToString(claimsJSON),
	)
}

func TestHandleMe_Success(t *testing.T) {
	t.Parallel()

	expiry := time.Now().Add(time.Hour).Unix()
	claims := map[string]interface{}{
		"preferred_username": "alice",
		"email":              "alice@example.com",
		"groups":             []string{"dev", "ops"},
		"exp":                float64(expiry),
	}

	token := makeTestToken(t, claims)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/test/me", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "test"})
	req.AddCookie(&http.Cookie{
		Name:     fmt.Sprintf("headlamp-auth-%s.0", auth.SanitizeClusterName("test")),
		Value:    token,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	rr := httptest.NewRecorder()

	handler := auth.HandleMe(auth.MeHandlerOptions{
		UsernamePaths: "preferred_username",
		EmailPaths:    "email",
		GroupsPaths:   "groups",
	})

	handler(rr, req)

	require.Equal(t, http.StatusOK, rr.Code)

	var got struct {
		Username string   `json:"username"`
		Email    string   `json:"email"`
		Groups   []string `json:"groups"`
	}

	require.NoError(t, json.Unmarshal(rr.Body.Bytes(), &got))

	assert.Equal(t, "alice", got.Username)
	assert.Equal(t, "alice@example.com", got.Email)
	assert.Equal(t, []string{"dev", "ops"}, got.Groups)
	assert.Equal(t, "application/json", rr.Header().Get("Content-Type"))
	assert.Equal(t, "no-store, no-cache, must-revalidate, private", rr.Header().Get("Cache-Control"))
	assert.Equal(t, "Cookie", rr.Header().Get("Vary"))
}

func TestHandleMe_BaseURL(t *testing.T) {
	t.Parallel()

	token := makeTestToken(t, map[string]interface{}{
		"preferred_username": "alice",
		"exp":                float64(time.Now().Add(time.Hour).Unix()),
	})

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/dev/internal/headlamp/clusters/test/me", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "test"})
	req.AddCookie(&http.Cookie{
		Name:     fmt.Sprintf("headlamp-auth-%s.0", auth.SanitizeClusterName("test")),
		Value:    token,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	rr := httptest.NewRecorder()

	handler := auth.HandleMe(auth.MeHandlerOptions{
		UsernamePaths: "preferred_username",
		BaseURL:       "/dev/internal/headlamp",
	})

	handler(rr, req)

	require.Equal(t, http.StatusOK, rr.Code)

	var got struct {
		Username string `json:"username"`
	}

	require.NoError(t, json.Unmarshal(rr.Body.Bytes(), &got))
	assert.Equal(t, "alice", got.Username)
}

func TestHandleMe_HeaderToken(t *testing.T) {
	t.Parallel()

	expiry := time.Now().Add(time.Hour).Unix()
	claims := map[string]interface{}{
		"preferred_username": "alice",
		"email":              "alice@example.com",
		"groups":             []string{"dev", "ops"},
		"exp":                float64(expiry),
	}

	token := makeTestToken(t, claims)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/test/me", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "test"})
	req.Header.Set("Authorization", "Bearer "+token)

	rr := httptest.NewRecorder()

	handler := auth.HandleMe(auth.MeHandlerOptions{
		UsernamePaths: "preferred_username",
		EmailPaths:    "email",
		GroupsPaths:   "groups",
	})

	handler(rr, req)

	require.Equal(t, http.StatusOK, rr.Code)

	var got struct {
		Username string   `json:"username"`
		Email    string   `json:"email"`
		Groups   []string `json:"groups"`
	}

	require.NoError(t, json.Unmarshal(rr.Body.Bytes(), &got))
	assert.Equal(t, "alice", got.Username)
	assert.Equal(t, "alice@example.com", got.Email)
	assert.Equal(t, []string{"dev", "ops"}, got.Groups)
}

func TestHandleMe_SingleStringGroupsClaim(t *testing.T) {
	t.Parallel()

	expiry := time.Now().Add(time.Hour).Unix()
	claims := map[string]interface{}{
		"preferred_username": "alice",
		"groups":             "dev",
		"exp":                float64(expiry),
	}

	token := makeTestToken(t, claims)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/test/me", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "test"})
	req.Header.Set("Authorization", "Bearer "+token)

	rr := httptest.NewRecorder()

	handler := auth.HandleMe(auth.MeHandlerOptions{
		UsernamePaths: "preferred_username",
		GroupsPaths:   "groups",
	})

	handler(rr, req)

	require.Equal(t, http.StatusOK, rr.Code)

	var got struct {
		Groups []string `json:"groups"`
	}

	require.NoError(t, json.Unmarshal(rr.Body.Bytes(), &got))
	assert.Equal(t, []string{"dev"}, got.Groups)
}

func TestHandleMe_ProxyAuth(t *testing.T) {
	t.Parallel()

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/test/me", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "test"})

	req.Header.Set("X-Forwarded-User", "proxy_alice")
	req.Header.Set("X-Forwarded-Email", "proxy_alice@example.com")
	req.Header.Set("X-Forwarded-Group", "dev, ops")

	rr := httptest.NewRecorder()

	handler := auth.HandleMe(auth.MeHandlerOptions{
		ProxyAuthEnabled:        true,
		ProxyAuthUsernameHeader: "X-Forwarded-User",
		ProxyAuthEmailHeader:    "X-Forwarded-Email",
		ProxyAuthGroupHeader:    "X-Forwarded-Group",
	})

	handler(rr, req)

	require.Equal(t, http.StatusOK, rr.Code)

	var got struct {
		Username string   `json:"username"`
		Email    string   `json:"email"`
		Groups   []string `json:"groups"`
	}

	require.NoError(t, json.Unmarshal(rr.Body.Bytes(), &got))
	assert.Equal(t, "proxy_alice", got.Username)
	assert.Equal(t, "proxy_alice@example.com", got.Email)
	assert.Equal(t, []string{"dev", "ops"}, got.Groups)
}

func TestHandleMe_ExpiredToken(t *testing.T) {
	t.Parallel()

	expiry := time.Now().Add(-time.Hour).Unix()
	claims := map[string]interface{}{
		"preferred_username": "alice",
		"email":              "alice@example.com",
		"groups":             []string{"dev", "ops"},
		"exp":                float64(expiry),
	}

	token := makeTestToken(t, claims)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/test/me", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "test"})
	req.AddCookie(&http.Cookie{
		Name:     fmt.Sprintf("headlamp-auth-%s.0", auth.SanitizeClusterName("test")),
		Value:    token,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	rr := httptest.NewRecorder()

	handler := auth.HandleMe(auth.MeHandlerOptions{
		UsernamePaths: "preferred_username",
		EmailPaths:    "email",
		GroupsPaths:   "groups",
	})

	handler(rr, req)

	require.Equal(t, http.StatusUnauthorized, rr.Code)

	var got struct {
		Message string `json:"message"`
	}

	require.NoError(t, json.Unmarshal(rr.Body.Bytes(), &got))
	assert.Equal(t, "token expired", got.Message)
	assert.Equal(t, "application/json", rr.Header().Get("Content-Type"))
	assert.Equal(t, "no-store, no-cache, must-revalidate, private", rr.Header().Get("Cache-Control"))
	assert.Equal(t, "Cookie", rr.Header().Get("Vary"))
}

func TestHandleMe_MissingCookie(t *testing.T) {
	t.Parallel()

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/test/me", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "test"})

	rr := httptest.NewRecorder()

	handler := auth.HandleMe(auth.MeHandlerOptions{})

	handler(rr, req)

	require.Equal(t, http.StatusUnauthorized, rr.Code)

	var got struct {
		Message string `json:"message"`
	}

	require.NoError(t, json.Unmarshal(rr.Body.Bytes(), &got))
	assert.Equal(t, "unauthorized", got.Message)
	assert.Equal(t, "application/json", rr.Header().Get("Content-Type"))
	assert.Equal(t, "no-store, no-cache, must-revalidate, private", rr.Header().Get("Cache-Control"))
	assert.Equal(t, "Cookie", rr.Header().Get("Vary"))
}
