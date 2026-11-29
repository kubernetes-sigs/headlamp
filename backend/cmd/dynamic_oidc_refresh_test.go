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
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"golang.org/x/oauth2"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

func newDynamicOIDCTestIdP(t *testing.T, refreshedToken string) (*httptest.Server, *atomic.Int32) {
	t.Helper()

	var refreshCalls atomic.Int32

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")

		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"issuer":                 srv.URL,
				"authorization_endpoint": srv.URL + "/auth",
				"token_endpoint":         srv.URL + "/token",
				"jwks_uri":               srv.URL + "/jwks",
			})
		case "/token":
			refreshCalls.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token":  "access-" + refreshedToken,
				"token_type":    "Bearer",
				"refresh_token": "refresh-new",
				"id_token":      refreshedToken,
				"expires_in":    3600,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)

	return srv, &refreshCalls
}

func makeExpiringJWT(t *testing.T, exp time.Time) string {
	t.Helper()

	payload, err := json.Marshal(map[string]int64{"exp": exp.Unix()})
	require.NoError(t, err)

	return "e30." + base64.RawURLEncoding.EncodeToString(payload) + ".sig"
}

func TestDynamicClusterOIDCRefreshSecurity(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "desktop-secret")

	var upstreamAuth atomic.Value

	k8sAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamAuth.Store(r.Header.Get("Authorization"))
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(k8sAPI.Close)

	idp, refreshCalls := newDynamicOIDCTestIdP(t, "refreshed-jwt")
	oldToken := makeExpiringJWT(t, time.Now().Add(auth.JWTExpirationTTL/2))
	require.True(t, auth.IsTokenAboutToExpire(oldToken))

	sessions := cache.New[interface{}]()
	t.Cleanup(func() { _ = sessions.Close() })

	cached := (&oauth2.Token{RefreshToken: "refresh-old"}).WithExtra(map[string]any{"id_token": oldToken})
	require.NoError(t, auth.CacheRefreshedToken(cached, "id_token", oldToken, "refresh-old", sessions))

	store := kubeconfig.NewContextStore()
	// Static cluster still refreshes normally.
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "static-oidc",
		Cluster: &api.Cluster{Server: k8sAPI.URL, InsecureSkipTLSVerify: true},
		AuthInfo: &api.AuthInfo{
			AuthProvider: &api.AuthProviderConfig{
				Name: "oidc",
				Config: map[string]string{
					"idp-issuer-url": idp.URL,
					"client-id":      "cid",
					"client-secret":  "csecret",
				},
			},
		},
		KubeContext: &api.Context{Cluster: "static-oidc", AuthInfo: "static-oidc"},
		OidcConf: &kubeconfig.OidcConfig{
			ClientID:     "cid",
			ClientSecret: "csecret",
			IdpIssuerURL: idp.URL,
		},
	}))

	// Dynamic per-user cluster stored under cluster + "\x00" + userID.
	dynRaw, err := clientcmd.Write(api.Config{
		Clusters: map[string]*api.Cluster{
			"dyn-cluster": {Server: k8sAPI.URL, InsecureSkipTLSVerify: true},
		},
		AuthInfos: map[string]*api.AuthInfo{
			"dyn-user": {
				AuthProvider: &api.AuthProviderConfig{
					Name: "oidc",
					Config: map[string]string{
						"idp-issuer-url": idp.URL,
						"client-id":      "cid",
						"client-secret":  "csecret",
					},
				},
			},
		},
		Contexts: map[string]*api.Context{
			"dyn-cluster": {Cluster: "dyn-cluster", AuthInfo: "dyn-user"},
		},
		CurrentContext: "dyn-cluster",
	})
	require.NoError(t, err)
	dynKubeconfigB64 := base64.StdEncoding.EncodeToString(dynRaw)

	cfg := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{
			UseInCluster:          false,
			EnableDynamicClusters: true,
			KubeConfigStore:       store,
			KubeConfigDir:         t.TempDir(),
			SessionTTL:            3600,
			KubeConfigPath:        filepath.Join(t.TempDir(), "missing"),
		},
		Cache:            sessions,
		TelemetryHandler: &telemetry.RequestHandler{},
	}}

	handler, err := serverHandler(t.Context(), cfg)
	require.NoError(t, err)

	// 1. Unauthenticated desktop request (missing X-HEADLAMP_BACKEND-TOKEN) must be rejected
	// before stateless context resolution or OIDC refresh.
	unauthReq := httptest.NewRequestWithContext(t.Context(), http.MethodGet,
		"/clusters/dyn-cluster/api/v1/pods", nil)
	unauthReq.Header.Set("KUBECONFIG", dynKubeconfigB64)
	unauthReq.Header.Set("X-HEADLAMP-USER-ID", "alice")
	unauthReq.Header.Set("Authorization", "Bearer "+oldToken)
	unauthRes := httptest.NewRecorder()
	handler.ServeHTTP(unauthRes, unauthReq)
	require.Equal(t, http.StatusForbidden, unauthRes.Code)
	assert.Zero(t, refreshCalls.Load())

	// 2. Dynamic cluster under dyn-cluster + "\x00" + alice refreshes its expiring OIDC token.
	dynReq := httptest.NewRequestWithContext(t.Context(), http.MethodGet,
		"/clusters/dyn-cluster/api/v1/pods", nil)
	dynReq.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "desktop-secret")
	dynReq.Header.Set("KUBECONFIG", dynKubeconfigB64)
	dynReq.Header.Set("X-HEADLAMP-USER-ID", "alice")
	dynReq.Header.Set("Authorization", "Bearer "+oldToken)
	dynRes := httptest.NewRecorder()
	handler.ServeHTTP(dynRes, dynReq)
	require.Equal(t, http.StatusOK, dynRes.Code)
	assert.EqualValues(t, 1, refreshCalls.Load())
	assert.Equal(t, "Bearer refreshed-jwt", upstreamAuth.Load())

	_, storedErr := store.GetContext("dyn-cluster\x00alice")
	require.NoError(t, storedErr, "expected dynamic context to be stored under user-scoped key")

	// 3. Forged X-HEADLAMP-USER-ID without KUBECONFIG must NOT select alice's context.
	forgedReq := httptest.NewRequestWithContext(t.Context(), http.MethodGet,
		"/clusters/dyn-cluster/api/v1/pods", nil)
	forgedReq.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "desktop-secret")
	forgedReq.Header.Set("X-HEADLAMP-USER-ID", "alice")
	forgedReq.Header.Set("Authorization", "Bearer "+oldToken)
	forgedRes := httptest.NewRecorder()
	handler.ServeHTTP(forgedRes, forgedReq)
	require.Equal(t, http.StatusNotFound, forgedRes.Code)
	assert.EqualValues(t, 1, refreshCalls.Load(), "forged user ID must not trigger refresh on alice's context")

	// 4. Static cluster refresh continues to work.
	staticReq := httptest.NewRequestWithContext(t.Context(), http.MethodGet,
		"/clusters/static-oidc/api/v1/pods", nil)
	staticReq.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "desktop-secret")
	staticReq.Header.Set("Authorization", "Bearer "+oldToken)
	staticRes := httptest.NewRecorder()
	handler.ServeHTTP(staticRes, staticReq)
	require.Equal(t, http.StatusOK, staticRes.Code)
	assert.EqualValues(t, 2, refreshCalls.Load())

	// 5. Missing context returns 404 without refreshing.
	missingReq := httptest.NewRequestWithContext(t.Context(), http.MethodGet,
		"/clusters/does-not-exist/api/v1/pods", nil)
	missingReq.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "desktop-secret")
	missingReq.Header.Set("Authorization", "Bearer "+oldToken)
	missingRes := httptest.NewRecorder()
	handler.ServeHTTP(missingRes, missingReq)
	require.Equal(t, http.StatusNotFound, missingRes.Code)
	assert.EqualValues(t, 2, refreshCalls.Load())
}
