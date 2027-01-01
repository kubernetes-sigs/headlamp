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
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/clusterdiscovery"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

func TestReadServiceAccountNamespace(t *testing.T) {
	ns, err := readServiceAccountNamespace()
	if err != nil {
		assert.Empty(t, ns)
		assert.ErrorIs(t, err, os.ErrNotExist)
	} else {
		assert.NotEmpty(t, ns)
	}
}

func TestGetOIDCLogoutProviderInsecureAndCustomIssuer(t *testing.T) {
	const customIssuer = "https://custom-issuer.example.com"

	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/.well-known/openid-configuration" {
			http.NotFound(w, r)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"issuer":                                customIssuer,
			"authorization_endpoint":                customIssuer + "/auth",
			"token_endpoint":                        customIssuer + "/token",
			"jwks_uri":                              customIssuer + "/jwks",
			"end_session_endpoint":                  customIssuer + "/logout",
			"id_token_signing_alg_values_supported": []string{"RS256"},
		})
	}))
	defer srv.Close()

	cfg := newCmdTestConfig(t)
	cfg.Insecure = true
	cfg.OidcValidatorIdpIssuerURL = customIssuer

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/oidc/logout", nil)
	provider, err := getOIDCLogoutProvider(cfg, req, &kubeconfig.OidcConfig{
		IdpIssuerURL: srv.URL,
	})
	require.NoError(t, err)
	require.NotNil(t, provider)

	var claims struct {
		EndSessionEndpoint string `json:"end_session_endpoint"`
	}
	require.NoError(t, provider.Claims(&claims))
	assert.Equal(t, customIssuer+"/logout", claims.EndSessionEndpoint)
}

func TestStartClusterDiscoveryAndDiscoverySources(t *testing.T) {
	cfg := newCmdTestConfig(t)

	// No sources enabled -> no-op.
	require.NoError(t, startClusterDiscovery(context.Background(), cfg))

	sources := clusterdiscovery.BuiltinSources().Sources()
	require.NotEmpty(t, sources)
	sourceID := sources[0].Descriptor().ID

	// In-cluster mode without pod environment returns an error.
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	t.Setenv("KUBERNETES_SERVICE_PORT", "")

	cfg.UseInCluster = true
	cfg.DiscoverySources = map[string]clusterdiscovery.Settings{
		sourceID: {Enabled: true},
	}
	err := startClusterDiscovery(context.Background(), cfg)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "in-cluster discovery config")

	// Out-of-cluster mode starts discovery runners and stops on context cancel.
	cfg.UseInCluster = false
	cfg.OidcClientID = "cid"
	cfg.OidcIdpIssuerURL = "https://idp.example.com"
	cfg.OidcScopes = []string{"openid"}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	require.NoError(t, startClusterDiscovery(ctx, cfg))
	cancel()
}

func TestSetupInClusterContext(t *testing.T) {
	t.Run("missing service account token does not add context", func(t *testing.T) {
		cfg := newCmdTestConfig(t)
		cfg.InClusterContextName = "in-cluster-missing"
		cfg.ServiceAccountTokenPath = filepath.Join(t.TempDir(), "missing-token")
		cfg.UnsafeUseServiceAccountToken = true

		setupInClusterContext(cfg)

		_, err := cfg.KubeConfigStore.GetContext("in-cluster-missing")
		require.Error(t, err)
	})

	t.Run("in-cluster env without pod token file logs error without adding context", func(t *testing.T) {
		t.Setenv("KUBERNETES_SERVICE_HOST", "127.0.0.1")
		t.Setenv("KUBERNETES_SERVICE_PORT", "6443")

		cfg := newCmdTestConfig(t)
		cfg.InClusterContextName = "in-cluster-test"
		cfg.ServiceAccountTokenPath = filepath.Join(t.TempDir(), "token")
		cfg.UnsafeUseServiceAccountToken = true

		setupInClusterContext(cfg)

		_, err := cfg.KubeConfigStore.GetContext("in-cluster-test")
		require.Error(t, err)
	})
}

func TestHandleClearToken(t *testing.T) {
	cfg := newCmdTestConfig(t)
	encoded := base64.RawURLEncoding.EncodeToString([]byte("minikube"))

	t.Run("rejects non-JSON content type", func(t *testing.T) {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/clusters/x/clear-token", nil)
		req = mux.SetURLVars(req, map[string]string{"encodedClusterName": encoded})
		rr := httptest.NewRecorder()

		cfg.handleClearToken(rr, req)
		assert.Equal(t, http.StatusUnsupportedMediaType, rr.Code)
	})

	t.Run("rejects invalid encoded cluster name", func(t *testing.T) {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/clusters/bad/clear-token", nil)
		req.Header.Set("Content-Type", "application/json")
		req = mux.SetURLVars(req, map[string]string{"encodedClusterName": "!!!"})
		rr := httptest.NewRecorder()

		cfg.handleClearToken(rr, req)
		assert.Equal(t, http.StatusBadRequest, rr.Code)
	})

	t.Run("clears cookie on valid request", func(t *testing.T) {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/clusters/x/clear-token", nil)
		req.Header.Set("Content-Type", "application/json")
		req = mux.SetURLVars(req, map[string]string{"encodedClusterName": encoded})
		rr := httptest.NewRecorder()

		cfg.handleClearToken(rr, req)
		assert.Equal(t, http.StatusOK, rr.Code)
		assert.NotEmpty(t, rr.Result().Cookies())
	})
}

func TestHandleMultiplexerAuthBootstrapsPreUpgradeCookie(t *testing.T) {
	const (
		cluster = "minikube"
	)

	token := "header." + base64.RawURLEncoding.EncodeToString(
		[]byte(`{"exp":`+strconv.FormatInt(time.Now().Add(time.Minute).Unix(), 10)+`}`),
	) + ".signature"

	cfg := newCmdTestConfig(t)

	req := httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/clusters/"+cluster+"/multiplexer-auth", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": cluster})
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-" + auth.SanitizeClusterName(cluster) + ".0",
		Value:    token,
		Path:     auth.GetCookiePath(cfg.BaseURL, cluster),
		Secure:   true,
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
	})

	rr := httptest.NewRecorder()

	cfg.handleMultiplexerAuth(rr, req)

	require.Equal(t, http.StatusNoContent, rr.Code)
	require.Equal(t, "cookie", rr.Header().Get("X-Headlamp-Multiplexer-Auth"))

	var multiplexerCookie *http.Cookie

	for _, cookie := range rr.Result().Cookies() {
		require.False(t, strings.HasPrefix(cookie.Name, "headlamp-auth-"))

		if strings.HasPrefix(cookie.Name, "headlamp-multiplexer-auth-") && cookie.Value == token {
			multiplexerCookie = cookie
		}
	}

	require.NotNil(t, multiplexerCookie)
	require.Equal(t, "/wsMultiplexer", multiplexerCookie.Path)
	require.Equal(t, token, multiplexerCookie.Value)

	socketRequest := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/wsMultiplexer", nil)
	socketRequest.AddCookie(multiplexerCookie)
	socketToken, err := auth.GetTokenFromCookie(socketRequest, cluster)
	require.NoError(t, err)
	require.Equal(t, token, socketToken)
}

func TestHandleMultiplexerAuthBootstrapsLargeChunkedCookie(t *testing.T) {
	const cluster = "large-token"

	payload := `{"exp":` + strconv.FormatInt(time.Now().Add(time.Minute).Unix(), 10) +
		`,"padding":"` + strings.Repeat("x", 12*1024) + `"}`
	token := "header." + base64.RawURLEncoding.EncodeToString([]byte(payload)) + ".signature"
	require.Greater(t, len(token), 8*1024)

	cfg := newCmdTestConfig(t)
	loginRequest := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil)
	loginResponse := httptest.NewRecorder()
	require.NoError(t, auth.SetTokenCookie(loginResponse, loginRequest, cluster, token, cfg.BaseURL, 60))

	request := httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/clusters/"+cluster+"/multiplexer-auth", nil,
	)

	request = mux.SetURLVars(request, map[string]string{"clusterName": cluster})

	for _, cookie := range loginResponse.Result().Cookies() {
		request.AddCookie(cookie)
	}

	response := httptest.NewRecorder()

	cfg.handleMultiplexerAuth(response, request)

	require.Equal(t, http.StatusNoContent, response.Code)
	require.Equal(t, "cookie", response.Header().Get("X-Headlamp-Multiplexer-Auth"))
	socketRequest := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/wsMultiplexer", nil)
	chunks := 0

	for _, cookie := range response.Result().Cookies() {
		if strings.HasPrefix(cookie.Name, "headlamp-multiplexer-auth-") && cookie.Value != "" {
			chunks++

			socketRequest.AddCookie(cookie)
		}
	}

	require.Greater(t, chunks, 1)

	socketToken, err := auth.GetTokenFromCookie(socketRequest, cluster)
	require.NoError(t, err)
	require.Equal(t, token, socketToken)
}

func TestMultiplexerAuthRoutePreservesExpiryAfterCookieRemoval(t *testing.T) {
	const (
		cluster = "session-expiry"
		token   = "long-lived-token"
	)

	cfg := newCmdTestConfig(t)
	cfg.SessionTTL = 3600
	require.NoError(t, cfg.KubeConfigStore.AddContext(&kubeconfig.Context{
		Name: cluster,
		AuthInfo: &api.AuthInfo{
			Token: token,
		},
	}))

	loginRequest := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil)
	loginResponse := httptest.NewRecorder()
	require.NoError(t, auth.SetTokenCookie(
		loginResponse, loginRequest, cluster, token, cfg.BaseURL, cfg.SessionTTL,
	))

	request := httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/clusters/"+cluster+"/multiplexer-auth", nil,
	)
	for _, cookie := range loginResponse.Result().Cookies() {
		request.AddCookie(cookie)
	}

	response := httptest.NewRecorder()
	createHeadlampHandler(newTestHandlerCtx(t), cfg).ServeHTTP(response, request)
	require.Equal(t, http.StatusNoContent, response.Code)

	var sourceExpiry, socketExpiry time.Time

	for _, cookie := range loginResponse.Result().Cookies() {
		if strings.HasPrefix(cookie.Name, "headlamp-auth-expiry-") {
			sourceExpiry = cookie.Expires
		}
	}

	for _, cookie := range response.Result().Cookies() {
		if strings.HasPrefix(cookie.Name, "headlamp-multiplexer-auth-") &&
			cookie.Value != "" {
			socketExpiry = cookie.Expires
		}
	}

	require.False(t, sourceExpiry.IsZero())
	require.False(t, socketExpiry.IsZero())
	require.Equal(t, sourceExpiry.Unix(), socketExpiry.Unix())
}

func TestMultiplexerAuthRouteUsesBackendForProxyCredentials(t *testing.T) {
	const (
		cluster = "proxy-auth"
		token   = "proxy-token"
	)

	cfg := newCmdTestConfig(t)
	cfg.SessionTTL = 60
	cfg.ProxyAuthEnabled = true
	cfg.ProxyAuthTokenHeader = "X-Forwarded-Access-Token"
	require.NoError(t, cfg.KubeConfigStore.AddContext(&kubeconfig.Context{
		Name: cluster,
		AuthInfo: &api.AuthInfo{
			ClientCertificate: "client.crt",
		},
	}))
	request := httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/clusters/"+cluster+"/multiplexer-auth", nil,
	)
	request.Header.Set(cfg.ProxyAuthTokenHeader, token)

	response := httptest.NewRecorder()

	createHeadlampHandler(newTestHandlerCtx(t), cfg).ServeHTTP(response, request)

	require.Equal(t, http.StatusNoContent, response.Code)
	require.Equal(t, "backend", response.Header().Get("X-Headlamp-Multiplexer-Auth"))
	require.Nil(t, firstResponseCookie(response, "headlamp-multiplexer-auth-"))
}

func firstResponseCookie(response *httptest.ResponseRecorder, prefix string) *http.Cookie {
	for _, cookie := range response.Result().Cookies() {
		if strings.HasPrefix(cookie.Name, prefix) && cookie.Value != "" {
			return cookie
		}
	}

	return nil
}

func TestHandleMultiplexerAuthAllowsBackendCredentials(t *testing.T) {
	const cluster = "certificate"

	cfg := newCmdTestConfig(t)
	require.NoError(t, cfg.KubeConfigStore.AddContext(&kubeconfig.Context{
		Name: cluster,
		KubeContext: &api.Context{
			Cluster:  cluster,
			AuthInfo: cluster,
		},
		AuthInfo: &api.AuthInfo{ClientCertificate: "client.crt"},
	}))

	req := httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/clusters/"+cluster+"/multiplexer-auth", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": cluster})

	rr := httptest.NewRecorder()

	cfg.handleMultiplexerAuth(rr, req)

	require.Equal(t, http.StatusNoContent, rr.Code)
	require.Equal(t, "backend", rr.Header().Get("X-Headlamp-Multiplexer-Auth"))
	require.Empty(t, rr.Result().Cookies())
}

//nolint:funlen // Table covers every rejected browser bootstrap credential shape.
func TestMultiplexerAuthRejectsUnusableCredentials(t *testing.T) {
	const cluster = "minikube"

	for _, test := range []struct {
		name    string
		request func(*http.Request)
		status  int
	}{
		{
			name: "expired session",
			request: func(r *http.Request) {
				r.AddCookie(&http.Cookie{
					Name:     "headlamp-auth-" + auth.SanitizeClusterName(cluster) + ".0",
					Value:    "authenticated",
					HttpOnly: true,
					Secure:   true,
					SameSite: http.SameSiteStrictMode,
				})
				addRequestAuthExpiryCookie(r, cluster, time.Now().Add(-time.Second))
			},
			status: http.StatusUnauthorized,
		},
		{
			name: "missing authoritative expiry",
			request: func(r *http.Request) {
				r.AddCookie(&http.Cookie{
					Name:     "headlamp-auth-" + auth.SanitizeClusterName(cluster) + ".0",
					Value:    "opaque",
					HttpOnly: true,
					Secure:   true,
					SameSite: http.SameSiteStrictMode,
				})
			},
			status: http.StatusUnauthorized,
		},
		{
			name: "oversized token",
			request: func(r *http.Request) {
				token := strings.Repeat("a", 32*3800+1)
				r.AddCookie(&http.Cookie{
					Name:     "headlamp-auth-" + auth.SanitizeClusterName(cluster) + ".0",
					Value:    token,
					HttpOnly: true,
					Secure:   true,
					SameSite: http.SameSiteStrictMode,
				})
				addRequestAuthExpiryCookie(r, cluster, time.Now().Add(time.Minute))
				r.Header.Set("Authorization", "Bearer "+token)
			},
			status: http.StatusRequestEntityTooLarge,
		},
		{
			name:    "missing authentication",
			request: func(*http.Request) {},
			status:  http.StatusUnauthorized,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			cfg := newCmdTestConfig(t)
			require.NoError(t, cfg.KubeConfigStore.AddContext(&kubeconfig.Context{
				Name: cluster,
				AuthInfo: &api.AuthInfo{
					AuthProvider: &api.AuthProviderConfig{Name: "oidc"},
				},
			}))
			request := httptest.NewRequestWithContext(
				t.Context(), http.MethodPost, "/clusters/"+cluster+"/multiplexer-auth", nil,
			)
			request = mux.SetURLVars(request, map[string]string{"clusterName": cluster})
			test.request(request)

			response := httptest.NewRecorder()

			cfg.handleMultiplexerAuth(response, request)

			require.Equal(t, test.status, response.Code)
			require.Empty(t, response.Header().Get("X-Headlamp-Multiplexer-Auth"))

			for _, cookie := range response.Result().Cookies() {
				require.False(t,
					strings.HasPrefix(cookie.Name, "headlamp-multiplexer-auth-") &&
						cookie.Value != "" && cookie.MaxAge > 0,
				)
			}
		})
	}
}

func TestMultiplexerHandshakeNormalizesTrustedProxyCredential(t *testing.T) {
	const proxyHeader = "X-Forwarded-Id-Token" // #nosec G101 -- header name, not a credential

	cfg := newCmdTestConfig(t)
	cfg.ProxyAuthEnabled = true
	cfg.ProxyAuthTokenHeader = proxyHeader
	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/wsMultiplexer", nil)
	request.Header.Set(proxyHeader, "proxy-token")

	cfg.normalizeMultiplexerHandshakeCredentials(request)

	require.Equal(t, "Bearer proxy-token", request.Header.Get("Authorization"))
	require.Empty(t, request.Header.Get(proxyHeader))
}

func TestResolvedContextCookieRemainsBrowserCredential(t *testing.T) {
	const (
		routeCluster   = "shared"
		contextCluster = "shared-user-context"
	)

	cfg := newCmdTestConfig(t)
	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/"+routeCluster, nil)
	request.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-" + auth.SanitizeClusterName(contextCluster) + ".0",
		Value:    "context-token",
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})
	request.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-expiry-" + auth.SanitizeClusterName(contextCluster),
		Value:    strconv.FormatInt(time.Now().Add(time.Minute).Unix(), 10),
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	cfg.normalizeClusterCredentials(request, routeCluster, &kubeconfig.Context{
		Name:     contextCluster,
		AuthInfo: &api.AuthInfo{AuthProvider: &api.AuthProviderConfig{Name: "oidc"}},
	})

	require.True(t, isBrowserCookieCredential(request))
	require.Equal(t, "Bearer context-token", request.Header.Get("Authorization"))

	response := httptest.NewRecorder()
	require.NoError(t, auth.SetMultiplexerTokenCookie(
		response, request, routeCluster, "context-token", "", 120,
	))
	require.NotEmpty(t, response.Header().Values("Set-Cookie"))
}

func addRequestAuthExpiryCookie(r *http.Request, cluster string, expiry time.Time) {
	r.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-expiry-" + auth.SanitizeClusterName(cluster),
		Value:    strconv.FormatInt(expiry.Unix(), 10),
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})
}

func TestHandleMultiplexerAuthAllowsUserScopedBackendCredentials(t *testing.T) {
	const (
		cluster = "stateless"
		userID  = "user-1"
	)

	cfg := newCmdTestConfig(t)
	cfg.EnableDynamicClusters = true
	cfg.KubeConfigStore = kubeconfig.NewContextStore()
	userKubeconfig := userKubeconfigFor(t, cluster, "https://user-scoped.example")

	req := httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/clusters/"+cluster+"/multiplexer-auth", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": cluster})
	req.Header.Set("KUBECONFIG", base64.StdEncoding.EncodeToString(userKubeconfig))
	req.Header.Set("X-HEADLAMP-USER-ID", userID)

	rr := httptest.NewRecorder()

	cfg.handleMultiplexerAuth(rr, req)

	require.Equal(t, http.StatusNoContent, rr.Code)
	require.Equal(t, "backend", rr.Header().Get("X-Headlamp-Multiplexer-Auth"))
	require.Empty(t, rr.Result().Cookies())

	_, err := cfg.KubeConfigStore.GetContext(statelessContextKey(cluster, userID))
	require.NoError(t, err)
}

//nolint:funlen // Covers stateless bootstrap, trusted transition, cookie jar, and later bootstrap.
func TestHandleMultiplexerAuthRequestsReconnectForStatelessOwnerCookie(t *testing.T) {
	const cluster = "stateless"

	cfg := newCmdTestConfig(t)
	cfg.UseInCluster = true
	cfg.EnableDynamicClusters = true
	cfg.KubeConfigStore = kubeconfig.NewContextStore()
	addTrustedOwnerReviewer(t, cfg.KubeConfigStore)
	userKubeconfig := userKubeconfigFor(t, cluster, "https://user-scoped.example")

	req := httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/clusters/"+cluster+"/multiplexer-auth", nil)
	req.Header.Set("Authorization", "Bearer alice-token")
	req.Header.Set("KUBECONFIG", base64.StdEncoding.EncodeToString(userKubeconfig))
	addOwnerSessionCookie(req, establishOwnerSession(t, cfg, "alice-token"))

	rr := httptest.NewRecorder()
	router := mux.NewRouter()
	router.Handle("/clusters/{clusterName}/multiplexer-auth",
		cfg.authenticatedHandler(http.HandlerFunc(cfg.handleMultiplexerAuth)))
	router.ServeHTTP(rr, req)

	require.Equal(t, http.StatusNoContent, rr.Code)
	require.Equal(t, "cookie", rr.Header().Get("X-Headlamp-Multiplexer-Auth"))
	require.NotEmpty(t, rr.Result().Cookies())

	jar, err := cookiejar.New(nil)
	require.NoError(t, err)
	authURL, err := url.Parse(
		"http://headlamp.local/clusters/" + cluster + "/multiplexer-auth")
	require.NoError(t, err)
	stateURL, err := url.Parse(
		"http://headlamp.local/clusters/" + cluster + "/state")
	require.NoError(t, err)
	jar.SetCookies(authURL, rr.Result().Cookies())

	require.NoError(t, cfg.KubeConfigStore.AddContext(&kubeconfig.Context{
		Name:        cluster,
		Source:      kubeconfig.KubeConfig,
		Cluster:     &api.Cluster{Server: "https://trusted.example"},
		KubeContext: &api.Context{Cluster: cluster},
	}))

	router.Handle("/clusters/{clusterName}/state", cfg.authenticatedHandler(
		http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusNoContent)
		})))

	globalRequest := httptest.NewRequestWithContext(
		t.Context(), http.MethodGet, "/clusters/"+cluster+"/state", nil)
	for _, cookie := range jar.Cookies(stateURL) {
		globalRequest.AddCookie(cookie)
	}

	globalResponse := httptest.NewRecorder()
	router.ServeHTTP(globalResponse, globalRequest)
	require.Equal(t, http.StatusNoContent, globalResponse.Code)
	require.Equal(t, "1", globalResponse.Header().Get("X-Headlamp-Auth-Changed"))
	jar.SetCookies(stateURL, globalResponse.Result().Cookies())

	bootstrapRequest := httptest.NewRequestWithContext(
		t.Context(), http.MethodPost, "/clusters/"+cluster+"/multiplexer-auth", nil)

	for _, cookie := range jar.Cookies(authURL) {
		if strings.HasPrefix(cookie.Name, "headlamp-multiplexer-reconnect-") &&
			cookie.Value == "true" {
			bootstrapRequest.AddCookie(cookie)
		}
	}

	bootstrapResponse := httptest.NewRecorder()
	router.ServeHTTP(bootstrapResponse, bootstrapRequest)
	require.Equal(t, http.StatusNoContent, bootstrapResponse.Code)
	require.Equal(t, "true", bootstrapResponse.Header().Get("X-Headlamp-Multiplexer-Reconnect"))
	require.NotEmpty(t, bootstrapResponse.Header().Values("Set-Cookie"))
}

func TestHandleSetTokenEdgeCases(t *testing.T) {
	cfg := newCmdTestConfig(t)

	t.Run("missing clusterName returns 400", func(t *testing.T) {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/clusters//set-token",
			strings.NewReader(`{"token":"abc"}`))
		rr := httptest.NewRecorder()

		cfg.handleSetToken(rr, req)
		assert.Equal(t, http.StatusBadRequest, rr.Code)
	})

	t.Run("empty token clears cookie and returns 200", func(t *testing.T) {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/clusters/dev/set-token",
			strings.NewReader(`{"token":""}`))
		req = mux.SetURLVars(req, map[string]string{"clusterName": "dev"})
		rr := httptest.NewRecorder()

		cfg.handleSetToken(rr, req)
		assert.Equal(t, http.StatusOK, rr.Code)
		assert.NotEmpty(t, rr.Result().Cookies())
	})

	t.Run("unchanged token avoids invalidating owner identity", func(t *testing.T) {
		const token = "same-token"

		initial := httptest.NewRecorder()
		seed := httptest.NewRequestWithContext(
			t.Context(), http.MethodPost, "/clusters/dev/set-token", nil)
		require.NoError(t, auth.SetTokenCookie(initial, seed, "dev", token, "", 60))

		req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/clusters/dev/set-token",
			strings.NewReader(`{"token":"same-token"}`))

		req = mux.SetURLVars(req, map[string]string{"clusterName": "dev"})

		for _, cookie := range initial.Result().Cookies() {
			req.AddCookie(cookie)
		}

		rr := httptest.NewRecorder()

		cfg.handleSetToken(rr, req)
		assert.Equal(t, http.StatusOK, rr.Code)
		assert.Equal(t, "1", rr.Header().Get("X-Headlamp-Identity-Unchanged"))
		assert.NotEmpty(t, rr.Result().Cookies())
	})

	t.Run("oversized token returns 413", func(t *testing.T) {
		huge := strings.Repeat("a", 130000)
		req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/clusters/dev/set-token",
			strings.NewReader(`{"token":"`+huge+`"}`))
		req = mux.SetURLVars(req, map[string]string{"clusterName": "dev"})
		rr := httptest.NewRecorder()

		cfg.handleSetToken(rr, req)
		assert.Equal(t, http.StatusRequestEntityTooLarge, rr.Code)
	})
}

func TestGetClustersFilteringAndErrors(t *testing.T) {
	cfg := newCmdTestConfig(t)

	require.NoError(t, cfg.KubeConfigStore.AddContext(&kubeconfig.Context{
		Name:  "broken-ctx",
		Error: "bad kubeconfig",
	}))
	require.NoError(t, cfg.KubeConfigStore.AddContext(&kubeconfig.Context{
		Name:     "internal-ctx",
		Internal: true,
		Cluster:  &api.Cluster{Server: "https://internal.example.com"},
		KubeContext: &api.Context{
			Cluster: "internal-ctx",
		},
	}))
	require.NoError(t, cfg.KubeConfigStore.AddContext(&kubeconfig.Context{
		Name:        "nil-kubecontext",
		Cluster:     &api.Cluster{Server: "https://nil.example.com"},
		KubeContext: nil,
	}))
	require.NoError(t, cfg.KubeConfigStore.AddContext(&kubeconfig.Context{
		Name:        "valid-ctx",
		Cluster:     &api.Cluster{Server: "https://valid.example.com"},
		KubeContext: &api.Context{Cluster: "valid-ctx", Namespace: "default"},
	}))

	clusters := cfg.getClusters()
	require.Len(t, clusters, 2)

	byName := map[string]Cluster{}
	for _, cl := range clusters {
		byName[cl.Name] = cl
	}

	assert.Equal(t, "bad kubeconfig", byName["broken-ctx"].Error)
	assert.Equal(t, "https://valid.example.com", byName["valid-ctx"].Server)
	assert.NotContains(t, byName, "internal-ctx")
	assert.NotContains(t, byName, "nil-kubecontext")
}

func TestAddClusterHandlers(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "")

	t.Run("rejects request with invalid backend token", func(t *testing.T) {
		t.Setenv("HEADLAMP_BACKEND_TOKEN", "expected-secret")
		cfg := newCmdTestConfig(t)
		cfg.UseInCluster = false

		req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/cluster",
			strings.NewReader(`{"name":"c1","server":"https://example.com"}`))
		rr := httptest.NewRecorder()

		cfg.addCluster(rr, req)
		assert.Equal(t, http.StatusForbidden, rr.Code)
	})

	t.Run("rejects invalid JSON body", func(t *testing.T) {
		cfg := newCmdTestConfig(t)

		req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/cluster",
			strings.NewReader(`{invalid`))
		rr := httptest.NewRecorder()

		cfg.addCluster(rr, req)
		assert.Equal(t, http.StatusBadRequest, rr.Code)
	})

	t.Run("rejects invalid base64 kubeconfig", func(t *testing.T) {
		cfg := newCmdTestConfig(t)
		body, err := json.Marshal(map[string]string{"kubeconfig": "not-valid-base64!!!"})
		require.NoError(t, err)

		req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/cluster", bytes.NewReader(body))
		rr := httptest.NewRecorder()

		cfg.addCluster(rr, req)
		assert.Equal(t, http.StatusBadRequest, rr.Code)
	})
}

func TestAddClusterHandlerValidKubeconfig(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "")
	cfg := newCmdTestConfig(t)
	cfg.KubeConfigDir = t.TempDir()

	rawKubeconfig := `apiVersion: v1
kind: Config
clusters:
- cluster:
    server: https://cluster.example.com
  name: test-cluster
contexts:
- context:
    cluster: test-cluster
    user: test-user
  name: test-ctx
current-context: test-ctx
users:
- name: test-user
  user:
    token: tok
`
	encoded := base64.StdEncoding.EncodeToString([]byte(rawKubeconfig))
	body, err := json.Marshal(map[string]string{"kubeconfig": encoded})
	require.NoError(t, err)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/cluster", bytes.NewReader(body))
	rr := httptest.NewRecorder()

	cfg.addCluster(rr, req)
	assert.Equal(t, http.StatusCreated, rr.Code)

	got, err := cfg.KubeConfigStore.GetContext("test-ctx")
	require.NoError(t, err)
	assert.Equal(t, "https://cluster.example.com", got.Cluster.Server)
}

func TestHandleClusterRenameErrors(t *testing.T) {
	cfg := newCmdTestConfig(t)
	cfg.AllowKubeconfigChanges = true

	// handleClusterRename rejects non-renamable context.
	require.NoError(t, cfg.KubeConfigStore.AddContext(&kubeconfig.Context{
		Name:        "in-cluster",
		Source:      kubeconfig.InCluster,
		KubeContext: &api.Context{Cluster: "in-cluster"},
	}))

	ctx := context.Background()
	spanReq := httptest.NewRequestWithContext(ctx, http.MethodPut, "/cluster/in-cluster", nil)

	_, span := telemetry.CreateSpan(ctx, spanReq, "test", "rename")
	defer span.End()

	rr := httptest.NewRecorder()
	req := httptest.NewRequestWithContext(ctx, http.MethodPut, "/cluster/in-cluster", nil)
	err := cfg.handleClusterRename(rr, req, "in-cluster", RenameClusterRequest{
		NewClusterName: "renamed",
		Source:         "dynamic_cluster",
	}, ctx, span)
	require.Error(t, err)
	assert.Equal(t, http.StatusBadRequest, rr.Code)

	// handleClusterRename rejects contexts that are not registered.
	rr2 := httptest.NewRecorder()
	err = cfg.handleClusterRename(rr2, req, "missing-ctx",
		RenameClusterRequest{NewClusterName: "renamed", Source: "unknown_source"}, ctx, span)
	require.Error(t, err)
	assert.Equal(t, http.StatusNotFound, rr2.Code)
}

func TestHandleNodeDrainAndStatusValidation(t *testing.T) {
	cfg := newCmdTestConfig(t)

	t.Run("drain rejects non-JSON when clusterName route var is set", func(t *testing.T) {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/clusters/c1/drain-node",
			strings.NewReader(`{}`))
		req = mux.SetURLVars(req, map[string]string{"clusterName": "c1"})
		rr := httptest.NewRecorder()

		cfg.handleNodeDrain(rr, req)
		assert.Equal(t, http.StatusUnsupportedMediaType, rr.Code)
	})

	t.Run("drain rejects missing nodeName and cluster", func(t *testing.T) {
		for _, body := range []string{`{"cluster":"c1"}`, `{"nodeName":"n1"}`} {
			req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/drain-node",
				strings.NewReader(body))
			rr := httptest.NewRecorder()

			cfg.handleNodeDrain(rr, req)
			assert.Equal(t, http.StatusBadRequest, rr.Code)
		}
	})

	t.Run("drain returns 404 for unknown cluster", func(t *testing.T) {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/drain-node",
			strings.NewReader(`{"cluster":"missing","nodeName":"n1"}`))
		rr := httptest.NewRecorder()

		cfg.handleNodeDrain(rr, req)
		assert.Equal(t, http.StatusNotFound, rr.Code)
	})

	t.Run("drain returns 401 when user auth is required without token", func(t *testing.T) {
		require.NoError(t, cfg.KubeConfigStore.AddContext(&kubeconfig.Context{
			Name:        "oidc-ctx",
			Cluster:     &api.Cluster{Server: "https://example.com"},
			KubeContext: &api.Context{Cluster: "oidc-ctx"},
			OidcConf:    &kubeconfig.OidcConfig{ClientID: "cid", IdpIssuerURL: "https://idp.example.com"},
		}))

		req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/drain-node",
			strings.NewReader(`{"cluster":"oidc-ctx","nodeName":"n1"}`))
		rr := httptest.NewRecorder()

		cfg.handleNodeDrain(rr, req)
		assert.Equal(t, http.StatusUnauthorized, rr.Code)
	})
}

func TestHandleNodeDrainStatusValidation(t *testing.T) {
	cfg := newCmdTestConfig(t)
	statusURL := "/drain-node-status?cluster=c1&nodeName=n1"

	// Missing nodeName.
	req1 := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/drain-node-status?cluster=c1", nil)
	rr1 := httptest.NewRecorder()
	cfg.handleNodeDrainStatus(rr1, req1)
	assert.Equal(t, http.StatusBadRequest, rr1.Code)

	// Missing cluster.
	req2 := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/drain-node-status?nodeName=n1", nil)
	rr2 := httptest.NewRecorder()
	cfg.handleNodeDrainStatus(rr2, req2)
	assert.Equal(t, http.StatusBadRequest, rr2.Code)

	// Cache miss -> 404.
	req3 := httptest.NewRequestWithContext(context.Background(), http.MethodGet, statusURL, nil)
	rr3 := httptest.NewRecorder()
	cfg.handleNodeDrainStatus(rr3, req3)
	assert.Equal(t, http.StatusNotFound, rr3.Code)

	// Non-string cache value -> 500.
	badKey := drainCacheKey("n1", "c1")
	require.NoError(t, cfg.Cache.Set(context.Background(), badKey, 12345))
	req4 := httptest.NewRequestWithContext(context.Background(), http.MethodGet, statusURL, nil)
	rr4 := httptest.NewRecorder()
	cfg.handleNodeDrainStatus(rr4, req4)
	assert.Equal(t, http.StatusInternalServerError, rr4.Code)

	// Valid string cache value -> 200.
	cfg.setDrainStatus(context.Background(), badKey, drainStatusInProgress)
	req5 := httptest.NewRequestWithContext(context.Background(), http.MethodGet, statusURL, nil)
	rr5 := httptest.NewRecorder()
	cfg.handleNodeDrainStatus(rr5, req5)
	assert.Equal(t, http.StatusOK, rr5.Code)

	var resp struct {
		ID      string `json:"id"`
		Cluster string `json:"cluster"`
	}
	require.NoError(t, json.Unmarshal(rr5.Body.Bytes(), &resp))
	assert.Equal(t, drainStatusInProgress, resp.ID)
	assert.Equal(t, "c1", resp.Cluster)
}

func TestLoadOidcCACertAndCacheMiddleware(t *testing.T) {
	assert.Empty(t, loadOidcCACert(""))

	certFile := filepath.Join(t.TempDir(), "ca.crt")
	require.NoError(t, os.WriteFile(certFile, []byte("PEM-DATA"), 0o600))
	assert.Equal(t, "PEM-DATA", loadOidcCACert(certFile))

	cfg := newCmdTestConfig(t)
	cfg.CacheEnabled = true
	require.NoError(t, cfg.KubeConfigStore.AddContext(&kubeconfig.Context{
		Name:        "c1",
		Cluster:     &api.Cluster{Server: "https://example.com"},
		KubeContext: &api.Context{Cluster: "c1"},
	}))

	called := false
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		called = true

		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"ok":true}`))
	})

	handler := CacheMiddleWare(cfg)(next)
	req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/clusters/c1/api/v1/pods", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "c1"})
	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)
	assert.True(t, called)
	assert.Equal(t, http.StatusOK, rr.Code)
}

func TestClusterRequestHandlerErrorsAndHelmNilCache(t *testing.T) {
	cfg := newCmdTestConfig(t)
	h := clusterRequestHandler(cfg)

	t.Run("context with error returns 400", func(t *testing.T) {
		require.NoError(t, cfg.KubeConfigStore.AddContext(&kubeconfig.Context{
			Name:  "err-ctx",
			Error: "invalid cert",
		}))

		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/err-ctx/api/v1/pods", nil)
		req = mux.SetURLVars(req, map[string]string{"clusterName": "err-ctx", "api": "api/v1/pods"})
		rr := httptest.NewRecorder()

		h.ServeHTTP(rr, req)
		assert.Equal(t, http.StatusBadRequest, rr.Code)
	})

	t.Run("invalid upstream URL returns 404", func(t *testing.T) {
		require.NoError(t, cfg.KubeConfigStore.AddContext(&kubeconfig.Context{
			Name:        "bad-url-ctx",
			Cluster:     &api.Cluster{Server: "://bad-url"},
			KubeContext: &api.Context{Cluster: "bad-url-ctx"},
		}))

		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/bad-url-ctx/api/v1/pods", nil)
		req = mux.SetURLVars(req, map[string]string{"clusterName": "bad-url-ctx", "api": "api/v1/pods"})
		rr := httptest.NewRecorder()

		h.ServeHTTP(rr, req)
		assert.Equal(t, http.StatusNotFound, rr.Code)
	})

	t.Run("getHelmHandler returns handler", func(t *testing.T) {
		cfgHelm := newCmdTestConfig(t)

		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/c1/helm/releases/list", nil)
		req = mux.SetURLVars(req, map[string]string{"clusterName": "c1"})
		rr := httptest.NewRecorder()

		hh, err := getHelmHandler(cfgHelm, rr, req)
		require.NoError(t, err)
		assert.NotNil(t, hh)
	})
}

func TestAddClusterRollsBackContextsWhenPersistenceConflicts(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "")
	cfg := newCmdTestConfig(t)
	cfg.KubeConfigDir = t.TempDir()

	persisted := `apiVersion: v1
kind: Config
clusters:
- cluster:
    server: https://persisted.example.com
  name: persisted-cluster
contexts:
- context:
    cluster: persisted-cluster
    user: persisted-user
  name: test-ctx
users:
- name: persisted-user
  user:
    token: persisted
`
	configPath := filepath.Join(cfg.KubeConfigDir, "config")
	require.NoError(t, os.WriteFile(configPath, []byte(persisted), 0o600))

	incoming := strings.NewReplacer(
		"persisted.example.com", "incoming.example.com", "token: persisted", "token: incoming",
	).Replace(persisted)
	body, err := json.Marshal(map[string]string{
		"kubeconfig": base64.StdEncoding.EncodeToString([]byte(incoming)),
	})
	require.NoError(t, err)

	rr := httptest.NewRecorder()
	cfg.addCluster(rr, httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/cluster", bytes.NewReader(body)))

	assert.Equal(t, http.StatusConflict, rr.Code)

	_, err = cfg.KubeConfigStore.GetContext("test-ctx")
	require.Error(t, err, "a context whose persistence failed must not stay registered")

	onDisk, err := os.ReadFile(configPath) //nolint:gosec // Test path is controlled by t.TempDir.
	require.NoError(t, err)
	assert.Equal(t, persisted, string(onDisk), "a conflicting import must not overwrite the persisted entry")
}

func TestAddClusterRejectsManagedPersistenceAlias(t *testing.T) {
	c, configPath, _, _ := newClusterDeletionTestConfig(t, "selected", "", true)
	c.KubeConfigDir = filepath.Dir(configPath)
	original := readClusterDeletionConfig(t, configPath)

	imported := api.NewConfig()
	imported.Clusters["cluster"] = &api.Cluster{Server: "https://cluster.example.com"}
	imported.AuthInfos["user"] = &api.AuthInfo{Token: "test-token"}
	imported.Contexts["imported"] = &api.Context{Cluster: "cluster", AuthInfo: "user"}
	data, err := clientcmd.Write(*imported)
	require.NoError(t, err)

	encoded := base64.StdEncoding.EncodeToString(data)
	req, err := makeJSONReq(http.MethodPost, "/cluster", ClusterReq{KubeConfig: &encoded})
	require.NoError(t, err)
	req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "test-backend-token")

	w := httptest.NewRecorder()
	c.addCluster(w, req)
	require.Equal(t, http.StatusInternalServerError, w.Code, w.Body.String())
	require.Contains(t, w.Body.String(), "setting up contexts from kubeconfig")

	_, err = c.KubeConfigStore.GetContext("imported")
	require.Error(t, err)
	require.Equal(t, original, readClusterDeletionConfig(t, configPath))
}

func TestImportedRelativeReferencesKeepWorkingDirectory(t *testing.T) {
	cfg := api.NewConfig()
	cfg.Clusters["cluster"] = &api.Cluster{Server: "https://example.test", CertificateAuthority: "./ca.crt"}
	cfg.AuthInfos["user"] = &api.AuthInfo{ClientCertificate: "./client.crt", ClientKey: "./client.key"}
	require.NoError(t, setImportedReferenceOrigin(cfg))

	cwd, err := os.Getwd()
	require.NoError(t, err)
	require.Equal(t, filepath.Join(cwd, "kubeconfig"), cfg.Clusters["cluster"].LocationOfOrigin)
	require.Equal(t, filepath.Join(cwd, "kubeconfig"), cfg.AuthInfos["user"].LocationOfOrigin)
}

//nolint:funlen // Exercises import, committed identity, and tag persistence end to end.
func TestAddClusterPublishesOnlyCommittedImportedIdentitiesAndSavesTags(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "")
	cfg := newCmdTestConfig(t)
	cfg.KubeConfigDir = t.TempDir()
	path := filepath.Join(cfg.KubeConfigDir, "config")

	prior := api.NewConfig()
	prior.Clusters["shared"] = &api.Cluster{Server: "https://prior.example.com"}
	prior.AuthInfos["shared"] = &api.AuthInfo{Token: "prior-token"}
	prior.Contexts["prior"] = &api.Context{Cluster: "shared", AuthInfo: "shared"}
	prior.Contexts["unregistered"] = &api.Context{Cluster: "shared", AuthInfo: "shared"}
	prior.Contexts["unrelated-broken"] = &api.Context{Cluster: "missing", AuthInfo: "missing"}
	require.NoError(t, clientcmd.WriteToFile(*prior, path))

	priorContext := &kubeconfig.Context{Name: "prior", Source: kubeconfig.KubeConfig}
	require.NoError(t, cfg.KubeConfigStore.AddContext(priorContext))

	incoming := api.NewConfig()
	incoming.Clusters["shared"] = &api.Cluster{Server: "https://incoming.example.com"}
	incoming.AuthInfos["shared"] = &api.AuthInfo{Token: "incoming-token"}
	incoming.Contexts["team/imported + dev"] = &api.Context{Cluster: "shared", AuthInfo: "shared"}
	require.NoError(t, updateHeadlampInfo(incoming.Contexts["team/imported + dev"],
		map[string]interface{}{"customName": "display-name"}))
	data, err := clientcmd.Write(*incoming)
	require.NoError(t, err)

	encoded := base64.StdEncoding.EncodeToString(data)
	request, err := makeJSONReq(http.MethodPost, "/cluster", ClusterReq{KubeConfig: &encoded})
	require.NoError(t, err)

	response := httptest.NewRecorder()
	cfg.addCluster(response, request)
	require.Equal(t, http.StatusCreated, response.Code, response.Body.String())

	stored, err := cfg.KubeConfigStore.GetContext("display-name")
	require.NoError(t, err)
	fresh, loadErrors, err := kubeconfig.LoadContextsFromFile(path, kubeconfig.DynamicCluster)
	require.NoError(t, err)
	require.Len(t, loadErrors, 1)
	require.Equal(t, "unrelated-broken", loadErrors[0].ContextName)

	var fromFile *kubeconfig.Context

	for i := range fresh {
		if fresh[i].KubeConfigContextName == "team/imported + dev" {
			fromFile = &fresh[i]
		}
	}

	require.NotNil(t, fromFile)
	require.Equal(t, path+"+"+kubeconfig.MakeDNSFriendly("team/imported + dev"), stored.ClusterID)
	require.Equal(t, fromFile.ClusterID, stored.ClusterID)
	require.Equal(t, fromFile.KubeContext, stored.KubeContext)
	require.Equal(t, fromFile.Cluster, stored.Cluster)
	require.Equal(t, fromFile.AuthInfo, stored.AuthInfo)
	require.Equal(t, "shared-headlamp-1", stored.KubeContext.Cluster)
	require.Equal(t, "shared-headlamp-1", stored.KubeContext.AuthInfo)
	require.Equal(t, path, stored.KubeConfigPath)
	require.Equal(t, kubeconfig.DynamicCluster, stored.Source)

	unchanged, err := cfg.KubeConfigStore.GetContext("prior")
	require.NoError(t, err)
	require.Same(t, priorContext, unchanged)

	_, err = cfg.KubeConfigStore.GetContext("unregistered")
	require.Error(t, err)
	_, err = cfg.KubeConfigStore.GetContext("unrelated-broken")
	require.Error(t, err)

	body, err := json.Marshal(map[string]interface{}{
		"clusterID": stored.ClusterID, "tags": map[string]string{"env": "prod"},
	})
	require.NoError(t, err)
	tagRequest := httptest.NewRequestWithContext(
		t.Context(), http.MethodPut, "/cluster/display-name/tags", bytes.NewReader(body),
	)
	tagRequest = mux.SetURLVars(tagRequest, map[string]string{"name": "display-name"})
	tagResponse := httptest.NewRecorder()
	cfg.updateClusterTags(tagResponse, tagRequest)
	require.Equal(t, http.StatusOK, tagResponse.Code, tagResponse.Body.String())

	persisted, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	info, err := json.Marshal(persisted.Contexts["team/imported + dev"].Extensions["headlamp_info"])
	require.NoError(t, err)
	require.JSONEq(t, `{"customName":"display-name","tags":{"env":"prod"}}`, string(info))
	require.Equal(t, "https://prior.example.com", persisted.Clusters["shared"].Server)
	require.Equal(t, "prior-token", persisted.AuthInfos["shared"].Token)
}

func TestAddClusterRollsBackPersistenceWhenStoreBatchConflicts(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "")
	cfg := newCmdTestConfig(t)
	cfg.KubeConfigDir = t.TempDir()

	existing := &kubeconfig.Context{
		Name:   "test-ctx",
		Source: kubeconfig.KubeConfig,
		Cluster: &api.Cluster{
			Server: "https://existing.example.com",
		},
	}
	require.NoError(t, cfg.KubeConfigStore.AddContext(existing))

	incoming := `apiVersion: v1
kind: Config
clusters:
- cluster:
    server: https://incoming.example.com
  name: incoming-cluster
contexts:
- context:
    cluster: incoming-cluster
    user: incoming-user
  name: test-ctx
users:
- name: incoming-user
  user:
    token: incoming
`
	body, err := json.Marshal(map[string]string{
		"kubeconfig": base64.StdEncoding.EncodeToString([]byte(incoming)),
	})
	require.NoError(t, err)

	response := httptest.NewRecorder()
	cfg.addCluster(
		response,
		httptest.NewRequestWithContext(
			t.Context(), http.MethodPost, "/cluster", bytes.NewReader(body),
		),
	)
	require.Equal(t, http.StatusConflict, response.Code)

	stored, err := cfg.KubeConfigStore.GetContext("test-ctx")
	require.NoError(t, err)
	require.Same(t, existing, stored)

	_, err = os.Stat(filepath.Join(cfg.KubeConfigDir, "config"))
	require.ErrorIs(t, err, os.ErrNotExist)
}

type raceImportStore struct {
	kubeconfig.ContextStore
	name      string
	collision *kubeconfig.Context
	fired     bool
}

func (s *raceImportStore) GetContext(name string) (*kubeconfig.Context, error) {
	if name == s.name && !s.fired {
		s.fired = true
		if err := s.AddContext(s.collision); err != nil {
			return nil, err
		}

		return s.ContextStore.GetContext("missing")
	}

	return s.ContextStore.GetContext(name)
}

func TestAddClusterRetainsAtomicStoreCheckAfterPreflight(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "")
	cfg := newCmdTestConfig(t)
	cfg.KubeConfigDir = t.TempDir()
	collision := &kubeconfig.Context{Name: "late", Source: kubeconfig.KubeConfig}
	cfg.KubeConfigStore = &raceImportStore{ContextStore: cfg.KubeConfigStore, name: "late", collision: collision}
	encoded := base64.StdEncoding.EncodeToString([]byte(`apiVersion: v1
kind: Config
clusters:
- name: cluster
  cluster:
    server: https://cluster.example.test
contexts:
- name: late
  context:
    cluster: cluster
`))
	request, err := makeJSONReq(http.MethodPost, "/cluster", ClusterReq{KubeConfig: &encoded})
	require.NoError(t, err)

	response := httptest.NewRecorder()
	cfg.addCluster(response, request)
	require.Equal(t, http.StatusConflict, response.Code, response.Body.String())

	stored, err := cfg.KubeConfigStore.GetContext("late")
	require.NoError(t, err)
	require.Same(t, collision, stored)

	_, err = os.Stat(filepath.Join(cfg.KubeConfigDir, "config"))
	require.ErrorIs(t, err, os.ErrNotExist)
}

func importPreflightFixture(scenario string) string {
	config := `apiVersion: v1
kind: Config
clusters:
- name: cluster
  cluster:
    server: https://cluster.example.test
contexts:
- name: first
  context:
    cluster: cluster
`

	switch scenario {
	case "duplicate context":
		config += `- name: first
  context:
    cluster: cluster
`
	case "duplicate custom name":
		config = strings.Replace(config, "    cluster: cluster", `    cluster: cluster
    extensions:
    - name: headlamp_info
      extension:
        customName: same`, 1)
		config += `- name: second
  context:
    cluster: cluster
    extensions:
    - name: headlamp_info
      extension:
        customName: same
`
	case "malformed custom name":
		config += `    extensions:
    - name: headlamp_info
      extension:
        customName: 123
`
	case "null custom name":
		config += `    extensions:
    - name: headlamp_info
      extension:
        customName: null
`
	case "blank custom name":
		config += `    extensions:
    - name: headlamp_info
      extension:
        customName: "  "
`
	case "settings that are not an object":
		config += `    extensions:
    - name: headlamp_info
      extension: text
`
	}

	return config
}

func TestAddClusterPreflightsStoreAndBatchConflictsBeforeInstall(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "")

	for _, tt := range []struct {
		scenario string
		status   int
	}{
		{"store collision", http.StatusConflict},
		{"duplicate context", http.StatusConflict},
		{"duplicate custom name", http.StatusConflict},
		{"malformed custom name", http.StatusBadRequest},
		{"null custom name", http.StatusBadRequest},
		{"blank custom name", http.StatusBadRequest},
		{"settings that are not an object", http.StatusBadRequest},
	} {
		t.Run(tt.scenario, func(t *testing.T) {
			cfg := newCmdTestConfig(t)

			cfg.KubeConfigDir = filepath.Join(t.TempDir(), "missing")
			if tt.scenario == "store collision" {
				require.NoError(t, cfg.KubeConfigStore.AddContext(&kubeconfig.Context{Name: "first"}))
			}

			encoded := base64.StdEncoding.EncodeToString([]byte(importPreflightFixture(tt.scenario)))
			request, err := makeJSONReq(http.MethodPost, "/cluster", ClusterReq{KubeConfig: &encoded})
			require.NoError(t, err)

			response := httptest.NewRecorder()
			cfg.addCluster(response, request)
			require.Equal(t, tt.status, response.Code, response.Body.String())
			require.NoDirExists(t, cfg.KubeConfigDir)
		})
	}
}

// restrictDirectory sets the permissions of a directory until the test ends. It skips the
// test for users that directory permissions do not apply to.
func restrictDirectory(t *testing.T, path string, mode os.FileMode) {
	t.Helper()

	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs a user that directory permissions apply to")
	}

	require.NoError(t, os.Chmod(path, mode))
	t.Cleanup(func() { require.NoError(t, os.Chmod(path, 0o700)) }) //nolint:gosec // Restores the test directory.
}

// TestAddClusterFailuresKeepClusterUnregistered checks that a cluster that cannot be used
// or saved is not added, as it would be broken now or gone after a restart.
func TestAddClusterFailuresKeepClusterUnregistered(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "")

	for _, tt := range []struct {
		name        string
		body        map[string]interface{}
		readOnlyDir bool
		status      int
		want        string
	}{
		{
			name: "certificate authority that is not a certificate",
			body: map[string]interface{}{
				"name": "manual", "server": "https://manual.example.com",
				"certificate-authority-data": []byte("not a certificate"),
			},
			status: http.StatusBadRequest, want: "getting contexts from kubeconfig",
		},
		{
			name: "read-only directory", readOnlyDir: true,
			body: map[string]interface{}{
				"kubeconfig": base64.StdEncoding.EncodeToString([]byte(importPreflightFixture(""))),
			},
			status: http.StatusInternalServerError, want: "setting up contexts from kubeconfig",
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			parent := t.TempDir()

			if tt.readOnlyDir {
				restrictDirectory(t, parent, 0o500)
			}

			cfg := newCmdTestConfig(t)
			cfg.KubeConfigDir = filepath.Join(parent, "kubeconfigs")

			request, err := makeJSONReq(http.MethodPost, "/cluster", tt.body)
			require.NoError(t, err)

			response := httptest.NewRecorder()
			cfg.addCluster(response, request)
			require.Equal(t, tt.status, response.Code, response.Body.String())
			require.Contains(t, response.Body.String(), tt.want)

			keys, err := cfg.KubeConfigStore.GetContextKeys()
			require.NoError(t, err)
			require.Empty(t, keys)
		})
	}
}

// TestAddClusterDoesNotSaveSkippedContexts checks that nothing of a context that the
// administrator chose to skip is written to disk, in particular not its credentials.
func TestAddClusterDoesNotSaveSkippedContexts(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "")
	cfg := newCmdTestConfig(t)
	cfg.KubeConfigDir = t.TempDir()
	cfg.SkippedKubeContexts = "skipped"

	incoming := api.NewConfig()
	for _, name := range []string{"skipped", "accepted"} {
		incoming.Clusters[name] = &api.Cluster{Server: "https://" + name + ".example.com"}
		incoming.AuthInfos[name] = &api.AuthInfo{Token: name + "-token"}
		incoming.Contexts[name] = &api.Context{Cluster: name, AuthInfo: name}
	}

	incoming.CurrentContext = "skipped"
	data, err := clientcmd.Write(*incoming)
	require.NoError(t, err)

	encoded := base64.StdEncoding.EncodeToString(data)
	request, err := makeJSONReq(http.MethodPost, "/cluster", ClusterReq{KubeConfig: &encoded})
	require.NoError(t, err)

	response := httptest.NewRecorder()
	cfg.addCluster(response, request)
	require.Equal(t, http.StatusCreated, response.Code, response.Body.String())

	saved := string(readClusterDeletionConfig(t, filepath.Join(cfg.KubeConfigDir, "config")))
	require.Contains(t, saved, "accepted-token")
	require.NotContains(t, saved, "skipped")
}

func TestHandleKubeconfigPersistenceErrorRejectsCommittedPublicationFailure(t *testing.T) {
	cfg := newCmdTestConfig(t)
	response := httptest.NewRecorder()
	err := errors.Join(
		kubeconfig.ErrKubeconfigCommitted,
		fmt.Errorf("%w: collision", kubeconfig.ErrKubeconfigEntryExists),
		kubeconfig.ErrKubeconfigPublicationFailed,
	)

	require.True(t, cfg.handleKubeconfigPersistenceError(response, err))
	require.Equal(t, http.StatusConflict, response.Code)

	response = httptest.NewRecorder()
	require.True(t, cfg.handleKubeconfigPersistenceError(response,
		errors.Join(err, kubeconfig.ErrKubeconfigRollbackFailed)))
	require.Equal(t, http.StatusInternalServerError, response.Code)
	require.Contains(t, response.Body.String(), "disk state unresolved")
}

func TestCommittedKubeconfigDurabilityErrorIsSuccessful(t *testing.T) {
	durability := errors.Join(
		kubeconfig.ErrKubeconfigCommitted,
		errors.New("directory sync failed"),
	)
	require.True(t, isCommittedKubeconfigDurabilityError(durability))
	require.False(t, isCommittedKubeconfigDurabilityError(errors.Join(
		durability,
		kubeconfig.ErrKubeconfigPublicationFailed,
	)))

	var loggedMessages []string

	var loggedErrors []interface{}

	origLog := logger.SetLogFunc(func(_ uint, _ map[string]string, err interface{}, msg string) {
		loggedMessages = append(loggedMessages, msg)
		loggedErrors = append(loggedErrors, err)
	})

	t.Cleanup(func() { logger.SetLogFunc(origLog) })

	var cfg HeadlampConfig

	require.NoError(t, cfg.suppressCommittedKubeconfigDurabilityError(nil, "demo", "rename", durability))
	require.Equal(t, []string{"kubeconfig rename committed before durability failure"}, loggedMessages)
	require.Len(t, loggedErrors, 1)
	require.ErrorIs(t, loggedErrors[0].(error), kubeconfig.ErrKubeconfigCommitted)
}

// TestKubeconfigChangesSucceedWithoutDirectorySync checks that a change that reached the
// kubeconfig is not reported as failed when only syncing it to disk fails, because the
// client would then repeat it.
func TestKubeconfigChangesSucceedWithoutDirectorySync(t *testing.T) {
	encoded := base64.StdEncoding.EncodeToString([]byte(importPreflightFixture("")))

	for _, tt := range []struct {
		name, method, path, body string
		status                   int
		wantClusters             []string
		wantSaved                string
	}{
		{
			"import", http.MethodPost, "/cluster", `{"kubeconfig":"` + encoded + `"}`,
			http.StatusCreated,
			[]string{"first", "kept", "selected"},
			"https://cluster.example.test",
		},
		{
			"rename", http.MethodPut, "/cluster/selected", `{"newClusterName":"renamed"}`,
			http.StatusCreated,
			[]string{"kept", "renamed"},
			"customName: renamed",
		},
		{
			"tags", http.MethodPut, "/cluster/selected/tags", `{"tags":{"env":"prod"}}`,
			http.StatusOK,
			[]string{"kept", "selected"},
			"env: prod",
		},
		{"delete", http.MethodDelete, "/cluster/selected", "", http.StatusOK, []string{"kept"}, ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			c, path := newManagedDeletionTestConfig(t)
			c.AllowKubeconfigChanges, c.EnableDynamicClusters = true, true
			router := mux.NewRouter()
			c.addClusterSetupRoute(router)

			// Files in the directory can still be replaced, but it cannot be opened to sync it.
			restrictDirectory(t, filepath.Dir(path), 0o300)

			logs := captureLogs(t)
			req := httptest.NewRequestWithContext(t.Context(), tt.method, tt.path, strings.NewReader(tt.body))
			req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "test-backend-token")

			rr := httptest.NewRecorder()
			router.ServeHTTP(rr, req)
			require.Equal(t, tt.status, rr.Code, rr.Body.String())
			assert.Contains(t, fmt.Sprint(logs()), "committed before", "the failed sync must be logged")

			// The server must find the same clusters in the file after a restart.
			restarted := kubeconfig.NewContextStore()
			require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(restarted, path, kubeconfig.DynamicCluster, nil))

			for _, store := range []kubeconfig.ContextStore{c.KubeConfigStore, restarted} {
				clusters, err := store.GetContextKeys()
				require.NoError(t, err)
				assert.Equal(t, tt.wantClusters, clusters)
			}

			assert.Contains(t, string(readClusterDeletionConfig(t, path)), tt.wantSaved)
		})
	}
}

func TestProcessKubeConfigDoesNotCreatePersistenceDirectory(t *testing.T) {
	cfg := newCmdTestConfig(t)
	cfg.KubeConfigDir = filepath.Join(t.TempDir(), "missing")
	encoded := base64.StdEncoding.EncodeToString([]byte(`apiVersion: v1
kind: Config
clusters:
- name: cluster
  cluster:
    server: https://cluster.example.test
users:
- name: user
  user:
    token: token
contexts:
- name: context
  context:
    cluster: cluster
    user: user
current-context: context
`))

	contexts, errs := cfg.processKubeConfig(ClusterReq{KubeConfig: &encoded})
	require.NotEmpty(t, contexts)
	require.Empty(t, errs)
	require.NoDirExists(t, cfg.KubeConfigDir)
}

func TestDefaultKubeConfigPathDoesNotCreatePersistenceDirectory(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "missing")

	path, err := defaultHeadlampKubeConfigFile(dir)
	require.NoError(t, err)
	require.Equal(t, filepath.Join(dir, "config"), path)
	require.NoDirExists(t, dir)
}

func TestClusterRequestHandlerMapsDynamicOwnerFailures(t *testing.T) {
	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)

	serve := func(c *HeadlampConfig, token string) *httptest.ResponseRecorder {
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/shared/version", nil)
		request = mux.SetURLVars(request, map[string]string{"clusterName": "shared", "api": "version"})
		request.Header.Set("KUBECONFIG", dynamicKubeconfig())

		if token != "" {
			request.Header.Set("Authorization", "Bearer "+token)
		}

		rr := httptest.NewRecorder()
		clusterRequestHandler(c).ServeHTTP(rr, request)

		return rr
	}

	c := dynamicOwnerConfig(t, review.URL)

	rr := serve(c, "")
	assert.Equal(t, http.StatusUnauthorized, rr.Code)
	assert.Equal(t, "required", rr.Header().Get(dynamicOwnerSessionHeader))

	rr = serve(c, "invalid-token")
	assert.Equal(t, http.StatusUnauthorized, rr.Code)
	assert.Empty(t, rr.Header().Get(dynamicOwnerSessionHeader), "a rejected login must not prompt for a new session")

	for i := range maxStatelessContexts {
		key := statelessContextKey("filler", "connection-"+strconv.Itoa(i))
		require.NoError(t, c.KubeConfigStore.AddContextWithKeyAndTTL(&kubeconfig.Context{
			Name: key, Source: kubeconfig.DynamicCluster, Internal: true,
			SharedDynamicCluster: true, OwnerID: "auth-filler",
		}, key, time.Minute))
	}

	assert.Equal(t, http.StatusTooManyRequests, serve(c, "alice-token").Code)

	unavailable := httptest.NewServer(http.NotFoundHandler())
	unavailableURL := unavailable.URL
	unavailable.Close()

	assert.Equal(t, http.StatusServiceUnavailable, serve(dynamicOwnerConfig(t, unavailableURL), "alice-token").Code)
}

type capturedCompletionLog struct {
	level  uint
	fields map[string]string
	msg    string
}

func captureCompletionLogs(t *testing.T) func() capturedCompletionLog {
	t.Helper()

	ch := make(chan capturedCompletionLog, 8)
	prevLogFunc := logger.SetLogFunc(func(level uint, str map[string]string, _ interface{}, msg string) {
		if _, ok := str[logFieldDurationMs]; !ok {
			return
		}

		fields := make(map[string]string, len(str))
		for k, v := range str {
			fields[k] = v
		}

		select {
		case ch <- capturedCompletionLog{level: level, fields: fields, msg: msg}:
		default:
		}
	})

	t.Cleanup(func() {
		logger.SetLogFunc(prevLogFunc)
	})

	return func() capturedCompletionLog {
		t.Helper()

		select {
		case got := <-ch:
			return got
		default:
			t.Fatal("expected completion log, got none")
			return capturedCompletionLog{}
		}
	}
}

func TestClusterRequestHandlerMissingContextLogs404(t *testing.T) {
	cfg := newCmdTestConfig(t)
	h := clusterRequestHandler(cfg)
	readLog := captureCompletionLogs(t)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/missing/api/v1/pods", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "missing", "api": "api/v1/pods"})
	rr := httptest.NewRecorder()

	h.ServeHTTP(rr, req)
	assert.Equal(t, http.StatusNotFound, rr.Code)

	got := readLog()
	assert.Equal(t, uint(logger.LevelWarn), got.level)
	assert.Equal(t, "404", got.fields[logFieldStatus])
	assert.Equal(t, "Request completed with client error", got.msg)
}

type completionLogCase struct {
	name          string
	status        int
	writeHeader   bool
	canceled      bool
	proxyCanceled bool
	recovered     any
	wantLevel     uint
	wantStatus    string
	wantMsg       string
}

func TestRecordRequestCompletionLogsByStatus(t *testing.T) {
	cfg := newCmdTestConfig(t)
	cases := []completionLogCase{
		{
			name: "2xx logs info success", status: http.StatusOK, writeHeader: true,
			wantLevel: uint(logger.LevelInfo), wantStatus: "200", wantMsg: "Request completed successfully",
		},
		{
			name: "4xx logs warn client error", status: http.StatusNotFound, writeHeader: true,
			wantLevel: uint(logger.LevelWarn), wantStatus: "404", wantMsg: "Request completed with client error",
		},
		{
			name: "5xx logs error server error", status: http.StatusInternalServerError, writeHeader: true,
			wantLevel: uint(logger.LevelError), wantStatus: "500", wantMsg: "Request completed with server error",
		},
		{
			name: "proxy-canceled 502 logs info", status: http.StatusBadGateway, writeHeader: true,
			proxyCanceled: true, wantLevel: uint(logger.LevelInfo), wantStatus: "502",
			wantMsg: "Request canceled by client",
		},
		{
			name: "upstream 502 with canceled ctx keeps error", status: http.StatusBadGateway, writeHeader: true,
			canceled: true, wantLevel: uint(logger.LevelError), wantStatus: "502",
			wantMsg: "Request completed with server error",
		},
		{
			name: "abort with non-canceled ctx logs error", status: http.StatusOK, writeHeader: true,
			recovered: http.ErrAbortHandler, wantLevel: uint(logger.LevelError), wantStatus: "200",
			wantMsg: "Request aborted before completion",
		},
		{
			name: "abort with canceled ctx logs info", status: http.StatusOK, writeHeader: true,
			canceled: true, recovered: http.ErrAbortHandler, wantLevel: uint(logger.LevelInfo), wantStatus: "200",
			wantMsg: "Request canceled by client",
		},
		{
			name: "abort with canceled ctx after 5xx keeps error", status: http.StatusBadGateway, writeHeader: true,
			canceled: true, recovered: http.ErrAbortHandler, wantLevel: uint(logger.LevelError), wantStatus: "502",
			wantMsg: "Request aborted before completion",
		},
		{
			name: "panic before header omits status", recovered: "boom",
			wantLevel: uint(logger.LevelError), wantMsg: "Request aborted before completion",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			runCompletionLogCase(t, cfg, tc)
		})
	}
}

func runCompletionLogCase(t *testing.T, cfg *HeadlampConfig, tc completionLogCase) {
	t.Helper()

	readLog := captureCompletionLogs(t)
	reqCtx := context.Background()

	if tc.canceled {
		var cancel context.CancelFunc

		reqCtx, cancel = context.WithCancel(reqCtx)
		cancel()
	}

	req := httptest.NewRequestWithContext(reqCtx, http.MethodGet, "/clusters/test/api/v1/pods", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "test"})

	sw := newStatusResponseWriter(httptest.NewRecorder())
	if tc.writeHeader {
		sw.WriteHeader(tc.status)
	}

	if tc.proxyCanceled {
		sw.RecordProxyCanceled()
	}

	recordRequestCompletion(cfg, reqCtx, time.Now(), req, sw, tc.recovered)

	got := readLog()
	assert.Equal(t, tc.wantLevel, got.level)
	assert.NotEmpty(t, got.fields[logFieldDurationMs])
	assert.Equal(t, tc.wantMsg, got.msg)

	if tc.wantStatus == "" {
		assert.NotContains(t, got.fields, logFieldStatus)
		return
	}

	assert.Equal(t, tc.wantStatus, got.fields[logFieldStatus])
}

func TestRecordRequestCompletionHijackedOmitsStatus(t *testing.T) {
	cfg := newCmdTestConfig(t)
	readLog := captureCompletionLogs(t)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/test/api/v1/pods", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "test"})

	sw := newStatusResponseWriter(httptest.NewRecorder())
	sw.hijacked = true
	sw.WriteHeader(http.StatusBadGateway)
	sw.RecordProxyCanceled()

	recordRequestCompletion(cfg, req.Context(), time.Now(), req, sw, nil)

	got := readLog()
	assert.Equal(t, uint(logger.LevelInfo), got.level)
	assert.Equal(t, "Request connection hijacked", got.msg)
	assert.NotContains(t, got.fields, logFieldStatus)
	assert.NotEmpty(t, got.fields[logFieldDurationMs])
}

func TestStatusResponseWriterIgnoresInformationalHeader(t *testing.T) {
	rr := httptest.NewRecorder()
	sw := newStatusResponseWriter(rr)

	sw.WriteHeader(http.StatusContinue)
	sw.WriteHeader(http.StatusBadGateway)
	sw.WriteHeader(http.StatusOK)

	assert.Equal(t, http.StatusBadGateway, sw.status)
	assert.True(t, sw.wroteHeader)
}

type flushTrackingWriter struct {
	*httptest.ResponseRecorder
	flushed bool
}

func (f *flushTrackingWriter) Flush() {
	f.flushed = true
}

func TestStatusResponseWriterFlushesThroughUnwrap(t *testing.T) {
	metrics, err := telemetry.NewMetrics()
	require.NoError(t, err)

	base := &flushTrackingWriter{ResponseRecorder: httptest.NewRecorder()}

	var gotStatus int

	handler := metrics.RequestCounterMiddleware(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		sw := newStatusResponseWriter(w)
		require.NoError(t, http.NewResponseController(sw).Flush())
		sw.WriteHeader(http.StatusBadGateway)
		gotStatus = sw.status
	}))

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/test/api/v1/pods", nil)
	handler.ServeHTTP(base, req)

	assert.True(t, base.flushed)
	assert.Equal(t, http.StatusOK, gotStatus)
}

func TestHandleClusterAPICachedMissingContextLogs404(t *testing.T) {
	cfg := newCmdTestConfig(t)
	cfg.CacheEnabled = true

	router := mux.NewRouter()
	handleClusterAPI(cfg, router)

	readLog := captureCompletionLogs(t)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/missing/api/v1/pods", nil)
	rr := httptest.NewRecorder()

	router.ServeHTTP(rr, req)
	assert.Equal(t, http.StatusNotFound, rr.Code)

	got := readLog()
	assert.Equal(t, uint(logger.LevelWarn), got.level)
	assert.Equal(t, "404", got.fields[logFieldStatus])
	assert.Equal(t, "Request completed with client error", got.msg)
}

type hijackTrackingWriter struct {
	*httptest.ResponseRecorder
	hijacked bool
}

func (h *hijackTrackingWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	h.hijacked = true
	return nil, nil, nil
}

type unwrapOnlyHTTPWriter struct {
	http.ResponseWriter
}

func (u *unwrapOnlyHTTPWriter) Unwrap() http.ResponseWriter {
	return u.ResponseWriter
}

func TestStatusResponseWriterHijacksThroughUnwrap(t *testing.T) {
	base := &hijackTrackingWriter{ResponseRecorder: httptest.NewRecorder()}
	sw := newStatusResponseWriter(&unwrapOnlyHTTPWriter{ResponseWriter: base})

	_, _, err := http.NewResponseController(sw).Hijack()
	require.NoError(t, err)
	assert.True(t, base.hijacked)
	assert.True(t, sw.hijacked)
}
