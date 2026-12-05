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
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/gorilla/websocket"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/k8cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/terminal"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	authenticationv1 "k8s.io/api/authentication/v1"
	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

type terminalAuthorizationServer struct {
	server         *httptest.Server
	deny           func(authorizationv1.ResourceAttributes) bool
	createdPods    int
	accessReviews  []authorizationv1.ResourceAttributes
	authorizations []string
	mu             sync.Mutex
}

//nolint:funlen // The fake API intentionally models auth, authorization, and pod creation in one server.
func newTerminalAuthorizationServer(
	t *testing.T,
	deny func(authorizationv1.ResourceAttributes) bool,
) *terminalAuthorizationServer {
	t.Helper()

	result := &terminalAuthorizationServer{deny: deny}
	result.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		result.mu.Lock()
		result.authorizations = append(result.authorizations, r.Header.Get("Authorization"))
		result.mu.Unlock()

		switch r.URL.Path {
		case "/apis/authentication.k8s.io/v1/selfsubjectreviews":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(authenticationv1.SelfSubjectReview{
				TypeMeta: metav1.TypeMeta{
					APIVersion: "authentication.k8s.io/v1",
					Kind:       "SelfSubjectReview",
				},
				Status: authenticationv1.SelfSubjectReviewStatus{
					UserInfo: authenticationv1.UserInfo{Username: "alice"},
				},
			})
		case "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews":
			obj, _, err := scheme.Codecs.UniversalDeserializer().Decode(
				mustReadRequestBody(t, r),
				nil,
				nil,
			)
			require.NoError(t, err)

			review := obj.(*authorizationv1.SelfSubjectAccessReview)
			attributes := *review.Spec.ResourceAttributes
			allowed := result.deny == nil || !result.deny(attributes)

			result.mu.Lock()
			result.accessReviews = append(result.accessReviews, attributes)
			result.mu.Unlock()

			review.APIVersion = "authorization.k8s.io/v1"
			review.Kind = "SelfSubjectAccessReview"
			review.Status.Allowed = allowed

			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(review)
		case "/api/v1/namespaces/headlamp-terminals/pods":
			if r.Method != http.MethodPost {
				http.NotFound(w, r)
				return
			}

			result.mu.Lock()
			result.createdPods++
			result.mu.Unlock()

			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(corev1.Pod{
				TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "Pod"},
				ObjectMeta: metav1.ObjectMeta{
					Name:      "terminal",
					Namespace: "headlamp-terminals",
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(result.server.Close)

	return result
}

func mustReadRequestBody(t *testing.T, r *http.Request) []byte {
	t.Helper()

	body, err := io.ReadAll(r.Body)
	require.NoError(t, err)

	return body
}

func newTestTerminalStore(t *testing.T) kubeconfig.ContextStore {
	t.Helper()

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:        "c1",
		KubeContext: &api.Context{Cluster: "c1", AuthInfo: "u1"},
		Cluster:     &api.Cluster{Server: "https://127.0.0.1:6443"},
		AuthInfo:    &api.AuthInfo{Token: "tok"},
	}))

	return store
}

func TestTerminalFallbackRequiresConfiguredConnectionMarker(t *testing.T) {
	store := newTestTerminalStore(t)
	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: store},
		},
	}

	for _, tc := range []struct {
		name     string
		source   string
		wantName string
	}{
		{name: "configured connection", source: "configured", wantName: "c1"},
		{name: "stateless connection", source: "stateless"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequestWithContext(
				t.Context(),
				http.MethodGet,
				"/clusters/c1/wsTerminal",
				nil,
			)
			req = mux.SetURLVars(req, map[string]string{"clusterName": "c1"})
			req.Header.Set("Upgrade", "websocket")
			req.Header.Set(
				"Sec-Websocket-Protocol",
				"base64url.headlamp.connection.k8s.io."+tc.source,
			)

			key, resolved, err := cfg.getContextWithWebSocketFallback(
				req,
				statelessContextKey("c1", "user"),
			)
			if tc.wantName == "" {
				require.Error(t, err)
				assert.Nil(t, resolved)

				return
			}

			require.NoError(t, err)
			assert.Equal(t, tc.wantName, key)
			assert.Equal(t, tc.wantName, resolved.Name)
		})
	}
}

func TestEncodedClusterRoutePreservesContextName(t *testing.T) {
	router := mux.NewRouter()
	router.UseEncodedPath()
	router.Use(decodeEncodedRouteVars)
	router.PathPrefix("/clusters/{clusterName}/{api:.*}").HandlerFunc(
		func(w http.ResponseWriter, r *http.Request) {
			assert.Equal(t, "/api/v1/pods", "/"+mux.Vars(r)["api"])
			_, _ = w.Write([]byte(mux.Vars(r)["clusterName"]))
		},
	)

	for _, tc := range []struct {
		route string
		name  string
	}{
		{route: "team%2Fcluster", name: "team/cluster"},
		{route: "team%2F..%2Fprod", name: "team/../prod"},
		{route: "~hl-Lg", name: "~hl-Lg"},
		{route: "~hl-v1-Lg", name: "."},
		{route: "~hl-v1-Li4", name: ".."},
		{route: "%252E", name: "%2E"},
		{route: "~hl-v1-fmhsLUxn", name: "~hl-Lg"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequestWithContext(
				t.Context(),
				http.MethodGet,
				"/clusters/"+tc.route+"/api/v1/pods",
				nil,
			)
			rr := httptest.NewRecorder()

			router.ServeHTTP(rr, req)

			assert.Equal(t, tc.name, rr.Body.String())
		})
	}
}

func TestGetConfigClusterTerminalEnabled(t *testing.T) {
	cfg := newCmdTestConfig(t)
	cfg.EnableClusterTerminal = true

	rec := httptest.NewRecorder()
	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/config", nil)
	cfg.getConfig(rec, req)

	var resp clientConfig
	require.NoError(t, json.Unmarshal(rec.Body.Bytes(), &resp))

	if runtime.GOOS == "windows" {
		assert.False(t, resp.ClusterTerminalEnabled)
	} else {
		assert.True(t, resp.ClusterTerminalEnabled)
	}

	cfg.UseInCluster = true
	cfg.UnsafeUseServiceAccountToken = true

	rec2 := httptest.NewRecorder()
	cfg.getConfig(rec2, req)

	var resp2 clientConfig
	require.NoError(t, json.Unmarshal(rec2.Body.Bytes(), &resp2))
	assert.False(t, resp2.ClusterTerminalEnabled)
}

func TestGetClustersReportsPodTerminalCapability(t *testing.T) {
	store := kubeconfig.NewContextStore()
	for _, context := range []*kubeconfig.Context{
		{
			Name:        "main",
			Source:      kubeconfig.InCluster,
			KubeContext: &api.Context{Cluster: "main", AuthInfo: "main"},
			Cluster:     &api.Cluster{Server: "https://host.example"},
		},
		{
			Name:        "inventory",
			Source:      kubeconfig.ClusterInventory,
			KubeContext: &api.Context{Cluster: "inventory", AuthInfo: "inventory"},
			Cluster:     &api.Cluster{Server: "https://inventory.example"},
		},
		{
			Name:        "discovered",
			Source:      kubeconfig.DiscoveredCluster,
			KubeContext: &api.Context{Cluster: "discovered", AuthInfo: "discovered"},
			Cluster:     &api.Cluster{Server: "https://discovered.example"},
		},
	} {
		require.NoError(t, store.AddContext(context))
	}

	cfg := newCmdTestConfig(t)
	cfg.UseInCluster = true
	cfg.EnableClusterTerminal = true
	cfg.KubeConfigStore = store

	terminalCapabilities := make(map[string]bool)
	for _, cluster := range cfg.getClusters() {
		terminalCapabilities[cluster.Name] = cluster.TerminalEnabled
	}

	assert.Equal(t, map[string]bool{
		"main":       true,
		"inventory":  false,
		"discovered": false,
	}, terminalCapabilities)
}

func TestGetClustersReportsVerifiedSameHostingConnection(t *testing.T) {
	store := kubeconfig.NewContextStore()
	hostCluster := &api.Cluster{
		Server:                   "https://kubernetes.default.svc",
		CertificateAuthorityData: []byte("trusted-ca"),
	}
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:        "main",
		Source:      kubeconfig.InCluster,
		KubeContext: &api.Context{Cluster: "main", AuthInfo: "main"},
		Cluster:     hostCluster.DeepCopy(),
	}))
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:        "inventory-main",
		Source:      kubeconfig.ClusterInventory,
		KubeContext: &api.Context{Cluster: "inventory-main", AuthInfo: "inventory-main"},
		Cluster:     hostCluster.DeepCopy(),
	}))

	cfg := newCmdTestConfig(t)
	cfg.UseInCluster = true
	cfg.EnableClusterTerminal = true
	cfg.KubeConfigStore = store

	terminalCapabilities := make(map[string]bool)
	for _, cluster := range cfg.getClusters() {
		terminalCapabilities[cluster.Name] = cluster.TerminalEnabled
	}

	assert.True(t, terminalCapabilities["main"])
	assert.True(t, terminalCapabilities["inventory-main"])
}

func TestSameTerminalHostingClusterRequiresExactTrust(t *testing.T) {
	hosting := &api.Cluster{
		Server:                   "https://kubernetes.default.svc",
		CertificateAuthorityData: []byte("hosting-ca"),
	}

	assert.True(t, sameTerminalHostingCluster(hosting.DeepCopy(), hosting.DeepCopy()))

	differentServer := hosting.DeepCopy()
	differentServer.Server = "https://kubernetes.default.svc.evil.example"
	assert.False(t, sameTerminalHostingCluster(differentServer, hosting))

	differentCA := hosting.DeepCopy()
	differentCA.CertificateAuthorityData = []byte("untrusted-ca")
	assert.False(t, sameTerminalHostingCluster(differentCA, hosting))

	insecure := hosting.DeepCopy()
	insecure.InsecureSkipTLSVerify = true
	assert.False(t, sameTerminalHostingCluster(insecure, hosting))
}

func TestWSTerminalDisabledAndRefusals(t *testing.T) {
	store := newTestTerminalStore(t)

	t.Run("disabled flag returns 404", func(t *testing.T) {
		hc := &HeadlampConfig{
			HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{
					KubeConfigStore:       store,
					EnableClusterTerminal: false,
				},
				Cache: cache.New[interface{}](),
			},
		}
		h := newRemainingTestHandler(t, hc)

		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/c1/wsTerminal", nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusNotFound, rec.Code)
	})

	t.Run("local mode requires configured HEADLAMP_BACKEND_TOKEN", func(t *testing.T) {
		t.Setenv("HEADLAMP_BACKEND_TOKEN", "")

		hc := &HeadlampConfig{
			HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{
					KubeConfigStore:       store,
					EnableClusterTerminal: true,
				},
				Cache: cache.New[interface{}](),
			},
		}
		h := newRemainingTestHandler(t, hc)

		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/c1/wsTerminal", nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusForbidden, rec.Code)
	})

	t.Run("unsafe-use-service-account-token is refused with 403", func(t *testing.T) {
		hc := &HeadlampConfig{
			HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{
					KubeConfigStore:              store,
					UseInCluster:                 true,
					UnsafeUseServiceAccountToken: true,
					EnableClusterTerminal:        true,
				},
				Cache: cache.New[interface{}](),
			},
		}
		h := newRemainingTestHandler(t, hc)

		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/c1/wsTerminal", nil)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		assert.Equal(t, http.StatusForbidden, rec.Code)
	})
}

func TestWSTerminalOriginCheck(t *testing.T) {
	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "http://127.0.0.1:4466/wsTerminal", nil)
	req.Host = "127.0.0.1:4466"
	req.Header.Set("Origin", "https://evil.example.com")
	assert.False(t, checkTerminalWebSocketOrigin(req))

	req.Header.Set("Origin", "http://127.0.0.1:4466")
	assert.True(t, checkTerminalWebSocketOrigin(req))

	assert.False(t, checkLocalTerminalWebSocketOrigin(req))
	req.Header.Set("Origin", "null")
	assert.True(t, checkLocalTerminalWebSocketOrigin(req))
	req.Header.Set("Origin", "http://localhost:3000")
	assert.False(t, checkLocalTerminalWebSocketOrigin(req))
	req.Header.Set("Origin", "https://evil.example.com")
	assert.False(t, checkLocalTerminalWebSocketOrigin(req))

	assert.Contains(
		t,
		terminalUpgrader(true).Subprotocols,
		"base64url.headlamp.connection.k8s.io.configured",
	)
}

func TestWSTerminalRouteAcceptsSlashContainingCluster(t *testing.T) {
	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:        "team/cluster",
		KubeContext: &api.Context{Cluster: "cluster", AuthInfo: "user"},
		Cluster:     &api.Cluster{Server: "https://cluster.example"},
		AuthInfo:    &api.AuthInfo{Token: "static-token"},
	}))
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:        "team/../prod",
		KubeContext: &api.Context{Cluster: "dot-cluster", AuthInfo: "dot-user"},
		Cluster:     &api.Cluster{Server: "https://cluster.example"},
		AuthInfo:    &api.AuthInfo{Token: "static-token"},
	}))
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "backend-token")

	hc := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore:       store,
				EnableClusterTerminal: true,
			},
			Cache: cache.New[interface{}](),
		},
	}
	handler := newRemainingTestHandler(t, hc)
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "backend-token")

	req := httptest.NewRequestWithContext(
		context.Background(),
		http.MethodGet,
		"http://localhost/clusters/team%2Fcluster/wsTerminal",
		nil,
	)
	req.Header.Set("Origin", "http://localhost")
	req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "backend-token")

	rec := httptest.NewRecorder()

	handler.ServeHTTP(rec, req)

	assert.NotEqual(t, http.StatusNotFound, rec.Code)
	assert.NotEqual(t, http.StatusForbidden, rec.Code, rec.Body.String())

	dotReq := httptest.NewRequestWithContext(
		context.Background(),
		http.MethodGet,
		"http://localhost/clusters/team%2F..%2Fprod/wsTerminal",
		nil,
	)
	dotReq.Header.Set("Origin", "http://localhost")
	dotReq.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "backend-token")
	dotRec := httptest.NewRecorder() //nolint:wsl_v5 // Header setup precedes recorder creation.

	handler.ServeHTTP(dotRec, dotReq)

	assert.NotEqual(t, http.StatusNotFound, dotRec.Code)
	assert.NotEqual(t, http.StatusForbidden, dotRec.Code, dotRec.Body.String())
}

func TestClusterRouteDecodesEncodedNameExactlyOnce(t *testing.T) {
	for _, cluster := range []string{"team/cluster", ".", "..", "~hl-Lg"} {
		t.Run(cluster, func(t *testing.T) {
			router := mux.NewRouter()
			router.UseEncodedPath()
			router.SkipClean(true)
			router.Use(decodeEncodedRouteVars)
			router.HandleFunc("/clusters/{clusterName:.+}/probe", func(w http.ResponseWriter, r *http.Request) {
				assert.Equal(t, cluster, mux.Vars(r)["clusterName"])
				w.WriteHeader(http.StatusNoContent)
			})

			req := httptest.NewRequestWithContext(
				t.Context(),
				http.MethodGet,
				"/clusters/"+auth.EncodeClusterRouteSegment(cluster)+"/probe",
				nil,
			)
			rec := httptest.NewRecorder()

			router.ServeHTTP(rec, req)

			assert.Equal(t, http.StatusNoContent, rec.Code)
		})
	}
}

func TestEncodedRouteVarsDecodeProxyAndManagementParametersOnce(t *testing.T) {
	router := mux.NewRouter()
	router.UseEncodedPath()
	router.SkipClean(true)
	router.Use(decodeEncodedRouteVars)
	router.HandleFunc(
		"/clusters/{clusterName:.+}/{kind}/{name}",
		func(w http.ResponseWriter, r *http.Request) {
			assert.Equal(t, "team/cluster", mux.Vars(r)["clusterName"])
			assert.Equal(t, "resource type", mux.Vars(r)["kind"])
			assert.Equal(t, "hello world", mux.Vars(r)["name"])
			w.WriteHeader(http.StatusNoContent)
		},
	)

	request := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		"/clusters/team%2Fcluster/resource%20type/hello%20world",
		nil,
	)
	recorder := httptest.NewRecorder()

	router.ServeHTTP(recorder, request)

	assert.Equal(t, http.StatusNoContent, recorder.Code)
}

func TestCacheNormalizationPreservesEncodedClusterBoundary(t *testing.T) {
	request := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		"/headlamp/clusters/team%2Fcluster/api/v1/pods",
		nil,
	)

	cacheRequest, cacheable := normalizeCacheRequest(request, "/headlamp")

	require.True(t, cacheable)
	require.NotNil(t, cacheRequest)
	assert.Equal(t, "/clusters/team%2Fcluster/api/v1/pods", cacheRequest.URL.EscapedPath())
	_, err := k8cache.GenerateKey(cacheRequest.URL, "connection")
	require.NoError(t, err)
}

func TestTerminalProxyRouteAcceptsSlashContainingCluster(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assert.Equal(t, "/api/v1/pods", r.URL.Path)
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:        "team/cluster",
		KubeContext: &api.Context{Cluster: "cluster", AuthInfo: "user"},
		Cluster:     &api.Cluster{Server: upstream.URL},
		AuthInfo:    &api.AuthInfo{Token: "static-token"},
	}))
	hc := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: store},
			Cache:       cache.New[interface{}](),
		},
	}
	handler := newRemainingTestHandler(t, hc)
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "backend-token")

	req := httptest.NewRequestWithContext(
		context.Background(),
		http.MethodGet,
		"http://localhost/terminal-proxy/dGVhbS9jbHVzdGVy/api/v1/pods",
		nil,
	)
	req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "backend-token")

	rec := httptest.NewRecorder()

	handler.ServeHTTP(rec, req)

	assert.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
}

func TestTerminalProxyRejectsUnresolvedSessionAlias(t *testing.T) {
	store := newTestTerminalStore(t)
	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: store},
			Cache:       cache.New[interface{}](),
		},
	}
	cfg.TerminalTokens = terminal.NewSessionTokenStore()

	request := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		"/terminal-proxy/YzE/api/v1/pods",
		nil,
	)
	request.Header.Set("Authorization", "Bearer hlterm_expired")

	recorder := httptest.NewRecorder()
	newRemainingTestHandler(t, cfg).ServeHTTP(recorder, request)

	assert.Equal(t, http.StatusUnauthorized, recorder.Code)
	assert.Contains(t, recorder.Body.String(), "invalid or expired")
}

func TestTerminalValidationPreservesClusterWhitespace(t *testing.T) {
	clusterName := " team cluster "
	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:        clusterName,
		KubeContext: &api.Context{Cluster: clusterName, AuthInfo: clusterName},
		Cluster:     &api.Cluster{Server: "https://cluster.example"},
		AuthInfo:    &api.AuthInfo{Token: "token"},
	}))
	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: store},
		},
	}
	request := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		"/clusters/team%20cluster%20/wsTerminal",
		nil,
	)
	request = mux.SetURLVars(request, map[string]string{"clusterName": clusterName})

	resolvedName, _, ok := cfg.validateTerminalRequest(httptest.NewRecorder(), request)

	assert.True(t, ok)
	assert.Equal(t, clusterName, resolvedName)
}

func dialTestTerminalWS(t *testing.T, srvURL, token string) *websocket.Conn {
	t.Helper()

	wsURL := "ws" + strings.TrimPrefix(srvURL, "http") + "/clusters/c1/wsTerminal"

	headers := http.Header{}
	headers.Set("Origin", "null")
	headers.Set("X-HEADLAMP_BACKEND-TOKEN", token)

	conn, resp, err := websocket.DefaultDialer.Dial(wsURL, headers)
	if err != nil && resp != nil {
		t.Logf("handshake status: %d", resp.StatusCode)
	}

	require.NoError(t, err)

	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}

	t.Cleanup(func() {
		_ = conn.Close()
	})

	return conn
}

func TestWSTerminalLocalSessionEndToEnd(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("local PTY not supported on Windows")
	}

	hc := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore:       newTestTerminalStore(t),
				EnableClusterTerminal: true,
			},
			Cache: cache.New[interface{}](),
		},
	}

	srv := httptest.NewServer(newRemainingTestHandler(t, hc))
	t.Cleanup(srv.Close)

	t.Setenv("HEADLAMP_BACKEND_TOKEN", "local-secret-token")

	conn := dialTestTerminalWS(t, srv.URL, "local-secret-token")

	resizePayload := append([]byte{termChannelResize}, []byte(`{"Width":80,"Height":24}`)...)
	require.NoError(t, conn.WriteMessage(websocket.BinaryMessage, resizePayload))

	cmdPayload := append(
		[]byte{termChannelData},
		[]byte("printf '%s%s\\n' 'WS_TERM_' 'OK'\n")...,
	)
	require.NoError(t, conn.WriteMessage(websocket.BinaryMessage, cmdPayload))

	require.NoError(t, conn.SetReadDeadline(time.Now().Add(3*time.Second)))

	var output strings.Builder

	for !strings.Contains(output.String(), "WS_TERM_OK") {
		_, msg, readErr := conn.ReadMessage()
		require.NoError(t, readErr)

		if len(msg) > 1 && msg[0] == termChannelData {
			output.Write(msg[1:])
		}
	}

	assert.Contains(t, output.String(), "WS_TERM_OK")

	oversized := append([]byte{termChannelData}, make([]byte, termMaxMessageSize)...)
	require.NoError(t, conn.WriteMessage(websocket.BinaryMessage, oversized))

	require.NoError(t, conn.SetReadDeadline(time.Now().Add(3*time.Second)))

	var readErr error
	for readErr == nil {
		_, _, readErr = conn.ReadMessage()
	}
}

func TestNormalizeClusterCredentialsResolvesTerminalSessionToken(t *testing.T) {
	cfg := newCmdTestConfig(t)
	cfg.TerminalTokens = terminal.NewSessionTokenStore()

	sessionTok, err := cfg.TerminalTokens.Issue("real-oidc-token", "c1", "alice", time.Minute)
	require.NoError(t, err)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/terminal-proxy/YzE/api/v1/pods", nil)
	req.Header.Set("Authorization", "Bearer "+sessionTok)

	kCtx := &kubeconfig.Context{Name: "c1"}
	cfg.normalizeClusterCredentials(req, "c1", kCtx)
	assert.Equal(t, "Bearer real-oidc-token", req.Header.Get("Authorization"))

	wsReq := httptest.NewRequestWithContext(
		context.Background(),
		http.MethodGet,
		"/clusters/c1/wsTerminal",
		nil,
	)
	wsReq.Header.Set(
		"Sec-WebSocket-Protocol",
		"base64url.bearer.authorization.k8s.io."+
			base64.RawURLEncoding.EncodeToString([]byte(sessionTok)),
	)
	processWebSocketProtocolHeader(wsReq)
	cfg.normalizeClusterCredentials(wsReq, "c1", kCtx)
	assert.Equal(t, "Bearer "+sessionTok, wsReq.Header.Get("Authorization"))
}

func TestBuildSingleContextKubeconfigPreservesEffectiveProxyAndNamespace(t *testing.T) {
	kContext := &kubeconfig.Context{
		Name: "c1",
		KubeContext: &api.Context{
			Cluster:   "upstream",
			AuthInfo:  "upstream",
			Namespace: "team-a",
		},
		Cluster: &api.Cluster{
			Server:                   "https://kubernetes.internal",
			CertificateAuthorityData: []byte("upstream-ca"),
			TLSServerName:            "kubernetes.internal",
			ProxyURL:                 "http://proxy.local:8080",
		},
		AuthInfo: &api.AuthInfo{ //nolint:gosec,nolintlint // Synthetic stored credentials verify stripping.
			ClientCertificateData: []byte("client-cert"),
			ClientKeyData:         []byte("client-key"),
		},
		OidcConf: &kubeconfig.OidcConfig{
			APIProxy: &kubeconfig.APIProxySettings{
				URL:    "https://proxy.internal/base",
				CACert: "proxy-ca",
			},
		},
	}

	yaml, err := buildSingleContextKubeconfig("c1", kContext, "user-token")
	require.NoError(t, err)

	parsed, err := clientcmd.Load(yaml)
	require.NoError(t, err)
	assert.Equal(t, "https://proxy.internal/base", parsed.Clusters["c1"].Server)
	assert.Equal(t, []byte("proxy-ca"), parsed.Clusters["c1"].CertificateAuthorityData)
	assert.Empty(t, parsed.Clusters["c1"].TLSServerName)
	assert.Equal(t, "http://proxy.local:8080", parsed.Clusters["c1"].ProxyURL)
	assert.Equal(t, "team-a", parsed.Contexts["c1"].Namespace)
	assert.Equal(t, "user-token", parsed.AuthInfos["c1"].Token)
	assert.Empty(t, parsed.AuthInfos["c1"].ClientCertificateData)
	assert.Empty(t, parsed.AuthInfos["c1"].ClientKeyData)
}

func TestTerminalBackendURLUsesConfiguredIssuerAddress(t *testing.T) {
	cfg := newCmdTestConfig(t)
	cfg.ClusterTerminalBackendURL = "https://headlamp-terminal-issuer.ingress.example"
	cfg.BaseURL = "/headlamp/"

	backendURL, err := cfg.terminalBackendURL()
	require.NoError(t, err)
	assert.Equal(t, cfg.ClusterTerminalBackendURL+"/headlamp", backendURL)

	cfg.ClusterTerminalBackendURL = "https://headlamp-terminal-issuer.ingress.example/headlamp"
	backendURL, err = cfg.terminalBackendURL()
	require.NoError(t, err)
	assert.Equal(t, cfg.ClusterTerminalBackendURL, backendURL)

	cfg.ClusterTerminalBackendURL = "https://headlamp-terminal-issuer.ingress.example/headlamp/"
	backendURL, err = cfg.terminalBackendURL()
	require.NoError(t, err)
	assert.Equal(t, strings.TrimRight(cfg.ClusterTerminalBackendURL, "/"), backendURL)

	cfg.ClusterTerminalBackendURL = "https://user:secret@headlamp-terminal-issuer.ingress.example"
	_, err = cfg.terminalBackendURL()
	assert.Error(t, err)

	cfg.ClusterTerminalBackendURL = "https://evil.example/?token=leak"
	_, err = cfg.terminalBackendURL()
	assert.Error(t, err)

	cfg.ClusterTerminalBackendURL = "http://headlamp.internal:4466"
	_, err = cfg.terminalBackendURL()
	assert.Error(t, err)
}

func TestTerminalValidationUsesResolvedRequestContext(t *testing.T) {
	cfg := newCmdTestConfig(t)
	cfg.UseInCluster = true
	cfg.EnableClusterTerminal = true
	cfg.KubeConfigStore = newTestTerminalStore(t)

	requestContext := &kubeconfig.Context{
		Name:        "c1",
		Source:      kubeconfig.DynamicCluster,
		KubeContext: &api.Context{Cluster: "c1", AuthInfo: "c1"},
		Cluster:     &api.Cluster{Server: "https://user-specific.example"},
		AuthInfo:    &api.AuthInfo{Token: "user-token"},
	}
	ctx := context.WithValue(
		context.Background(),
		resolvedClusterContextKey{},
		resolvedClusterContext{key: "c1", context: requestContext},
	)
	req := httptest.NewRequestWithContext(ctx, http.MethodGet, "/clusters/c1/wsTerminal", nil)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "c1"})
	rec := httptest.NewRecorder()

	_, _, ok := cfg.validateTerminalRequest(rec, req)
	assert.False(t, ok)
	assert.Equal(t, http.StatusForbidden, rec.Code)
}

func TestPodTerminalHostAccessUsesRequesterIdentity(t *testing.T) {
	apiServer := newTerminalAuthorizationServer(t, nil)
	context := &kubeconfig.Context{
		Name:   "main",
		Source: kubeconfig.InCluster,
		KubeContext: &api.Context{
			Cluster:  "main",
			AuthInfo: "headlamp-service-account",
		},
		Cluster: &api.Cluster{Server: apiServer.server.URL},
		AuthInfo: &api.AuthInfo{ //nolint:gosec,nolintlint // Synthetic credentials verify requester-only auth.
			Token:                 "headlamp-service-account-token",
			TokenFile:             "/var/run/secrets/service-account",
			ClientCertificateData: []byte("stored-client-certificate"),
			ClientKeyData:         []byte("stored-client-key"),
		},
	}
	cfg := newCmdTestConfig(t)
	cfg.UseInCluster = true
	cfg.ClusterTerminalNamespace = "headlamp-terminals"

	access, err := cfg.authorizePodTerminalHost(
		t.Context(),
		"requester-token",
		context,
	)
	require.NoError(t, err)
	require.NotNil(t, access)
	assert.Equal(t, "requester-token", access.restConfig.BearerToken)
	assert.Empty(t, access.restConfig.BearerTokenFile)
	assert.Empty(t, access.restConfig.CertData)
	assert.Empty(t, access.restConfig.KeyData)
	assert.Empty(t, access.restConfig.Impersonate.UserName)

	_, err = access.client.CoreV1().Pods("headlamp-terminals").Create(
		t.Context(),
		&corev1.Pod{ObjectMeta: metav1.ObjectMeta{GenerateName: "headlamp-term-"}},
		metav1.CreateOptions{},
	)
	require.NoError(t, err)

	apiServer.mu.Lock()
	defer apiServer.mu.Unlock()

	assert.Equal(t, 1, apiServer.createdPods)
	assert.Len(t, apiServer.accessReviews, 4)
	assert.ElementsMatch(t, []authorizationv1.ResourceAttributes{
		{Namespace: "headlamp-terminals", Verb: "create", Resource: "pods"},
		{Namespace: "headlamp-terminals", Verb: "get", Resource: "pods"},
		{Namespace: "headlamp-terminals", Verb: "delete", Resource: "pods"},
		{Namespace: "headlamp-terminals", Verb: "create", Resource: "pods", Subresource: "exec"},
	}, apiServer.accessReviews)

	for _, authorization := range apiServer.authorizations {
		assert.Equal(t, "Bearer requester-token", authorization)
	}
}

func TestPodTerminalHostAccessBindsHostingIdentity(t *testing.T) {
	apiServer := newTerminalAuthorizationServer(t, nil)
	context := &kubeconfig.Context{
		Name:        "main",
		Source:      kubeconfig.InCluster,
		KubeContext: &api.Context{Cluster: "main", AuthInfo: "user"},
		Cluster:     &api.Cluster{Server: apiServer.server.URL},
	}
	cfg := newCmdTestConfig(t)
	cfg.UseInCluster = true

	access, err := cfg.authorizePodTerminalHostForUser(
		t.Context(),
		"mallory",
		"requester-token",
		context,
	)

	assert.Nil(t, access)

	var permissionsErr *podTerminalPermissionsError
	assert.ErrorAs(t, err, &permissionsErr)
	assert.Contains(t, err.Error(), "does not match")
}

func TestPodTerminalHostAccessAllowsVerifiedInventoryPlacement(t *testing.T) {
	apiServer := newTerminalAuthorizationServer(t, nil)
	hosting := &kubeconfig.Context{
		Name:        "main",
		Source:      kubeconfig.InCluster,
		KubeContext: &api.Context{Cluster: "main", AuthInfo: "service-account"},
		Cluster:     &api.Cluster{Server: apiServer.server.URL},
	}
	inventory := &kubeconfig.Context{
		Name:        "inventory-main",
		Source:      kubeconfig.ClusterInventory,
		KubeContext: &api.Context{Cluster: "inventory-main", AuthInfo: "user"},
		Cluster:     hosting.Cluster.DeepCopy(),
	}
	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(hosting))
	require.NoError(t, store.AddContext(inventory))

	cfg := newCmdTestConfig(t)
	cfg.UseInCluster = true
	cfg.KubeConfigStore = store

	access, err := cfg.authorizePodTerminalHostForUser(
		t.Context(),
		"alice",
		"requester-token",
		inventory,
	)

	require.NoError(t, err)
	require.NotNil(t, access)
	assert.Equal(t, "alice", access.identity.Username)
	assert.Equal(t, "requester-token", access.restConfig.BearerToken)
}

func TestPodTerminalHostAccessDeniesMissingPermissions(t *testing.T) {
	for _, denied := range []struct {
		name        string
		verb        string
		subresource string
	}{
		{name: "create pod", verb: "create"},
		{name: "exec pod", verb: "create", subresource: "exec"},
	} {
		t.Run(denied.name, func(t *testing.T) {
			apiServer := newTerminalAuthorizationServer(t,
				func(attribute authorizationv1.ResourceAttributes) bool {
					return attribute.Verb == denied.verb &&
						attribute.Subresource == denied.subresource &&
						attribute.Resource == "pods"
				})
			context := &kubeconfig.Context{
				Name:        "main",
				Source:      kubeconfig.InCluster,
				KubeContext: &api.Context{Cluster: "main", AuthInfo: "user"},
				Cluster:     &api.Cluster{Server: apiServer.server.URL},
				AuthInfo:    &api.AuthInfo{Token: "stored-token"},
			}
			cfg := newCmdTestConfig(t)
			cfg.UseInCluster = true
			cfg.ClusterTerminalNamespace = "headlamp-terminals"

			access, err := cfg.authorizePodTerminalHost(
				t.Context(),
				"requester-token",
				context,
			)

			assert.Nil(t, access)

			var permissionsErr *podTerminalPermissionsError
			assert.ErrorAs(t, err, &permissionsErr)
			assert.Contains(t, err.Error(), denied.verb)

			apiServer.mu.Lock()
			assert.Zero(t, apiServer.createdPods)
			apiServer.mu.Unlock()
		})
	}
}

func TestPodTerminalRejectsNonHostingSources(t *testing.T) {
	for _, source := range []int{
		kubeconfig.KubeConfig,
		kubeconfig.ClusterInventory,
		kubeconfig.DiscoveredCluster,
	} {
		t.Run(fmt.Sprint(source), func(t *testing.T) {
			apiServer := newTerminalAuthorizationServer(t, nil)
			context := &kubeconfig.Context{
				Name:        "remote",
				Source:      source,
				KubeContext: &api.Context{Cluster: "remote", AuthInfo: "user"},
				Cluster:     &api.Cluster{Server: apiServer.server.URL},
				AuthInfo:    &api.AuthInfo{Token: "stored-token"},
			}
			cfg := newCmdTestConfig(t)
			cfg.UseInCluster = true

			request := httptest.NewRequestWithContext(
				t.Context(),
				http.MethodGet,
				"/clusters/remote/wsTerminal",
				nil,
			)
			request.Header.Set("Authorization", "Bearer requester-token")
			username, token, _, authenticated := cfg.authenticateTerminalUser(
				httptest.NewRecorder(),
				request,
				"remote",
				context,
			)
			require.True(t, authenticated)
			assert.Equal(t, "alice", username)
			assert.Equal(t, "requester-token", token)

			access, err := cfg.authorizePodTerminalHost(
				t.Context(),
				"requester-token",
				context,
			)

			assert.Nil(t, access)

			var permissionsErr *podTerminalPermissionsError
			assert.ErrorAs(t, err, &permissionsErr)
			assert.Contains(t, err.Error(), "limited to the in-cluster connection")

			apiServer.mu.Lock()
			assert.Empty(t, apiServer.accessReviews)
			assert.Equal(t, []string{"Bearer requester-token"}, apiServer.authorizations)
			apiServer.mu.Unlock()
		})
	}
}

func TestPodTerminalRequiresRequesterAuthentication(t *testing.T) {
	apiServer := newTerminalAuthorizationServer(t, nil)
	context := &kubeconfig.Context{
		Name:        "main",
		Source:      kubeconfig.InCluster,
		KubeContext: &api.Context{Cluster: "main", AuthInfo: "user"},
		Cluster:     &api.Cluster{Server: apiServer.server.URL},
		AuthInfo:    &api.AuthInfo{Token: "stored-token"},
	}
	cfg := newCmdTestConfig(t)
	cfg.UseInCluster = true
	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/main/wsTerminal", nil)
	recorder := httptest.NewRecorder()

	username, token, reservation, ok := cfg.authenticateTerminalUser(recorder, request, "main", context)

	assert.False(t, ok)
	assert.Empty(t, username)
	assert.Empty(t, token)
	assert.Nil(t, reservation)
	assert.Equal(t, http.StatusUnauthorized, recorder.Code)

	apiServer.mu.Lock()
	assert.Empty(t, apiServer.authorizations)
	apiServer.mu.Unlock()
}

//nolint:funlen // The table verifies the complete pre-upgrade denial matrix.
func TestPodTerminalRouteDeniesBeforeUpgrade(t *testing.T) {
	for _, testCase := range []struct {
		name       string
		source     int
		deny       func(authorizationv1.ResourceAttributes) bool
		authHeader string
		status     int
	}{
		{
			name:       "direct attempt without user authentication",
			source:     kubeconfig.InCluster,
			authHeader: "",
			status:     http.StatusUnauthorized,
		},
		{
			name:   "same cluster denied pod creation",
			source: kubeconfig.InCluster,
			deny: func(attribute authorizationv1.ResourceAttributes) bool {
				return attribute.Verb == "create" && attribute.Subresource == ""
			},
			authHeader: "Bearer requester-token",
			status:     http.StatusForbidden,
		},
		{
			name:       "inventory identity cannot provision on hosting cluster",
			source:     kubeconfig.ClusterInventory,
			authHeader: "Bearer requester-token",
			status:     http.StatusForbidden,
		},
		{
			name:       "discovered identity cannot provision on hosting cluster",
			source:     kubeconfig.DiscoveredCluster,
			authHeader: "Bearer requester-token",
			status:     http.StatusForbidden,
		},
		{
			name:       "remote kubeconfig cannot provision on hosting cluster",
			source:     kubeconfig.KubeConfig,
			authHeader: "Bearer requester-token",
			status:     http.StatusForbidden,
		},
	} {
		t.Run(testCase.name, func(t *testing.T) {
			apiServer := newTerminalAuthorizationServer(t, testCase.deny)
			store := kubeconfig.NewContextStore()
			require.NoError(t, store.AddContext(&kubeconfig.Context{
				Name:        "main",
				Source:      testCase.source,
				KubeContext: &api.Context{Cluster: "main", AuthInfo: "user"},
				Cluster:     &api.Cluster{Server: apiServer.server.URL},
				AuthInfo:    &api.AuthInfo{Token: "stored-token"},
			}))
			cfg := &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						KubeConfigStore:       store,
						UseInCluster:          true,
						EnableClusterTerminal: true,
					},
					Cache: cache.New[interface{}](),
				},
			}
			cfg.TerminalTokens = terminal.NewSessionTokenStore()

			request := httptest.NewRequestWithContext(
				t.Context(),
				http.MethodGet,
				"/clusters/main/wsTerminal",
				nil,
			)
			if testCase.authHeader != "" {
				request.Header.Set("Authorization", testCase.authHeader)
			}

			recorder := httptest.NewRecorder()

			newRemainingTestHandler(t, cfg).ServeHTTP(recorder, request)

			assert.Equal(t, testCase.status, recorder.Code)

			apiServer.mu.Lock()
			assert.Zero(t, apiServer.createdPods)
			apiServer.mu.Unlock()
		})
	}
}

func TestTerminalRevocationForwardsWithoutIssuerCookie(t *testing.T) {
	issuerTokens := terminal.NewSessionTokenStore()
	sessionToken, err := issuerTokens.Issue("user-token", "team/cluster", "alice", time.Minute)
	require.NoError(t, err)

	issuer := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assert.Equal(t, "Bearer user-token", r.Header.Get("Authorization"))
		issuerTokens.RevokeUserSessions("user-token", "team/cluster")
		w.WriteHeader(http.StatusOK)
	}))
	defer issuer.Close()

	certFile := filepath.Join(t.TempDir(), "issuer-ca.pem")
	certPEM := pem.EncodeToMemory(&pem.Block{
		Type:  "CERTIFICATE",
		Bytes: issuer.Certificate().Raw,
	})
	require.NoError(t, os.WriteFile(certFile, certPEM, 0o600))
	keyFile := filepath.Join(t.TempDir(), "issuer.key")
	require.NoError(t, os.WriteFile(keyFile, []byte("shared-issuer-key"), 0o600))

	cfg := newCmdTestConfig(t)
	cfg.ClusterTerminalCACertFile = certFile
	cfg.ClusterTerminalBackendURL = "https://receiver-replica.example"
	cfg.ClusterTerminalTrustedIssuerURLs = issuer.URL
	cfg.ClusterTerminalIssuerSigningKeyFile = keyFile
	cfg.TerminalTokens = terminal.NewSessionTokenStore()

	req := httptest.NewRequestWithContext(
		context.Background(),
		http.MethodPost,
		"/clusters/team/cluster/set-token",
		nil,
	)
	require.NoError(t, cfg.revokeCurrentTokenRotation(req, "team/cluster", "user-token"))

	_, ok := issuerTokens.Resolve(sessionToken, "team/cluster")
	assert.False(t, ok)
}

func TestInternalTerminalRevocationDoesNotRebroadcast(t *testing.T) {
	keyFile := filepath.Join(t.TempDir(), "issuer.key")
	require.NoError(t, os.WriteFile(keyFile, []byte("shared-issuer-key"), 0o600))

	cfg := newCmdTestConfig(t)
	cfg.ClusterTerminalTrustedIssuerURLs = "https://unreachable.example"
	cfg.ClusterTerminalIssuerSigningKeyFile = keyFile
	cfg.TerminalTokens = terminal.NewSessionTokenStore()
	require.NoError(t, cfg.Cache.Set(t.Context(), "oidc-current-token-user-token", "current-token"))
	require.NoError(t, cfg.Cache.Set(t.Context(), "oidc-previous-token-current-token", "user-token"))

	alias, err := cfg.TerminalTokens.Issue("user-token", "c1", "alice", time.Minute)
	require.NoError(t, err)

	payload := []byte(`{"token":null,"revocationTokens":["user-token","current-token"]}`)
	req := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		"/clusters/c1/set-token",
		strings.NewReader(string(payload)),
	)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "c1"})
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer user-token")
	req.Header.Set("X-Headlamp-Internal-Terminal-Revoke", "1")
	req.Header.Set(
		"X-Headlamp-Terminal-Revocation-Signature",
		signTerminalRevocation([]byte("shared-issuer-key"), payload),
	)

	rec := httptest.NewRecorder()

	cfg.handleSetToken(rec, req)

	assert.Equal(t, http.StatusOK, rec.Code)

	_, ok := cfg.TerminalTokens.Resolve(alias, "c1")
	assert.False(t, ok)
	assert.True(t, auth.IsTokenLineageRevokedForCluster(t.Context(), cfg.Cache, "c1", "user-token"))
	assert.True(t, auth.IsTokenLineageRevokedForCluster(t.Context(), cfg.Cache, "c1", "current-token"))
	assert.Equal(t, "current-token", auth.ResolveCurrentToken(t.Context(), cfg.Cache, "user-token"))
}

func TestTerminalRevocationUsesProxyAuthToken(t *testing.T) {
	cfg := newCmdTestConfig(t)
	cfg.ProxyAuthEnabled = true
	cfg.ProxyAuthTokenHeader = "X-Proxy-Token"
	cfg.TerminalTokens = terminal.NewSessionTokenStore()
	alias, err := cfg.TerminalTokens.Issue("proxy-user-token", "c1", "alice", time.Minute)
	require.NoError(t, err)

	req := httptest.NewRequestWithContext(
		context.Background(),
		http.MethodPost,
		"/clusters/c1/set-token",
		nil,
	)
	req.Header.Set("X-Proxy-Token", "proxy-user-token")

	require.NoError(t, cfg.revokeCurrentTokenRotation(req, "c1", ""))
	_, ok := cfg.TerminalTokens.Resolve(alias, "c1")
	assert.False(t, ok)
}

func TestSameTokenReloginDoesNotRestorePrelogoutReservation(t *testing.T) {
	cfg := newCmdTestConfig(t)
	cfg.TerminalTokens = terminal.NewSessionTokenStore()
	reservation, ok := cfg.TerminalTokens.ReserveSession("alice", "user-token", "c1")
	require.True(t, ok)
	cfg.TerminalTokens.RevokeUserSessions("user-token", "c1")

	req := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		"/clusters/c1/set-token",
		strings.NewReader(`{"token":"user-token","skipCookie":true}`),
	)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "c1"})
	req.Header.Set("Content-Type", "application/json")

	rec := httptest.NewRecorder()

	cfg.handleSetToken(rec, req)

	assert.Equal(t, http.StatusOK, rec.Code)

	for _, cookie := range rec.Result().Cookies() {
		assert.Negative(t, cookie.MaxAge)
	}

	_, err := cfg.TerminalTokens.IssueReserved(reservation, time.Minute)
	assert.Error(t, err)

	reloggedReservation, reserved := cfg.TerminalTokens.ReserveSession(
		"alice",
		"user-token",
		"c1",
	)
	require.True(t, reserved)

	_, err = cfg.TerminalTokens.IssueReserved(reloggedReservation, time.Minute)
	assert.NoError(t, err)

	cfg.TerminalTokens.Release("alice", "user-token", "c1")
	cfg.TerminalTokens.Release("alice", "user-token", "c1")
}

func TestTerminalRevocationInvalidatesCompleteRotationLineage(t *testing.T) {
	cfg := newCmdTestConfig(t)
	ctx := context.Background()
	require.NoError(t, cfg.Cache.Set(ctx, "oidc-current-token-old-token", "new-token"))
	require.NoError(t, cfg.Cache.Set(ctx, "oidc-previous-token-new-token", "old-token"))

	req := httptest.NewRequestWithContext(
		ctx,
		http.MethodPost,
		"/clusters/c1/set-token",
		nil,
	)

	require.NoError(t, cfg.revokeCurrentTokenRotation(req, "c1", "old-token"))
	assert.Equal(t, "new-token", auth.ResolveCurrentToken(ctx, cfg.Cache, "old-token"))
	assert.True(t, auth.IsTokenLineageRevokedForCluster(ctx, cfg.Cache, "c1", "old-token"))
	assert.True(t, auth.IsTokenLineageRevokedForCluster(ctx, cfg.Cache, "c1", "new-token"))
	assert.False(t, auth.IsTokenLineageRevokedForCluster(ctx, cfg.Cache, "other", "new-token"))

	require.NoError(t, cfg.revokeCurrentTokenRotation(req, "c1", "new-token"))
	assert.True(t, auth.IsTokenLineageRevokedForCluster(ctx, cfg.Cache, "c1", "new-token"))
}

func TestMigrateAuthCookieReissuesChunksAtEncodedPath(t *testing.T) {
	cfg := newCmdTestConfig(t)
	cfg.SessionTTL = 3600
	cluster := "team/cluster"
	req := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		"/clusters/team/cluster/migrate-auth",
		nil,
	)
	req = mux.SetURLVars(req, map[string]string{"clusterName": cluster})
	firstChunk := strings.Repeat("a", 3800)
	secondChunk := strings.Repeat("b", 100)

	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-teamcluster.0",
		Value:    firstChunk,
		Secure:   true,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	})
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-teamcluster.1",
		Value:    secondChunk,
		Secure:   true,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	})

	rec := httptest.NewRecorder()

	cfg.handleMigrateAuthCookie(rec, req)

	assert.Equal(t, http.StatusNoContent, rec.Code)
	cookies := rec.Result().Cookies()
	require.GreaterOrEqual(t, len(cookies), 2)
	assert.Equal(t, "1", rec.Header().Get("X-Headlamp-Auth-Migrated"))
	assert.Equal(t, "/clusters/team%2Fcluster", cookies[0].Path)
	assert.Equal(t, firstChunk, cookies[0].Value)
	assert.Equal(t, secondChunk, cookies[1].Value)
}

func TestMigrateAuthCookiePreservesEncodedClusterIdentity(t *testing.T) {
	cfg := newCmdTestConfig(t)
	req := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		"/clusters/prod%2Fblue/migrate-auth",
		strings.NewReader(`{"cluster":"prod%2Fblue"}`),
	)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "prod/blue"})
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-prod2Fblue.0",
		Value:    "token",
		Secure:   true,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	})

	rec := httptest.NewRecorder()

	cfg.handleMigrateAuthCookie(rec, req)

	assert.Equal(t, http.StatusNoContent, rec.Code)
	require.NotEmpty(t, rec.Result().Cookies())
	assert.Equal(t, "/clusters/prod%252Fblue", rec.Result().Cookies()[0].Path)
}

func TestMigrateAuthCookieRejectsAmbiguousParentCookie(t *testing.T) {
	cfg := newCmdTestConfig(t)
	req := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		"/clusters/prod/@@/migrate-auth",
		strings.NewReader(`{"cluster":"prod/@@"}`),
	)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "prod/@@"})
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-prod.0",
		Value:    "parent-token",
		Secure:   true,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	})

	rec := httptest.NewRecorder()

	cfg.handleMigrateAuthCookie(rec, req)

	assert.Equal(t, http.StatusConflict, rec.Code)
	assert.Empty(t, rec.Result().Cookies())
}

func TestMigrateAuthCookieIgnoresAbsentAmbiguousCookie(t *testing.T) {
	cfg := newCmdTestConfig(t)
	req := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		"/clusters/prod/@@/migrate-auth",
		strings.NewReader(`{"cluster":"prod/@@"}`),
	)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "prod/@@"})
	rec := httptest.NewRecorder()

	cfg.handleMigrateAuthCookie(rec, req)

	assert.Equal(t, http.StatusNoContent, rec.Code)
	assert.Empty(t, rec.Result().Cookies())
}

func TestHasAuthCookieAcceptsOpaqueCanonicalToken(t *testing.T) {
	cfg := newCmdTestConfig(t)
	req := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		"/clusters/prod%2F@@/has-auth-cookie",
		nil,
	)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "prod/@@"})
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-prod.0",
		Value:    "opaque-token",
		Secure:   true,
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
	})

	rec := httptest.NewRecorder()

	cfg.handleHasAuthCookie(rec, req)

	assert.Equal(t, http.StatusNoContent, rec.Code)
}

func TestHasAuthCookieReportsMissingCanonicalToken(t *testing.T) {
	cfg := newCmdTestConfig(t)
	req := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodGet,
		"/clusters/prod%2F@@/has-auth-cookie",
		nil,
	)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "prod/@@"})
	rec := httptest.NewRecorder()

	cfg.handleHasAuthCookie(rec, req)

	assert.Equal(t, http.StatusUnauthorized, rec.Code)
}

func TestMigrateAuthCookieRejectsDeepAmbiguousParentCookie(t *testing.T) {
	cfg := newCmdTestConfig(t)
	req := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		"/clusters/team/prod/@@/migrate-auth",
		strings.NewReader(`{"cluster":"team/prod/@@"}`),
	)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "team/prod/@@"})
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-teamprod.0",
		Value:    "parent-token",
		Secure:   true,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	})

	rec := httptest.NewRecorder()

	cfg.handleMigrateAuthCookie(rec, req)

	assert.Equal(t, http.StatusConflict, rec.Code)
	assert.Empty(t, rec.Result().Cookies())
}

func TestMigrateAuthCookieRejectsRouteAndPayloadMismatch(t *testing.T) {
	cfg := newCmdTestConfig(t)
	req := httptest.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		"/clusters/safe/migrate-auth",
		strings.NewReader(`{"cluster":"victim/cluster"}`),
	)
	req = mux.SetURLVars(req, map[string]string{"clusterName": "safe"})
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-victimcluster.0",
		Value:    "victim-token",
		Secure:   true,
		HttpOnly: true,
		SameSite: http.SameSiteLaxMode,
	})

	rec := httptest.NewRecorder()

	cfg.handleMigrateAuthCookie(rec, req)

	assert.Equal(t, http.StatusBadRequest, rec.Code)
	assert.Empty(t, rec.Result().Cookies())
}

func TestOIDCMiddlewareResolvesTerminalAliasBeforeExpiryHandling(t *testing.T) {
	cfg := newCmdTestConfig(t)
	cfg.TerminalTokens = terminal.NewSessionTokenStore()

	alias, err := cfg.TerminalTokens.Issue("underlying-user-token", "c1", "alice", time.Minute)
	require.NoError(t, err)

	var gotAuthorization string

	handler := cfg.OIDCTokenRefreshMiddleware(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		gotAuthorization = r.Header.Get("Authorization")
	}))
	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/terminal-proxy/YzE/api/v1/pods", nil)
	req.Header.Set("Authorization", "Bearer "+alias)
	handler.ServeHTTP(httptest.NewRecorder(), req)

	assert.Equal(t, "Bearer underlying-user-token", gotAuthorization)

	gotAuthorization = ""
	proxyReq := httptest.NewRequestWithContext(
		context.Background(),
		http.MethodGet,
		"/terminal-proxy/YzE/api/v1/pods",
		nil,
	)
	proxyReq.Header.Set("Authorization", "Bearer "+alias)
	handler.ServeHTTP(httptest.NewRecorder(), proxyReq)
	assert.Equal(t, "Bearer underlying-user-token", gotAuthorization)

	terminalReq := httptest.NewRequestWithContext(
		context.Background(),
		http.MethodGet,
		"/clusters/c1/wsTerminal",
		nil,
	)
	terminalReq.Header.Set("Authorization", "Bearer "+alias)

	terminalRec := httptest.NewRecorder()
	handler.ServeHTTP(terminalRec, terminalReq)

	assert.Equal(t, http.StatusUnauthorized, terminalRec.Code)
}
