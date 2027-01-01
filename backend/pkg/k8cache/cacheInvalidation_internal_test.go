// Copyright 2025 The Kubernetes Authors.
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

package k8cache

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/require"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/tools/clientcmd/api"
)

type watchAPI struct {
	server       *httptest.Server
	mu           sync.Mutex
	streams      map[chan any]string
	denied       map[string]bool
	watches      atomic.Int32
	lists        atomic.Int32
	watchRVs     []string
	expiredRVs   map[string]bool
	listRV       string
	listGate     chan struct{}
	listStarted  chan struct{}
	watchGate    chan struct{}
	watchStarted chan struct{}
	blockWatchRV string
}

func newWatchAPI(t *testing.T) *watchAPI {
	t.Helper()

	ResetForTesting()

	a := &watchAPI{streams: map[chan any]string{}, denied: map[string]bool{}}
	a.server = httptest.NewTLSServer(http.HandlerFunc(a.handle))
	t.Cleanup(a.server.Close)
	t.Cleanup(ResetForTesting)

	return a
}

// newWatchFixture starts a fake API server and a response cache, and returns
// a GET for path together with its cache key.
func newWatchFixture(t *testing.T, path string) (*watchAPI, cache.Cache[string], *http.Request, string) {
	t.Helper()

	a := newWatchAPI(t)
	c := cache.New[string]()

	t.Cleanup(func() { _ = c.Close() })

	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, path, nil)
	key, err := GenerateRequestKey(request, "connection")
	require.NoError(t, err)

	return a, c, request, key
}

func (a *watchAPI) handle(w http.ResponseWriter, r *http.Request) {
	token := r.Header.Get("Authorization")

	a.mu.Lock()
	denied := a.denied[token]
	a.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")

	if denied {
		http.Error(w, "denied", http.StatusForbidden)
		return
	}

	if r.URL.Query().Get("watch") != "true" {
		a.handleList(w, r)
		return
	}

	a.handleWatch(w, r, token)
}

func (a *watchAPI) handleList(w http.ResponseWriter, r *http.Request) {
	if a.listGate != nil {
		a.listStarted <- struct{}{}

		select {
		case <-a.listGate:
		case <-r.Context().Done():
			return
		}
	}

	a.lists.Add(1)

	a.mu.Lock()
	rv := a.listRV
	a.mu.Unlock()

	if rv == "" {
		rv = "1"
	}

	_ = json.NewEncoder(w).Encode(map[string]any{
		"apiVersion": "meta.k8s.io/v1", "kind": "PartialObjectMetadataList",
		"metadata": map[string]string{"resourceVersion": rv}, "items": []any{},
	})
}

func (a *watchAPI) handleWatch(w http.ResponseWriter, r *http.Request, token string) {
	rv := r.URL.Query().Get("resourceVersion")

	a.mu.Lock()
	a.watchRVs = append(a.watchRVs, rv)
	expired := a.expiredRVs[rv]
	block := a.blockWatchRV != "" && rv == a.blockWatchRV
	a.mu.Unlock()

	if block && a.watchGate != nil {
		a.watchStarted <- struct{}{}

		select {
		case <-a.watchGate:
		case <-r.Context().Done():
			return
		}
	}

	if expired {
		w.WriteHeader(http.StatusGone)
		_ = json.NewEncoder(w).Encode(&metav1.Status{
			TypeMeta: metav1.TypeMeta{APIVersion: "v1", Kind: "Status"},
			Status:   metav1.StatusFailure,
			Message:  "too old resource version",
			Reason:   metav1.StatusReasonExpired,
			Code:     http.StatusGone,
		})

		return
	}

	events := make(chan any, 8)

	a.mu.Lock()
	a.streams[events] = token
	a.mu.Unlock()

	a.watches.Add(1)
	defer func() { a.mu.Lock(); delete(a.streams, events); a.mu.Unlock() }()

	w.WriteHeader(http.StatusOK)
	w.(http.Flusher).Flush()

	for {
		select {
		case <-r.Context().Done():
			return
		case event, open := <-events:
			if !open {
				return
			}

			_ = json.NewEncoder(w).Encode(event)
			w.(http.Flusher).Flush()
		}
	}
}

func (a *watchAPI) connection() *kubeconfig.Context {
	return &kubeconfig.Context{
		Name: "connection", Source: kubeconfig.ClusterInventory,
		KubeContext: &api.Context{Cluster: "connection", AuthInfo: "connection"},
		Cluster:     &api.Cluster{Server: a.server.URL, InsecureSkipTLSVerify: true},
		AuthInfo: &api.AuthInfo{AuthProvider: &api.AuthProviderConfig{
			Name: "oidc", Config: map[string]string{
				"client-id": "headlamp", "idp-issuer-url": "https://idp.example.com",
			},
		}},
	}
}

func readyRead(
	t *testing.T, c cache.Cache[string], key string, connection *kubeconfig.Context, token string,
) *CacheRead {
	t.Helper()

	var read *CacheRead

	require.Eventually(t, func() bool {
		read = BeginCacheRead(c, key, connection, token, NewClientsetCache())

		return read.Ready()
	}, 5*time.Second, 5*time.Millisecond)

	return read
}

func storePod(t *testing.T, read *CacheRead) {
	t.Helper()

	response := NewResponseCapture(httptest.NewRecorder())
	_, err := response.Write([]byte(`{"kind":"PodList","apiVersion":"v1","items":[]}`))
	require.NoError(t, err)
	require.NoError(t, read.Store(response))
}

func TestBeginCacheReadDoesNotWaitOnUnrelatedClientsetShard(t *testing.T) {
	a, c, _, key := newWatchFixture(t, "/api/v1/pods")
	authCache := NewClientsetCache()

	unrelatedPrefix := "unrelated-context"
	for authCache.shardForPrefix(unrelatedPrefix) == authCache.shardForPrefix("connection") {
		unrelatedPrefix += "x"
	}

	shard := authCache.shardForPrefix(unrelatedPrefix)
	shard.mu.Lock()

	result := make(chan *CacheRead, 1)
	go func() {
		result <- BeginCacheRead(c, key, a.connection(), "token", authCache)
	}()

	select {
	case read := <-result:
		require.NotNil(t, read)
	case <-time.After(time.Second):
		shard.mu.Unlock()
		t.Fatal("BeginCacheRead waited on an unrelated clientset shard")
	}

	shard.mu.Unlock()
}

func TestBlockedPrefixReadsProceedWhileRegistrationWaitsForShard(t *testing.T) {
	a, c, _, key := newWatchFixture(t, "/api/v1/pods")
	authCache := NewClientsetCache()
	authCache.SeedBlockedPrefix("connection", time.Now())

	context := a.connection()
	revision, err := ContextCacheKey("connection", context)
	require.NoError(t, err)

	shard := authCache.shardForPrefix(revision)

	shard.mu.Lock()
	registrationStarted := make(chan struct{})
	registered := make(chan error, 1)

	go func() {
		close(registrationStarted)

		_, getErr := authCache.GetClientSet("connection", context, "token")
		registered <- getErr
	}()

	<-registrationStarted

	read := make(chan *CacheRead, 1)
	go func() {
		read <- BeginCacheRead(c, key, context, "token", authCache)
	}()

	select {
	case blocked := <-read:
		require.Nil(t, blocked)
	case <-time.After(time.Second):
		shard.mu.Unlock()
		t.Fatal("blocked-prefix read waited for a shard writer behind cache-wide exclusive lock")
	}

	shard.mu.Unlock()
	require.NoError(t, <-registered)
}

func TestSharedWatchUsesRequestCredentialAndFencesLateResponses(t *testing.T) {
	a, c, request, key := newWatchFixture(t, "/api/v1/namespaces/team/pods?labelSelector=app%3Dweb")
	read := readyRead(t, c, key, a.connection(), "user-a")
	storePod(t, read)

	other := BeginCacheRead(c, key, a.connection(), "user-b", NewClientsetCache())
	require.Same(t, read.watcher, other.watcher)
	served, err := other.Load(httptest.NewRecorder(), request)
	require.NoError(t, err)
	require.True(t, served)
	require.EqualValues(t, 1, a.watches.Load())
	a.mu.Lock()
	for events, token := range a.streams {
		require.Equal(t, "Bearer user-a", token)

		events <- map[string]any{"type": "MODIFIED", "object": map[string]any{
			"apiVersion": "meta.k8s.io/v1", "kind": "PartialObjectMetadata",
			"metadata": map[string]string{"name": "web", "namespace": "team", "resourceVersion": "2"},
		}}
	}
	a.mu.Unlock()
	require.Eventually(t, func() bool {
		_, err := c.Get(t.Context(), key)
		return err != nil
	}, time.Second, time.Millisecond)
	storePod(t, read)
	_, err = c.Get(t.Context(), key)
	require.Error(t, err, "a response from before the event must not repopulate the cache")
}

func TestWatchDisconnectAndCredentialRecovery(t *testing.T) {
	a, c, request, key := newWatchFixture(t, "/api/v1/pods")
	read := readyRead(t, c, key, a.connection(), "old-token")
	storePod(t, read)
	a.mu.Lock()

	a.denied["Bearer old-token"] = true
	for events := range a.streams {
		close(events)
	}
	a.mu.Unlock()
	require.Eventually(t, func() bool {
		watcherMu.Lock()
		defer watcherMu.Unlock()

		return read.watcher.failed
	}, time.Second, time.Millisecond)

	served, err := read.Load(httptest.NewRecorder(), request)
	require.NoError(t, err)
	require.False(t, served)
	replacement := readyRead(t, c, key, a.connection(), "new-token")
	require.NotSame(t, read.watcher, replacement.watcher)
	storePod(t, read)
	_, err = c.Get(t.Context(), key)
	require.Error(t, err)
	storePod(t, replacement)
	served, err = replacement.Load(httptest.NewRecorder(), request)
	require.NoError(t, err)
	require.True(t, served)

	authCache := NewClientsetCache()
	SyncWatchers(c, authCache, nil)
	storePod(t, replacement)
	_, err = c.Get(t.Context(), key)
	require.Error(t, err)
	require.Nil(
		t,
		BeginCacheRead(c, key, a.connection(), "new-token", authCache),
		"removed connections cannot restart a watch",
	)
}

func TestUnwatchableResourceDoesNotBecomeCacheable(t *testing.T) {
	a, c, request, key := newWatchFixture(t, "/api/v1/namespaces/team/pods")
	a.mu.Lock()
	a.denied["Bearer limited"] = true
	a.mu.Unlock()

	read := BeginCacheRead(c, key, a.connection(), "limited", NewClientsetCache())

	require.Eventually(t, func() bool {
		watcherMu.Lock()
		defer watcherMu.Unlock()

		return read.watcher.failed
	}, time.Second, time.Millisecond)
	storePod(t, read)
	_, err := c.Get(t.Context(), key)
	require.Error(t, err)
	read = readyRead(t, c, key, a.connection(), "allowed")
	storePod(t, read)
	served, err := read.Load(httptest.NewRecorder(), request)
	require.NoError(t, err)
	require.True(t, served)
}

func TestWatchIdleShutdownRejectsLateFill(t *testing.T) {
	a, c, _, key := newWatchFixture(t, "/api/v1/pods")
	read := readyRead(t, c, key, a.connection(), "user")
	storePod(t, read)
	require.False(t, read.watcher.stopIfIdle(time.Now()))
	require.True(t, read.watcher.stopIfIdle(time.Now().Add(responseTTL)))

	select {
	case <-read.watcher.done:
	case <-time.After(time.Second):
		t.Fatal("idle watch did not stop")
	}

	storePod(t, read)
	_, err := c.Get(t.Context(), key)
	require.Error(t, err)
	replacement := readyRead(t, c, key, a.connection(), "user")
	require.NotSame(t, read.watcher, replacement.watcher)
}

func TestInactiveConnectionCancelsInitialList(t *testing.T) {
	for _, reason := range []string{"removal", "idle"} {
		t.Run(reason, func(t *testing.T) {
			a, c, _, key := newWatchFixture(t, "/api/v1/pods")
			a.listGate = make(chan struct{})
			a.listStarted = make(chan struct{}, 1)

			connection := a.connection()
			authCache := NewClientsetCache()
			read := BeginCacheRead(c, key, connection, "user", authCache)

			select {
			case <-a.listStarted:
			case <-time.After(time.Second):
				t.Fatal("initial list did not start")
			}

			if reason == "removal" {
				SyncWatchers(c, authCache, nil)
			} else {
				require.True(t, read.watcher.stopIfIdle(time.Now().Add(responseTTL)))
			}

			select {
			case <-read.watcher.done:
			case <-time.After(time.Second):
				t.Fatal("removed watch did not stop")
			}

			require.Zero(t, a.watches.Load())
			require.False(t, read.Ready())
			require.Empty(t, connection.AuthInfo.Token)
			require.Empty(t, connection.AuthInfo.AuthProvider.Config["id-token"])
		})
	}
}

func TestMutationFencesConcurrentGETs(t *testing.T) {
	a, c, _, key := newWatchFixture(t, "/api/v1/namespaces/team/pods")
	before := readyRead(t, c, key, a.connection(), "user")
	storePod(t, before)

	var during *CacheRead

	mutation := httptest.NewRequestWithContext(t.Context(), http.MethodPatch, "/api/v1/namespaces/team/pods/web", nil)
	next := http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		during = BeginCacheRead(c, key, a.connection(), "user", NewClientsetCache())
		storePod(t, during)
	})
	err := HandleNonGETCacheInvalidation(c, httptest.NewRecorder(), mutation, next, "connection")
	require.ErrorIs(t, err, ErrHandled)
	storePod(t, before)
	storePod(t, during)
	_, err = c.Get(t.Context(), key)
	require.Error(t, err, "GETs overlapping a mutation cannot restore stale data")
}

func TestScopeAndWatcherConfigErrors(t *testing.T) {
	mustKey := func(k CacheKey) string {
		b, err := json.Marshal(k)
		require.NoError(t, err)

		return string(b)
	}

	t.Run("scope_for_key_invalid_inputs", func(t *testing.T) {
		_, ok := scopeForKey("invalid-key")
		require.False(t, ok)

		_, ok = scopeForKey(mustKey(CacheKey{Context: "ctx", Path: "/api/v1/namespaces/default/pods/p/log"}))
		require.False(t, ok)

		_, ok = scopeForKey(mustKey(CacheKey{Context: "ctx", Path: "/api/v1/pods", Query: "bad=%ZZ"}))
		require.False(t, ok)

		_, ok = scopeForKey(mustKey(CacheKey{Context: "ctx", Path: "/api/v1/pods", Query: "fieldSelector=a%3D%3Db%3D%3Dc"}))
		require.False(t, ok)

		scope, ok := scopeForKey(mustKey(CacheKey{Context: "ctx", Path: "/api/v1/namespaces/default/pods/web"}))
		require.True(t, ok)
		require.Contains(t, scope.Fields, "metadata.name=web")
	})

	t.Run("watcher_config_errors_and_begin_cache_read_nil", func(t *testing.T) {
		_, err := watcherConfig(nil, "tok")
		require.Error(t, err)

		_, err = watcherConfig(&kubeconfig.Context{}, "tok")
		require.Error(t, err)

		oidcCtx := &kubeconfig.Context{
			Name:        "oidc",
			Cluster:     &api.Cluster{Server: "https://example.test"},
			AuthInfo:    &api.AuthInfo{AuthProvider: &api.AuthProviderConfig{Name: "oidc"}},
			KubeContext: &api.Context{Cluster: "oidc"},
		}
		_, err = watcherConfig(oidcCtx, "")
		require.Error(t, err)

		c := cache.New[string]()

		t.Cleanup(func() { _ = c.Close() })
		require.Nil(t, BeginCacheRead(c, mustKey(CacheKey{Context: "oidc", Path: "/api/v1/pods"}),
			oidcCtx, "tok", nil))
		require.Nil(t, BeginCacheRead(c, "bad-key", oidcCtx, "tok", NewClientsetCache()))
		require.Nil(t, BeginCacheRead(
			c, mustKey(CacheKey{Context: "oidc", Path: "/api/v1/pods"}), nil, "tok", NewClientsetCache(),
		))
	})
}

func TestWatchConsumeAndLoadEdgeCases(t *testing.T) {
	t.Run("load_corrupt_json_and_generation_mismatch", func(t *testing.T) {
		a, c, request, key := newWatchFixture(t, "/api/v1/pods")
		read := readyRead(t, c, key, a.connection(), "user")

		require.NoError(t, c.Set(t.Context(), key, "{not-json"))

		served, err := read.Load(httptest.NewRecorder(), request)
		require.Error(t, err)
		require.False(t, served)

		stale, err := json.Marshal(CachedResponseData{Generation: read.generation - 1, StatusCode: http.StatusOK})
		require.NoError(t, err)
		require.NoError(t, c.Set(t.Context(), key, string(stale)))

		served, err = read.Load(httptest.NewRecorder(), request)
		require.NoError(t, err)
		require.False(t, served)
	})

	t.Run("consume_error_unknown_and_bad_accessor", func(t *testing.T) {
		w := &resourceWatcher{}

		fw := watch.NewFake()
		go func() { fw.Error(nil) }()

		err := w.consume(t.Context(), fw)
		require.ErrorContains(t, err, "resource watch failed")

		fw2 := watch.NewFake()
		go func() { fw2.Action("UNKNOWN", nil) }()

		err = w.consume(t.Context(), fw2)
		require.ErrorContains(t, err, "unexpected resource watch event")

		fw3 := watch.NewFake()
		go func() { fw3.Add(nil) }()

		err = w.consume(t.Context(), fw3)
		require.Error(t, err)
	})

	t.Run("purge_matching_nil_cache_and_non_resource_mutation", func(t *testing.T) {
		purgeMatching(nil, func(string) bool { return true })

		called := false
		c := cache.New[string]()

		t.Cleanup(func() { _ = c.Close() })
		req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/version", nil)
		next := http.HandlerFunc(func(http.ResponseWriter, *http.Request) { called = true })
		err := HandleNonGETCacheInvalidation(c, httptest.NewRecorder(), req, next, "connection")
		require.ErrorIs(t, err, ErrHandled)
		require.True(t, called)
	})
}

type cacheEventCounts struct {
	stores, invalidations atomic.Int32
}

func (c *cacheEventCounts) RecordCacheStore(context.Context)        { c.stores.Add(1) }
func (c *cacheEventCounts) RecordCacheInvalidation(context.Context) { c.invalidations.Add(1) }

func TestCacheObserverCountsOnlyWritesAndEffectiveWatchEvents(t *testing.T) {
	a, c, _, key := newWatchFixture(t, "/api/v1/namespaces/team/pods")
	observer := &cacheEventCounts{}
	authCache := NewClientsetCache()
	connection := a.connection()

	var read *CacheRead

	require.Eventually(t, func() bool {
		read = BeginCacheReadWithObserver(c, key, connection, "user", authCache, observer)
		return read.Ready()
	}, 5*time.Second, 5*time.Millisecond)

	response := NewResponseCapture(httptest.NewRecorder())
	response.Header().Set("Cache-Control", "no-store")
	_, err := response.Write([]byte(`{"kind":"PodList","items":[]}`))
	require.NoError(t, err)
	require.NoError(t, read.Store(response))
	require.Zero(t, observer.stores.Load())

	storePod(t, read)
	require.EqualValues(t, 1, observer.stores.Load())

	// Drain two changes synchronously. Only the first has a response to remove.
	stream := watch.NewRaceFreeFake()
	pod := &metav1.PartialObjectMetadata{ObjectMeta: metav1.ObjectMeta{Name: "pod", Namespace: "team"}}
	stream.Modify(pod)
	stream.Delete(pod)
	stream.Stop()
	require.NoError(t, read.watcher.consume(t.Context(), stream))
	require.EqualValues(t, 1, observer.invalidations.Load())

	storePod(t, read)
	require.EqualValues(t, 1, observer.stores.Load(), "a late fill must not count as a store")
}

func TestCleanWatchCloseResumesFromBookmarkRV(t *testing.T) {
	a, c, request, key := newWatchFixture(t, "/api/v1/namespaces/team/pods")
	read := readyRead(t, c, key, a.connection(), "user")
	storePod(t, read)

	initialGen := read.generation

	require.EqualValues(t, 1, a.lists.Load())

	a.mu.Lock()
	for events := range a.streams {
		events <- map[string]any{
			"type": "BOOKMARK",
			"object": map[string]any{
				"apiVersion": "meta.k8s.io/v1", "kind": "PartialObjectMetadata",
				"metadata": map[string]string{"resourceVersion": "10"},
			},
		}

		close(events)
	}
	a.mu.Unlock()

	require.Eventually(t, func() bool {
		a.mu.Lock()
		defer a.mu.Unlock()

		return len(a.watchRVs) >= 2 && read.Ready()
	}, time.Second, time.Millisecond)

	a.mu.Lock()
	watchRVs := append([]string(nil), a.watchRVs[:2]...)
	a.mu.Unlock()

	require.Equal(t, []string{"1", "10"}, watchRVs)
	require.EqualValues(t, 1, a.lists.Load(), "clean close must resume without re-listing")

	watcherMu.Lock()
	ready := read.watcher.ready
	failed := read.watcher.failed
	gen := read.watcher.generation
	watcherMu.Unlock()

	require.True(t, ready)
	require.False(t, failed)
	require.Equal(t, initialGen, gen)

	served, err := read.Load(httptest.NewRecorder(), request)
	require.NoError(t, err)
	require.True(t, served, "warm cache entry must remain valid across clean watch resume")
}

func TestCleanWatchCloseResumesFromEventAndIdleRV(t *testing.T) {
	a, c, request, key := newWatchFixture(t, "/api/v1/namespaces/team/pods")
	readyRead(t, c, key, a.connection(), "user")

	a.mu.Lock()
	for events := range a.streams {
		events <- map[string]any{
			"type": "MODIFIED",
			"object": map[string]any{
				"apiVersion": "meta.k8s.io/v1", "kind": "PartialObjectMetadata",
				"metadata": map[string]string{"name": "web", "namespace": "team", "resourceVersion": "15"},
			},
		}

		close(events)
	}
	a.mu.Unlock()

	require.Eventually(t, func() bool {
		a.mu.Lock()
		defer a.mu.Unlock()

		return len(a.watchRVs) >= 2 && len(a.streams) == 1
	}, time.Second, time.Millisecond)

	a.mu.Lock()
	watchRVs := append([]string(nil), a.watchRVs[:2]...)
	a.mu.Unlock()

	require.Equal(t, []string{"1", "15"}, watchRVs)
	require.EqualValues(t, 1, a.lists.Load(), "clean close after event must resume without re-listing")

	currentRead := BeginCacheRead(c, key, a.connection(), "user", NewClientsetCache())
	require.True(t, currentRead.Ready())
	storePod(t, currentRead)

	a.mu.Lock()
	for events := range a.streams {
		close(events)
	}
	a.mu.Unlock()

	require.Eventually(t, func() bool {
		a.mu.Lock()
		defer a.mu.Unlock()

		return len(a.watchRVs) >= 3 && currentRead.Ready()
	}, time.Second, time.Millisecond)

	a.mu.Lock()
	watchRVs = append([]string(nil), a.watchRVs[:3]...)
	a.mu.Unlock()

	require.Equal(t, []string{"1", "15", "15"}, watchRVs)
	require.EqualValues(t, 1, a.lists.Load())

	served, err := currentRead.Load(httptest.NewRecorder(), request)
	require.NoError(t, err)
	require.True(t, served)
}

func TestWatchReconnectPausesCacheWithoutInvalidation(t *testing.T) {
	a, c, request, key := newWatchFixture(t, "/api/v1/pods")
	a.watchGate = make(chan struct{})
	a.watchStarted = make(chan struct{}, 1)
	a.blockWatchRV = "10"

	read := readyRead(t, c, key, a.connection(), "user")
	storePod(t, read)

	initialGen := read.generation

	a.mu.Lock()
	for events := range a.streams {
		events <- map[string]any{
			"type": "BOOKMARK",
			"object": map[string]any{
				"apiVersion": "meta.k8s.io/v1", "kind": "PartialObjectMetadata",
				"metadata": map[string]string{"resourceVersion": "10"},
			},
		}

		close(events)
	}
	a.mu.Unlock()

	select {
	case <-a.watchStarted:
	case <-time.After(time.Second):
		t.Fatal("resumed watch did not start")
	}

	require.False(t, read.Ready(), "cache eligibility must pause while watch reconnects")

	served, err := read.Load(httptest.NewRecorder(), request)
	require.NoError(t, err)
	require.False(t, served, "must not serve cached responses while watch reconnects")

	watcherMu.Lock()
	failed := read.watcher.failed
	gen := read.watcher.generation
	watcherMu.Unlock()

	require.False(t, failed)
	require.Equal(t, initialGen, gen, "reconnecting must not bump generation")

	close(a.watchGate)

	require.Eventually(t, read.Ready, time.Second, time.Millisecond)

	served, err = read.Load(httptest.NewRecorder(), request)
	require.NoError(t, err)
	require.True(t, served, "warm cache entry must remain valid once resumed watch opens")
	require.EqualValues(t, 1, a.lists.Load())
}

func TestWatchExpiredInvalidatesAndRelists(t *testing.T) {
	a, c, request, key := newWatchFixture(t, "/api/v1/pods")
	read := readyRead(t, c, key, a.connection(), "user")
	storePod(t, read)

	a.mu.Lock()
	a.expiredRVs = map[string]bool{"10": true}
	a.listRV = "20"

	for events := range a.streams {
		events <- map[string]any{
			"type": "BOOKMARK",
			"object": map[string]any{
				"apiVersion": "meta.k8s.io/v1", "kind": "PartialObjectMetadata",
				"metadata": map[string]string{"resourceVersion": "10"},
			},
		}

		close(events)
	}
	a.mu.Unlock()

	// Resuming from RV 10 hits 410 Gone, which must invalidate, mark failed, and re-list.
	require.Eventually(t, func() bool {
		watcherMu.Lock()
		defer watcherMu.Unlock()

		return read.watcher.failed
	}, time.Second, time.Millisecond)

	served, err := read.Load(httptest.NewRecorder(), request)
	require.NoError(t, err)
	require.False(t, served)

	// After backoff, the watcher re-lists and opens a new watch from RV 20.
	require.Eventually(t, func() bool {
		watcherMu.Lock()
		ready := read.watcher.ready
		watcherMu.Unlock()

		return a.lists.Load() >= 2 && ready
	}, 5*time.Second, 10*time.Millisecond)

	a.mu.Lock()
	watchRVs := append([]string(nil), a.watchRVs...)
	a.mu.Unlock()

	require.Equal(t, []string{"1", "10", "20"}, watchRVs)
}

func TestWatchConsumeErrorWrapsStatus(t *testing.T) {
	w := &resourceWatcher{}
	fw := watch.NewFake()
	expired := &metav1.Status{
		Status:  metav1.StatusFailure,
		Reason:  metav1.StatusReasonExpired,
		Code:    http.StatusGone,
		Message: "too old resource version",
	}

	go func() { fw.Error(expired) }()

	err := w.consume(t.Context(), fw)
	require.ErrorContains(t, err, "resource watch failed")
	require.True(t, apierrors.IsResourceExpired(err))
}
