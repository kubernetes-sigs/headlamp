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
	"k8s.io/apimachinery/pkg/watch"
	"k8s.io/client-go/tools/clientcmd/api"
)

func TestDisconnectContextCancelsInFlightSSAR(t *testing.T) {
	resetSSARCache()

	connection := "connection-revision"
	key := connection + "\x00token\x00get"
	_, _, entry, leader := acquireSSARRequest(key)
	require.True(t, leader)

	cancelled := make(chan struct{})

	startSSARRequest(t.Context(), key, entry, ssarRequestTimeout, func(ctx context.Context) (bool, error) {
		<-ctx.Done()
		close(cancelled)

		return false, ctx.Err()
	})

	DisconnectContext(cache.New[string](), connection, defaultClientsetCache)

	select {
	case <-cancelled:
	case <-time.After(time.Second):
		t.Fatal("disconnect did not cancel the in-flight authorization request")
	}
}

func TestDisconnectContextForTokenCancelsTokenlessSSAR(t *testing.T) {
	resetSSARCache()

	connection := "shared-connection"
	authorizationConnection := defaultClientsetCache.CaptureClientsetConnection(connection, "")
	key := authorizationConnection + "\x00\x00get"
	_, _, entry, leader := acquireSSARRequest(key)
	require.True(t, leader)

	cancelled := make(chan struct{})

	startSSARRequest(t.Context(), key, entry, ssarRequestTimeout, func(ctx context.Context) (bool, error) {
		<-ctx.Done()
		close(cancelled)

		return false, ctx.Err()
	})

	DisconnectContextForToken(connection, "", defaultClientsetCache)

	select {
	case <-cancelled:
	case <-time.After(time.Second):
		t.Fatal("tokenless disconnect did not cancel the in-flight authorization request")
	}
}

func TestCanceledCallerDoesNotStartDetachedSSAR(t *testing.T) {
	resetSSARCache()

	key := "connection\x00credential-generation-1\x00\x00get"
	_, _, entry, leader := acquireSSARRequest(key)
	require.True(t, leader)

	ctx, cancel := context.WithCancel(t.Context())
	cancel()

	started := false

	startSSARRequest(ctx, key, entry, ssarRequestTimeout, func(context.Context) (bool, error) {
		started = true

		return true, nil
	})

	allowed, err := waitForSSARRequest(t.Context(), entry)
	require.ErrorIs(t, err, context.Canceled)
	require.False(t, allowed)
	require.False(t, started)
}

type watchAPI struct {
	server      *httptest.Server
	mu          sync.Mutex
	streams     map[chan any]string
	denied      map[string]bool
	watches     atomic.Int32
	listGate    chan struct{}
	listStarted chan struct{}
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
		if a.listGate != nil {
			a.listStarted <- struct{}{}

			select {
			case <-a.listGate:
			case <-r.Context().Done():
				return
			}
		}

		_ = json.NewEncoder(w).Encode(map[string]any{
			"apiVersion": "meta.k8s.io/v1", "kind": "PartialObjectMetadataList",
			"metadata": map[string]string{"resourceVersion": "1"}, "items": []any{},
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

func TestDisconnectContextForTokenRetiresOnlyCallerWatch(t *testing.T) {
	a, c, _, key := newWatchFixture(t, "/api/v1/pods")
	read := readyRead(t, c, key, a.connection(), "alice")
	scope, ok := scopeForKey(key)
	require.True(t, ok)

	DisconnectContextForToken(scope.Context, "alice")

	select {
	case <-read.watcher.done:
	case <-time.After(time.Second):
		t.Fatal("disconnect did not retire the caller's watch")
	}

	replacement := BeginCacheRead(c, key, a.connection(), "bob", NewClientsetCache())
	require.NotNil(t, replacement)
	require.NotSame(t, read.watcher, replacement.watcher)
}

func TestDisconnectContextStopsWatchAndAllowsFreshRevision(t *testing.T) {
	a, c, request, _ := newWatchFixture(t, "/api/v1/namespaces/team/pods")
	kContext := a.connection()
	oldConnection, err := ContextCacheKey(kContext.Name, kContext)
	require.NoError(t, err)
	oldKey, err := GenerateRequestKey(request, oldConnection)
	require.NoError(t, err)
	oldRead := readyRead(t, c, oldKey, kContext, "user-a")
	storePod(t, oldRead)

	DisconnectContext(c, oldConnection)

	require.False(t, oldRead.Ready())
	_, err = c.Get(t.Context(), oldKey)
	require.Error(t, err)

	kContext.ResetProxy()
	newConnection, err := ContextCacheKey(kContext.Name, kContext)
	require.NoError(t, err)
	require.NotEqual(t, oldConnection, newConnection)
	newKey, err := GenerateRequestKey(request, newConnection)
	require.NoError(t, err)
	newRead := readyRead(t, c, newKey, kContext, "user-a")

	require.NotSame(t, oldRead.watcher, newRead.watcher)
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

func TestBeginCacheReadRejectsRetiredCallerGeneration(t *testing.T) {
	a, c, _, key := newWatchFixture(t, "/api/v1/pods")
	authCache := NewClientsetCache()
	connection := authCache.CaptureClientsetConnection("connection", "old-token")

	authCache.EvictClientsetsForToken("connection", "old-token")
	require.Nil(t, BeginCacheRead(c, key, a.connection(), "old-token", authCache, connection))

	reconnected := authCache.CaptureClientsetConnection("connection", "old-token")
	require.NotNil(t, BeginCacheRead(c, key, a.connection(), "old-token", authCache, reconnected))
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
