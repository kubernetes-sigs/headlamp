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
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/k8cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	authorizationv1 "k8s.io/api/authorization/v1"
	"k8s.io/client-go/kubernetes/scheme"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

// A single burst of concurrent requests only sometimes hits the race, so run many independent
// rounds, each with a fresh store and config, to reliably catch a removed lock.
func TestSetKeyInCacheAddsContextOnceUnderConcurrentRequests(t *testing.T) {
	const (
		rounds   = 50
		requests = 20
	)

	for round := 0; round < rounds; round++ {
		store := kubeconfig.NewContextStore()

		// The store notifies its listeners once for every context added to it.
		var adds atomic.Int32

		store.AddListener(func() { adds.Add(1) })

		cfg := &HeadlampConfig{
			HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: store},
			},
		}

		key := fmt.Sprintf("stateless-key-%d", round)
		start := make(chan struct{})

		var wg sync.WaitGroup

		for i := 0; i < requests; i++ {
			wg.Add(1)

			go func() {
				defer wg.Done()

				<-start

				ctx := kubeconfig.Context{
					Name:        "stateless",
					KubeContext: &api.Context{},
					Cluster:     &api.Cluster{Server: "http://127.0.0.1:1"},
				}

				_, err := cfg.setKeyInCache(key, ctx)
				assert.NoError(t, err)
			}()
		}

		close(start)
		wg.Wait()

		require.EqualValues(t, 1, adds.Load(), "round %d: the context should be added once for one key", round)

		stored, err := store.GetContext(key)
		require.NoError(t, err)
		assert.True(t, stored.Internal)
	}
}

// pausedStatelessLookup forces the old register-then-lookup race. With a pinned
// request the second lookup is unnecessary and the request reaches its upstream.
type pausedStatelessLookup struct {
	kubeconfig.ContextStore
	key     string
	lookups atomic.Int32
	armed   atomic.Bool
	blocked chan struct{}
	release chan struct{}
}

func (s *pausedStatelessLookup) GetContext(key string) (*kubeconfig.Context, error) {
	if key == s.key && s.lookups.Add(1) == 2 && s.armed.Load() {
		close(s.blocked)

		select {
		case <-s.release:
		case <-time.After(10 * time.Second):
			return nil, fmt.Errorf("replacement lookup timed out")
		}
	}

	return s.ContextStore.GetContext(key)
}

//nolint:funlen // A deterministic interleaving exercises real authentication and proxy routing.
func TestStatelessConcurrentReplacementRouting(t *testing.T) {
	for _, cacheEnabled := range []bool{false, true} {
		t.Run(fmt.Sprintf("cache=%v", cacheEnabled), func(t *testing.T) {
			store := &pausedStatelessLookup{
				ContextStore: kubeconfig.NewContextStore(), key: statelessContextKey("same", "user"),
				blocked: make(chan struct{}), release: make(chan struct{}),
			}
			enteredA, releaseA := make(chan struct{}), make(chan struct{})

			var releaseOnce sync.Once

			release := func() { releaseOnce.Do(func() { close(store.release); close(releaseA) }) }
			defer release()

			upstream := func(identity string) http.HandlerFunc {
				return func(w http.ResponseWriter, r *http.Request) {
					if identity == "A" {
						store.armed.Store(false)
						close(enteredA)

						select {
						case <-releaseA:
						case <-r.Context().Done():
							return
						case <-time.After(10 * time.Second):
							return
						}
					}

					w.Header().Set("Content-Type", "application/json")
					_ = json.NewEncoder(w).Encode(map[string]string{"endpoint": identity, "token": r.Header.Get("Authorization")})
				}
			}
			serverA := httptest.NewTLSServer(upstream("A"))
			serverB := httptest.NewTLSServer(upstream("B"))

			defer func() { release(); serverA.Close(); serverB.Close() }()

			c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{
					EnableDynamicClusters: true, KubeConfigStore: store, CacheEnabled: cacheEnabled,
				},
				Cache:           cache.New[interface{}](),
				TelemetryConfig: GetDefaultTestTelemetryConfig(), TelemetryHandler: &telemetry.RequestHandler{},
			}}
			handler := createHeadlampHandler(newTestHandlerCtx(t), c)
			request := func(server, token string) *http.Request {
				data, err := clientcmd.Write(api.Config{
					Clusters:  map[string]*api.Cluster{"same": {Server: server, InsecureSkipTLSVerify: true}},
					AuthInfos: map[string]*api.AuthInfo{"user": {Token: token}},
					Contexts:  map[string]*api.Context{"same": {Cluster: "same", AuthInfo: "user"}}, CurrentContext: "same",
				})
				require.NoError(t, err)

				req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/same/version", nil)
				req.Header.Set("KUBECONFIG", base64.StdEncoding.EncodeToString(data))
				req.Header.Set("X-HEADLAMP-USER-ID", "user")

				return req
			}
			reqA, reqB := request(serverA.URL, "token-A"), request(serverB.URL, "token-B")

			store.armed.Store(true)

			resultA := make(chan *httptest.ResponseRecorder, 1)

			go func() { result := httptest.NewRecorder(); handler.ServeHTTP(result, reqA); resultA <- result }()

			select {
			case <-store.blocked:
			case <-enteredA:
			case <-time.After(10 * time.Second):
				t.Fatal("first request did not reach its registration boundary")
			}

			resultB := httptest.NewRecorder()
			handler.ServeHTTP(resultB, reqB)
			release()

			assertResponse := func(result *httptest.ResponseRecorder, endpoint, token string) {
				require.Equal(t, http.StatusOK, result.Code)

				var received map[string]string
				require.NoError(t, json.Unmarshal(result.Body.Bytes(), &received))
				assert.Equal(t, endpoint, received["endpoint"])
				assert.Equal(t, "Bearer "+token, received["token"])
			}
			assertResponse(resultB, "B", "token-B")

			select {
			case result := <-resultA:
				assertResponse(result, "A", "token-A")
			case <-time.After(10 * time.Second):
				t.Fatal("first request did not finish")
			}
		})
	}
}

//nolint:funlen // Exercise registration, authorization, cache hits and routing through the production handler.
func TestStatelessConcurrentReplacementCaching(t *testing.T) {
	resetCacheMiddlewareTestState()
	t.Cleanup(resetCacheMiddlewareTestState)

	started, release := make(chan struct{}), make(chan struct{})

	var unblock sync.Once

	resume := func() { unblock.Do(func() { close(release) }) }
	t.Cleanup(resume)

	var reviewsA, reviewsB atomic.Int32

	review := func(count *atomic.Int32, pause bool) func(*http.Request) {
		return func(r *http.Request) {
			if !strings.HasSuffix(r.URL.Path, "/selfsubjectaccessreviews") {
				return
			}

			var accessReview authorizationv1.SelfSubjectAccessReview

			body, err := io.ReadAll(r.Body)
			assert.NoError(t, err)
			_, _, err = scheme.Codecs.UniversalDeserializer().Decode(body, nil, &accessReview)
			assert.NoError(t, err)
			assert.Equal(t, &authorizationv1.ResourceAttributes{
				Version: "v1", Resource: "pods", Verb: "list",
			}, accessReview.Spec.ResourceAttributes)
			assert.Equal(t, "Bearer shared-user", r.Header.Get("Authorization"))

			if count.Add(1) == 1 && pause {
				close(started)

				select {
				case <-release:
				case <-r.Context().Done():
				}
			}
		}
	}
	serverA, _ := newCacheConnectionServer(t, "pod-A", "shared-user", review(&reviewsA, true))
	serverB, requestsB := newCacheConnectionServer(t, "pod-B", "shared-user", review(&reviewsB, false))
	// Cleanup is LIFO: release blocked authorization and close shared watches
	// before closing the upstream TLS servers.
	t.Cleanup(func() { resume(); resetCacheMiddlewareTestState() })

	store := kubeconfig.NewContextStore()
	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{
			EnableDynamicClusters: true, KubeConfigStore: store, CacheEnabled: true,
		},
		Cache: cache.New[interface{}](), TelemetryConfig: GetDefaultTestTelemetryConfig(),
		TelemetryHandler: &telemetry.RequestHandler{},
	}}
	handler := createHeadlampHandler(newTestHandlerCtx(t), c)
	request := func(server string) *http.Request {
		data, err := clientcmd.Write(api.Config{
			Clusters:  map[string]*api.Cluster{"same": {Server: server, InsecureSkipTLSVerify: true}},
			AuthInfos: map[string]*api.AuthInfo{"user": {Token: "shared-user"}},
			Contexts:  map[string]*api.Context{"same": {Cluster: "same", AuthInfo: "user"}}, CurrentContext: "same",
		})
		require.NoError(t, err)

		req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/clusters/same/api/v1/pods", nil)
		req.Header.Set("KUBECONFIG", base64.StdEncoding.EncodeToString(data))
		req.Header.Set("X-HEADLAMP-USER-ID", "user")
		// Use the same user token so token partitioning cannot hide a connection-key collision.
		req.Header.Set("Authorization", "Bearer shared-user")

		return req
	}
	serve := func(server string) *httptest.ResponseRecorder {
		result := httptest.NewRecorder()
		handler.ServeHTTP(result, request(server))

		return result
	}
	finished := make(chan *httptest.ResponseRecorder, 1)

	go func() { finished <- serve(serverA.URL) }()

	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("cache middleware did not authorize the first resource request")
	}

	contextKey := statelessContextKey("same", "user")
	selectedA, err := store.GetContext(contextKey)
	require.NoError(t, err)

	var cachedB *httptest.ResponseRecorder

	require.Eventually(t, func() bool {
		cachedB = serve(serverB.URL)
		return cachedB.Code == http.StatusOK && cachedB.Header().Get("X-HEADLAMP-CACHE") == "true"
	}, 5*time.Second, 5*time.Millisecond)
	require.Contains(t, cachedB.Body.String(), "pod-B")
	require.NotContains(t, cachedB.Body.String(), "pod-A")
	require.Positive(t, reviewsB.Load(), "replacement must receive its own access review")

	selectedB, err := store.GetContext(contextKey)
	require.NoError(t, err)
	scopeA, err := k8cache.ContextCacheKey(contextKey, selectedA)
	require.NoError(t, err)
	scopeB, err := k8cache.ContextCacheKey(contextKey, selectedB)
	require.NoError(t, err)
	require.NotEqual(t, scopeA, scopeB)
	keyB, err := k8cache.GenerateRequestKey(request(serverB.URL), scopeB)
	require.NoError(t, err)
	_, err = k8sResponseCache.Get(t.Context(), keyB)
	require.NoError(t, err, "the middleware must store the replacement under its selected connection key")

	resume()

	select {
	case result := <-finished:
		require.Equal(t, http.StatusOK, result.Code, result.Body.String())
		require.Contains(t, result.Body.String(), "pod-A")
		require.NotContains(t, result.Body.String(), "pod-B")
	case <-time.After(5 * time.Second):
		t.Fatal("first resource request did not finish")
	}

	require.EqualValues(t, 1, reviewsA.Load())
	before := requestsB.Load()
	cachedB = serve(serverB.URL)
	require.Equal(t, "true", cachedB.Header().Get("X-HEADLAMP-CACHE"))
	require.Contains(t, cachedB.Body.String(), "pod-B")
	require.NotContains(t, cachedB.Body.String(), "pod-A")
	require.Equal(t, before, requestsB.Load(), "the late response must not poison or bypass the replacement cache")
}

func TestStatelessConcurrentFirstRequestsWithoutUser(t *testing.T) {
	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: kubeconfig.NewContextStore()},
	}}
	key := statelessContextKey("anonymous", "")
	start := make(chan struct{})
	selected := make(chan *kubeconfig.Context, 20)

	var wg sync.WaitGroup

	for range 20 {
		wg.Add(1)
		go func() {
			defer wg.Done()

			<-start

			incoming := kubeconfig.Context{
				Name: "anonymous", KubeContext: &api.Context{Cluster: "anonymous"},
				Cluster: &api.Cluster{Server: "https://same"},
			}

			registered, err := c.setKeyInCache(key, incoming)
			if !assert.NoError(t, err) {
				return
			}

			if !assert.NotNil(t, registered.AuthInfo) {
				return
			}

			registered.ClientConfig()

			selected <- registered
			// Only the first registration per goroutine is needed for identity checks.
			for range 19 {
				again, err := c.setKeyInCache(key, incoming)
				if !assert.NoError(t, err) {
					return
				}

				assert.Same(t, registered, again)
				again.ClientConfig()
			}
		}()
	}

	close(start)
	wg.Wait()
	close(selected)

	var first *kubeconfig.Context

	for context := range selected {
		if first == nil {
			first = context
		}

		assert.Same(t, first, context)
	}
}

type raceConfiguredRegistrationStore struct {
	kubeconfig.ContextStore
	key        string
	configured *kubeconfig.Context
	injected   atomic.Bool
}

func (s *raceConfiguredRegistrationStore) ReplaceContextWithTTL(
	name string,
	old, newContext *kubeconfig.Context,
	ttl time.Duration,
) (bool, error) {
	if name == s.key && s.injected.CompareAndSwap(false, true) {
		if err := s.ContextStore.AddContext(s.configured); err != nil {
			return false, err
		}
	}

	return s.ContextStore.ReplaceContextWithTTL(name, old, newContext, ttl)
}

func TestSetKeyInCacheDoesNotOverwriteConcurrentConfiguredCluster(t *testing.T) {
	configured := &kubeconfig.Context{
		Name:        "shared",
		KubeContext: &api.Context{Cluster: "shared"},
		Cluster:     &api.Cluster{Server: "https://configured.example"},
	}
	store := &raceConfiguredRegistrationStore{
		ContextStore: kubeconfig.NewContextStore(),
		key:          "shared",
		configured:   configured,
	}
	cfg := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: store},
	}}

	incoming := kubeconfig.Context{
		Name:        "shared",
		KubeContext: &api.Context{Cluster: "shared"},
		Cluster:     &api.Cluster{Server: "https://stateless.example"},
	}

	selected, err := cfg.setKeyInCache("shared", incoming)
	require.ErrorContains(t, err, "conflicts with a configured cluster")
	require.Nil(t, selected)

	stored, err := store.GetContext("shared")
	require.NoError(t, err)
	assert.False(t, stored.Internal)
	assert.Same(t, configured, stored)
	assert.Equal(t, "https://configured.example", stored.Cluster.Server)
}

//nolint:funlen // A deterministic interleaving exercises real authentication and Helm routing.
func TestHelmConcurrentStatelessReplacementRouting(t *testing.T) {
	store := &pausedStatelessLookup{
		ContextStore: kubeconfig.NewContextStore(),
		key:          statelessContextKey("same", ""),
		blocked:      make(chan struct{}),
		release:      make(chan struct{}),
	}
	enteredA, releaseA := make(chan struct{}), make(chan struct{})

	var releaseOnce sync.Once

	release := func() { releaseOnce.Do(func() { close(store.release); close(releaseA) }) }
	defer release()

	var (
		mu     sync.Mutex
		tokens = map[string][]string{}
	)

	upstream := func(identity string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			tokens[identity] = append(tokens[identity], r.Header.Get("Authorization"))
			mu.Unlock()

			if identity == "A" && store.armed.CompareAndSwap(true, false) {
				close(enteredA)

				select {
				case <-releaseA:
				case <-r.Context().Done():
					return
				case <-time.After(10 * time.Second):
					return
				}
			}

			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"kind":"SecretList","apiVersion":"v1","items":[]}`))
		}
	}
	serverA := httptest.NewTLSServer(upstream("A"))
	serverB := httptest.NewTLSServer(upstream("B"))

	defer func() { release(); serverA.Close(); serverB.Close() }()

	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{
			EnableDynamicClusters: true, KubeConfigStore: store,
		},
		Cache:           cache.New[interface{}](),
		TelemetryConfig: GetDefaultTestTelemetryConfig(), TelemetryHandler: &telemetry.RequestHandler{},
	}}
	handler := createHeadlampHandler(newTestHandlerCtx(t), c)

	request := func(server, token string) *http.Request {
		data, err := clientcmd.Write(api.Config{
			Clusters:  map[string]*api.Cluster{"same": {Server: server, InsecureSkipTLSVerify: true}},
			AuthInfos: map[string]*api.AuthInfo{"user": {Token: token}},
			Contexts:  map[string]*api.Context{"same": {Cluster: "same", AuthInfo: "user"}}, CurrentContext: "same",
		})
		require.NoError(t, err)

		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/same/helm/releases/list", nil)
		req.Header.Set("KUBECONFIG", base64.StdEncoding.EncodeToString(data))

		return req
	}

	reqA, reqB := request(serverA.URL, "token-A"), request(serverB.URL, "token-B")

	store.armed.Store(true)

	resultA := make(chan *httptest.ResponseRecorder, 1)

	go func() {
		result := httptest.NewRecorder()
		handler.ServeHTTP(result, reqA)
		resultA <- result
	}()

	select {
	case <-store.blocked:
	case <-enteredA:
	case <-time.After(10 * time.Second):
		t.Fatal("first Helm request did not reach its registration boundary")
	}

	resultB := httptest.NewRecorder()
	handler.ServeHTTP(resultB, reqB)
	release()

	require.Equal(t, http.StatusOK, resultB.Code, resultB.Body.String())

	select {
	case result := <-resultA:
		require.Equal(t, http.StatusOK, result.Code, result.Body.String())
	case <-time.After(10 * time.Second):
		t.Fatal("first Helm request did not finish")
	}

	mu.Lock()
	defer mu.Unlock()

	require.NotEmpty(t, tokens["A"])
	require.NotEmpty(t, tokens["B"])

	for _, tok := range tokens["A"] {
		assert.Equal(t, "Bearer token-A", tok)
	}

	for _, tok := range tokens["B"] {
		assert.Equal(t, "Bearer token-B", tok)
	}
}
