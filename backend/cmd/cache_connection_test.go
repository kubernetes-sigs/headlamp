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

package main

import (
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/mux"
	inventorymetadata "github.com/kubernetes-sigs/headlamp/backend/pkg/clusterinventory/metadata"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/k8cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	authorizationv1 "k8s.io/api/authorization/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/tools/clientcmd/api"
)

func newCacheConnectionServer(
	t *testing.T, pod, token string, before func(*http.Request),
) (*httptest.Server, *atomic.Int32) {
	t.Helper()

	podRequests := &atomic.Int32{}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")

		allowed := r.Header.Get("Authorization") == "Bearer "+token
		if strings.Contains(r.Header.Get("Accept"), "as=PartialObjectMetadata") {
			if !allowed {
				http.Error(w, "denied", http.StatusForbidden)
				return
			}

			serveMetadataListWatch(w, r, nil)

			return
		}

		if before != nil {
			before(r)
		}

		switch {
		case strings.HasSuffix(r.URL.Path, "/selfsubjectaccessreviews"):
			writeAccessReview(w, allowed)
		case r.URL.Path == "/api/v1/pods":
			if !allowed {
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte(`{"kind":"Status","status":"Failure","reason":"Forbidden"}`))

				return
			}

			podRequests.Add(1)

			_ = json.NewEncoder(w).Encode(corev1.PodList{
				TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "PodList"},
				Items:    []corev1.Pod{{ObjectMeta: metav1.ObjectMeta{Name: pod}}},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(server.Close)

	return server, podRequests
}

// serveMetadataListWatch answers the metadata list that seeds a shared cache
// watch, then holds a watch open until the client disconnects.
func serveMetadataListWatch(w http.ResponseWriter, r *http.Request, onWatch func()) {
	w.Header().Set("Content-Type", "application/json")

	if r.URL.Query().Get("watch") == "true" {
		if onWatch != nil {
			onWatch()
		}

		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		<-r.Context().Done()

		return
	}

	_, _ = w.Write([]byte(`{"apiVersion":"meta.k8s.io/v1","kind":"PartialObjectMetadataList",` +
		`"metadata":{"resourceVersion":"1"},"items":[]}`))
}

func writeAccessReview(w http.ResponseWriter, allowed bool) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(authorizationv1.SelfSubjectAccessReview{
		TypeMeta: metav1.TypeMeta{APIVersion: "authorization.k8s.io/v1", Kind: "SelfSubjectAccessReview"},
		Status:   authorizationv1.SubjectAccessReviewStatus{Allowed: allowed},
	})
}

func cacheConnectionContext(t *testing.T, server *httptest.Server, source int) *kubeconfig.Context {
	t.Helper()

	kContext := &kubeconfig.Context{
		Name: "cache-switch", ClusterID: "stable-cluster-id", Source: source,
		KubeContext: &api.Context{Cluster: "cache-switch", AuthInfo: "cache-switch"},
		Cluster: &api.Cluster{
			Server: server.URL,
			CertificateAuthorityData: pem.EncodeToMemory(&pem.Block{
				Type: "CERTIFICATE", Bytes: server.Certificate().Raw,
			}),
		},
		AuthInfo: &api.AuthInfo{}, OidcConf: &kubeconfig.OidcConfig{ClientID: "headlamp"},
	}
	require.NoError(t, kContext.SetupProxy())

	return kContext
}

func cacheConnectionRouter(t *testing.T, kContext *kubeconfig.Context) (*HeadlampConfig, *mux.Router) {
	t.Helper()
	resetCacheMiddlewareTestState()
	t.Cleanup(resetCacheMiddlewareTestState)

	cfg := newDrainAuthConfig(t, kContext)
	cfg.CacheEnabled = true
	router := mux.NewRouter()
	handleClusterAPI(cfg, router)

	return cfg, router
}

func cacheConnectionRequest(t *testing.T, router http.Handler, method, token string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequestWithContext(t.Context(), method, "/clusters/cache-switch/api/v1/pods", nil)
	req.Header.Set("Authorization", "Bearer "+token)

	response := httptest.NewRecorder()
	router.ServeHTTP(response, req)

	return response
}

func TestCacheConnectionReplacement(t *testing.T) {
	for _, source := range []int{kubeconfig.ClusterInventory, kubeconfig.DiscoveredCluster, kubeconfig.KubeConfig} {
		t.Run(fmt.Sprint(source), func(t *testing.T) {
			oldServer, _ := newCacheConnectionServer(t, "old-pod", "old-user", nil)
			newServer, newRequests := newCacheConnectionServer(t, "new-pod", "new-user", nil)
			oldContext := cacheConnectionContext(t, oldServer, source)
			cfg, router := cacheConnectionRouter(t, oldContext)
			setupKubeConfigStoreWatcher(cfg.KubeConfigStore, cfg.ClientsetCache)

			require.Equal(t, http.StatusOK, cacheConnectionRequest(t, router, http.MethodGet, "old-user").Code)
			requireCachedResource(t, router, "/api/v1/pods", "old-user", "")

			newContext := cacheConnectionContext(t, newServer, source)
			require.NoError(t, cfg.KubeConfigStore.AddContext(newContext))

			first := cacheConnectionRequest(t, router, http.MethodGet, "new-user")
			require.Equal(t, http.StatusOK, first.Code, first.Body.String())
			require.Contains(t, first.Body.String(), "new-pod")
			require.NotContains(t, first.Body.String(), "old-pod")
			require.Empty(t, first.Header().Get("X-HEADLAMP-CACHE"))

			denied := cacheConnectionRequest(t, router, http.MethodGet, "old-user")
			require.Equal(t, http.StatusForbidden, denied.Code, denied.Body.String())
			require.NotContains(t, denied.Body.String(), "new-pod")
			requireCachedResource(t, router, "/api/v1/pods", "new-user", "")

			requestsAfterHit := newRequests.Load()

			oldScope, err := k8cache.ContextCacheKey(oldContext.Name, oldContext)
			require.NoError(t, err)
			oldKey, err := k8cache.GenerateKey(&url.URL{Path: "/api/v1/pods"}, oldScope)
			require.NoError(t, err)
			require.Eventually(t, func() bool {
				_, err := k8sResponseCache.Get(t.Context(), oldKey)
				return err != nil
			}, 3*time.Second, 10*time.Millisecond, "context notifications should purge the old connection")
			requireCachedResource(t, router, "/api/v1/pods", "new-user", "")
			require.Equal(t, requestsAfterHit, newRequests.Load())
		})
	}
}

func TestCacheConnectionReplacementDuringRequest(t *testing.T) {
	for _, phase := range []string{"authorization", "response", "mutation"} {
		t.Run(phase, func(t *testing.T) {
			started, release := make(chan struct{}), make(chan struct{})

			var unblock sync.Once
			defer unblock.Do(func() { close(release) })

			oldServer, _ := newCacheConnectionServer(t, "old-pod", "shared-user", func(r *http.Request) {
				block := phase == "authorization" && strings.HasSuffix(r.URL.Path, "/selfsubjectaccessreviews") ||
					phase == "response" && r.URL.Path == "/api/v1/pods" ||
					phase == "mutation" && r.Method == http.MethodPost
				if block {
					close(started)
					<-release
				}
			})
			newServer, newRequests := newCacheConnectionServer(t, "new-pod", "shared-user", nil)
			cfg, router := cacheConnectionRouter(t, cacheConnectionContext(t, oldServer, kubeconfig.ClusterInventory))

			method := http.MethodGet
			if phase == "mutation" {
				method = http.MethodPost
			}

			finished := make(chan *httptest.ResponseRecorder, 1)
			go func() { finished <- cacheConnectionRequest(t, router, method, "shared-user") }()

			select {
			case <-started:
			case <-time.After(5 * time.Second):
				t.Fatal("old request did not reach the synchronization point")
			}

			require.NoError(t, cfg.KubeConfigStore.AddContext(cacheConnectionContext(t, newServer, kubeconfig.ClusterInventory)))
			fresh := cacheConnectionRequest(t, router, http.MethodGet, "shared-user")
			require.Equal(t, http.StatusOK, fresh.Code, fresh.Body.String())
			require.Contains(t, fresh.Body.String(), "new-pod")

			unblock.Do(func() { close(release) })

			select {
			case old := <-finished:
				require.Equal(t, http.StatusOK, old.Code, old.Body.String())
				require.Contains(t, old.Body.String(), "old-pod", "an in-flight request must keep its original connection")
			case <-time.After(5 * time.Second):
				t.Fatal("old request did not finish")
			}

			cached := requireCachedResource(t, router, "/api/v1/pods", "shared-user", "")
			assert.Contains(t, cached.Body.String(), "new-pod")
			assert.NotContains(t, cached.Body.String(), "old-pod")

			requestsAfterHit := newRequests.Load()
			response := cacheConnectionRequest(t, router, http.MethodGet, "shared-user")
			require.Equal(t, "true", response.Header().Get("X-HEADLAMP-CACHE"))
			assert.Equal(t, requestsAfterHit, newRequests.Load())
		})
	}
}

func TestCacheDisconnectRejectsCanceledAuthorization(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	server, podRequests := newCacheConnectionServer(t, "private-pod", "shared-user", func(r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/selfsubjectaccessreviews") {
			close(started)
			<-release
		}
	})
	kContext := cacheConnectionContext(t, server, kubeconfig.ClusterInventory)
	cfg, router := cacheConnectionRouter(t, kContext)
	connection, err := k8cache.ContextCacheKey(kContext.Name, kContext)
	require.NoError(t, err)

	finished := make(chan *httptest.ResponseRecorder, 1)
	go func() { finished <- cacheConnectionRequest(t, router, http.MethodGet, "shared-user") }()

	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("authorization request did not start")
	}

	k8cache.DisconnectContextForToken(connection, "shared-user", cfg.ClientsetCache)
	close(release)

	select {
	case response := <-finished:
		assert.Equal(t, http.StatusConflict, response.Code, response.Body.String())
		assert.Zero(t, podRequests.Load())
	case <-time.After(5 * time.Second):
		t.Fatal("canceled authorization request did not finish")
	}
}

func TestCacheConnectionTLSChange(t *testing.T) {
	server, requests := newCacheConnectionServer(t, "private-pod", "user", nil)
	kContext := cacheConnectionContext(t, server, kubeconfig.ClusterInventory)
	cfg, router := cacheConnectionRouter(t, kContext)
	require.Equal(t, http.StatusOK, cacheConnectionRequest(t, router, http.MethodGet, "user").Code)

	replacement := kContext.Copy()
	replacement.Cluster.TLSServerName = "different-cluster.invalid"
	require.NoError(t, replacement.SetupProxy())
	require.NoError(t, cfg.KubeConfigStore.AddContext(replacement))

	response := cacheConnectionRequest(t, router, http.MethodGet, "user")
	assert.Equal(t, http.StatusBadGateway, response.Code, response.Body.String())
	assert.NotContains(t, response.Body.String(), "private-pod")
	assert.Empty(t, response.Header().Get("X-HEADLAMP-CACHE"))
	assert.EqualValues(t, 1, requests.Load())
}

func TestCacheConnectionMetadataUpdate(t *testing.T) {
	server, requests := newCacheConnectionServer(t, "pod", "user", nil)
	kContext := cacheConnectionContext(t, server, kubeconfig.ClusterInventory)
	cfg, router := cacheConnectionRouter(t, kContext)
	require.Equal(t, http.StatusOK, cacheConnectionRequest(t, router, http.MethodGet, "user").Code)

	requireCachedResource(t, router, "/api/v1/pods", "user", "")
	requests.Store(0)

	replacement := kContext.Copy()
	replacement.ClusterInventory = &inventorymetadata.Metadata{Version: &inventorymetadata.Version{Kubernetes: "v1.35.0"}}
	require.NoError(t, replacement.SetupProxy())
	require.NoError(t, cfg.KubeConfigStore.AddContext(replacement))

	response := cacheConnectionRequest(t, router, http.MethodGet, "user")
	assert.Equal(t, http.StatusOK, response.Code, response.Body.String())
	assert.Equal(t, "true", response.Header().Get("X-HEADLAMP-CACHE"))
	assert.Zero(t, requests.Load())
}

func TestCacheConnectionConfiguredCredentialsChange(t *testing.T) {
	server, _ := newCacheConnectionServer(t, "private-pod", "allowed", nil)
	kContext := cacheConnectionContext(t, server, kubeconfig.KubeConfig)
	kContext.AuthInfo.Token = "allowed"
	require.NoError(t, kContext.SetupProxy())
	cfg, router := cacheConnectionRouter(t, kContext)

	require.Equal(t, http.StatusOK, cacheResourceRequest(t, router, "/api/v1/pods", "", "", "").Code)

	replacement := kContext.Copy()
	replacement.AuthInfo.Token = "denied"
	require.NoError(t, replacement.SetupProxy())
	require.NoError(t, cfg.KubeConfigStore.AddContext(replacement))

	response := cacheResourceRequest(t, router, "/api/v1/pods", "", "", "")
	assert.Equal(t, http.StatusForbidden, response.Code, response.Body.String())
	assert.NotContains(t, response.Body.String(), "private-pod")
}

func TestCacheConnectionIdentityFailureBypassesCache(t *testing.T) {
	resetCacheMiddlewareTestState()
	t.Cleanup(resetCacheMiddlewareTestState)

	kContext := &kubeconfig.Context{
		Name: "cache-switch", Cluster: &api.Cluster{Server: "https://example.com"},
		AuthInfo: &api.AuthInfo{Exec: &api.ExecConfig{
			Config: &runtime.Unknown{Raw: []byte(`{"credential":"secret"`)},
		}},
	}
	_, err := k8cache.ContextCacheKey(kContext.Name, kContext)
	require.Error(t, err)
	require.NotContains(t, err.Error(), "secret")

	cfg := newDrainAuthConfig(t, kContext)
	cfg.CacheEnabled = true

	var forwarded int

	router := mux.NewRouter()
	router.PathPrefix("/clusters/{clusterName}/{api:.*}").Handler(CacheMiddleWare(cfg)(
		http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, resolved, err := cfg.getContextWithWebSocketFallback(r, kContext.Name)
			assert.NoError(t, err)
			assert.Same(t, kContext, resolved)

			forwarded++
			_, _ = w.Write([]byte("uncached"))
		}),
	))

	for range 2 {
		response := cacheConnectionRequest(t, router, http.MethodGet, "user")
		assert.Equal(t, http.StatusOK, response.Code)
		assert.Equal(t, "uncached", response.Body.String())
		assert.Empty(t, response.Header().Get("X-HEADLAMP-CACHE"))
	}

	assert.Equal(t, 2, forwarded)
	entries, err := k8sResponseCache.GetAll(t.Context(), nil)
	require.NoError(t, err)
	assert.Empty(t, entries)
}

func TestCacheMiddlewareWithBaseURL(t *testing.T) {
	for _, baseURL := range []string{"/headlamp", ""} {
		name := "default-base-url"
		if baseURL != "" {
			name = "prefixed-base-url"
		}

		t.Run(name, func(t *testing.T) {
			runCacheMiddlewareBaseURLTest(t, name, baseURL)
		})
	}
}

type baseURLForwardedReq struct {
	method string
	path   string
}

type baseURLCacheHarness struct {
	t           *testing.T
	router      *mux.Router
	podRequests *atomic.Int32
	reqPath     string

	mu        sync.Mutex
	forwarded []baseURLForwardedReq
}

func newBaseURLCacheHarness(t *testing.T, baseURL string) *baseURLCacheHarness {
	t.Helper()

	server, podRequests := newCacheConnectionServer(t, "base-url-pod", "user", nil)
	kContext := cacheConnectionContext(t, server, kubeconfig.ClusterInventory)

	resetCacheMiddlewareTestState()
	t.Cleanup(resetCacheMiddlewareTestState)

	cfg := newDrainAuthConfig(t, kContext)
	cfg.BaseURL = baseURL
	cfg.CacheEnabled = true

	baseRoute := mux.NewRouter()
	subrouter := baseRoute

	if baseURL != "" {
		subrouter = baseRoute.PathPrefix(baseURL).Subrouter()
	}

	h := &baseURLCacheHarness{
		t:           t,
		router:      baseRoute,
		podRequests: podRequests,
		reqPath:     baseURL + "/clusters/cache-switch/api/v1/pods",
	}

	downstreamSpy := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.mu.Lock()
		h.forwarded = append(h.forwarded, baseURLForwardedReq{method: r.Method, path: r.URL.Path})
		h.mu.Unlock()

		clusterRequestHandler(cfg).ServeHTTP(w, r)
	})
	subrouter.PathPrefix("/clusters/{clusterName}/{api:.*}").Handler(
		cfg.authenticatedHandler(CacheMiddleWare(cfg)(downstreamSpy)),
	)

	return h
}

func (h *baseURLCacheHarness) getForwarded() []baseURLForwardedReq {
	h.mu.Lock()
	defer h.mu.Unlock()

	out := make([]baseURLForwardedReq, len(h.forwarded))
	copy(out, h.forwarded)

	return out
}

func (h *baseURLCacheHarness) doReqWithToken(method, token string) *httptest.ResponseRecorder {
	h.t.Helper()

	req := httptest.NewRequestWithContext(h.t.Context(), method, h.reqPath, nil)
	req.Header.Set("Authorization", "Bearer "+token)

	rec := httptest.NewRecorder()
	h.router.ServeHTTP(rec, req)

	return rec
}

func (h *baseURLCacheHarness) doReq(method string) *httptest.ResponseRecorder {
	h.t.Helper()

	return h.doReqWithToken(method, "user")
}

func (h *baseURLCacheHarness) seedCache(name string) {
	h.t.Helper()

	// Poll until the shared watch is ready and a GET is served from cache.
	var (
		cachedResp *httptest.ResponseRecorder
		attempts   int32
	)

	if !assert.Eventually(h.t, func() bool {
		attempts++
		cachedResp = h.doReq(http.MethodGet)

		return cachedResp.Code == http.StatusOK && cachedResp.Header().Get("X-HEADLAMP-CACHE") == "true"
	}, 2*time.Second, 20*time.Millisecond) {
		h.t.Fatalf(
			"expected %s GET to be cached (attempts=%d, podRequests=%d, lastStatus=%d, lastCacheHeader=%q)",
			name, attempts, h.podRequests.Load(), cachedResp.Code, cachedResp.Header().Get("X-HEADLAMP-CACHE"),
		)
	}
}

func (h *baseURLCacheHarness) assertCacheHit(
	requestsAfterSeed int32, forwardedAfterSeed []baseURLForwardedReq,
) {
	h.t.Helper()

	hit := h.doReq(http.MethodGet)
	require.Equal(h.t, http.StatusOK, hit.Code)
	assert.Equal(h.t, "true", hit.Header().Get("X-HEADLAMP-CACHE"))
	assert.Equal(h.t, requestsAfterSeed, h.podRequests.Load())
	assert.Equal(h.t, forwardedAfterSeed, h.getForwarded())
}

func (h *baseURLCacheHarness) assertDeniedUserForbidden(
	requestsAfterSeed int32, forwardedAfterSeed []baseURLForwardedReq,
) {
	h.t.Helper()

	// A denied user requesting the warmed shared-cache entry must receive 403
	// without exposing payload or hitting upstream.
	denied := h.doReqWithToken(http.MethodGet, "denied-user")
	require.Equal(h.t, http.StatusForbidden, denied.Code, denied.Body.String())
	assert.NotContains(h.t, denied.Body.String(), "base-url-pod")
	assert.Equal(h.t, requestsAfterSeed, h.podRequests.Load())
	assert.Equal(h.t, forwardedAfterSeed, h.getForwarded())
}

func (h *baseURLCacheHarness) assertMutationInvalidatesAndRefreshes(
	requestsAfterSeed int32, forwardedAfterSeed []baseURLForwardedReq,
) {
	h.t.Helper()

	// A mutation request must invalidate the cached GET and be forwarded
	// exactly once with the original path.
	mut := h.doReq(http.MethodPost)
	require.Equal(h.t, http.StatusOK, mut.Code)

	forwardedAfterMut := h.getForwarded()
	require.Len(h.t, forwardedAfterMut, len(forwardedAfterSeed)+1)
	assert.Equal(
		h.t,
		baseURLForwardedReq{method: http.MethodPost, path: h.reqPath},
		forwardedAfterMut[len(forwardedAfterMut)-1],
	)

	afterMut := h.doReq(http.MethodGet)
	require.Equal(h.t, http.StatusOK, afterMut.Code)
	assert.Empty(h.t, afterMut.Header().Get("X-HEADLAMP-CACHE"))
	assert.Greater(h.t, h.podRequests.Load(), requestsAfterSeed)

	forwardedAfterRefresh := h.getForwarded()
	require.Len(h.t, forwardedAfterRefresh, len(forwardedAfterMut)+1)
	assert.Equal(
		h.t,
		baseURLForwardedReq{method: http.MethodGet, path: h.reqPath},
		forwardedAfterRefresh[len(forwardedAfterRefresh)-1],
	)
}

func runCacheMiddlewareBaseURLTest(t *testing.T, name, baseURL string) {
	t.Helper()

	h := newBaseURLCacheHarness(t, baseURL)
	h.seedCache(name)

	// A subsequent GET must hit the cache without calling the upstream pod handler.
	requestsAfterSeed := h.podRequests.Load()
	forwardedAfterSeed := h.getForwarded()

	require.NotEmpty(t, forwardedAfterSeed)

	for _, f := range forwardedAfterSeed {
		assert.Equal(t, http.MethodGet, f.method)
		assert.Equal(t, h.reqPath, f.path)
	}

	h.assertCacheHit(requestsAfterSeed, forwardedAfterSeed)
	h.assertDeniedUserForbidden(requestsAfterSeed, forwardedAfterSeed)
	h.assertMutationInvalidatesAndRefreshes(requestsAfterSeed, forwardedAfterSeed)
}
