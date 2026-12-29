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
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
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
	if _, ok := f.store["oidc-token-binding-"+token]; !ok {
		f.store["oidc-token-binding-"+token] = auth.RefreshTokenBinding{
			IssuerURL: issuerURL,
			ClientID:  clientID,
		}
	}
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
		return nil, cache.ErrNotFound
	}

	val, ok := f.store[key]
	if !ok {
		return nil, cache.ErrNotFound
	}

	return val, nil
}

func (f *fakeCache) Set(_ context.Context, key string, val interface{}) error {
	f.setCalls = append(f.setCalls, struct {
		key string
		val interface{}
	}{key, val})

	if f.errOnSet != nil {
		return f.errOnSet
	}

	if f.store == nil {
		f.store = make(map[string]interface{})
	}

	f.store[key] = val

	return nil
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

	if f.errOnSetWithTTL != nil {
		return f.errOnSetWithTTL
	}

	if f.store == nil {
		f.store = make(map[string]interface{})
	}

	f.store[key] = val

	return nil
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
	want := fmt.Sprintf("headlamp-auth-%s.0", auth.SanitizeClusterName(cluster))
	for _, cookie := range resp.Cookies() {
		if cookie.Name == want {
			return cookie.Value, true
		}
	}

	return "", false
}

func findIDTokenCookie(resp *http.Response, cluster string) (string, bool) {
	want := fmt.Sprintf("headlamp-id-token-%s.0", auth.SanitizeClusterName(cluster))
	for _, cookie := range resp.Cookies() {
		if cookie.Name == want {
			return cookie.Value, true
		}
	}

	return "", false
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

	// Seed cache with old token -> old refresh mapping and binding
	fc := &fakeCache{store: map[string]interface{}{
		"oidc-token-OLD":         "REFRESH_OLD",
		"oidc-token-binding-OLD": auth.RefreshTokenBinding{IssuerURL: srv.URL, ClientID: "cid"},
	}}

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

	// CacheRefreshedToken + binding rotation side-effects
	if len(fc.setCalls) != 2 || len(fc.setWithTTLCalls) != 3 {
		t.Fatalf("expected Set=2, SetWithTTL=3; got Set=%d, SetWithTTL=%d",
			len(fc.setCalls), len(fc.setWithTTLCalls))
	}

	if fc.setCalls[0].key != "oidc-token-binding-NEW" {
		t.Fatalf("Set[0] key = %q, want %q", fc.setCalls[0].key, "oidc-token-binding-NEW")
	}

	if fc.setCalls[1].key != "oidc-token-NEW" || fc.setCalls[1].val != refreshNew {
		t.Fatalf("Set[1] call = {%q,%v}, want {%q,%q}",
			fc.setCalls[1].key, fc.setCalls[1].val, "oidc-token-NEW", refreshNew)
	}

	idTokenCall := fc.setWithTTLCalls[0]
	if idTokenCall.key != "oidc-id-token-NEW" || idTokenCall.val != "NEW" || idTokenCall.ttl <= 0 {
		t.Fatalf("ID token SetWithTTL call = {%q,%v,%v}", idTokenCall.key, idTokenCall.val, idTokenCall.ttl)
	}

	if fc.setWithTTLCalls[1].key != "oidc-token-binding-OLD" || fc.setWithTTLCalls[1].ttl != 10*time.Second {
		t.Fatalf("SetWithTTL[1] = {%q,%v}, want {%q,%v}",
			fc.setWithTTLCalls[1].key, fc.setWithTTLCalls[1].ttl, "oidc-token-binding-OLD", 10*time.Second)
	}

	call := fc.setWithTTLCalls[2]
	if call.key != "oidc-token-OLD" || call.val != "REFRESH_OLD" || call.ttl != 10*time.Second {
		t.Fatalf("SetWithTTL = {%q,%v,%v}, want {%q,%q,%v}",
			call.key, call.val, call.ttl, "oidc-token-OLD", "REFRESH_OLD", 10*time.Second)
	}

	assert.Empty(t, fc.deleteCalls)
	require.Len(t, fc.updateTTLCalls, 1)
	assert.Equal(t, "oidc-id-token-OLD", fc.updateTTLCalls[0].key)
	assert.Equal(t, 10*time.Second, fc.updateTTLCalls[0].ttl)
}

func TestGetNewToken_IDTokenOmittedRetainsRotatedRefreshToken(t *testing.T) {
	srv := newTokenServerJSON(t, http.StatusOK, map[string]any{
		"access_token":  "AT",
		"token_type":    "Bearer",
		"expires_in":    3600,
		"refresh_token": refreshNew,
	})
	fc := &fakeCache{store: map[string]interface{}{
		"oidc-token-OLD":         "REFRESH_OLD",
		"oidc-token-binding-OLD": auth.RefreshTokenBinding{IssuerURL: srv.URL, ClientID: "cid"},
		"oidc-id-token-OLD":      "OLD",
	}}

	newTok, err := auth.GetNewToken("cid", "secret", fc, "id_token", "OLD", srv.URL, context.Background(), time.Hour)
	require.NoError(t, err)
	assert.Equal(t, "OLD", newTok.Extra("id_token"))

	require.Len(t, fc.setCalls, 2)
	assert.Equal(t, "oidc-token-binding-OLD", fc.setCalls[0].key)
	assert.Equal(t, "oidc-token-OLD", fc.setCalls[1].key)
	assert.Equal(t, refreshNew, fc.setCalls[1].val)
	require.Len(t, fc.setWithTTLCalls, 1)
	assert.Equal(t, "oidc-id-token-OLD", fc.setWithTTLCalls[0].key)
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
			&fakeCache{store: map[string]interface{}{
				"oidc-token-OLD":         123,
				"oidc-token-binding-OLD": auth.RefreshTokenBinding{IssuerURL: "https://issuer.example", ClientID: "cid"},
			}},
			"failed to get refresh token",
		},
		{
			"missing refresh token",
			&fakeCache{store: map[string]interface{}{
				"oidc-token-binding-OLD": auth.RefreshTokenBinding{IssuerURL: "https://issuer.example", ClientID: "cid"},
			}},
			"getting refresh token: key not found",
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
			fc := &fakeCache{store: map[string]interface{}{
				"oidc-token-OLD":         "REFRESH_OLD",
				"oidc-token-binding-OLD": auth.RefreshTokenBinding{IssuerURL: srv.URL, ClientID: "cid"},
			}}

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
				store: map[string]interface{}{
					"oidc-token-OLD":         "REFRESH_OLD",
					"oidc-token-binding-OLD": auth.RefreshTokenBinding{IssuerURL: srv.URL, ClientID: "cid"},
				},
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
	fc.store["oidc-token-binding-"+oldToken] = auth.RefreshTokenBinding{IssuerURL: srv.URL, ClientID: "cid"}

	config := &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"}
	seedRefreshOwner(fc, oldToken, config.ClientID, srv.URL)
	tok, err := auth.RefreshAndCacheNewToken(
		context.Background(), config, fc, "id_token", oldToken, srv.URL, "", time.Hour)
	require.NoError(t, err)
	assert.NotNil(t, tok)
	assert.Equal(t, refreshNew, tok.RefreshToken)

	require.Len(t, fc.setCalls, 2)
	assert.Equal(t, "oidc-token-binding-NEW", fc.setCalls[0].key)
	assert.Equal(t, "oidc-token-NEW", fc.setCalls[1].key)
	assert.Equal(t, refreshNew, fc.setCalls[1].val)

	require.Len(t, fc.setWithTTLCalls, 4)
	assert.Equal(t, "oidc-id-token-NEW", fc.setWithTTLCalls[0].key)
	assert.Equal(t, "NEW", fc.setWithTTLCalls[0].val)
	assert.Positive(t, fc.setWithTTLCalls[0].ttl)
	assert.Equal(t, "oidc-token-binding-"+oldToken, fc.setWithTTLCalls[1].key)
	assert.Equal(t, 10*time.Second, fc.setWithTTLCalls[1].ttl)
	assert.Equal(t, oldKey, fc.setWithTTLCalls[2].key)
	assert.Equal(t, "REFRESH_OLD", fc.setWithTTLCalls[2].val)
	assert.Equal(t, 10*time.Second, fc.setWithTTLCalls[2].ttl)
	assert.Equal(t, "oidc-token-owner-NEW", fc.setWithTTLCalls[3].key)
	assert.Equal(t, "cid\x00"+srv.URL, fc.setWithTTLCalls[3].val)
	assert.Equal(t, time.Hour, fc.setWithTTLCalls[3].ttl)
	assert.Empty(t, fc.deleteCalls)
	require.Len(t, fc.updateTTLCalls, 2)
	assert.Equal(t, "oidc-id-token-"+oldToken, fc.updateTTLCalls[0].key)
	assert.Equal(t, 10*time.Second, fc.updateTTLCalls[0].ttl)
	assert.Equal(t, "oidc-token-owner-"+oldToken, fc.updateTTLCalls[1].key)
	assert.Equal(t, 10*time.Second, fc.updateTTLCalls[1].ttl)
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
	fc.store["oidc-token-binding-"+oldToken] = auth.RefreshTokenBinding{
		IssuerURL:          srv.URL,
		ValidatorIssuerURL: issuerURL,
		ClientID:           "cid",
	}
	_, err := auth.RefreshAndCacheNewToken(context.Background(), config, fc, "id_token", oldToken, srv.URL, "", time.Hour)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "refresh token binding mismatch")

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

	fc := &fakeCache{store: map[string]interface{}{
		"oidc-token-OLD":         "REFRESH_OLD",
		"oidc-token-binding-OLD": auth.RefreshTokenBinding{IssuerURL: srv.URL, ClientID: "cid"},
	}}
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
	fc.store["oidc-token-binding-"+oldToken] = auth.RefreshTokenBinding{IssuerURL: srv.URL, ClientID: "cid"}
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
	fc.store["oidc-token-binding-"+oldToken] = auth.RefreshTokenBinding{IssuerURL: srv.URL, ClientID: "cid"}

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
	fc.store["oidc-token-binding-"+oldToken] = auth.RefreshTokenBinding{IssuerURL: srv.URL, ClientID: "cid"}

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

	for i, recorder := range recorders {
		assert.Equal(t, "Bearer NEW", requests[i].Header.Get("Authorization"))

		if recorder.Header().Get("X-Headlamp-Auth-Changed") == "1" {
			notifications++
		}

		_, ok := findAuthCookie(recorder.Result(), cluster)
		assert.True(t, ok)
	}

	assert.Equal(t, 1, notifications)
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
	fc.store["oidc-token-binding-"+oldToken] = auth.RefreshTokenBinding{IssuerURL: srv.URL, ClientID: "cid"}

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
	require.Len(t, fc.updateTTLCalls, 2)
	assert.Equal(t, "oidc-id-token-"+oldToken, fc.updateTTLCalls[0].key)
	assert.Equal(t, 10*time.Second, fc.updateTTLCalls[0].ttl)
	assert.Equal(t, "oidc-token-owner-"+oldToken, fc.updateTTLCalls[1].key)
	assert.Equal(t, 10*time.Second, fc.updateTTLCalls[1].ttl)
}

func TestTwoRefreshesFromOldAccessTokenRetainLogoutHint(t *testing.T) {
	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

	ctx := context.Background()
	srv := newTokenServerJSON(t, http.StatusOK, map[string]any{
		"access_token": "ACCESS_NEW", "token_type": "Bearer",
		"expires_in": 3600, "refresh_token": refreshNew,
	})

	require.NoError(t, auth.CacheRefreshTokenWithBinding(ctx, tokenCache, "OLD", "REFRESH_OLD",
		auth.RefreshTokenBinding{IssuerURL: srv.URL, ClientID: "cid"}))
	require.NoError(t, auth.CacheIDToken(ctx, tokenCache, "OLD", "ID_ORIGINAL", time.Hour))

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
	srv := newTokenServerJSON(t, http.StatusOK, map[string]any{
		"access_token": "ACCESS_NEW", "token_type": "Bearer",
		"expires_in": 1, "refresh_token": refreshNew,
	})

	require.NoError(t, auth.CacheRefreshTokenWithBinding(ctx, tokenCache, "OLD", "REFRESH_OLD",
		auth.RefreshTokenBinding{IssuerURL: srv.URL, ClientID: "cid"}))
	require.NoError(t, auth.CacheIDToken(ctx, tokenCache, "OLD", "ID_ORIGINAL", time.Hour))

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
	fc.store["oidc-token-binding-"+oldToken] = auth.RefreshTokenBinding{IssuerURL: srv.URL, ClientID: "cid"}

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

//nolint:funlen // Security regression suite covers issuer, client, TLS, legacy, and malformed binding cases.
func TestRefreshAndCacheNewToken_BindingSecurity(t *testing.T) {
	const (
		oldToken     = "OLD"
		refreshToken = "REFRESH_OLD"
		clientID     = "cid-a"
		clientSecret = "secret"
	)

	skipTLS := true
	caPEM := "-----BEGIN CERTIFICATE-----\nTESTCA\n-----END CERTIFICATE-----"
	otherCAPEM := "-----BEGIN CERTIFICATE-----\nOTHERCA\n-----END CERTIFICATE-----"

	attackerHits := 0
	attackerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		attackerHits++

		http.Error(w, "attacker should not be contacted", http.StatusTeapot)
	}))
	t.Cleanup(attackerSrv.Close)

	trustedSrv := newOIDCProviderServer(t, "", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(oauthSuccessBody))
	})

	t.Run("rejects issuer mismatch before discovery or outbound HTTP", func(t *testing.T) {
		attackerHits = 0
		tokenCache := cache.New[interface{}]()

		t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

		trustedCfg := &kubeconfig.OidcConfig{ClientID: clientID, ClientSecret: clientSecret}
		require.NoError(t, auth.CacheRefreshTokenWithBinding(
			context.Background(), tokenCache, oldToken, refreshToken,
			auth.NewRefreshTokenBinding(trustedSrv.URL, "", trustedCfg),
		))
		require.NoError(t, auth.CacheOIDCRefreshOwner(
			context.Background(), tokenCache, oldToken, clientID, trustedSrv.URL,
		))

		_, err := auth.RefreshAndCacheNewToken(
			context.Background(), trustedCfg, tokenCache, "id_token", oldToken, attackerSrv.URL, "", time.Hour)
		require.ErrorContains(t, err, "OIDC refresh token owner mismatch")
		assert.Zero(t, attackerHits, "attacker issuer must receive zero HTTP requests")
	})

	t.Run("rejects issuer binding mismatch when owner matches", func(t *testing.T) {
		attackerHits = 0
		tokenCache := cache.New[interface{}]()

		t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

		trustedCfg := &kubeconfig.OidcConfig{ClientID: clientID, ClientSecret: clientSecret}
		require.NoError(t, auth.CacheRefreshTokenWithBinding(
			context.Background(), tokenCache, oldToken, refreshToken,
			auth.NewRefreshTokenBinding(trustedSrv.URL, "", trustedCfg),
		))
		require.NoError(t, auth.CacheOIDCRefreshOwner(
			context.Background(), tokenCache, oldToken, clientID, attackerSrv.URL,
		))

		_, err := auth.RefreshAndCacheNewToken(
			context.Background(), trustedCfg, tokenCache, "id_token", oldToken, attackerSrv.URL, "", time.Hour)
		require.ErrorContains(t, err, "refresh token binding mismatch")
		assert.Zero(t, attackerHits, "attacker issuer must receive zero HTTP requests")
	})

	t.Run("rejects client ID mismatch before discovery or outbound HTTP", func(t *testing.T) {
		var discoveryOrTokenHits int

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			discoveryOrTokenHits++

			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(srv.Close)

		tokenCache := cache.New[interface{}]()

		t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

		cfgA := &kubeconfig.OidcConfig{ClientID: "client-a", ClientSecret: clientSecret}
		cfgB := &kubeconfig.OidcConfig{ClientID: "client-b", ClientSecret: clientSecret}

		require.NoError(t, auth.CacheRefreshTokenWithBinding(
			context.Background(), tokenCache, oldToken, refreshToken,
			auth.NewRefreshTokenBinding(srv.URL, "", cfgA),
		))
		require.NoError(t, auth.CacheOIDCRefreshOwner(
			context.Background(), tokenCache, oldToken, cfgA.ClientID, srv.URL,
		))

		_, err := auth.RefreshAndCacheNewToken(
			context.Background(), cfgB, tokenCache, "id_token", oldToken, srv.URL, "", time.Hour)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "mismatch")
		assert.Zero(t, discoveryOrTokenHits, "mismatched client must fail before discovery")
	})

	t.Run("rejects TLS configuration mismatch before discovery or outbound HTTP", func(t *testing.T) {
		var hits int

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			hits++

			w.WriteHeader(http.StatusOK)
		}))
		t.Cleanup(srv.Close)

		tokenCache := cache.New[interface{}]()

		t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

		cfgTrusted := &kubeconfig.OidcConfig{ClientID: clientID, ClientSecret: clientSecret, CACert: &caPEM}
		require.NoError(t, auth.CacheRefreshTokenWithBinding(
			context.Background(), tokenCache, oldToken, refreshToken,
			auth.NewRefreshTokenBinding(srv.URL, "", cfgTrusted),
		))
		require.NoError(t, auth.CacheOIDCRefreshOwner(
			context.Background(), tokenCache, oldToken, clientID, srv.URL,
		))

		cfgSkipTLS := &kubeconfig.OidcConfig{ClientID: clientID, ClientSecret: clientSecret, SkipTLSVerify: &skipTLS}
		_, err := auth.RefreshAndCacheNewToken(
			context.Background(), cfgSkipTLS, tokenCache, "id_token", oldToken, srv.URL, "", time.Hour)
		require.Error(t, err)
		assert.Zero(t, hits)

		cfgOtherCA := &kubeconfig.OidcConfig{ClientID: clientID, ClientSecret: clientSecret, CACert: &otherCAPEM}
		_, err = auth.RefreshAndCacheNewToken(
			context.Background(), cfgOtherCA, tokenCache, "id_token", oldToken, srv.URL, "", time.Hour)
		require.Error(t, err)
		assert.Zero(t, hits)
	})

	t.Run("rejects missing, malformed, and legacy unbound cache entries", func(t *testing.T) {
		for _, tc := range []struct {
			name              string
			setupFn           func(c cache.Cache[interface{}])
			expectedErrSubstr string
		}{
			{
				name:              "missing binding",
				setupFn:           func(_ cache.Cache[interface{}]) {},
				expectedErrSubstr: "getting refresh token binding",
			},
			{
				name: "malformed binding",
				setupFn: func(c cache.Cache[interface{}]) {
					require.NoError(t, c.Set(context.Background(), "oidc-token-"+oldToken, refreshToken))
					require.NoError(t, c.Set(context.Background(), "oidc-token-binding-"+oldToken, "not-a-binding"))
				},
				expectedErrSubstr: "invalid refresh token binding",
			},
			{
				name: "legacy unbound refresh token",
				setupFn: func(c cache.Cache[interface{}]) {
					require.NoError(t, c.Set(context.Background(), "oidc-token-"+oldToken, refreshToken))
				},
				expectedErrSubstr: "getting refresh token binding",
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				attackerHits = 0
				tokenCache := cache.New[interface{}]()

				t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })
				require.NoError(t, auth.CacheOIDCRefreshOwner(
					context.Background(), tokenCache, oldToken, clientID, attackerSrv.URL))
				tc.setupFn(tokenCache)

				cfg := &kubeconfig.OidcConfig{ClientID: clientID, ClientSecret: clientSecret}
				_, err := auth.RefreshAndCacheNewToken(
					context.Background(), cfg, tokenCache, "id_token", oldToken, attackerSrv.URL, "", time.Hour)
				require.ErrorContains(t, err, tc.expectedErrSubstr)
				assert.Zero(t, attackerHits)
			})
		}
	})
}

func newRotatingOIDCServer(t *testing.T) *httptest.Server {
	t.Helper()

	var callCount int

	return newOIDCProviderServer(t, "", func(w http.ResponseWriter, r *http.Request) {
		callCount++

		require.NoError(t, r.ParseForm())
		w.Header().Set("Content-Type", "application/json")

		switch callCount {
		case 1:
			require.Equal(t, "REFRESH_1", r.PostForm.Get("refresh_token"))
			require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
				"access_token": "AT_2", "token_type": "Bearer",
				"expires_in": 3600, "refresh_token": "REFRESH_2", "id_token": "ID_2",
			}))
		case 2:
			require.Equal(t, "REFRESH_2", r.PostForm.Get("refresh_token"))
			require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
				"access_token": "AT_3", "token_type": "Bearer",
				"expires_in": 3600, "refresh_token": "REFRESH_3", "id_token": "ID_3",
			}))
		default:
			require.Equal(t, "REFRESH_1", r.PostForm.Get("refresh_token"))
			require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
				"access_token": "AT_GRACE", "token_type": "Bearer",
				"expires_in": 3600, "refresh_token": "REFRESH_GRACE", "id_token": "ID_GRACE",
			}))
		}
	})
}

func TestRefreshAndCacheNewToken_RotationPreservesBinding(t *testing.T) {
	for _, tokenType := range []string{"id_token", "access_token"} {
		t.Run(tokenType, func(t *testing.T) {
			tokenCache := cache.New[interface{}]()

			t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

			srv := newRotatingOIDCServer(t)

			cfg := &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"}
			binding := auth.NewRefreshTokenBinding(srv.URL, "", cfg)
			require.NoError(t, auth.CacheRefreshTokenWithBinding(
				context.Background(), tokenCache, "TOK_1", "REFRESH_1", binding))
			require.NoError(t, auth.CacheOIDCRefreshOwner(
				context.Background(), tokenCache, "TOK_1", cfg.ClientID, srv.URL))

			tok2, err := auth.RefreshAndCacheNewToken(
				context.Background(), cfg, tokenCache, tokenType, "TOK_1", srv.URL, "", time.Hour)
			require.NoError(t, err)
			require.NotNil(t, tok2)

			nextKey := "ID_2"
			otherKey := "ID_3"

			if tokenType == "access_token" {
				nextKey = "AT_2"
				otherKey = "AT_3"
			}

			// New rotated token inherits the original binding and can refresh again.
			tok3, err := auth.RefreshAndCacheNewToken(
				context.Background(), cfg, tokenCache, tokenType, nextKey, srv.URL, "", time.Hour)
			require.NoError(t, err)
			require.NotNil(t, tok3)

			// Old token retains its binding during the 10-second grace period.
			tokGrace, err := auth.RefreshAndCacheNewToken(
				context.Background(), cfg, tokenCache, tokenType, "TOK_1", srv.URL, "", time.Hour)
			require.NoError(t, err)
			require.NotNil(t, tokGrace)

			// Mismatched issuer still rejected for the rotated token.
			_, err = auth.RefreshAndCacheNewToken(
				context.Background(), cfg, tokenCache, tokenType, otherKey, "https://attacker.example", "", time.Hour)
			require.Error(t, err)
			assert.Contains(t, err.Error(), "mismatch")
		})
	}
}

type failingTokenWriteCache struct {
	cache.Cache[interface{}]
	failPrefix  string
	failErr     error
	setTTLCalls []struct {
		key string
		ttl time.Duration
	}
}

func (f *failingTokenWriteCache) Set(ctx context.Context, key string, value interface{}) error {
	if strings.HasPrefix(key, f.failPrefix) {
		return f.failErr
	}

	return f.Cache.Set(ctx, key, value)
}

func (f *failingTokenWriteCache) SetWithTTL(
	ctx context.Context, key string, value interface{}, ttl time.Duration,
) error {
	f.setTTLCalls = append(f.setTTLCalls, struct {
		key string
		ttl time.Duration
	}{key: key, ttl: ttl})

	if strings.HasPrefix(key, f.failPrefix) {
		return f.failErr
	}

	return f.Cache.SetWithTTL(ctx, key, value, ttl)
}

func TestCacheRefreshTokenWithBinding_PartialWriteRollback(t *testing.T) {
	t.Run("restores previous binding when token write fails on existing entry", func(t *testing.T) {
		base := cache.New[interface{}]()

		t.Cleanup(func() { require.NoError(t, base.Close()) })

		prevBinding := auth.RefreshTokenBinding{IssuerURL: "https://issuer-a.example", ClientID: "client-a"}
		require.NoError(t, auth.CacheRefreshTokenWithBinding(
			context.Background(), base, "TOK_EXISTING", "REFRESH_A", prevBinding))

		fc := &failingTokenWriteCache{
			Cache:      base,
			failPrefix: "oidc-token-TOK_EXISTING",
			failErr:    errors.New("disk full"),
		}
		newBinding := auth.RefreshTokenBinding{IssuerURL: "https://issuer-b.example", ClientID: "client-b"}

		err := auth.CacheRefreshTokenWithBinding(
			context.Background(), fc, "TOK_EXISTING", "REFRESH_B", newBinding)
		require.Error(t, err)

		gotBinding, getErr := base.Get(context.Background(), "oidc-token-binding-TOK_EXISTING")
		require.NoError(t, getErr)
		assert.Equal(t, prevBinding, gotBinding, "existing binding must be restored on partial write failure")

		gotToken, getTokErr := base.Get(context.Background(), "oidc-token-TOK_EXISTING")
		require.NoError(t, getTokErr)
		assert.Equal(t, "REFRESH_A", gotToken, "existing refresh token must remain intact")
	})

	t.Run("removes newly written binding when no previous binding existed", func(t *testing.T) {
		base := cache.New[interface{}]()

		t.Cleanup(func() { require.NoError(t, base.Close()) })

		fc := &failingTokenWriteCache{
			Cache:      base,
			failPrefix: "oidc-token-TOK_NEW",
			failErr:    errors.New("write failed"),
		}
		newBinding := auth.RefreshTokenBinding{IssuerURL: "https://issuer-b.example", ClientID: "client-b"}

		err := auth.CacheRefreshTokenWithBinding(
			context.Background(), fc, "TOK_NEW", "REFRESH_B", newBinding)
		require.Error(t, err)

		_, getErr := base.Get(context.Background(), "oidc-token-binding-TOK_NEW")
		require.ErrorIs(t, getErr, cache.ErrNotFound, "new binding must be rolled back on token write failure")
	})
}

func TestCacheRefreshTokenWithBinding_RollbackPreservesTTL(t *testing.T) {
	base := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, base.Close()) })

	srv := newRotatingOIDCServer(t)
	cfg := &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"}
	binding := auth.NewRefreshTokenBinding(srv.URL, "", cfg)

	require.NoError(t, auth.CacheRefreshTokenWithBinding(
		context.Background(), base, "TOK_1", "REFRESH_1", binding))
	require.NoError(t, auth.CacheOIDCRefreshOwner(
		context.Background(), base, "TOK_1", cfg.ClientID, srv.URL))

	fc := &failingTokenWriteCache{
		Cache:      base,
		failPrefix: "oidc-token-TOK_1",
		failErr:    errors.New("ttl write failed"),
	}

	_, err := auth.RefreshAndCacheNewToken(
		context.Background(), cfg, fc, "id_token", "TOK_1", srv.URL, "", time.Hour)
	require.Error(t, err)

	var restoredTTL time.Duration

	for _, call := range fc.setTTLCalls {
		if call.key == "oidc-token-binding-TOK_1" {
			restoredTTL = call.ttl
		}
	}

	assert.Equal(t, 10*time.Second, restoredTTL,
		"rollback of TTL-bound entry must restore previous binding via SetWithTTL")
}

//nolint:funlen // Verifies atomic binding/token snapshots across both discovery and concurrent rebinds.
func TestRefreshAndCacheNewToken_AtomicBindingAndTokenSnapshot(t *testing.T) {
	t.Run("uses snapshotted refresh token when rebound during discovery", func(t *testing.T) {
		tokenCache := cache.New[interface{}]()

		t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

		discoveryStarted := make(chan struct{})
		releaseDiscovery := make(chan struct{})

		var (
			discoveryOnce    sync.Once
			srvURL           string
			seenRefreshToken string
		)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")

			if r.URL.Path == "/.well-known/openid-configuration" {
				discoveryOnce.Do(func() { close(discoveryStarted) })
				<-releaseDiscovery

				require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
					"issuer":         srvURL,
					"token_endpoint": srvURL + "/token",
				}))

				return
			}

			require.NoError(t, r.ParseForm())
			seenRefreshToken = r.PostForm.Get("refresh_token")

			require.NoError(t, json.NewEncoder(w).Encode(oauthSuccessBody))
		}))
		defer srv.Close()

		srvURL = srv.URL

		cfgA := &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"}
		bindingA := auth.NewRefreshTokenBinding(srv.URL, "", cfgA)
		require.NoError(t, auth.CacheRefreshTokenWithBinding(
			context.Background(), tokenCache, "TOK_SNAP", "REFRESH_GEN_A", bindingA))
		require.NoError(t, auth.CacheOIDCRefreshOwner(
			context.Background(), tokenCache, "TOK_SNAP", cfgA.ClientID, srv.URL))

		type result struct {
			tok *oauth2.Token
			err error
		}

		resCh := make(chan result, 1)

		go func() {
			tok, err := auth.RefreshAndCacheNewToken(
				context.Background(), cfgA, tokenCache, "id_token", "TOK_SNAP", srv.URL, "", time.Hour)
			resCh <- result{tok: tok, err: err}
		}()

		<-discoveryStarted

		skipTLS := true
		cfgB := &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret", SkipTLSVerify: &skipTLS}
		bindingB := auth.NewRefreshTokenBinding(srv.URL, "", cfgB)
		require.NoError(t, auth.CacheRefreshTokenWithBinding(
			context.Background(), tokenCache, "TOK_SNAP", "REFRESH_GEN_B", bindingB))

		close(releaseDiscovery)

		res := <-resCh
		require.ErrorContains(t, res.err, "refresh token state changed during refresh")
		assert.Nil(t, res.tok)
		assert.Equal(t, "REFRESH_GEN_A", seenRefreshToken,
			"refresh must use the token from the same generation as the validated binding")

		gotToken, getTokErr := tokenCache.Get(context.Background(), "oidc-token-TOK_SNAP")
		require.NoError(t, getTokErr)
		assert.Equal(t, "REFRESH_GEN_B", gotToken, "newer refresh token must not be overwritten by stale refresh")

		gotBinding, getBindErr := tokenCache.Get(context.Background(), "oidc-token-binding-TOK_SNAP")
		require.NoError(t, getBindErr)
		assert.Equal(t, bindingB, gotBinding, "newer binding must not be overwritten by stale refresh")

		// Verify the stale refresh did not schedule 10s expiry on the newer binding/token by completing a refresh with cfgB.
		require.NoError(t, auth.CacheOIDCRefreshOwner(
			context.Background(), tokenCache, "TOK_SNAP", cfgB.ClientID, srv.URL))

		tokB, errB := auth.RefreshAndCacheNewToken(
			context.Background(), cfgB, tokenCache, "id_token", "TOK_SNAP", srv.URL, "", time.Hour)
		require.NoError(t, errB)
		require.NotNil(t, tokB)
		assert.Equal(t, "REFRESH_GEN_B", seenRefreshToken)
	})

	t.Run("same-token refresh does not overwrite newer binding after concurrent rebind", func(t *testing.T) {
		tokenCache := cache.New[interface{}]()

		t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

		exchangeStarted := make(chan struct{})
		releaseExchange := make(chan struct{})

		srv := newOIDCProviderServer(t, "", func(w http.ResponseWriter, _ *http.Request) {
			close(exchangeStarted)
			<-releaseExchange
			w.Header().Set("Content-Type", "application/json")
			// #nosec G101 -- test fixture token payload
			require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
				"access_token":  "AT_SAME",
				"token_type":    "Bearer",
				"expires_in":    3600,
				"refresh_token": "REFRESH_STALE_RESULT",
				"id_token":      "TOK_SAME",
			}))
		})

		cfgA := &kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "secret"}
		bindingA := auth.NewRefreshTokenBinding(srv.URL, "", cfgA)
		require.NoError(t, auth.CacheRefreshTokenWithBinding(
			context.Background(), tokenCache, "TOK_SAME", "REFRESH_A", bindingA))
		require.NoError(t, auth.CacheOIDCRefreshOwner(
			context.Background(), tokenCache, "TOK_SAME", cfgA.ClientID, srv.URL))

		errCh := make(chan error, 1)

		go func() {
			_, err := auth.RefreshAndCacheNewToken(
				context.Background(), cfgA, tokenCache, "id_token", "TOK_SAME", srv.URL, "", time.Hour)
			errCh <- err
		}()

		<-exchangeStarted

		skipTLS := true
		cfgB := &kubeconfig.OidcConfig{ClientID: "cid-new", ClientSecret: "secret", SkipTLSVerify: &skipTLS}
		bindingB := auth.NewRefreshTokenBinding(srv.URL, "", cfgB)
		require.NoError(t, auth.CacheRefreshTokenWithBinding(
			context.Background(), tokenCache, "TOK_SAME", "REFRESH_B", bindingB))
		require.NoError(t, auth.CacheOIDCRefreshOwner(
			context.Background(), tokenCache, "TOK_SAME", cfgB.ClientID, srv.URL))

		close(releaseExchange)

		require.ErrorContains(t, <-errCh, "refresh token state changed during refresh")

		gotToken, getTokErr := tokenCache.Get(context.Background(), "oidc-token-TOK_SAME")
		require.NoError(t, getTokErr)
		assert.Equal(t, "REFRESH_B", gotToken)

		gotBinding, getBindErr := tokenCache.Get(context.Background(), "oidc-token-binding-TOK_SAME")
		require.NoError(t, getBindErr)
		assert.Equal(t, bindingB, gotBinding)

		gotOwner, getOwnerErr := tokenCache.Get(context.Background(), "oidc-token-owner-TOK_SAME")
		require.NoError(t, getOwnerErr)
		assert.Contains(t, gotOwner, "cid-new")
	})

	t.Run("concurrent rebind never pairs binding generation with mismatched refresh token", func(t *testing.T) {
		tokenCache := cache.New[interface{}]()

		t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			require.NoError(t, r.ParseForm())
			assert.Equal(t, "REFRESH_1", r.PostForm.Get("refresh_token"),
				"client cid-1 must never send REFRESH_2")
			w.Header().Set("Content-Type", "application/json")
			require.NoError(t, json.NewEncoder(w).Encode(oauthSuccessBody))
		}))
		defer srv.Close()

		b1 := auth.RefreshTokenBinding{IssuerURL: srv.URL, ClientID: "cid-1"}
		b2 := auth.RefreshTokenBinding{IssuerURL: srv.URL, ClientID: "cid-2"}

		require.NoError(t, auth.CacheRefreshTokenWithBinding(context.Background(), tokenCache, "TOK_RACE", "REFRESH_1", b1))

		stop := make(chan struct{})

		var writerWG sync.WaitGroup

		writerWG.Add(1)

		go func() {
			defer writerWG.Done()

			for i := 0; ; i++ {
				select {
				case <-stop:
					return
				default:
				}

				if i%2 == 0 {
					_ = auth.CacheRefreshTokenWithBinding(context.Background(), tokenCache, "TOK_RACE", "REFRESH_2", b2)
				} else {
					_ = auth.CacheRefreshTokenWithBinding(context.Background(), tokenCache, "TOK_RACE", "REFRESH_1", b1)
				}
			}
		}()

		var readerWG sync.WaitGroup
		for range 4 {
			readerWG.Add(1)

			go func() {
				defer readerWG.Done()

				for range 30 {
					_, _ = auth.GetNewToken(
						"cid-1", "secret", tokenCache, "id_token", "TOK_RACE", srv.URL, context.Background(), time.Hour)
				}
			}()
		}

		readerWG.Wait()
		close(stop)
		writerWG.Wait()
	})
}

//nolint:funlen // Tests concurrent singleflight rejection across multiple mismatched binding attributes.
func TestRefreshAndSetToken_RejectsMismatchedBindingBeforeSingleflight(t *testing.T) {
	const (
		oldToken = "OLD-SF-BINDING" // #nosec G101 -- test fixture token
		cluster  = "sf-binding-cluster"
	)

	tokenCache := cache.New[interface{}]()

	t.Cleanup(func() { require.NoError(t, tokenCache.Close()) })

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

	validCfg := &kubeconfig.OidcConfig{ClientID: "cid-valid", ClientSecret: "secret"}
	validBinding := auth.NewRefreshTokenBinding(srv.URL, "", validCfg)
	require.NoError(t, auth.CacheRefreshTokenWithBinding(
		context.Background(), tokenCache, oldToken, "REFRESH_OLD", validBinding))
	require.NoError(t, auth.CacheOIDCRefreshOwner(
		context.Background(), tokenCache, oldToken, validCfg.ClientID, srv.URL))

	validRec := httptest.NewRecorder()
	validReq := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/"+cluster, nil)

	var validWG sync.WaitGroup
	validWG.Add(1)

	go func() {
		defer validWG.Done()

		auth.RefreshAndSetToken(auth.RefreshAndSetTokenParams{
			Ctx:              context.Background(),
			OIDCAuthConfig:   validCfg,
			Cache:            tokenCache,
			Token:            oldToken,
			Cluster:          cluster,
			Writer:           validRec,
			Request:          validReq,
			TelemetryHandler: &telemetry.RequestHandler{},
			OIDCIdpIssuerURL: srv.URL,
			SessionTTL:       90,
		})
	}()

	<-exchangeStarted

	skipTLS := true
	mismatches := []struct {
		name               string
		cfg                *kubeconfig.OidcConfig
		validatorIssuerURL string
	}{
		{
			name: "mismatched client ID",
			cfg:  &kubeconfig.OidcConfig{ClientID: "cid-other", ClientSecret: "secret"},
		},
		{
			name:               "mismatched validator issuer",
			cfg:                validCfg,
			validatorIssuerURL: "https://other-validator.example",
		},
		{
			name: "mismatched TLS settings",
			cfg:  &kubeconfig.OidcConfig{ClientID: "cid-valid", ClientSecret: "secret", SkipTLSVerify: &skipTLS},
		},
	}

	for _, tc := range mismatches {
		t.Run(tc.name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/"+cluster, nil)

			done := make(chan struct{})

			go func() {
				defer close(done)

				auth.RefreshAndSetToken(auth.RefreshAndSetTokenParams{
					Ctx:                       context.Background(),
					OIDCAuthConfig:            tc.cfg,
					Cache:                     tokenCache,
					Token:                     oldToken,
					Cluster:                   cluster,
					Writer:                    rec,
					Request:                   req,
					TelemetryHandler:          &telemetry.RequestHandler{},
					OIDCIdpIssuerURL:          srv.URL,
					OIDCValidatorIdpIssuerURL: tc.validatorIssuerURL,
					SessionTTL:                90,
				})
			}()

			select {
			case <-done:
			case <-time.After(2 * time.Second):
				t.Fatal("mismatched request blocked on in-flight singleflight refresh")
			}

			assert.Empty(t, req.Header.Get("Authorization"))

			_, hasAuthCookie := findAuthCookie(rec.Result(), cluster)
			assert.False(t, hasAuthCookie)
			assert.Empty(t, rec.Header().Get("X-Headlamp-Auth-Changed"))
		})
	}

	close(releaseExchange)
	validWG.Wait()

	require.EqualValues(t, 1, exchanges.Load())
	assert.Equal(t, "Bearer NEW", validReq.Header.Get("Authorization"))

	_, hasValidCookie := findAuthCookie(validRec.Result(), cluster)
	assert.True(t, hasValidCookie)
}

func generateTestCAPEM(t *testing.T, serial int64) string {
	t.Helper()

	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)

	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(serial),
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		IsCA:         true,
		KeyUsage:     x509.KeyUsageCertSign,
	}

	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	require.NoError(t, err)

	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
}

func assertConfigureTLSContextCAConsistency(
	t *testing.T,
	validPEM, leadingNewlinePEM, leadingSpacesPEM, emptyPEM string,
) {
	t.Helper()

	for _, tc := range []struct {
		name     string
		caCert   *string
		wantPool bool
	}{
		{name: "nil CA", caCert: nil, wantPool: false},
		{name: "empty CA", caCert: &emptyPEM, wantPool: false},
		{name: "valid PEM", caCert: &validPEM, wantPool: true},
		{name: "leading newline PEM", caCert: &leadingNewlinePEM, wantPool: true},
		{name: "leading spaces PEM rejected by AppendCertsFromPEM", caCert: &leadingSpacesPEM, wantPool: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx := auth.ConfigureTLSContext(context.Background(), nil, tc.caCert)

			client, ok := ctx.Value(oauth2.HTTPClient).(*http.Client)
			if !tc.wantPool {
				assert.False(t, ok)
				return
			}

			require.True(t, ok)
			transport, ok := client.Transport.(*http.Transport)
			require.True(t, ok)
			require.NotNil(t, transport.TLSClientConfig)
			assert.NotNil(t, transport.TLSClientConfig.RootCAs)
		})
	}
}

func TestNewRefreshTokenBinding_CACertHashConsistency(t *testing.T) {
	issuerURL := "https://issuer.example.test"
	validPEM := generateTestCAPEM(t, 1)
	otherPEM := generateTestCAPEM(t, 2)
	leadingNewlinePEM := "\n" + validPEM
	leadingSpacesPEM := "  " + validPEM
	emptyPEM := ""

	hashHex := func(raw string) string {
		sum := sha256.Sum256([]byte(raw))
		return hex.EncodeToString(sum[:])
	}

	bindingNil := auth.NewRefreshTokenBinding(issuerURL, "", &kubeconfig.OidcConfig{ClientID: "cid"})
	bindingEmpty := auth.NewRefreshTokenBinding(issuerURL, "", &kubeconfig.OidcConfig{
		ClientID: "cid", CACert: &emptyPEM,
	})
	bindingValid := auth.NewRefreshTokenBinding(issuerURL, "", &kubeconfig.OidcConfig{
		ClientID: "cid", CACert: &validPEM,
	})
	bindingNewline := auth.NewRefreshTokenBinding(issuerURL, "", &kubeconfig.OidcConfig{
		ClientID: "cid", CACert: &leadingNewlinePEM,
	})
	bindingSpaces := auth.NewRefreshTokenBinding(issuerURL, "", &kubeconfig.OidcConfig{
		ClientID: "cid", CACert: &leadingSpacesPEM,
	})
	bindingOther := auth.NewRefreshTokenBinding(issuerURL, "", &kubeconfig.OidcConfig{
		ClientID: "cid", CACert: &otherPEM,
	})

	assert.Empty(t, bindingNil.CACertHash)
	assert.Empty(t, bindingEmpty.CACertHash)
	assert.True(t, bindingNil.Matches(bindingEmpty))

	assert.Equal(t, hashHex(validPEM), bindingValid.CACertHash)
	assert.Equal(t, hashHex(leadingNewlinePEM), bindingNewline.CACertHash)
	assert.Equal(t, hashHex(leadingSpacesPEM), bindingSpaces.CACertHash)
	assert.False(t, bindingValid.Matches(bindingNewline))
	assert.False(t, bindingValid.Matches(bindingSpaces))
	assert.False(t, bindingValid.Matches(bindingOther))

	assertConfigureTLSContextCAConsistency(t, validPEM, leadingNewlinePEM, leadingSpacesPEM, emptyPEM)
}
