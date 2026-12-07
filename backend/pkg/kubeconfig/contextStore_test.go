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
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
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
	err = store.AddContextWithKeyAndTTL(&kubeconfig.Context{Name: "test-listener-2"}, "test-listener-2", 10*time.Second)
	require.NoError(t, err)
	require.Equal(t, 3, count)

	// Add a listener that panics
	store.AddListener(func() {
		panic("simulated listener panic")
	})

	// Add another listener after the panicking one to verify it still gets called
	var afterPanicCalled bool

	store.AddListener(func() {
		afterPanicCalled = true
	})

	// Trigger listener notifications, it should not crash the test and the subsequent listener should still be called
	err = store.AddContext(&kubeconfig.Context{Name: "test-listener-panic-recovery"})
	require.NoError(t, err)
	require.Equal(t, 4, count)
	require.True(t, afterPanicCalled)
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

func TestContextStoreReplaceContextWithTTL(t *testing.T) {
	store := kubeconfig.NewContextStore()

	first := &kubeconfig.Context{Name: "ignored", ClusterID: "first"}
	replaced, err := store.ReplaceContextWithTTL("ctx", nil, first, 200*time.Millisecond)
	require.NoError(t, err)
	require.True(t, replaced)

	got, err := store.GetContext("ctx")
	require.NoError(t, err)
	require.Same(t, first, got)
	require.Equal(t, "ctx", got.Name)

	// Stale expected pointer must not overwrite the current entry.
	stale := &kubeconfig.Context{Name: "ctx", ClusterID: "stale"}
	other := &kubeconfig.Context{Name: "ctx", ClusterID: "other"}
	replaced, err = store.ReplaceContextWithTTL("ctx", stale, other, time.Minute)
	require.NoError(t, err)
	require.False(t, replaced)

	got, err = store.GetContext("ctx")
	require.NoError(t, err)
	require.Same(t, first, got)

	// Matching expected pointer replaces and updates TTL.
	replaced, err = store.ReplaceContextWithTTL("ctx", first, other, time.Minute)
	require.NoError(t, err)
	require.True(t, replaced)

	got, err = store.GetContext("ctx")
	require.NoError(t, err)
	require.Same(t, other, got)
}
