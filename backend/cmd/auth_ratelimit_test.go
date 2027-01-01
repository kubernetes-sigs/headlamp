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

package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"
)

func authRateLimitRequest(t *testing.T, h http.Handler, method, path, remote string, hdr map[string]string) int {
	t.Helper()

	req, err := http.NewRequestWithContext(context.Background(), method, path, http.NoBody)
	assert.NoError(t, err)

	req.RemoteAddr = remote
	for k, v := range hdr {
		req.Header.Set(k, v)
	}

	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)

	return rr.Code
}

func TestAuthEndpointsAreRateLimited(t *testing.T) {
	// wantBeforeLimit is the status requests get while the budget lasts; zero
	// means any status other than 429. The set-token endpoints sit behind the
	// desktop backend token check, which rejects these requests with 403.
	paths := []struct {
		method, path    string
		wantBeforeLimit int
	}{
		{http.MethodGet, "/oidc?cluster=missing", 0},
		{http.MethodGet, "/oidc-callback?state=unknown", 0},
		{http.MethodPost, "/auth/set-token", http.StatusForbidden},
		{http.MethodPost, "/clusters/main/set-token", http.StatusForbidden},
	}

	for _, p := range paths {
		t.Run(p.path, func(t *testing.T) {
			t.Setenv("HEADLAMP_BACKEND_TOKEN", "expected-secret")

			c, _ := newOIDCTestConfig(t, newSigningOIDCTestServer(t))
			c.AuthRateLimit = 60
			c.AuthRateLimitBurst = 3
			h := createHeadlampHandler(newTestHandlerCtx(t), c)

			for i := 0; i < 3; i++ {
				code := authRateLimitRequest(t, h, p.method, p.path, "203.0.113.1:1000", nil)
				assert.NotEqual(t, http.StatusTooManyRequests, code, "request %d", i)

				if p.wantBeforeLimit != 0 {
					assert.Equal(t, p.wantBeforeLimit, code, "request %d", i)
				}
			}

			assert.Equal(t, http.StatusTooManyRequests,
				authRateLimitRequest(t, h, p.method, p.path, "203.0.113.1:1001", nil))
			assert.NotEqual(t, http.StatusTooManyRequests,
				authRateLimitRequest(t, h, p.method, p.path, "203.0.113.2:1000", nil),
				"other clients keep their own budget")
		})
	}
}

func TestAuthRateLimitSharedAcrossEndpoints(t *testing.T) {
	c, _ := newOIDCTestConfig(t, newSigningOIDCTestServer(t))
	c.AuthRateLimit = 60
	c.AuthRateLimitBurst = 2
	h := createHeadlampHandler(newTestHandlerCtx(t), c)

	authRateLimitRequest(t, h, http.MethodGet, "/oidc-callback?state=x", "203.0.113.1:1", nil)
	authRateLimitRequest(t, h, http.MethodPost, "/auth/set-token", "203.0.113.1:1", nil)

	assert.Equal(t, http.StatusTooManyRequests,
		authRateLimitRequest(t, h, http.MethodGet, "/oidc?cluster=missing", "203.0.113.1:1", nil))
}

func TestAuthRateLimitDisabledByDefault(t *testing.T) {
	c, _ := newOIDCTestConfig(t, newSigningOIDCTestServer(t))
	h := createHeadlampHandler(newTestHandlerCtx(t), c)

	for i := 0; i < 50; i++ {
		assert.NotEqual(t, http.StatusTooManyRequests,
			authRateLimitRequest(t, h, http.MethodGet, "/oidc-callback?state=x", "203.0.113.1:1", nil))
	}
}

func TestAuthRateLimitTrustedProxy(t *testing.T) {
	newHandler := func(trusted string) http.Handler {
		c, _ := newOIDCTestConfig(t, newSigningOIDCTestServer(t))
		c.AuthRateLimit = 60
		c.AuthRateLimitBurst = 1
		c.TrustedProxyCIDRs = trusted

		return createHeadlampHandler(newTestHandlerCtx(t), c)
	}

	t.Run("forwarded header ignored without a trusted proxy", func(t *testing.T) {
		h := newHandler("")
		authRateLimitRequest(t, h, http.MethodGet, "/oidc-callback?state=x", "10.0.0.5:1",
			map[string]string{"X-Forwarded-For": "198.51.100.1"})

		assert.Equal(t, http.StatusTooManyRequests,
			authRateLimitRequest(t, h, http.MethodGet, "/oidc-callback?state=x", "10.0.0.5:1",
				map[string]string{"X-Forwarded-For": "198.51.100.2"}))
	})

	t.Run("clients behind a trusted proxy are limited separately", func(t *testing.T) {
		h := newHandler("10.0.0.0/8")
		authRateLimitRequest(t, h, http.MethodGet, "/oidc-callback?state=x", "10.0.0.5:1",
			map[string]string{"X-Forwarded-For": "198.51.100.1"})

		assert.NotEqual(t, http.StatusTooManyRequests,
			authRateLimitRequest(t, h, http.MethodGet, "/oidc-callback?state=x", "10.0.0.5:1",
				map[string]string{"X-Forwarded-For": "198.51.100.2"}))
		assert.Equal(t, http.StatusTooManyRequests,
			authRateLimitRequest(t, h, http.MethodGet, "/oidc-callback?state=x", "10.0.0.5:1",
				map[string]string{"X-Forwarded-For": "6.6.6.6, 198.51.100.1"}))
	})
}

func TestAuthRateLimitRunsBeforeOIDCRefresh(t *testing.T) {
	c, _ := newOIDCTestConfig(t, newSigningOIDCTestServer(t))
	c.AuthRateLimit = 60
	c.AuthRateLimitBurst = 2

	h, err := serverHandler(newTestHandlerCtx(t), c)
	assert.NoError(t, err)

	// The refresh middleware only acts on cluster routes, and rejects a
	// supplied but empty Authorization header there.
	hdr := map[string]string{"Authorization": "Bearer "}
	path := "/clusters/main/set-token"

	for i := 0; i < 2; i++ {
		assert.Equal(t, http.StatusUnauthorized,
			authRateLimitRequest(t, h, http.MethodPost, path, "203.0.113.1:1", hdr), "request %d", i)
	}

	assert.Equal(t, http.StatusTooManyRequests,
		authRateLimitRequest(t, h, http.MethodPost, path, "203.0.113.1:1", hdr),
		"rejected requests must spend the client's budget")
	assert.Equal(t, http.StatusUnauthorized,
		authRateLimitRequest(t, h, http.MethodPost, path, "203.0.113.2:1", hdr),
		"other clients keep their own budget")
}

func TestAuthRateLimitChargesOncePerRequest(t *testing.T) {
	c, _ := newOIDCTestConfig(t, newSigningOIDCTestServer(t))
	c.AuthRateLimit = 60
	c.AuthRateLimitBurst = 2

	h, err := serverHandler(newTestHandlerCtx(t), c)
	assert.NoError(t, err)

	for i := 0; i < 2; i++ {
		assert.NotEqual(t, http.StatusTooManyRequests,
			authRateLimitRequest(t, h, http.MethodPost, "/clusters/main/set-token", "203.0.113.1:1", nil), "request %d", i)
	}

	assert.Equal(t, http.StatusTooManyRequests,
		authRateLimitRequest(t, h, http.MethodPost, "/clusters/main/set-token", "203.0.113.1:1", nil))
}

func TestIsLoginRequest(t *testing.T) {
	cases := []struct {
		method, url, base string
		want              bool
	}{
		{http.MethodGet, "/oidc?cluster=a", "", true},
		{http.MethodGet, "/oidc", "", false},
		{http.MethodGet, "/oidc-callback?state=x", "", true},
		{http.MethodPost, "/auth/set-token", "", true},
		{http.MethodGet, "/auth/set-token", "", false},
		{http.MethodPost, "/clusters/main/set-token", "", true},
		{http.MethodPost, "/clusters/main/clear-token", "", false},
		{http.MethodPost, "/clusters//set-token", "", false},
		{http.MethodGet, "/config", "", false},
		{http.MethodGet, "/headlamp/oidc?cluster=a", "/headlamp", true},
		{http.MethodPost, "/headlamp/clusters/main/set-token", "/headlamp", true},
	}

	for _, tc := range cases {
		req, err := http.NewRequestWithContext(context.Background(), tc.method, tc.url, http.NoBody)
		assert.NoError(t, err)
		assert.Equal(t, tc.want, isLoginRequest(tc.base, req), "%s %s", tc.method, tc.url)
	}
}
