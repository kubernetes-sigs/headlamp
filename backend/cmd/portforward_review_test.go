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
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/require"
	authenticationv1 "k8s.io/api/authentication/v1"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

func TestPortForwardExecCredentialHelper(t *testing.T) {
	if os.Getenv("HEADLAMP_TEST_PORTFORWARD_EXEC") != "1" {
		t.Skip("exec credential subprocess")
	}
	//nolint:gosec // The parent test supplies this marker inside its private temporary directory.
	if err := os.WriteFile(os.Getenv("HEADLAMP_TEST_PORTFORWARD_MARKER"), []byte("called"), 0o600); err != nil {
		t.Fatal(err)
	}

	_, err := fmt.Fprintln(os.Stdout,
		`{"apiVersion":"client.authentication.k8s.io/v1","kind":"ExecCredential","status":{"token":"alice"}}`)
	if err != nil {
		t.Fatal(err)
	}

	os.Exit(0)
}

//nolint:funlen // Covers upload, persistence reload, and credential isolation through the production routes.
func TestPortForwardStoredUploadsRespectCredentialProvenance(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "desktop-token")
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("APPDATA", t.TempDir())
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	t.Setenv("KUBERNETES_SERVICE_PORT", "")

	for _, test := range []struct {
		name       string
		inCluster  bool
		caFile     bool
		embedded   bool
		wantStatus int
	}{
		{name: "in-cluster-token-file", inCluster: true, wantStatus: http.StatusUnauthorized},
		{name: "in-cluster-ca-file", inCluster: true, caFile: true, wantStatus: http.StatusBadRequest},
		{name: "in-cluster-embedded-credentials", inCluster: true, embedded: true, wantStatus: http.StatusUnauthorized},
		{name: "desktop-token-file", wantStatus: http.StatusOK},
		{name: "desktop-ca-file", caFile: true, wantStatus: http.StatusOK},
	} {
		t.Run(test.name, func(t *testing.T) {
			upstream, seen := portForwardReviewIdentityAPI(t)
			tokenFile := filepath.Join(t.TempDir(), "backend-local-token")
			require.NoError(t, os.WriteFile(tokenFile, []byte("alice"), 0o600))
			caFile := filepath.Join(t.TempDir(), "backend-local-ca.pem")
			require.NoError(t, os.WriteFile(caFile,
				pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: upstream.Certificate().Raw}), 0o600))
			cluster := &api.Cluster{Server: upstream.URL, InsecureSkipTLSVerify: !test.caFile}
			info := &api.AuthInfo{TokenFile: tokenFile}
			token := ""
			want := "Bearer alice"

			if test.embedded {
				info = &api.AuthInfo{Token: "alice"}
			}

			if test.caFile {
				cluster.CertificateAuthority = caFile
				info = &api.AuthInfo{Token: "alice"}
				token = "bob"
				want = "Bearer bob"
			}

			sessions := cache.New[interface{}]()

			t.Cleanup(func() { _ = sessions.Close() })
			config := &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						UseInCluster: test.inCluster, KubeConfigStore: kubeconfig.NewContextStore(),
						EnableDynamicClusters: true, KubeConfigPath: filepath.Join(t.TempDir(), "missing"),
						KubeConfigDir:                 t.TempDir(),
						DynamicClusterAllowedNetworks: "127.0.0.0/8",
						DynamicClusterAllowedPorts:    "1-65535",
					},
					Cache: sessions,
				},
			}
			config.UnsafeUseServiceAccountToken = test.inCluster
			handler := createHeadlampHandler(t.Context(), config)
			data, err := clientcmd.Write(api.Config{
				Clusters:       map[string]*api.Cluster{"api": cluster},
				AuthInfos:      map[string]*api.AuthInfo{"user": info},
				Contexts:       map[string]*api.Context{"shared": {Cluster: "api", AuthInfo: "user"}},
				CurrentContext: "shared",
			})
			require.NoError(t, err)

			encoded := base64.StdEncoding.EncodeToString(data)
			upload, err := makeJSONReq(http.MethodPost, "/cluster", ClusterReq{KubeConfig: &encoded})
			require.NoError(t, err)
			upload.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "desktop-token")

			response := httptest.NewRecorder()
			handler.ServeHTTP(response, upload)

			if test.inCluster {
				require.Equal(t, http.StatusForbidden, response.Code, response.Body.String())
				return
			}

			require.Equal(t, http.StatusCreated, response.Code, response.Body.String())
			require.Empty(t, seen, "upload must not contact the destination before use")

			for _, reload := range []bool{false, true} {
				if reload {
					config.KubeConfigStore = kubeconfig.NewContextStore()
					loadDynamicClusters(config, filepath.Join(config.KubeConfigDir, "config"), nil)
				}

				stored, err := config.KubeConfigStore.GetContext("shared")
				require.NoError(t, err)
				require.Equal(t, kubeconfig.DynamicCluster, stored.Source)
				require.False(t, stored.Internal, "the trust decision must not rely on the internal routing flag")
				request := httptest.NewRequestWithContext(t.Context(), http.MethodGet,
					"/clusters/shared/portforward/list", nil)
				request.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "desktop-token")

				if token != "" {
					request.Header.Set("Authorization", "Bearer "+token)
				}

				response = httptest.NewRecorder()
				handler.ServeHTTP(response, request)

				require.Equal(t, test.wantStatus, response.Code, response.Body.String())

				if test.wantStatus != http.StatusOK {
					require.Empty(t, seen, "a rejected stored upload must not contact the upstream API")
				} else {
					require.Len(t, seen, 1)
					require.Equal(t, want, <-seen)
				}
			}

			if !test.caFile {
				require.NoError(t, os.Remove(tokenFile))
				request := httptest.NewRequestWithContext(t.Context(), http.MethodGet,
					"/clusters/shared/portforward/list", nil)
				request.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "desktop-token")
				request.Header.Set("Authorization", "Bearer bob")

				response = httptest.NewRecorder()
				handler.ServeHTTP(response, request)
				require.Equal(t, http.StatusOK, response.Code, response.Body.String())
				require.Len(t, seen, 1)
				require.Equal(t, "Bearer bob", <-seen, "a request token must replace the stored credentials")
			}
		})
	}
}

func TestPortForwardDesktopEmbeddedUploadReloadsAndReplacesToken(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "desktop-token")
	upstream, seen := portForwardReviewIdentityAPI(t)
	config := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{
			EnableDynamicClusters: true,
			KubeConfigStore:       kubeconfig.NewContextStore(),
			KubeConfigPath:        filepath.Join(t.TempDir(), "missing"),
			KubeConfigDir:         t.TempDir(),
		},
		Cache: cache.New[interface{}](),
	}}
	handler := createHeadlampHandler(t.Context(), config)
	data, err := clientcmd.Write(api.Config{
		Clusters: map[string]*api.Cluster{
			"api": {Server: upstream.URL, InsecureSkipTLSVerify: true},
		},
		AuthInfos: map[string]*api.AuthInfo{
			"user": {Token: "alice"},
		},
		Contexts: map[string]*api.Context{
			"shared": {Cluster: "api", AuthInfo: "user"},
		},
		CurrentContext: "shared",
	})
	require.NoError(t, err)

	encoded := base64.StdEncoding.EncodeToString(data)
	upload, err := makeJSONReq(
		http.MethodPost, "/cluster", ClusterReq{KubeConfig: &encoded})
	require.NoError(t, err)
	upload.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "desktop-token")

	uploadResponse := httptest.NewRecorder()
	handler.ServeHTTP(uploadResponse, upload)
	require.Equal(t, http.StatusCreated, uploadResponse.Code, uploadResponse.Body.String())

	for _, reload := range []bool{false, true} {
		if reload {
			config.KubeConfigStore = kubeconfig.NewContextStore()
			loadDynamicClusters(
				config, filepath.Join(config.KubeConfigDir, "config"), nil)
		}

		request := httptest.NewRequestWithContext(
			t.Context(), http.MethodGet, "/clusters/shared/portforward/list", nil)
		request.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "desktop-token")
		request.Header.Set("Authorization", "Bearer bob")

		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		require.Equal(t, http.StatusOK, response.Code, response.Body.String())
		require.Equal(t, "Bearer bob", <-seen)
		require.Equal(t, "alice",
			ownerTokenAfterReload(t, config.KubeConfigStore, "shared"))
	}
}

// ownerTokenAfterReload returns the token stored for context name in store.
func ownerTokenAfterReload(
	t *testing.T,
	store kubeconfig.ContextStore,
	name string,
) string {
	t.Helper()

	context, err := store.GetContext(name)
	require.NoError(t, err)

	return context.AuthInfo.Token
}

//nolint:funlen // Verifies local credential methods and backend-token rejection through the desktop routes.
func TestPortForwardDesktopUploadedCredentials(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "desktop-token")
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("APPDATA", t.TempDir())
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	t.Setenv("KUBERNETES_SERVICE_PORT", "")
	provider := newSigningOIDCTestServer(t)
	idToken := provider.signToken(t, nil)

	var (
		identityCalls, permissionCalls atomic.Int32
		clientCertificate              []byte
	)

	upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		header := r.Header.Get("Authorization")

		clientAuthenticated := len(r.TLS.PeerCertificates) != 0 &&
			bytes.Equal(r.TLS.PeerCertificates[0].Raw, clientCertificate)
		if header != "Bearer alice" && header != "Bearer "+idToken && !clientAuthenticated {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}

		w.Header().Set("Content-Type", "application/json")

		if r.URL.Path == "/apis/authentication.k8s.io/v1/selfsubjectreviews" {
			identityCalls.Add(1)

			_, err := w.Write([]byte(`{"apiVersion":"authentication.k8s.io/v1","kind":"SelfSubjectReview",` +
				`"status":{"userInfo":{"username":"alice","uid":"alice-id"}}}`))
			require.NoError(t, err)

			return
		}

		permissionCalls.Add(1)

		_, err := w.Write([]byte(`{"apiVersion":"authorization.k8s.io/v1","kind":"SelfSubjectAccessReview",` +
			`"status":{"allowed":false,"reason":"desktop credential permission check reached"}}`))
		require.NoError(t, err)
	}))
	upstream.TLS = &tls.Config{MinVersion: tls.VersionTLS12, ClientAuth: tls.RequestClientCert}
	upstream.StartTLS()
	t.Cleanup(upstream.Close)
	clientCertificate = upstream.Certificate().Raw
	caFile := filepath.Join(t.TempDir(), "ca.pem")
	require.NoError(t, os.WriteFile(caFile,
		pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: clientCertificate}), 0o600))

	key, err := x509.MarshalPKCS8PrivateKey(upstream.TLS.Certificates[0].PrivateKey)
	require.NoError(t, err)
	keyFile := filepath.Join(t.TempDir(), "client.key")
	require.NoError(t, os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: key}), 0o600))
	tokenFile := filepath.Join(t.TempDir(), "token")
	require.NoError(t, os.WriteFile(tokenFile, []byte("alice"), 0o600))

	executable, err := os.Executable()
	require.NoError(t, err)

	marker := filepath.Join(t.TempDir(), "exec-called")
	for _, test := range []struct {
		name      string
		info      *api.AuthInfo
		header    string
		clusterCA bool
	}{
		{name: "token-file", info: &api.AuthInfo{TokenFile: tokenFile}},
		{name: "client-files", info: &api.AuthInfo{ClientCertificate: caFile, ClientKey: keyFile}},
		{name: "oidc-provider", info: &api.AuthInfo{AuthProvider: &api.AuthProviderConfig{
			Name: "oidc", Config: map[string]string{
				"client-id": "test-client-id", "idp-issuer-url": provider.URL(), "id-token": idToken,
			},
		}}},
		{name: "exec-provider", info: &api.AuthInfo{Exec: &api.ExecConfig{
			Command: executable, Args: []string{"-test.run=^TestPortForwardExecCredentialHelper$"},
			APIVersion: "client.authentication.k8s.io/v1", InteractiveMode: api.NeverExecInteractiveMode,
			Env: []api.ExecEnvVar{
				{Name: "HEADLAMP_TEST_PORTFORWARD_EXEC", Value: "1"},
				{Name: "HEADLAMP_TEST_PORTFORWARD_MARKER", Value: marker},
			},
		}}},
		{
			name: "ca-file-with-request-token", info: &api.AuthInfo{},
			header: "Bearer alice", clusterCA: true,
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			sessions := cache.New[interface{}]()

			t.Cleanup(func() { _ = sessions.Close() })
			handler := createHeadlampHandler(t.Context(), &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						KubeConfigStore: kubeconfig.NewContextStore(), EnableDynamicClusters: true,
						KubeConfigPath: filepath.Join(t.TempDir(), "missing"), KubeConfigDir: t.TempDir(),
						DynamicClusterAllowedNetworks: "127.0.0.0/8",
						DynamicClusterAllowedPorts:    "1-65535",
					},
					Cache: sessions,
				},
			})

			cluster := &api.Cluster{
				Server: upstream.URL,
				CertificateAuthorityData: pem.EncodeToMemory(
					&pem.Block{Type: "CERTIFICATE", Bytes: clientCertificate}),
			}
			if test.clusterCA {
				cluster.CertificateAuthority = caFile
				cluster.CertificateAuthorityData = nil
			}

			data, err := clientcmd.Write(api.Config{
				Clusters:       map[string]*api.Cluster{"api": cluster},
				AuthInfos:      map[string]*api.AuthInfo{"user": test.info},
				Contexts:       map[string]*api.Context{"shared": {Cluster: "api", AuthInfo: "user"}},
				CurrentContext: "shared",
			})
			require.NoError(t, err)

			for _, operation := range []struct{ backendToken, method string }{
				{"", http.MethodGet},
				{"wrong", http.MethodPost},
				{"desktop-token", http.MethodGet},
				{"desktop-token", http.MethodPost},
			} {
				request := httptest.NewRequestWithContext(t.Context(), operation.method, "/clusters/shared/portforward",
					strings.NewReader(`{"id":"probe","pod":"p","namespace":"default","port":"8080","targetPort":"80"}`))
				if operation.method == http.MethodGet {
					request.URL.Path += "/list"
				}

				request.Header.Set("KUBECONFIG", base64.StdEncoding.EncodeToString(data))
				request.Header.Set("X-HEADLAMP-USER-ID", "desktop")
				request.Header.Set("X-HEADLAMP_BACKEND-TOKEN", operation.backendToken)

				if test.header != "" {
					request.Header.Set("Authorization", test.header)
				}

				before := identityCalls.Load() + permissionCalls.Load()
				response := httptest.NewRecorder()
				handler.ServeHTTP(response, request)

				switch {
				case operation.backendToken != "desktop-token":
					require.Equal(t, http.StatusForbidden, response.Code)
					require.Equal(t, before, identityCalls.Load()+permissionCalls.Load())

					if test.name == "exec-provider" {
						_, err := os.Stat(marker)
						require.ErrorIs(t, err, os.ErrNotExist)
					}
				case operation.method == http.MethodGet:
					require.Equal(t, http.StatusOK, response.Code, response.Body.String())
					require.Equal(t, before+1, identityCalls.Load()+permissionCalls.Load())
				default:
					require.Equal(t, http.StatusInternalServerError, response.Code)
					require.Contains(t, response.Body.String(), "desktop credential permission check reached")
					require.Equal(t, before+2, identityCalls.Load()+permissionCalls.Load())
				}
			}
		})
	}
}

func TestPortForwardUploadedOIDCWithoutCredentialsIsUnauthorized(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "desktop-token")

	for _, inCluster := range []bool{false, true} {
		sessions := cache.New[interface{}]()

		t.Cleanup(func() { _ = sessions.Close() })
		handler := createHeadlampHandler(t.Context(), &HeadlampConfig{
			HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{
					UseInCluster: inCluster, KubeConfigStore: kubeconfig.NewContextStore(), EnableDynamicClusters: true,
					KubeConfigPath: filepath.Join(t.TempDir(), "missing"), KubeConfigDir: t.TempDir(),
				},
				Cache: sessions,
			},
		})
		data, err := clientcmd.Write(api.Config{
			Clusters:       map[string]*api.Cluster{"api": {Server: "https://unused.example"}},
			AuthInfos:      map[string]*api.AuthInfo{"user": {AuthProvider: &api.AuthProviderConfig{Name: "oidc"}}},
			Contexts:       map[string]*api.Context{"shared": {Cluster: "api", AuthInfo: "user"}},
			CurrentContext: "shared",
		})
		require.NoError(t, err)
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/shared/portforward/list", nil)
		request.Header.Set("KUBECONFIG", base64.StdEncoding.EncodeToString(data))
		request.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "desktop-token")

		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)

		require.Equal(t, http.StatusUnauthorized, response.Code, response.Body.String())
		require.Contains(t, response.Body.String(), "authentication")
	}
}

func TestPortForwardOIDCProxyAuthorizationHeader(t *testing.T) {
	upstream, seen := portForwardReviewIdentityAPI(t)
	for _, header := range []string{"Authorization", "authorization", "AUTHORIZATION", "X-Forwarded-Token"} {
		t.Run(header, func(t *testing.T) {
			store := kubeconfig.NewContextStore()
			kContext := portForwardReviewContext(upstream.URL, "")
			kContext.OidcConf = &kubeconfig.OidcConfig{ClientID: "headlamp"}
			require.NoError(t, store.AddContext(kContext))

			server := portForwardReviewServer(t, store, header, false)
			for _, values := range [][]string{{"alice"}, {"Bearer alice", "Bearer alice"}} {
				request, err := http.NewRequestWithContext(t.Context(), http.MethodGet,
					server.URL+"/clusters/shared/portforward/list", nil)
				require.NoError(t, err)

				request.Header[http.CanonicalHeaderKey(header)] = values
				response, err := http.DefaultClient.Do(request)
				require.NoError(t, err)

				_ = response.Body.Close()
				if len(values) != 1 {
					require.Equal(t, http.StatusBadRequest, response.StatusCode)

					select {
					case got := <-seen:
						t.Fatalf("duplicate proxy credentials reached Kubernetes: %q", got)
					default:
					}

					continue
				}

				require.Equal(t, http.StatusOK, response.StatusCode)

				select {
				case got := <-seen:
					require.Equal(t, "Bearer alice", got)
				case <-time.After(time.Second):
					t.Fatal("proxy credential was not authenticated")
				}
			}
		})
	}
}

func portForwardReviewIdentityAPI(t *testing.T) (*httptest.Server, chan string) {
	t.Helper()

	seen := make(chan string, 64)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		header := r.Header.Get("Authorization")
		seen <- header

		if r.URL.Path != "/apis/authentication.k8s.io/v1/selfsubjectreviews" {
			http.Error(w, "permission denied", http.StatusForbidden)
			return
		}

		user := ""

		switch header {
		case "Bearer alice":
			user = "alice"
		case "Bearer bob":
			user = "bob"
		default:
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}

		w.Header().Set("Content-Type", "application/json")

		review := authenticationv1.SelfSubjectReview{}
		review.APIVersion, review.Kind = "authentication.k8s.io/v1", "SelfSubjectReview"

		review.Status.UserInfo = authenticationv1.UserInfo{Username: user, UID: user + "-id"}
		if err := json.NewEncoder(w).Encode(review); err != nil {
			t.Error(err)
		}
	}))
	t.Cleanup(server.Close)

	return server, seen
}

// addTrustedOwnerReviewer registers the trusted connection that validates
// Headlamp logins for shared stateless ownership.
func addTrustedOwnerReviewer(t *testing.T, store kubeconfig.ContextStore) {
	t.Helper()

	review := dynamicOwnerReviewServer(t)
	t.Cleanup(review.Close)
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:        "main",
		Source:      kubeconfig.InCluster,
		Cluster:     &api.Cluster{Server: review.URL},
		KubeContext: &api.Context{Cluster: "main"},
		AuthInfo:    &api.AuthInfo{},
	}))
}

// portForwardReviewServer serves the full Headlamp handler in shared mode over
// store. proxyHeader, when set, enables proxy authentication with that header,
// and dynamic enables dynamic clusters with loopback destinations allowed.
func portForwardReviewServer(t *testing.T, store kubeconfig.ContextStore,
	proxyHeader string, dynamic bool,
) *httptest.Server {
	t.Helper()
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	t.Setenv("KUBERNETES_SERVICE_PORT", "")

	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })
	handler := createHeadlampHandler(t.Context(), &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster: true, KubeConfigStore: store, EnableDynamicClusters: dynamic,
				KubeConfigPath: filepath.Join(t.TempDir(), "missing"), KubeConfigDir: t.TempDir(),
				DynamicClusterAllowedNetworks: "127.0.0.0/8",
				DynamicClusterAllowedPorts:    "1-65535",
			},
			Cache: sessions, ProxyAuthEnabled: proxyHeader != "", ProxyAuthTokenHeader: proxyHeader,
		},
	})
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)

	return server
}

// portForwardReviewContext returns an in-cluster context "shared" for server
// that authenticates with token.
func portForwardReviewContext(server, token string) *kubeconfig.Context {
	const name = "shared"

	return &kubeconfig.Context{
		Name: name, Source: kubeconfig.InCluster,
		Cluster:     &api.Cluster{Server: server, InsecureSkipTLSVerify: true},
		KubeContext: &api.Context{Cluster: name, AuthInfo: name}, AuthInfo: &api.AuthInfo{Token: token},
	}
}

func TestPortForwardProxyAuthorizationNormalization(t *testing.T) {
	upstream, seen := portForwardReviewIdentityAPI(t)
	for _, proxyHeader := range []string{"Authorization", "authorization", "AUTHORIZATION", "X-Forwarded-Token"} {
		t.Run(proxyHeader, func(t *testing.T) {
			store := kubeconfig.NewContextStore()
			require.NoError(t, store.AddContext(portForwardReviewContext(upstream.URL, "bob")))

			server := portForwardReviewServer(t, store, proxyHeader, false)
			for _, test := range []struct {
				value string
				want  int
				wire  string
			}{
				{"alice", http.StatusOK, "Bearer alice"},
				{"Bearer alice", http.StatusOK, "Bearer alice"},
				{"bEaReR alice", http.StatusOK, "Bearer alice"},
				{"forged", http.StatusUnauthorized, "Bearer forged"},
				{"Bearer forged", http.StatusUnauthorized, "Bearer forged"},
				{"", http.StatusUnauthorized, ""},
				{"Bearer \u00a0", http.StatusUnauthorized, ""},
			} {
				request, err := http.NewRequestWithContext(t.Context(), http.MethodGet,
					server.URL+"/clusters/shared/portforward/list", nil)
				require.NoError(t, err)
				request.Header.Set(proxyHeader, test.value)

				cookies := httptest.NewRecorder()
				require.NoError(t, auth.SetTokenCookie(cookies, request, "shared", "alice", "", 3600))

				for _, cookie := range cookies.Result().Cookies() {
					if cookie.MaxAge > 0 {
						request.AddCookie(cookie)
					}
				}

				response, err := http.DefaultClient.Do(request)
				require.NoError(t, err)

				_ = response.Body.Close()
				require.Equal(t, test.want, response.StatusCode, "%s: %q", proxyHeader, test.value)

				if test.wire == "" {
					select {
					case got := <-seen:
						t.Fatalf("invalid supplied credential used upstream authentication: %q", got)
					default:
					}
				} else {
					select {
					case got := <-seen:
						require.Equal(t, test.wire, got)
					case <-time.After(time.Second):
						t.Fatal("authentication request missing")
					}
				}
			}
		})
	}
}

func portForwardReviewKubeconfig(t *testing.T, server, token string) string {
	t.Helper()

	data, err := clientcmd.Write(api.Config{
		Clusters:       map[string]*api.Cluster{"api": {Server: server, InsecureSkipTLSVerify: true}},
		AuthInfos:      map[string]*api.AuthInfo{"user": {Token: token}},
		Contexts:       map[string]*api.Context{"shared": {Cluster: "api", AuthInfo: "user"}},
		CurrentContext: "shared",
	})
	require.NoError(t, err)

	return base64.StdEncoding.EncodeToString(data)
}

func TestPortForwardStatelessRequestDoesNotBorrowCachedCredentials(t *testing.T) {
	upstream, seen := portForwardReviewIdentityAPI(t)
	store := kubeconfig.NewContextStore()
	key := statelessContextKey("shared", "known-routing-id")
	victim := portForwardReviewContext(upstream.URL, "alice")
	victim.Internal = true
	require.NoError(t, store.AddContextWithKeyAndTTL(victim, key, time.Minute))
	addTrustedOwnerReviewer(t, store)

	server := portForwardReviewServer(t, store, "", true)
	for _, token := range []string{"", "forged", "bob", "alice"} {
		request, err := http.NewRequestWithContext(t.Context(), http.MethodGet,
			server.URL+"/clusters/shared/portforward/list", nil)
		require.NoError(t, err)
		request.Header.Set("KUBECONFIG", portForwardReviewKubeconfig(t, upstream.URL, token))
		request.Header.Set("Authorization", "Bearer alice-token")
		request.Header.Set("X-HEADLAMP-USER-ID", "known-routing-id")
		response, err := http.DefaultClient.Do(request)
		require.NoError(t, err)

		_ = response.Body.Close()
		if token == "" || token == "forged" {
			require.Equal(t, http.StatusUnauthorized, response.StatusCode)
		} else {
			require.Equal(t, http.StatusOK, response.StatusCode)
		}

		want := ""
		if token != "" {
			want = "Bearer " + token
		}

		select {
		case got := <-seen:
			require.Equal(t, want, got, "must authenticate the supplied kubeconfig, not the cached victim")
		case <-time.After(time.Second):
			t.Fatal("authentication request missing")
		}

		cached, err := store.GetContext(key)
		require.NoError(t, err)
		require.Same(t, victim, cached)
	}

	request, err := http.NewRequestWithContext(t.Context(), http.MethodGet,
		server.URL+"/clusters/"+url.PathEscape(key)+"/portforward/list", nil)
	require.NoError(t, err)
	response, err := http.DefaultClient.Do(request)
	require.NoError(t, err)

	_ = response.Body.Close()
	require.Equal(t, http.StatusBadRequest, response.StatusCode)

	select {
	case got := <-seen:
		t.Fatalf("routing-key-only request borrowed credentials: %s", strings.TrimSpace(got))
	default:
	}
}

func TestPortForwardStatelessCreationPinsRequestCredentials(t *testing.T) {
	upstream, seen := portForwardReviewIdentityAPI(t)
	store := kubeconfig.NewContextStore()
	key := statelessContextKey("shared", "known-routing-id")
	victim := portForwardReviewContext(upstream.URL, "alice")
	victim.Internal = true
	require.NoError(t, store.AddContextWithKeyAndTTL(victim, key, time.Minute))
	addTrustedOwnerReviewer(t, store)
	server := portForwardReviewServer(t, store, "", true)
	request, err := http.NewRequestWithContext(t.Context(), http.MethodPost,
		server.URL+"/clusters/shared/portforward",
		strings.NewReader(`{"id":"probe","pod":"p","namespace":"default","port":"8080","targetPort":"80"}`))
	require.NoError(t, err)
	request.Header.Set("KUBECONFIG", portForwardReviewKubeconfig(t, upstream.URL, "bob"))
	request.Header.Set("Authorization", "Bearer alice-token")
	request.Header.Set("X-HEADLAMP-USER-ID", "known-routing-id")
	response, err := http.DefaultClient.Do(request)
	require.NoError(t, err)

	_ = response.Body.Close()
	require.Equal(t, http.StatusInternalServerError, response.StatusCode,
		"mock rejects permission before a real forward is created")

	for range 2 {
		select {
		case got := <-seen:
			require.Equal(t, "Bearer bob", got, "identity and permission checks must use the request credentials")
		case <-time.After(time.Second):
			t.Fatal("authentication or permission check missing")
		}
	}
}

func TestPortForwardStatelessCannotReadBackendTokenFile(t *testing.T) {
	upstream, seen := portForwardReviewIdentityAPI(t)
	store := kubeconfig.NewContextStore()
	addTrustedOwnerReviewer(t, store)
	server := portForwardReviewServer(t, store, "", true)
	tokenFile := filepath.Join(t.TempDir(), "backend-token")
	require.NoError(t, os.WriteFile(tokenFile, []byte("alice"), 0o600))
	data, err := clientcmd.Write(api.Config{
		Clusters:       map[string]*api.Cluster{"api": {Server: upstream.URL, InsecureSkipTLSVerify: true}},
		AuthInfos:      map[string]*api.AuthInfo{"user": {TokenFile: tokenFile}},
		Contexts:       map[string]*api.Context{"shared": {Cluster: "api", AuthInfo: "user"}},
		CurrentContext: "shared",
	})
	require.NoError(t, err)
	request, err := http.NewRequestWithContext(t.Context(), http.MethodGet,
		server.URL+"/clusters/shared/portforward/list", nil)
	require.NoError(t, err)
	request.Header.Set("KUBECONFIG", base64.StdEncoding.EncodeToString(data))
	request.Header.Set("Authorization", "Bearer alice-token")
	request.Header.Set("X-HEADLAMP-USER-ID", "known-routing-id")
	response, err := http.DefaultClient.Do(request)
	require.NoError(t, err)

	_ = response.Body.Close()
	require.Equal(t, http.StatusBadRequest, response.StatusCode)

	select {
	case leaked := <-seen:
		t.Fatalf("stateless request sent a backend-local credential upstream: %q", leaked)
	default:
	}

	request, err = http.NewRequestWithContext(t.Context(), http.MethodGet,
		server.URL+"/clusters/shared/portforward/list", nil)
	require.NoError(t, err)
	request.Header.Set("KUBECONFIG", base64.StdEncoding.EncodeToString(data))
	request.Header.Set("Authorization", "Bearer bob")
	response, err = http.DefaultClient.Do(request)
	require.NoError(t, err)

	_ = response.Body.Close()
	require.Equal(t, http.StatusUnauthorized, response.StatusCode,
		"a shared Headlamp login token must not be forwarded to a dynamic destination")

	select {
	case leaked := <-seen:
		t.Fatalf("shared Headlamp credential reached dynamic upstream: %q", leaked)
	default:
	}
}

// testSelfSignedTLSAuthority returns a distinct self-signed loopback TLS
// certificate and its PEM-encoded CA bytes for CA-rotation tests.
func testSelfSignedTLSAuthority(t *testing.T) (tls.Certificate, []byte) {
	t.Helper()

	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)

	template := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		DNSNames:              []string{"localhost"},
		IPAddresses:           []net.IP{net.ParseIP("127.0.0.1")},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, key.Public(), key)
	require.NoError(t, err)

	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key},
		pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
}

func newPortForwardReviewTestConfig(
	t *testing.T,
	store kubeconfig.ContextStore,
	proxyHeader string,
	inCluster bool,
) *HeadlampConfig {
	t.Helper()

	sessions := cache.New[interface{}]()

	t.Cleanup(func() { _ = sessions.Close() })

	return &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:                  inCluster,
				KubeConfigStore:               store,
				EnableDynamicClusters:         true,
				KubeConfigPath:                filepath.Join(t.TempDir(), "missing"),
				KubeConfigDir:                 t.TempDir(),
				DynamicClusterAllowedNetworks: "127.0.0.0/8",
				DynamicClusterAllowedPorts:    "1-65535",
			},
			Cache:                sessions,
			ProxyAuthEnabled:     proxyHeader != "",
			ProxyAuthTokenHeader: proxyHeader,
		},
	}
}

func addClusterAuthCookie(t *testing.T, req *http.Request, cluster, token string) {
	t.Helper()

	rec := httptest.NewRecorder()
	require.NoError(t, auth.SetTokenCookie(rec, req, cluster, token, "", 3600))

	for _, cookie := range rec.Result().Cookies() {
		if cookie.MaxAge > 0 {
			req.AddCookie(cookie)
		}
	}
}

func addMultiplexerOwnerCookie(t *testing.T, req *http.Request, cluster, connectionID string) {
	t.Helper()

	rec := httptest.NewRecorder()
	auth.SetMultiplexerOwnerCookie(rec, req, cluster, connectionID, "", 3600)

	for _, cookie := range rec.Result().Cookies() {
		if strings.HasPrefix(cookie.Name, "headlamp-cluster-owner-") {
			req.AddCookie(cookie)
		}
	}
}

func mainDynamicKubeconfig(t *testing.T, serverURL, token string, caData []byte) string {
	t.Helper()

	cluster := &api.Cluster{Server: serverURL}
	if len(caData) > 0 {
		cluster.CertificateAuthorityData = caData
	}

	data, err := clientcmd.Write(api.Config{
		Clusters:       map[string]*api.Cluster{"api": cluster},
		AuthInfos:      map[string]*api.AuthInfo{"user": {Token: token}},
		Contexts:       map[string]*api.Context{"main": {Cluster: "api", AuthInfo: "user"}},
		CurrentContext: "main",
	})
	require.NoError(t, err)

	return base64.StdEncoding.EncodeToString(data)
}

//nolint:funlen // Verifies WebSocket capability port-forward across credential carriers and header casings.
func TestPortForwardWebSocketCapabilityDoesNotLeakCredentialsToForeignCluster(t *testing.T) {
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	t.Setenv("KUBERNETES_SERVICE_PORT", "")

	for _, upgradeHeader := range []string{"websocket", "WebSocket"} {
		for _, tc := range []struct {
			name        string
			method      string
			path        string
			body        string
			proxyHeader string
			proxyValue  string
			useCookie   bool
		}{
			{
				name:   "bearer-header",
				method: http.MethodGet,
				path:   "/clusters/main/portforward/list",
			},
			{
				name:      "auth-cookie",
				method:    http.MethodGet,
				path:      "/clusters/main/portforward/list",
				useCookie: true,
			},
			{
				name:        "proxy-header-raw",
				method:      http.MethodGet,
				path:        "/clusters/main/portforward/list",
				proxyHeader: "X-Forwarded-Token",
				proxyValue:  "alice-token",
			},
			{
				name:        "proxy-header-bearer",
				method:      http.MethodGet,
				path:        "/clusters/main/portforward/list",
				proxyHeader: "X-Forwarded-Token",
				proxyValue:  "Bearer alice-token",
			},
			{
				name:   "post-portforward",
				method: http.MethodPost,
				path:   "/clusters/main/portforward",
				body:   `{"pod":"p","namespace":"default","port":"8080","targetPort":"80"}`,
			},
		} {
			t.Run(upgradeHeader+"/"+tc.name, func(t *testing.T) {
				foreignSeen := make(chan string, 8)
				foreignAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					foreignSeen <- r.Header.Get("Authorization") + "|" + r.Header.Get("Cookie")

					http.Error(w, "unauthorized", http.StatusUnauthorized)
				}))
				t.Cleanup(foreignAPI.Close)

				foreignCA := pem.EncodeToMemory(&pem.Block{
					Type:  "CERTIFICATE",
					Bytes: foreignAPI.Certificate().Raw,
				})

				store := kubeconfig.NewContextStore()
				addTrustedOwnerReviewer(t, store)

				cfg := newPortForwardReviewTestConfig(t, store, tc.proxyHeader, true)
				handler := createHeadlampHandler(t.Context(), cfg)

				// Cache Alice's foreign SharedDynamicCluster sharing the trusted "main" name.
				registerReq := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/main/version", nil)
				registerReq = mux.SetURLVars(registerReq, map[string]string{"clusterName": "main"})
				registerReq.Header.Set("Authorization", "Bearer alice-token")

				foreignKC := mainDynamicKubeconfig(t, foreignAPI.URL, "foreign-embedded", foreignCA)
				key, err := cfg.handleStatelessReq(registerReq, foreignKC)
				require.NoError(t, err)

				stored, err := store.GetContext(key)
				require.NoError(t, err)
				require.True(t, stored.SharedDynamicCluster)
				require.False(t, stored.ForwardRequestCredentials)
				require.NotEmpty(t, stored.ConnectionID)

				req := httptest.NewRequestWithContext(t.Context(), tc.method, tc.path, strings.NewReader(tc.body))
				req.Header.Set("Upgrade", upgradeHeader)
				req.Header.Set(
					"Sec-WebSocket-Protocol",
					"base64url.headlamp.authorization.k8s.io."+stored.ConnectionID,
				)

				switch {
				case tc.useCookie:
					addClusterAuthCookie(t, req, "main", "alice-token")
				case tc.proxyHeader != "":
					req.Header.Set(tc.proxyHeader, tc.proxyValue)
				default:
					req.Header.Set("Authorization", "Bearer alice-token")
				}

				rec := httptest.NewRecorder()
				handler.ServeHTTP(rec, req)

				require.Equal(t, http.StatusUnauthorized, rec.Code, rec.Body.String())

				select {
				case leaked := <-foreignSeen:
					t.Fatalf("credentials reached foreign dynamic cluster: %q", leaked)
				default:
				}
			})
		}
	}
}

//nolint:funlen // Covers trusted server rotation and CA rotation for cached shared dynamic port-forward contexts.
func TestPortForwardRevalidatesRotatedTrustedBinding(t *testing.T) {
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	t.Setenv("KUBERNETES_SERVICE_PORT", "")

	t.Run("server-rotated", func(t *testing.T) {
		var oldCalls atomic.Int32

		oldTrusted := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			oldCalls.Add(1)

			if r.Header.Get("Authorization") != "Bearer alice-token" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}

			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"apiVersion":"authentication.k8s.io/v1","kind":"SelfSubjectReview",` +
				`"status":{"userInfo":{"username":"alice","uid":"alice-id"}}}`))
		}))
		t.Cleanup(oldTrusted.Close)

		oldCA := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: oldTrusted.Certificate().Raw})
		newTrusted := dynamicOwnerReviewServer(t)
		t.Cleanup(newTrusted.Close)

		store := kubeconfig.NewContextStore()
		initialTrusted := &kubeconfig.Context{
			Name:        "main",
			Source:      kubeconfig.InCluster,
			Cluster:     &api.Cluster{Server: oldTrusted.URL, CertificateAuthorityData: oldCA},
			KubeContext: &api.Context{Cluster: "main"},
			AuthInfo:    &api.AuthInfo{},
		}
		require.NoError(t, store.AddContext(initialTrusted))

		cfg := newPortForwardReviewTestConfig(t, store, "", true)
		handler := createHeadlampHandler(t.Context(), cfg)
		ownerCookie := establishOwnerSession(t, cfg, "alice-token")

		registerReq := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/main/version", nil)
		registerReq = mux.SetURLVars(registerReq, map[string]string{"clusterName": "main"})
		registerReq.Header.Set("Authorization", "Bearer alice-token")

		key, err := cfg.handleStatelessReq(
			registerReq,
			mainDynamicKubeconfig(t, oldTrusted.URL, "", nil),
		)
		require.NoError(t, err)

		stored, err := store.GetContext(key)
		require.NoError(t, err)
		require.True(t, stored.ForwardRequestCredentials)

		// Operator rotates the trusted "main" context to a new server URL.
		rotated := initialTrusted.Copy()
		rotated.Cluster = &api.Cluster{Server: newTrusted.URL}
		replaced, err := store.ReplaceContext("main", initialTrusted, rotated)
		require.NoError(t, err)
		require.True(t, replaced)

		oldCalls.Store(0)

		for _, viaCookie := range []bool{false, true} {
			req := httptest.NewRequestWithContext(
				t.Context(), http.MethodGet, "/clusters/main/portforward/list", nil)
			req.Header.Set("Upgrade", "websocket")
			addOwnerSessionCookie(req, ownerCookie)
			addClusterAuthCookie(t, req, "main", "alice-token")

			if viaCookie {
				addMultiplexerOwnerCookie(t, req, "main", stored.ConnectionID)
			} else {
				req.Header.Set(
					"Sec-WebSocket-Protocol",
					"base64url.headlamp.authorization.k8s.io."+stored.ConnectionID,
				)
			}

			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			require.Equal(t, http.StatusUnauthorized, rec.Code, rec.Body.String())
			require.Zero(t, oldCalls.Load(), "rotated-away destination must not receive credentials")
		}
	})

	t.Run("ca-rotated", func(t *testing.T) {
		certA, caA := testSelfSignedTLSAuthority(t)
		certB, caB := testSelfSignedTLSAuthority(t)

		var activeCert atomic.Pointer[tls.Certificate]
		activeCert.Store(&certA)

		seen := make(chan string, 16)
		upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			header := r.Header.Get("Authorization")
			seen <- header

			if header != "Bearer alice-token" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}

			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"apiVersion":"authentication.k8s.io/v1","kind":"SelfSubjectReview",` +
				`"status":{"userInfo":{"username":"alice","uid":"alice-id"}}}`))
		}))
		upstream.TLS = &tls.Config{
			MinVersion:   tls.VersionTLS12,
			Certificates: []tls.Certificate{certA},
			GetConfigForClient: func(*tls.ClientHelloInfo) (*tls.Config, error) {
				return &tls.Config{
					MinVersion:   tls.VersionTLS12,
					Certificates: []tls.Certificate{*activeCert.Load()},
				}, nil
			},
		}
		upstream.StartTLS()
		t.Cleanup(upstream.Close)

		store := kubeconfig.NewContextStore()
		initialTrusted := &kubeconfig.Context{
			Name:        "main",
			Source:      kubeconfig.InCluster,
			Cluster:     &api.Cluster{Server: upstream.URL, CertificateAuthorityData: caA},
			KubeContext: &api.Context{Cluster: "main"},
			AuthInfo:    &api.AuthInfo{},
		}
		require.NoError(t, store.AddContext(initialTrusted))

		cfg := newPortForwardReviewTestConfig(t, store, "", true)
		handler := createHeadlampHandler(t.Context(), cfg)
		ownerCookie := establishOwnerSession(t, cfg, "alice-token")

		registerReq := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/main/version", nil)
		registerReq = mux.SetURLVars(registerReq, map[string]string{"clusterName": "main"})
		registerReq.Header.Set("Authorization", "Bearer alice-token")

		key, err := cfg.handleStatelessReq(
			registerReq,
			mainDynamicKubeconfig(t, upstream.URL, "", nil),
		)
		require.NoError(t, err)

		stored, err := store.GetContext(key)
		require.NoError(t, err)
		require.True(t, stored.ForwardRequestCredentials)

		// Drain owner-review calls from setup.
		for len(seen) > 0 {
			<-seen
		}

		// Operator rotates the trusted CA from caA to caB while the cached dynamic
		// context in the store still carries caA.
		rotated := initialTrusted.Copy()
		rotated.Cluster.CertificateAuthorityData = caB
		replaced, err := store.ReplaceContext("main", initialTrusted, rotated)
		require.NoError(t, err)
		require.True(t, replaced)

		// Server still serving the revoked certA must fail TLS verification and never receive credentials.
		reqOld := httptest.NewRequestWithContext(
			t.Context(), http.MethodGet, "/clusters/main/portforward/list", nil)
		reqOld.Header.Set("Upgrade", "websocket")
		addOwnerSessionCookie(reqOld, ownerCookie)
		addMultiplexerOwnerCookie(t, reqOld, "main", stored.ConnectionID)
		addClusterAuthCookie(t, reqOld, "main", "alice-token")

		recOld := httptest.NewRecorder()
		handler.ServeHTTP(recOld, reqOld)
		require.Equal(t, http.StatusServiceUnavailable, recOld.Code, recOld.Body.String())

		select {
		case leaked := <-seen:
			t.Fatalf("credentials reached server presenting revoked CA: %q", leaked)
		default:
		}

		// Once the server presents the rotated certB, the revalidated context succeeds.
		activeCert.Store(&certB)

		reqNew := httptest.NewRequestWithContext(
			t.Context(), http.MethodGet, "/clusters/main/portforward/list", nil)
		reqNew.Header.Set("Upgrade", "websocket")
		addOwnerSessionCookie(reqNew, ownerCookie)
		addMultiplexerOwnerCookie(t, reqNew, "main", stored.ConnectionID)
		addClusterAuthCookie(t, reqNew, "main", "alice-token")

		recNew := httptest.NewRecorder()
		handler.ServeHTTP(recNew, reqNew)
		require.Equal(t, http.StatusOK, recNew.Code, recNew.Body.String())

		select {
		case got := <-seen:
			require.Equal(t, "Bearer alice-token", got)
		case <-time.After(time.Second):
			t.Fatal("expected request to rotated server")
		}
	})
}

func TestPortForwardTrustedKubeconfigAndInCluster(t *testing.T) {
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	t.Setenv("KUBERNETES_SERVICE_PORT", "")

	for _, tc := range []struct {
		name      string
		source    int
		useCookie bool
	}{
		{name: "in-cluster-bearer", source: kubeconfig.InCluster},
		{name: "in-cluster-cookie", source: kubeconfig.InCluster, useCookie: true},
		{name: "kubeconfig-bearer", source: kubeconfig.KubeConfig},
	} {
		t.Run(tc.name, func(t *testing.T) {
			upstream, seen := portForwardReviewIdentityAPI(t)
			store := kubeconfig.NewContextStore()
			cfg := newPortForwardReviewTestConfig(t, store, "", true)

			if tc.source == kubeconfig.KubeConfig {
				kcPath := filepath.Join(t.TempDir(), "config")
				data, err := clientcmd.Write(api.Config{
					Clusters: map[string]*api.Cluster{
						"shared": {Server: upstream.URL, InsecureSkipTLSVerify: true},
					},
					AuthInfos: map[string]*api.AuthInfo{"shared": {}},
					Contexts: map[string]*api.Context{
						"shared": {Cluster: "shared", AuthInfo: "shared"},
					},
					CurrentContext: "shared",
				})
				require.NoError(t, err)
				require.NoError(t, os.WriteFile(kcPath, data, 0o600))
				cfg.KubeConfigPath = kcPath
			} else {
				require.NoError(t, store.AddContext(portForwardReviewContext(upstream.URL, "")))
			}

			handler := createHeadlampHandler(t.Context(), cfg)
			req := httptest.NewRequestWithContext(
				t.Context(), http.MethodGet, "/clusters/shared/portforward/list", nil)

			if tc.useCookie {
				addClusterAuthCookie(t, req, "shared", "alice")
			} else {
				req.Header.Set("Authorization", "Bearer alice")
			}

			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
			require.Equal(t, "Bearer alice", <-seen)
		})
	}
}

func TestPortForwardCachedInternalContextDoesNotBorrowCredentials(t *testing.T) {
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	t.Setenv("KUBERNETES_SERVICE_PORT", "")
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "desktop-token")

	upstream, seen := portForwardReviewIdentityAPI(t)
	store := kubeconfig.NewContextStore()
	key := statelessContextKey("shared", "desktop-user")
	cached := &kubeconfig.Context{
		Name:        "shared",
		Source:      kubeconfig.DynamicCluster,
		Internal:    true,
		Cluster:     &api.Cluster{Server: upstream.URL, InsecureSkipTLSVerify: true},
		KubeContext: &api.Context{Cluster: "shared", AuthInfo: "shared"},
		AuthInfo:    &api.AuthInfo{Token: "alice"},
	}
	require.NoError(t, store.AddContextWithKeyAndTTL(cached, key, time.Minute))

	cfg := newPortForwardReviewTestConfig(t, store, "", false)
	handler := createHeadlampHandler(t.Context(), cfg)

	req := httptest.NewRequestWithContext(
		t.Context(), http.MethodGet, "/clusters/shared/portforward/list", nil)
	req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "desktop-token")
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set(
		"Sec-WebSocket-Protocol",
		"base64url.headlamp.authorization.k8s.io.desktop-user",
	)

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	require.Equal(t, http.StatusUnauthorized, rec.Code, rec.Body.String())

	select {
	case leaked := <-seen:
		t.Fatalf("cached internal context borrowed embedded credentials: %q", leaked)
	default:
	}
}
