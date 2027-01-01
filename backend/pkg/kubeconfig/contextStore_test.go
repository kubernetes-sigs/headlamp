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

package kubeconfig_test

import (
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/tools/clientcmd/api"
)

func TestContextStore(t *testing.T) {
	store := kubeconfig.NewContextStore()

	// Test AddContext

	err := store.AddContext(&kubeconfig.Context{Name: "test"})
	require.NoError(t, err)

	// Add another context
	err = store.AddContext(&kubeconfig.Context{Name: "test2"})
	require.NoError(t, err)

	// Test GetContexts
	contexts, err := store.GetContexts()
	require.NoError(t, err)
	require.Equal(t, 2, len(contexts))
	require.Equal(t, "test", contexts[0].Name)
	require.Equal(t, "test2", contexts[1].Name)

	// Test GetContext
	_, err = store.GetContext("non-existent-context")
	require.Error(t, err)

	context, err := store.GetContext("test")
	require.NoError(t, err)
	require.Equal(t, "test", context.Name)

	// Test RemoveContext
	err = store.RemoveContext("test")
	require.NoError(t, err)

	_, err = store.GetContext("test")
	require.Error(t, err)
	require.Equal(t, cache.ErrNotFound, err)

	// Add context with key and ttl (passing a mismatched Name to verify it gets updated)
	err = store.AddContextWithKeyAndTTL(&kubeconfig.Context{Name: "mismatched-name"}, "testwithttl", 2*time.Second)
	require.NoError(t, err)

	// Test GetContext
	value, err := store.GetContext("testwithttl")
	require.NoError(t, err)
	require.Equal(t, "testwithttl", value.Name)

	// Update ttl
	err = store.UpdateTTL("testwithttl", 2*time.Second)
	require.NoError(t, err)

	// Test GetContext after updating ttl
	value, err = store.GetContext("testwithttl")
	require.NoError(t, err)
	require.Equal(t, "testwithttl", value.Name)

	// sleep for 5 seconds and check ttlkey is present or not
	time.Sleep(5 * time.Second)

	// Test GetContext
	_, err = store.GetContext("testwithttl")
	require.Error(t, err)
	require.Equal(t, cache.ErrNotFound, err)
}

func TestContextStoreConditionalUpdate(t *testing.T) {
	store := kubeconfig.NewContextStore()
	original := &kubeconfig.Context{Name: "test", ClusterID: "file+test"}
	require.NoError(t, store.AddContext(original))
	updated := original.Copy()
	require.NoError(t, store.UpdateContextIfCurrent(original, updated))
	require.Error(t, store.UpdateContextIfCurrent(original, original.Copy()))

	replacement := &kubeconfig.Context{Name: "test", ClusterID: "other+test"}
	require.NoError(t, store.AddContext(replacement))
	require.Error(t, store.UpdateContextIfCurrent(updated, original.Copy()))
	current, err := store.GetContext("test")
	require.NoError(t, err)
	require.Same(t, replacement, current)
	require.NoError(t, store.RemoveContext("test"))
	require.ErrorIs(t, store.UpdateContextIfCurrent(replacement, original.Copy()), cache.ErrNotFound)
	_, err = store.GetContext("test")
	require.ErrorIs(t, err, cache.ErrNotFound)
}

func TestContextStoreAddContextsIfAbsent(t *testing.T) {
	store := kubeconfig.NewContextStore()
	trusted := &kubeconfig.Context{
		Name:   "protected",
		Source: kubeconfig.InCluster,
	}
	require.NoError(t, store.AddContext(trusted))

	err := store.AddContextsIfAbsent([]*kubeconfig.Context{
		{Name: "new", Source: kubeconfig.DynamicCluster},
		{Name: "protected", Source: kubeconfig.DynamicCluster},
	})
	require.ErrorIs(t, err, kubeconfig.ErrContextExists)

	_, err = store.GetContext("new")
	require.ErrorIs(t, err, cache.ErrNotFound)

	current, err := store.GetContext("protected")
	require.NoError(t, err)
	require.Same(t, trusted, current)
}

func TestContextStoreConcurrentCollision(t *testing.T) {
	store := kubeconfig.NewContextStore()
	first := &kubeconfig.Context{Name: "shared", ClusterID: "first"}
	second := &kubeconfig.Context{Name: "shared", ClusterID: "second"}

	start := make(chan struct{})
	results := make(chan error, 2)

	var wg sync.WaitGroup
	for _, candidate := range []*kubeconfig.Context{first, second} {
		wg.Add(1)

		go func() {
			defer wg.Done()

			<-start

			results <- store.AddContextsIfAbsent([]*kubeconfig.Context{candidate})
		}()
	}

	close(start)
	wg.Wait()
	close(results)

	successes := 0
	collisions := 0

	for err := range results {
		switch {
		case err == nil:
			successes++
		case errors.Is(err, kubeconfig.ErrContextExists):
			collisions++
		default:
			t.Fatalf("unexpected insertion error: %v", err)
		}
	}

	require.Equal(t, 1, successes)
	require.Equal(t, 1, collisions)

	stored, err := store.GetContext("shared")
	require.NoError(t, err)
	require.Contains(t, []string{"first", "second"}, stored.ClusterID)
}

func TestContextStoreMoveRejectsProtectedDestination(t *testing.T) {
	store := kubeconfig.NewContextStore()
	source := &kubeconfig.Context{Name: "source", Source: kubeconfig.DynamicCluster}
	protected := &kubeconfig.Context{Name: "protected", Source: kubeconfig.InCluster}

	require.NoError(t, store.AddContext(source))
	require.NoError(t, store.AddContext(protected))

	updated := source.Copy()
	updated.Name = "protected"
	err := store.MoveContextIfCurrent("source", source, updated)
	require.ErrorIs(t, err, kubeconfig.ErrContextExists)

	storedSource, err := store.GetContext("source")
	require.NoError(t, err)
	require.Same(t, source, storedSource)

	storedProtected, err := store.GetContext("protected")
	require.NoError(t, err)
	require.Same(t, protected, storedProtected)
}

func TestContextStoreSerializesUpdateWithMove(t *testing.T) {
	for range 100 {
		store := kubeconfig.NewContextStore()
		original := &kubeconfig.Context{Name: "source", Source: kubeconfig.DynamicCluster}
		require.NoError(t, store.AddContext(original))

		updated := original.Copy()
		updated.ClusterID = "updated"
		moved := original.Copy()
		moved.Name = "moved"
		start := make(chan struct{})
		results := make(chan error, 2)

		go func() {
			<-start

			results <- store.UpdateContextIfCurrent(original, updated)
		}()
		go func() {
			<-start

			results <- store.MoveContextIfCurrent("source", original, moved)
		}()

		close(start)

		successes := 0

		for range 2 {
			if <-results == nil {
				successes++
			}
		}

		require.Equal(t, 1, successes,
			"a conditional update and move must not both mutate the same source")
	}
}

func TestContextStoreSameNameMovePreservesCustomCacheName(t *testing.T) {
	store := kubeconfig.NewContextStore()
	original := &kubeconfig.Context{
		Name: "custom",
		KubeContext: &api.Context{Extensions: map[string]runtime.Object{
			"headlamp_info": &runtime.Unknown{
				Raw: []byte(`{"customName":"custom"}`),
			},
		}},
	}
	require.NoError(t, store.AddContext(original))

	updated := original.Copy()
	updated.Name = "original"
	require.NoError(t, store.MoveContextIfCurrent("custom", original, updated))

	stored, err := store.GetContext("custom")
	require.NoError(t, err)
	require.Equal(t, "custom", stored.Name)
}

func TestContextStoreListeners(t *testing.T) {
	store := kubeconfig.NewContextStore()

	var count int

	store.AddListener(func() {
		count++
	})

	// Registering nil listener should not cause panic
	store.AddListener(nil)

	// Test notification on AddContext
	err := store.AddContext(&kubeconfig.Context{Name: "test-listener-1"})
	require.NoError(t, err)
	require.Equal(t, 1, count)

	// Test notification on RemoveContext
	err = store.RemoveContext("test-listener-1")
	require.NoError(t, err)
	require.Equal(t, 2, count)

	// Test notification on AddContextWithKeyAndTTL
	const ttlContext = "test-listener-2"
	require.NoError(t, store.AddContextWithKeyAndTTL(&kubeconfig.Context{Name: ttlContext}, ttlContext, 10*time.Second))
	t.Cleanup(func() { require.NoError(t, store.RemoveContext(ttlContext)) })
	require.Equal(t, 3, count)
}

func TestContextStoreListenerPanicRecovery(t *testing.T) {
	// Use a fresh store so TTL eviction cannot call the panicking listener later.
	store := kubeconfig.NewContextStore()

	store.AddListener(func() {
		panic("simulated listener panic")
	})

	var afterPanicCalled bool

	store.AddListener(func() {
		afterPanicCalled = true
	})

	require.NoError(t, store.AddContext(&kubeconfig.Context{Name: "test-listener-panic-recovery"}))
	require.True(t, afterPanicCalled)
}

func TestDiscoveryRootsChangedIgnoresInternalAndDiscoveredConnections(t *testing.T) {
	store := kubeconfig.NewContextStore()
	changes := store.DiscoveryRootsChanged()

	internal := &kubeconfig.Context{Name: "private", Internal: true}
	discovered := &kubeconfig.Context{Name: "spoke", Discovery: &kubeconfig.DiscoveryOrigin{}}
	require.NoError(t, store.AddContextWithKeyAndTTL(internal, internal.Name, time.Minute))
	require.NoError(t, store.AddContext(discovered))
	require.NoError(t, store.UpdateContextIfCurrent(internal, internal.Copy()))
	require.NoError(t, store.RemoveContext(internal.Name))

	select {
	case <-changes:
		t.Fatal("internal and discovered connections woke root discovery")
	default:
	}

	root := &kubeconfig.Context{Name: discovered.Name}
	replaced, err := store.ReplaceContext(root.Name, discovered, root)
	require.NoError(t, err)
	require.True(t, replaced)
	requireRootChange(t, changes)

	changes = store.DiscoveryRootsChanged()
	require.NoError(t, store.AddContext(discovered))
	requireRootChange(t, changes)

	changes = store.DiscoveryRootsChanged()
	require.NoError(t, store.RemoveContext(discovered.Name))

	select {
	case <-changes:
		t.Fatal("removing a discovered connection woke root discovery")
	default:
	}
}

func TestDiscoveryRootsChangedOnBatchAddAndMove(t *testing.T) {
	store := kubeconfig.NewContextStore()
	root := &kubeconfig.Context{Name: "seed"}
	changes := store.DiscoveryRootsChanged()
	require.NoError(t, store.AddContextsIfAbsent([]*kubeconfig.Context{root}))
	requireRootChange(t, changes)

	renamed := &kubeconfig.Context{Name: "renamed"}
	changes = store.DiscoveryRootsChanged()
	require.NoError(t, store.MoveContextIfCurrent(root.Name, root, renamed))
	requireRootChange(t, changes)

	changes = store.DiscoveryRootsChanged()
	require.NoError(t, store.RemoveContext(renamed.Name))
	requireRootChange(t, changes)
}

func TestRemovingExpiredRootStillWakesDiscovery(t *testing.T) {
	store := kubeconfig.NewContextStore()
	root := &kubeconfig.Context{Name: "seed"}
	require.NoError(t, store.AddContext(root))

	changes := store.DiscoveryRootsChanged()
	require.NoError(t, store.UpdateTTL(root.Name, -time.Second))
	_, err := store.GetContext(root.Name)
	require.ErrorIs(t, err, cache.ErrNotFound)
	require.NoError(t, store.RemoveContext(root.Name))
	requireRootChange(t, changes)
}

func requireRootChange(t *testing.T, changes <-chan struct{}) {
	t.Helper()

	select {
	case <-changes:
	default:
		t.Fatal("store root change was not signalled")
	}
}

func TestContextStoreGetContextKeys(t *testing.T) {
	store := kubeconfig.NewContextStore()

	keys, err := store.GetContextKeys()
	require.NoError(t, err)
	require.Empty(t, keys)

	err = store.AddContext(&kubeconfig.Context{Name: "test-key-1"})
	require.NoError(t, err)

	err = store.AddContext(&kubeconfig.Context{Name: "test-key-2"})
	require.NoError(t, err)

	keys, err = store.GetContextKeys()
	require.NoError(t, err)
	require.Equal(t, []string{"test-key-1", "test-key-2"}, keys)
}

func TestContextStoreReturnsSortedContextsAndKeys(t *testing.T) {
	store := kubeconfig.NewContextStore()

	err := store.AddContext(&kubeconfig.Context{Name: "cluster-c"})
	require.NoError(t, err)

	err = store.AddContext(&kubeconfig.Context{Name: "cluster-a"})
	require.NoError(t, err)

	err = store.AddContext(&kubeconfig.Context{Name: "cluster-b"})
	require.NoError(t, err)

	contexts, err := store.GetContexts()
	require.NoError(t, err)
	require.Len(t, contexts, 3)
	require.Equal(t, []string{"cluster-a", "cluster-b", "cluster-c"}, []string{
		contexts[0].Name,
		contexts[1].Name,
		contexts[2].Name,
	})

	keys, err := store.GetContextKeys()
	require.NoError(t, err)
	require.Equal(t, []string{"cluster-a", "cluster-b", "cluster-c"}, keys)
}

func TestAddContextWithHeadlampInfo(t *testing.T) {
	store := kubeconfig.NewContextStore()

	customInfo := kubeconfig.CustomObject{
		CustomName: "my-custom-cluster-name",
	}

	// Create context with headlamp_info extension
	ctx := &kubeconfig.Context{
		Name: "original-name",
		KubeContext: &api.Context{
			Extensions: map[string]runtime.Object{
				"headlamp_info": &customInfo,
			},
		},
	}

	err := store.AddContext(ctx)
	require.NoError(t, err)

	// Verify the context was saved under the custom name
	savedCtx, err := store.GetContext("my-custom-cluster-name")
	require.NoError(t, err)
	require.Equal(t, "my-custom-cluster-name", savedCtx.Name)

	// Verify original name is NOT in store
	_, err = store.GetContext("original-name")
	require.Error(t, err)
	require.Equal(t, cache.ErrNotFound, err)
}

func TestAddContextWithInvalidCustomNameFallsBackToContextName(t *testing.T) {
	store := kubeconfig.NewContextStore()

	customInfo := kubeconfig.CustomObject{
		CustomName: "team/prod",
	}

	ctx := &kubeconfig.Context{
		Name: "original-name",
		KubeContext: &api.Context{
			Extensions: map[string]runtime.Object{
				"headlamp_info": &customInfo,
			},
		},
	}

	require.NoError(t, store.AddContext(ctx))

	savedCtx, err := store.GetContext("original-name")
	require.NoError(t, err)
	assert.Equal(t, "original-name", savedCtx.Name)
}

func TestValidateCustomClusterName(t *testing.T) {
	for _, name := range []string{"", "my-cluster", "my cluster", "v1.2"} {
		assert.NoError(t, kubeconfig.ValidateCustomClusterName(name), name)
	}
	for _, name := range []string{"team/prod", "team\\prod", ".", ".."} {
		assert.Error(t, kubeconfig.ValidateCustomClusterName(name), name)
	}
}

func TestContextStoreAddContextsIfAbsentRejectsDuplicateBatchNames(t *testing.T) {
	store := kubeconfig.NewContextStore()

	err := store.AddContextsIfAbsent([]*kubeconfig.Context{
		{Name: "twin", Source: kubeconfig.DynamicCluster},
		{Name: "twin", Source: kubeconfig.DynamicCluster},
	})
	require.ErrorIs(t, err, kubeconfig.ErrContextExists)

	_, err = store.GetContext("twin")
	require.ErrorIs(t, err, cache.ErrNotFound, "a rejected batch must add nothing")
}

func TestContextStoreMoveRejectsStaleOrMissingSource(t *testing.T) {
	store := kubeconfig.NewContextStore()
	current := &kubeconfig.Context{Name: "source", Source: kubeconfig.KubeConfig}
	require.NoError(t, store.AddContext(current))

	stale := &kubeconfig.Context{Name: "source", Source: kubeconfig.KubeConfig}
	err := store.MoveContextIfCurrent("source", stale, &kubeconfig.Context{Name: "renamed"})
	require.ErrorContains(t, err, "changed during move")

	err = store.MoveContextIfCurrent("missing", current, &kubeconfig.Context{Name: "renamed-missing"})
	require.ErrorIs(t, err, cache.ErrNotFound)

	for _, name := range []string{"renamed", "renamed-missing"} {
		_, err := store.GetContext(name)
		require.ErrorIs(t, err, cache.ErrNotFound, name)
	}

	kept, err := store.GetContext("source")
	require.NoError(t, err)
	require.Same(t, current, kept)
}
