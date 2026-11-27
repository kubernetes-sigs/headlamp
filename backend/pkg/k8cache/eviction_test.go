// Copyright 2025 The Kubernetes Authors.
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

package k8cache_test

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/k8cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd/api"
)

var testKeyCounter int

func seedCache(c *k8cache.ClientsetCache, n int, lastUsed time.Time) {
	for i := 0; i < n; i++ {
		testKeyCounter++
		key := fmt.Sprintf("test-token-%d-%d", time.Now().UnixNano(), testKeyCounter)
		c.SeedClientset(key, lastUsed)
	}
}

func TestEvictExpiredClientsets_AllExpired(t *testing.T) {
	cache := k8cache.NewClientsetCache()

	// Seed 5 expired entries
	expiredTime := time.Now().Add(-20 * time.Minute)
	seedCache(cache, 5, expiredTime)

	assert.Equal(t, 5, cache.Len())

	// Run eviction
	cache.EvictExpired()

	assert.Equal(t, 0, cache.Len(), "all expired entries should be removed")
}

func TestEvictExpiredClientsets_AllActive(t *testing.T) {
	cache := k8cache.NewClientsetCache()

	// Seed 5 active entries
	activeTime := time.Now().Add(-2 * time.Minute)
	seedCache(cache, 5, activeTime)

	assert.Equal(t, 5, cache.Len())

	// Run eviction
	cache.EvictExpired()

	assert.Equal(t, 5, cache.Len(), "all active entries should be preserved")
}

func TestEvictExpiredClientsets_Mixed(t *testing.T) {
	cache := k8cache.NewClientsetCache()

	// 3 expired
	seedCache(cache, 3, time.Now().Add(-15*time.Minute))
	// 2 active
	seedCache(cache, 2, time.Now().Add(-1*time.Minute))

	assert.Equal(t, 5, cache.Len())

	// Run eviction
	cache.EvictExpired()

	assert.Equal(t, 2, cache.Len(), "only active entries should remain")
}

func TestEvictExpiredClientsets_Empty(t *testing.T) {
	cache := k8cache.NewClientsetCache()

	assert.Equal(t, 0, cache.Len())

	// Run eviction on empty cache
	assert.NotPanics(t, func() {
		cache.EvictExpired()
	})

	assert.Equal(t, 0, cache.Len())
}

func TestEvictExpiredClientsets_BoundaryTTL(t *testing.T) {
	cache := k8cache.NewClientsetCache()

	// Nearly 10 minutes ago (should stay)
	cache.SeedClientset("at-boundary", time.Now().Add(-10*time.Minute+5*time.Second))

	// Well over 10 minutes ago (should be evicted)
	cache.SeedClientset("past-boundary", time.Now().Add(-10*time.Minute-5*time.Second))

	assert.Equal(t, 2, cache.Len())

	// Run eviction
	cache.EvictExpired()

	assert.Equal(t, 1, cache.Len())
}

func TestClientsetCacheLen_Accuracy(t *testing.T) {
	cache := k8cache.NewClientsetCache()

	assert.Equal(t, 0, cache.Len())

	cache.SeedClientset("one", time.Now())
	assert.Equal(t, 1, cache.Len())

	cache.SeedClientset("two", time.Now())
	assert.Equal(t, 2, cache.Len())
}

func TestLRUEviction_CapacityLimit(t *testing.T) {
	t.Setenv("HEADLAMP_MAX_CLIENTSETS", "3")

	cache := k8cache.NewClientsetCache(k8cache.WithClientsetCreator(
		func(k *kubeconfig.Context, token string) (*kubernetes.Clientset, error) {
			return &kubernetes.Clientset{}, nil
		},
	))
	assert.NoError(t, cache.SetMaxClientsets(3))

	ctx1 := &kubeconfig.Context{ClusterID: "c+1"}
	ctx2 := &kubeconfig.Context{ClusterID: "c+2"}
	ctx3 := &kubeconfig.Context{ClusterID: "c+3"}
	ctx4 := &kubeconfig.Context{ClusterID: "c+4"}

	_, err := cache.GetClientSet("ctx1", ctx1, "token1")
	assert.NoError(t, err)
	_, err = cache.GetClientSet("ctx2", ctx2, "token2")
	assert.NoError(t, err)
	_, err = cache.GetClientSet("ctx3", ctx3, "token3")
	assert.NoError(t, err)

	assert.Equal(t, 3, cache.Len())

	_, err = cache.GetClientSet("ctx4", ctx4, "token4")
	assert.NoError(t, err)

	assert.Equal(t, 3, cache.Len())

	calls := make(map[string]int)

	cache.SetClientsetCreator(
		func(k *kubeconfig.Context, token string) (*kubernetes.Clientset, error) {
			calls[token]++

			return &kubernetes.Clientset{}, nil
		},
	)

	_, err = cache.GetClientSet("ctx1", ctx1, "token1")
	assert.NoError(t, err)
	assert.Equal(t, 1, calls["token1"])

	_, err = cache.GetClientSet("ctx4", ctx4, "token4")
	assert.NoError(t, err)
	assert.Equal(t, 0, calls["token4"])
}

func TestLRUEviction_MoveToFront(t *testing.T) {
	t.Setenv("HEADLAMP_MAX_CLIENTSETS", "3")

	cache := k8cache.NewClientsetCache(k8cache.WithClientsetCreator(
		func(k *kubeconfig.Context, token string) (*kubernetes.Clientset, error) {
			return &kubernetes.Clientset{}, nil
		},
	))
	assert.NoError(t, cache.SetMaxClientsets(3))

	ctx1 := &kubeconfig.Context{ClusterID: "c+1"}
	ctx2 := &kubeconfig.Context{ClusterID: "c+2"}
	ctx3 := &kubeconfig.Context{ClusterID: "c+3"}
	ctx4 := &kubeconfig.Context{ClusterID: "c+4"}

	_, err := cache.GetClientSet("ctx1", ctx1, "token1")
	assert.NoError(t, err)
	_, err = cache.GetClientSet("ctx2", ctx2, "token2")
	assert.NoError(t, err)
	_, err = cache.GetClientSet("ctx3", ctx3, "token3")
	assert.NoError(t, err)

	_, err = cache.GetClientSet("ctx1", ctx1, "token1")
	assert.NoError(t, err)

	_, err = cache.GetClientSet("ctx4", ctx4, "token4")
	assert.NoError(t, err)

	assert.Equal(t, 3, cache.Len())

	calls := make(map[string]int)

	cache.SetClientsetCreator(
		func(k *kubeconfig.Context, token string) (*kubernetes.Clientset, error) {
			calls[token]++

			return &kubernetes.Clientset{}, nil
		},
	)

	_, err = cache.GetClientSet("ctx1", ctx1, "token1")
	assert.NoError(t, err)
	assert.Equal(t, 0, calls["token1"])

	_, err = cache.GetClientSet("ctx2", ctx2, "token2")
	assert.NoError(t, err)
	assert.Equal(t, 1, calls["token2"])
}

type mockTransport struct {
	closeCalled bool
	requests    int
}

func (m *mockTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	m.requests++

	return &http.Response{
		StatusCode: http.StatusOK,
		Header:     make(http.Header),
		Body:       io.NopCloser(strings.NewReader("ok")),
		Request:    req,
	}, nil
}

func (m *mockTransport) CloseIdleConnections() {
	m.closeCalled = true
}

func TestLRUEviction_DoesNotCloseSharedTransport(t *testing.T) {
	t.Setenv("HEADLAMP_MAX_CLIENTSETS", "2")

	tr := &mockTransport{}

	cache := k8cache.NewClientsetCache(k8cache.WithClientsetCreator(
		func(k *kubeconfig.Context, token string) (*kubernetes.Clientset, error) {
			config := &rest.Config{
				Host:      "http://localhost:8080",
				Transport: tr,
			}

			return kubernetes.NewForConfig(config)
		},
	))
	assert.NoError(t, cache.SetMaxClientsets(2))

	ctx1 := &kubeconfig.Context{ClusterID: "c+1"}
	ctx2 := &kubeconfig.Context{ClusterID: "c+2"}
	ctx3 := &kubeconfig.Context{ClusterID: "c+3"}

	_, err := cache.GetClientSet("ctx1", ctx1, "token1")
	assert.NoError(t, err)

	retained, err := cache.GetClientSet("ctx2", ctx2, "token2")
	assert.NoError(t, err)

	_, err = cache.GetClientSet("ctx3", ctx3, "token3")
	assert.NoError(t, err)

	got, err := cache.GetClientSet("ctx2", ctx2, "token2")
	assert.NoError(t, err)
	assert.Same(t, retained, got)

	body, err := got.CoreV1().RESTClient().Get().AbsPath("/livez").DoRaw(t.Context())
	assert.NoError(t, err)
	assert.Equal(t, "ok", string(body))
	assert.Equal(t, 1, tr.requests)
	assert.False(t, tr.closeCalled)
}

func TestContextEvictionClosesClientsetTransport(t *testing.T) {
	k8cache.ResetClientsetCache()
	t.Cleanup(k8cache.ResetClientsetCache)

	tr := &mockTransport{}

	restoreCreator := k8cache.SetClientsetCreator(
		func(*kubeconfig.Context, string) (*kubernetes.Clientset, error) {
			return kubernetes.NewForConfig(&rest.Config{
				Host:      "http://localhost:8080",
				Transport: tr,
			})
		},
	)

	defer restoreCreator()

	kContext := &kubeconfig.Context{ClusterID: "disconnect"}
	_, err := k8cache.GetClientSetForTesting("cluster\x00connection", kContext, "token")
	require.NoError(t, err)

	k8cache.EvictClientsetsForClusterForTesting("cluster\x00connection")

	assert.True(t, tr.closeCalled)
}

func TestContextEvictionRejectsLateClientset(t *testing.T) {
	k8cache.ResetClientsetCache()
	t.Cleanup(k8cache.ResetClientsetCache)

	tr := &mockTransport{}
	started := make(chan struct{})
	release := make(chan struct{})

	restoreCreator := k8cache.SetClientsetCreator(
		func(*kubeconfig.Context, string) (*kubernetes.Clientset, error) {
			close(started)
			<-release

			return kubernetes.NewForConfig(&rest.Config{
				Host:      "http://localhost:8080",
				Transport: tr,
			})
		},
	)

	defer restoreCreator()

	const connection = "cluster\x00connection"

	authorizationConnection := k8cache.CaptureClientsetConnection(connection, "token")

	result := make(chan error, 1)

	go func() {
		_, err := k8cache.GetClientSetForConnection(
			authorizationConnection,
			&kubeconfig.Context{ClusterID: "old"},
			"token",
		)
		result <- err
	}()

	<-started
	k8cache.EvictClientsetsForClusterForTesting(connection)
	close(release)

	require.Error(t, <-result)
	assert.True(t, tr.closeCalled)
}

func TestTokenEvictionRejectsLateClientset(t *testing.T) {
	k8cache.ResetClientsetCache()
	t.Cleanup(k8cache.ResetClientsetCache)

	tr := &mockTransport{}
	started := make(chan struct{})
	release := make(chan struct{})

	restoreCreator := k8cache.SetClientsetCreator(
		func(*kubeconfig.Context, string) (*kubernetes.Clientset, error) {
			close(started)
			<-release

			return kubernetes.NewForConfig(&rest.Config{
				Host:      "http://localhost:8080",
				Transport: tr,
			})
		},
	)

	defer restoreCreator()

	const connection = "cluster\x00connection"

	authorizationConnection := k8cache.CaptureClientsetConnection(connection, "token")

	result := make(chan error, 1)

	go func() {
		_, err := k8cache.GetClientSetForConnection(
			authorizationConnection, &kubeconfig.Context{ClusterID: "old"}, "token",
		)
		result <- err
	}()

	<-started
	k8cache.EvictClientsetsForToken(connection, "token")
	close(release)

	require.Error(t, <-result)
	assert.True(t, tr.closeCalled)
}

func TestSameTokenReconnectUsesFreshClientsetGeneration(t *testing.T) {
	k8cache.ResetClientsetCache()
	t.Cleanup(k8cache.ResetClientsetCache)

	created := atomic.Int32{}

	restoreCreator := k8cache.SetClientsetCreator(
		func(*kubeconfig.Context, string) (*kubernetes.Clientset, error) {
			created.Add(1)

			return kubernetes.NewForConfig(&rest.Config{Host: "http://localhost:8080"})
		},
	)
	defer restoreCreator()

	const connection = "cluster\x00connection"

	oldGeneration := k8cache.CaptureClientsetConnection(connection, "token")
	_, err := k8cache.GetClientSetForConnection(
		oldGeneration, &kubeconfig.Context{ClusterID: "old"}, "token",
	)
	require.NoError(t, err)

	k8cache.EvictClientsetsForToken(connection, "token")
	newGeneration := k8cache.CaptureClientsetConnection(connection, "token")
	require.NotEqual(t, oldGeneration, newGeneration)

	_, err = k8cache.GetClientSetForConnection(
		newGeneration, &kubeconfig.Context{ClusterID: "new"}, "token",
	)
	require.NoError(t, err)
	assert.EqualValues(t, 2, created.Load())
	assert.True(t, k8cache.HasCachedClientset(connection, "token"))
}

func TestContextEvictionRejectsGenerationsCapturedAfterTeardown(t *testing.T) {
	k8cache.ResetClientsetCache()
	t.Cleanup(k8cache.ResetClientsetCache)

	created := atomic.Int32{}

	restoreCreator := k8cache.SetClientsetCreator(
		func(*kubeconfig.Context, string) (*kubernetes.Clientset, error) {
			created.Add(1)

			return nil, errors.New("unexpected clientset creation")
		},
	)
	defer restoreCreator()

	const connection = "cluster\x00connection"
	k8cache.EvictClientsetsForClusterForTesting(connection)
	lateConnection := k8cache.CaptureClientsetConnection(connection, "token")

	_, err := k8cache.GetClientSetForConnection(
		lateConnection, &kubeconfig.Context{ClusterID: "late"}, "token",
	)
	require.ErrorContains(t, err, "clientset connection was reset")
	assert.Zero(t, created.Load())
}

func TestIsAllowedForConnectionRejectsTornDownGeneration(t *testing.T) {
	k8cache.ResetClientsetCache()
	t.Cleanup(k8cache.ResetClientsetCache)

	var creates atomic.Int32

	restoreCreator := k8cache.SetClientsetCreator(
		func(*kubeconfig.Context, string) (*kubernetes.Clientset, error) {
			creates.Add(1)

			return nil, errors.New("unexpected clientset creation")
		},
	)
	defer restoreCreator()

	kContext := &kubeconfig.Context{
		Name:        "stale",
		ClusterID:   "stale",
		KubeContext: &api.Context{Cluster: "stale", AuthInfo: "stale"},
		Cluster:     &api.Cluster{Server: "https://example.invalid"},
		AuthInfo:    &api.AuthInfo{},
	}
	connection, _, err := k8cache.ContextCacheKeyAndGeneration("stale", kContext)
	require.NoError(t, err)

	authorizationConnection := k8cache.CaptureClientsetConnection(connection, "token")

	kContext.ResetProxy()
	k8cache.EvictClientsetsForClusterForTesting(connection)

	request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/pods", nil)
	request = mux.SetURLVars(request, map[string]string{"api": "api/v1/pods"})
	request.Header.Set("Authorization", "Bearer token")
	_, err = k8cache.IsAllowedForConnection("stale", authorizationConnection, kContext, request)

	require.ErrorContains(t, err, "clientset connection was reset")
	assert.Zero(t, creates.Load())
}
