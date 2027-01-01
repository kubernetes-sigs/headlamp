// Copyright 2026 The Kubernetes Authors.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//	http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

package main

import (
	"crypto/tls"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

const (
	kubeconfigDownloadIssuer = "https://idp.example.com"
	kubeconfigDownloadSecret = "headlamp-server-secret"
	kubeconfigDownloadCACert = "-----BEGIN CERTIFICATE-----\ntest\n-----END CERTIFICATE-----\n"
)

// oidcDownloadContext returns an in-cluster context whose users sign in with OIDC.
func oidcDownloadContext(server string) *kubeconfig.Context {
	caCert := kubeconfigDownloadCACert

	return &kubeconfig.Context{
		Name:        "main",
		Source:      kubeconfig.InCluster,
		KubeContext: &api.Context{Cluster: "main", AuthInfo: "main"},
		Cluster:     &api.Cluster{Server: server, InsecureSkipTLSVerify: true},
		AuthInfo:    &api.AuthInfo{},
		OidcConf: &kubeconfig.OidcConfig{
			IdpIssuerURL: kubeconfigDownloadIssuer,
			ClientID:     "headlamp",
			ClientSecret: kubeconfigDownloadSecret,
			Scopes:       []string{"openid", " profile", "", "email"},
			CACert:       &caCert,
		},
	}
}

func newKubeconfigDownloadRouter(t *testing.T, kContext *kubeconfig.Context, configure func(*HeadlampConfig)) (
	*HeadlampConfig, *mux.Router,
) {
	t.Helper()

	cfg := newDrainAuthConfig(t, kContext)
	cfg.EnableKubeconfigDownload = true

	if configure != nil {
		configure(cfg)
	}

	router := mux.NewRouter()
	handleClusterAPI(cfg, router)

	return cfg, router
}

// newKubeconfigDownloadRequest returns a request that reached Headlamp over TLS.
func newKubeconfigDownloadRequest(t *testing.T, path, token string) *http.Request {
	t.Helper()

	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, path, nil)
	req.Host = "headlamp.example.com"
	req.TLS = &tls.ConnectionState{}

	if token != "" {
		req.AddCookie(&http.Cookie{
			Name: "headlamp-auth-main.0", Value: token,
			HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
		})
	}

	return req
}

func getKubeconfigDownload(t *testing.T, router http.Handler, path, token string) *httptest.ResponseRecorder {
	t.Helper()

	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, newKubeconfigDownloadRequest(t, path, token))

	return rr
}

func TestKubeconfigDownloadStatus(t *testing.T) {
	tokenContext := oidcDownloadContext("https://unused.invalid")
	tokenContext.OidcConf = nil
	tokenContext.AuthInfo = &api.AuthInfo{Token: "stored-token"}

	noIssuerContext := oidcDownloadContext("https://unused.invalid")
	noIssuerContext.OidcConf.IdpIssuerURL = ""

	dynamicContext := oidcDownloadContext("https://unused.invalid")
	dynamicContext.Source = kubeconfig.DynamicCluster

	for _, tc := range []struct {
		name     string
		kContext *kubeconfig.Context
		disabled bool
		path     string
		token    string
		status   int
	}{
		{name: "anonymous", token: "", status: http.StatusUnauthorized},
		{name: "anonymous while disabled", disabled: true, status: http.StatusUnauthorized},
		{name: "disabled", disabled: true, token: "user-token", status: http.StatusNotFound},
		{name: "unknown cluster", path: "/clusters/other/kubeconfig", token: "user-token", status: http.StatusNotFound},
		{name: "stored credentials", kContext: tokenContext, token: "user-token", status: http.StatusNotFound},
		{name: "missing issuer", kContext: noIssuerContext, token: "user-token", status: http.StatusNotFound},
		{name: "dynamic cluster", kContext: dynamicContext, token: "user-token", status: http.StatusNotFound},
		{name: "signed in", token: "user-token", status: http.StatusOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			kContext := tc.kContext
			if kContext == nil {
				kContext = oidcDownloadContext("https://unused.invalid")
			}

			_, router := newKubeconfigDownloadRouter(t, kContext, func(cfg *HeadlampConfig) {
				cfg.EnableKubeconfigDownload = !tc.disabled
			})

			path := tc.path
			if path == "" {
				path = "/clusters/main/kubeconfig"
			}

			rr := getKubeconfigDownload(t, router, path, tc.token)
			assert.Equal(t, tc.status, rr.Code, rr.Body.String())
		})
	}
}

func TestKubeconfigDownloadContent(t *testing.T) {
	for _, tc := range []struct {
		name           string
		cliClientID    string
		useAccessToken bool
		usePKCE        bool
		clientID       string
	}{
		{name: "Headlamp client and ID tokens", clientID: "headlamp"},
		{name: "CLI client and access tokens", cliClientID: "headlamp-cli", useAccessToken: true, clientID: "headlamp-cli"},
		{name: "forced PKCE", usePKCE: true, clientID: "headlamp"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, router := newKubeconfigDownloadRouter(t, oidcDownloadContext("https://unused.invalid"),
				func(cfg *HeadlampConfig) {
					cfg.BaseURL = "/headlamp"
					cfg.OidcCLIClientID = tc.cliClientID
					cfg.OidcUseAccessToken = tc.useAccessToken
					cfg.OidcUsePKCE = tc.usePKCE
				})

			rr := getKubeconfigDownload(t, router, "/clusters/main/kubeconfig", "user-token")
			require.Equal(t, http.StatusOK, rr.Code, rr.Body.String())
			assert.Equal(t, "application/yaml", rr.Header().Get("Content-Type"))
			assert.Equal(t, "no-store", rr.Header().Get("Cache-Control"))
			assert.Equal(t, "attachment; filename=main-kubeconfig.yaml", rr.Header().Get("Content-Disposition"))
			assert.NotContains(t, rr.Body.String(), kubeconfigDownloadSecret)

			downloaded, err := clientcmd.Load(rr.Body.Bytes())
			require.NoError(t, err)
			require.NoError(t, clientcmd.Validate(*downloaded))
			assert.Equal(t, "main", downloaded.CurrentContext)
			assert.Equal(t, "https://headlamp.example.com/headlamp/clusters/main", downloaded.Clusters["main"].Server)

			exec := downloaded.AuthInfos["main"].Exec
			require.NotNil(t, exec)
			assert.Equal(t, "kubectl", exec.Command)
			assert.Equal(t, api.IfAvailableExecInteractiveMode, exec.InteractiveMode)
			assert.Contains(t, exec.InstallHint, "https://github.com/int128/kubelogin")

			expected := []string{
				"oidc-login", "get-token",
				"--oidc-issuer-url=" + kubeconfigDownloadIssuer,
				"--oidc-client-id=" + tc.clientID,
				"--oidc-extra-scope=profile",
				"--oidc-extra-scope=email",
			}
			if tc.useAccessToken {
				expected = append(expected, "--oidc-use-access-token")
			}

			if tc.usePKCE {
				expected = append(expected, "--oidc-pkce-method=S256")
			}

			expected = append(expected,
				"--certificate-authority-data="+base64.StdEncoding.EncodeToString([]byte(kubeconfigDownloadCACert)))
			assert.Equal(t, expected, exec.Args)
		})
	}
}

func TestKubeconfigDownloadServerURL(t *testing.T) {
	for _, tc := range []struct {
		name, callbackURL, baseURL, forwardedProto, expected string
	}{
		{
			name:     "request host",
			expected: "http://headlamp.example.com/clusters/my%20cluster",
		},
		{
			name:           "forwarded scheme and base URL",
			baseURL:        "/headlamp/",
			forwardedProto: "https",
			expected:       "https://headlamp.example.com/headlamp/clusters/my%20cluster",
		},
		{
			name:        "callback origin wins over the request host",
			callbackURL: "https://public.example.com:8443/oidc-callback?x=1",
			expected:    "https://public.example.com:8443/clusters/my%20cluster",
		},
		{
			name:        "callback with userinfo is not trusted",
			callbackURL: "https://user@public.example.com/oidc-callback",
			expected:    "http://headlamp.example.com/clusters/my%20cluster",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := newDrainAuthConfig(t, oidcDownloadContext("https://unused.invalid"))
			cfg.OidcCallbackURL = tc.callbackURL
			cfg.BaseURL = tc.baseURL

			req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/", nil)
			req.Host = "headlamp.example.com"

			if tc.forwardedProto != "" {
				req.Header.Set("X-Forwarded-Proto", tc.forwardedProto)
			}

			assert.Equal(t, tc.expected, cfg.kubeconfigDownloadServerURL(req, "my cluster").String())
		})
	}
}

func TestKubeconfigDownloadRequiresHTTPS(t *testing.T) {
	for _, tc := range []struct {
		name, host, callbackURL, forwardedProto string
		plainHTTP                               bool
		status                                  int
	}{
		{name: "plain HTTP request", plainHTTP: true, status: http.StatusConflict},
		{name: "plain HTTP localhost", host: "localhost:4466", plainHTTP: true, status: http.StatusConflict},
		{name: "localhost over TLS", host: "localhost:4466", status: http.StatusOK},
		{name: "HTTP client behind a TLS proxy", forwardedProto: "http", status: http.StatusConflict},
		{name: "HTTP callback URL", callbackURL: "http://headlamp.example.com/oidc-callback", status: http.StatusConflict},
		{
			name: "HTTPS callback URL", plainHTTP: true,
			callbackURL: "https://headlamp.example.com/oidc-callback", status: http.StatusOK,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, router := newKubeconfigDownloadRouter(t, oidcDownloadContext("https://unused.invalid"),
				func(cfg *HeadlampConfig) {
					cfg.OidcCallbackURL = tc.callbackURL
				})

			req := newKubeconfigDownloadRequest(t, "/clusters/main/kubeconfig", "user-token")
			if tc.plainHTTP {
				req.TLS = nil
			}

			if tc.host != "" {
				req.Host = tc.host
			}

			if tc.forwardedProto != "" {
				req.Header.Set("X-Forwarded-Proto", tc.forwardedProto)
			}

			rr := httptest.NewRecorder()
			router.ServeHTTP(rr, req)
			assert.Equal(t, tc.status, rr.Code, rr.Body.String())

			if tc.status == http.StatusConflict {
				assert.Equal(t, kubeconfigDownloadHTTPSError+"\n", rr.Body.String())
			}
		})
	}
}

// authProviderDownloadContext returns a kubeconfig context that signs in with an auth provider.
func authProviderDownloadContext(config map[string]string, name string) *kubeconfig.Context {
	kContext := oidcDownloadContext("https://unused.invalid")
	kContext.Source = kubeconfig.KubeConfig
	kContext.OidcConf = nil
	kContext.AuthInfo = &api.AuthInfo{AuthProvider: &api.AuthProviderConfig{Name: name, Config: config}}

	return kContext
}

// withDownloadContext returns an in-cluster OIDC context changed by change.
func withDownloadContext(change func(*kubeconfig.Context)) *kubeconfig.Context {
	kContext := oidcDownloadContext("https://unused.invalid")
	change(kContext)

	return kContext
}

func TestKubeconfigDownloadAvailable(t *testing.T) {
	providerConfig := map[string]string{"idp-issuer-url": kubeconfigDownloadIssuer, "client-id": "headlamp"}

	for _, tc := range []struct {
		name         string
		kContext     *kubeconfig.Context
		cliClientID  string
		backendToken string
		desktop      bool
		expected     bool
	}{
		{name: "in-cluster OIDC", kContext: oidcDownloadContext(""), expected: true},
		{name: "nil context", expected: false},
		{name: "context error", kContext: withDownloadContext(func(c *kubeconfig.Context) { c.Error = "broken" })},
		{name: "internal", kContext: withDownloadContext(func(c *kubeconfig.Context) { c.Internal = true })},
		{
			name:     "missing client ID",
			kContext: withDownloadContext(func(c *kubeconfig.Context) { c.OidcConf.ClientID = "" }),
		},
		{
			name:        "missing client ID with a CLI client",
			kContext:    withDownloadContext(func(c *kubeconfig.Context) { c.OidcConf.ClientID = "" }),
			cliClientID: "headlamp-cli",
			expected:    true,
		},
		{
			name:     "kubeconfig OIDC auth provider",
			kContext: authProviderDownloadContext(providerConfig, "oidc"),
			expected: true,
		},
		{name: "other auth provider", kContext: authProviderDownloadContext(providerConfig, "gcp")},
		{
			name: "stored OIDC token",
			kContext: authProviderDownloadContext(map[string]string{
				"idp-issuer-url": kubeconfigDownloadIssuer, "client-id": "headlamp", "id-token": "stored",
			}, "oidc"),
		},
		{
			name:     "service account token",
			kContext: withDownloadContext(func(c *kubeconfig.Context) { c.AuthInfo = &api.AuthInfo{TokenFile: "/token"} }),
		},
		{name: "desktop backend token", kContext: oidcDownloadContext(""), desktop: true, backendToken: "secret"},
		{name: "desktop without backend token", kContext: oidcDownloadContext(""), desktop: true, expected: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("HEADLAMP_BACKEND_TOKEN", tc.backendToken)

			cfg := newDrainAuthConfig(t, oidcDownloadContext(""))
			cfg.EnableKubeconfigDownload = true
			cfg.OidcCLIClientID = tc.cliClientID
			cfg.UseInCluster = !tc.desktop

			assert.Equal(t, tc.expected, cfg.kubeconfigDownloadAvailable(tc.kContext))
		})
	}
}

func TestKubeconfigDownloadAvailableNeedsTheFlag(t *testing.T) {
	cfg := newDrainAuthConfig(t, oidcDownloadContext(""))

	assert.False(t, cfg.kubeconfigDownloadAvailable(oidcDownloadContext("")))
}

// TestKubeconfigDownloadProxyForwardsCLIClientTokens checks that a token kubelogin
// gets for another client reaches the cluster unchanged, since only the OIDC
// callback checks the audience.
func TestKubeconfigDownloadProxyForwardsCLIClientTokens(t *testing.T) {
	payload := fmt.Sprintf(`{"aud":"headlamp-cli","exp":%d}`, time.Now().Add(time.Hour).Unix())
	cliToken := "header." + base64.RawURLEncoding.EncodeToString([]byte(payload)) + ".signature"

	var received string

	kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		received = r.Header.Get("Authorization")

		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(kubeAPI.Close)

	cfg, router := newKubeconfigDownloadRouter(t, oidcDownloadContext(kubeAPI.URL), nil)

	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/main/api/v1/namespaces", nil)
	req.Header.Set("Authorization", "Bearer "+cliToken)

	rr := httptest.NewRecorder()
	cfg.OIDCTokenRefreshMiddleware(router).ServeHTTP(rr, req)

	require.Equal(t, http.StatusOK, rr.Code, rr.Body.String())
	assert.Equal(t, "Bearer "+cliToken, received)
}

func TestGetClustersReportsKubeconfigDownload(t *testing.T) {
	for _, enabled := range []bool{true, false} {
		t.Run(fmt.Sprintf("enabled=%t", enabled), func(t *testing.T) {
			cfg := newDrainAuthConfig(t, oidcDownloadContext("https://kubernetes.default.svc"))
			cfg.EnableKubeconfigDownload = enabled

			clusters := cfg.getClusters()
			require.Len(t, clusters, 1)
			assert.Equal(t, enabled, clusters[0].KubeconfigDownload)
		})
	}
}
