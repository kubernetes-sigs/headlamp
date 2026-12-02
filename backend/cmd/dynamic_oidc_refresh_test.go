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

type dynamicOIDCRefreshFixture struct {
	handler         http.Handler
	store           kubeconfig.ContextStore
	refreshCalls    *atomic.Int32
	upstreamAuth    *atomic.Value
	k8sAPIURL       string
	dynKubeconfig   string
	expiringIDToken string
}

func writeDynamicOIDCKubeconfig(t *testing.T, serverURL, idpURL string) string {
	t.Helper()

	raw, err := clientcmd.Write(api.Config{
		Clusters: map[string]*api.Cluster{
			"dyn-cluster": {Server: serverURL, InsecureSkipTLSVerify: true},
		},
		AuthInfos: map[string]*api.AuthInfo{
			"dyn-user": {
				AuthProvider: &api.AuthProviderConfig{
					Name: "oidc",
					Config: map[string]string{
						"idp-issuer-url": idpURL,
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

	return base64.StdEncoding.EncodeToString(raw)
}

func addStaticOIDCContext(t *testing.T, store kubeconfig.ContextStore, serverURL, idpURL string) {
	t.Helper()

	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "static-oidc",
		Cluster: &api.Cluster{Server: serverURL, InsecureSkipTLSVerify: true},
		AuthInfo: &api.AuthInfo{
			AuthProvider: &api.AuthProviderConfig{
				Name: "oidc",
				Config: map[string]string{
					"idp-issuer-url": idpURL,
					"client-id":      "cid",
					"client-secret":  "csecret",
				},
			},
		},
		KubeContext: &api.Context{Cluster: "static-oidc", AuthInfo: "static-oidc"},
		OidcConf: &kubeconfig.OidcConfig{
			ClientID:     "cid",
			ClientSecret: "csecret",
			IdpIssuerURL: idpURL,
		},
	}))
}

func newDynamicOIDCRefreshSessionCache(t *testing.T, idpURL, oldToken string) cache.Cache[interface{}] {
	t.Helper()

	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	require.NoError(t, auth.CacheRefreshTokenWithBinding(
		t.Context(),
		sessions,
		oldToken,
		"refresh-old",
		auth.RefreshTokenBinding{IssuerURL: idpURL, ClientID: "cid"},
	))
	require.NoError(t, auth.CacheOIDCRefreshOwner(
		t.Context(),
		sessions,
		oldToken,
		"cid",
		idpURL,
	))

	return sessions
}

func setupDynamicOIDCRefreshFixture(t *testing.T) dynamicOIDCRefreshFixture {
	t.Helper()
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

	sessions := newDynamicOIDCRefreshSessionCache(t, idp.URL, oldToken)

	store := kubeconfig.NewContextStore()
	addStaticOIDCContext(t, store, k8sAPI.URL, idp.URL)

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

	return dynamicOIDCRefreshFixture{
		handler:         handler,
		store:           store,
		refreshCalls:    refreshCalls,
		upstreamAuth:    &upstreamAuth,
		k8sAPIURL:       k8sAPI.URL,
		dynKubeconfig:   writeDynamicOIDCKubeconfig(t, k8sAPI.URL, idp.URL),
		expiringIDToken: oldToken,
	}
}

func newDynamicOIDCRequest(t *testing.T, cluster, backendToken, userID, kubeconfigB64, token string) *http.Request {
	t.Helper()

	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet,
		"/clusters/"+cluster+"/api/v1/pods", nil)
	if backendToken != "" {
		req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", backendToken)
	}

	if userID != "" {
		req.Header.Set("X-HEADLAMP-USER-ID", userID)
	}

	if kubeconfigB64 != "" {
		req.Header.Set("KUBECONFIG", kubeconfigB64)
	}

	req.Header.Set("Authorization", "Bearer "+token)

	return req
}

func TestDynamicClusterOIDCRefreshSecurity(t *testing.T) {
	fx := setupDynamicOIDCRefreshFixture(t)

	t.Run("rejects unauthenticated desktop request before refresh", func(t *testing.T) {
		req := newDynamicOIDCRequest(t, "dyn-cluster", "", "alice", fx.dynKubeconfig, fx.expiringIDToken)
		res := httptest.NewRecorder()
		fx.handler.ServeHTTP(res, req)
		require.Equal(t, http.StatusForbidden, res.Code)
		assert.Zero(t, fx.refreshCalls.Load())
	})

	t.Run("refreshes expiring OIDC token for user-scoped dynamic cluster", func(t *testing.T) {
		req := newDynamicOIDCRequest(t, "dyn-cluster", "desktop-secret", "alice", fx.dynKubeconfig, fx.expiringIDToken)
		res := httptest.NewRecorder()
		fx.handler.ServeHTTP(res, req)
		require.Equal(t, http.StatusOK, res.Code)
		assert.EqualValues(t, 1, fx.refreshCalls.Load())
		assert.Equal(t, "Bearer refreshed-jwt", fx.upstreamAuth.Load())

		_, storedErr := fx.store.GetContext("dyn-cluster\x00alice")
		require.NoError(t, storedErr, "expected dynamic context to be stored under user-scoped key")
	})

	t.Run("forged X-HEADLAMP-USER-ID without KUBECONFIG cannot select user context", func(t *testing.T) {
		req := newDynamicOIDCRequest(t, "dyn-cluster", "desktop-secret", "alice", "", fx.expiringIDToken)
		res := httptest.NewRecorder()
		fx.handler.ServeHTTP(res, req)
		require.Equal(t, http.StatusNotFound, res.Code)
		assert.EqualValues(t, 1, fx.refreshCalls.Load(), "forged user ID must not trigger refresh on alice's context")
	})

	t.Run("refreshes expiring OIDC token for static cluster", func(t *testing.T) {
		req := newDynamicOIDCRequest(t, "static-oidc", "desktop-secret", "", "", fx.expiringIDToken)
		res := httptest.NewRecorder()
		fx.handler.ServeHTTP(res, req)
		require.Equal(t, http.StatusOK, res.Code)
		assert.EqualValues(t, 2, fx.refreshCalls.Load())
	})

	t.Run("returns 404 for missing cluster without refresh", func(t *testing.T) {
		req := newDynamicOIDCRequest(t, "does-not-exist", "desktop-secret", "", "", fx.expiringIDToken)
		res := httptest.NewRecorder()
		fx.handler.ServeHTTP(res, req)
		require.Equal(t, http.StatusNotFound, res.Code)
		assert.EqualValues(t, 2, fx.refreshCalls.Load())
	})
}

func TestDynamicClusterOIDCBindingSecurity(t *testing.T) {
	fx := setupDynamicOIDCRefreshFixture(t)

	t.Run("rejects dynamic kubeconfig with attacker issuer before outbound request", func(t *testing.T) {
		var attackerCalls atomic.Int32

		attackerIdP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			attackerCalls.Add(1)
			http.Error(w, "attacker contacted", http.StatusTeapot)
		}))
		t.Cleanup(attackerIdP.Close)

		attackerKubeconfig := writeDynamicOIDCKubeconfig(t, fx.k8sAPIURL, attackerIdP.URL)
		req := newDynamicOIDCRequest(t, "dyn-cluster", "desktop-secret", "bob", attackerKubeconfig, fx.expiringIDToken)
		res := httptest.NewRecorder()
		fx.handler.ServeHTTP(res, req)
		require.Zero(t, attackerCalls.Load(), "attacker issuer must not receive discovery or token requests")
		require.Equal(t, http.StatusOK, res.Code)
		assert.Equal(t, "Bearer "+fx.expiringIDToken, fx.upstreamAuth.Load())
	})

	t.Run("rejects legacy unbound refresh token in dynamic cluster flow", func(t *testing.T) {
		unboundToken := makeExpiringJWT(t, time.Now().Add(auth.JWTExpirationTTL/2))
		legacyCache := cache.New[interface{}]()

		t.Cleanup(func() { _ = legacyCache.Close() })
		require.NoError(t, legacyCache.Set(t.Context(), "oidc-token-"+unboundToken, "legacy-refresh"))

		var idpHits atomic.Int32

		idp := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			idpHits.Add(1)
			http.Error(w, "should not contact IdP", http.StatusTeapot)
		}))
		t.Cleanup(idp.Close)

		_, err := auth.RefreshAndCacheNewToken(
			t.Context(),
			&kubeconfig.OidcConfig{ClientID: "cid", ClientSecret: "csecret"},
			legacyCache,
			"id_token",
			unboundToken,
			idp.URL,
			"",
			time.Hour,
		)
		require.Error(t, err)
		assert.Zero(t, idpHits.Load())
	})
}
