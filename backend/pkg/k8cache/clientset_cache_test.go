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

package k8cache_test

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/k8cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/tools/clientcmd/api"
)

func makeTestContext(clusterName string) *kubeconfig.Context {
	return &kubeconfig.Context{
		ClusterID:   "/path+" + clusterName,
		Cluster:     &api.Cluster{Server: "https://example.com"},
		AuthInfo:    &api.AuthInfo{Token: "test"},
		KubeContext: &api.Context{Cluster: clusterName},
	}
}

// 1. Basic behavior: creation, reuse, token independence, context independence.
func TestClientsetCache_BasicBehavior(t *testing.T) {
	var createCount atomic.Int32

	cache := k8cache.NewClientsetCache(
		k8cache.WithClientsetCreator(func(_ *kubeconfig.Context, _ string) (*kubernetes.Clientset, error) {
			createCount.Add(1)
			return &kubernetes.Clientset{}, nil
		}),
	)

	ctxA := makeTestContext("cluster-a")
	ctxB := makeTestContext("cluster-b")

	// First call creates a clientset
	cs1, err := cache.GetClientSet("cluster-a", ctxA, "token-1")
	require.NoError(t, err)
	assert.NotNil(t, cs1)
	assert.Equal(t, int32(1), createCount.Load())

	// Second call for the same context/token reuses it
	cs2, err := cache.GetClientSet("cluster-a", ctxA, "token-1")
	require.NoError(t, err)
	assert.Same(t, cs1, cs2, "expected reused clientset instance")
	assert.Equal(t, int32(1), createCount.Load())

	// Different tokens remain independent
	cs3, err := cache.GetClientSet("cluster-a", ctxA, "token-2")
	require.NoError(t, err)
	assert.NotNil(t, cs3)
	assert.NotSame(t, cs1, cs3)
	assert.Equal(t, int32(2), createCount.Load())

	// Different contexts remain independent
	cs4, err := cache.GetClientSet("cluster-b", ctxB, "token-1")
	require.NoError(t, err)
	assert.NotNil(t, cs4)
	assert.NotSame(t, cs1, cs4)
	assert.Equal(t, int32(3), createCount.Load())
}

// 2. Concurrency: same-key deduplication.
func TestClientsetCache_ConcurrencySameKey(t *testing.T) {
	const goroutines = 15

	var (
		createCount   atomic.Int32
		waiters       atomic.Int32
		readyToCreate = make(chan struct{})
	)

	cache := k8cache.NewClientsetCache(
		k8cache.WithInFlightWaitHook(func() {
			if waiters.Add(1) == int32(goroutines-1) {
				close(readyToCreate)
			}
		}),
		k8cache.WithClientsetCreator(func(_ *kubeconfig.Context, _ string) (*kubernetes.Clientset, error) {
			<-readyToCreate
			createCount.Add(1)

			return &kubernetes.Clientset{}, nil
		}),
	)

	ctx := makeTestContext("cluster-conc")

	var wg sync.WaitGroup

	errs := make([]error, goroutines)
	clientsets := make([]*kubernetes.Clientset, goroutines)

	wg.Add(goroutines)

	for i := 0; i < goroutines; i++ {
		go func(idx int) {
			defer wg.Done()

			clientsets[idx], errs[idx] = cache.GetClientSet("cluster-conc", ctx, "same-token")
		}(i)
	}

	wg.Wait()

	for i, err := range errs {
		assert.NoError(t, err, "goroutine %d failed", i)
		assert.NotNil(t, clientsets[i])
		assert.Same(t, clientsets[0], clientsets[i], "all waiters must receive the same clientset")
	}

	assert.Equal(t, int32(1), createCount.Load())
	assert.Equal(t, 0, cache.InFlightLen())
}

// 2b. Concurrency: creator error propagation.
func TestClientsetCache_ConcurrencyCreatorError(t *testing.T) {
	const goroutines = 12

	var (
		createCount atomic.Int32
		waiters     atomic.Int32
		readyToFail = make(chan struct{})
	)

	expectedErr := fmt.Errorf("connection refused")

	cache := k8cache.NewClientsetCache(
		k8cache.WithInFlightWaitHook(func() {
			if waiters.Add(1) == int32(goroutines-1) {
				close(readyToFail)
			}
		}),
		k8cache.WithClientsetCreator(func(_ *kubeconfig.Context, _ string) (*kubernetes.Clientset, error) {
			<-readyToFail
			createCount.Add(1)

			return nil, expectedErr
		}),
	)

	ctx := makeTestContext("cluster-err")

	var wg sync.WaitGroup

	errs := make([]error, goroutines)

	wg.Add(goroutines)

	for i := 0; i < goroutines; i++ {
		go func(idx int) {
			defer wg.Done()

			_, errs[idx] = cache.GetClientSet("cluster-err", ctx, "token-fail")
		}(i)
	}

	wg.Wait()

	assert.Equal(t, int32(1), createCount.Load())

	for i, err := range errs {
		assert.Error(t, err, "goroutine %d should have failed", i)
		assert.ErrorIs(t, err, expectedErr, "goroutine %d should have received expected error", i)
	}

	assert.Equal(t, 0, cache.InFlightLen(), "inFlight should be empty")
	assert.Equal(t, 0, cache.Len(), "cache should be empty")

	// Subsequent call can retry and succeed
	cache.SetInFlightWaitHook(nil)
	cache.SetClientsetCreator(func(_ *kubeconfig.Context, _ string) (*kubernetes.Clientset, error) {
		return &kubernetes.Clientset{}, nil
	})

	cs, err := cache.GetClientSet("cluster-err", ctx, "token-fail")
	assert.NoError(t, err)
	assert.NotNil(t, cs)
}

// 3. Instance isolation: multiple cache instances never share state.
func TestClientsetCache_InstanceIsolation(t *testing.T) {
	cacheA := k8cache.NewClientsetCache()
	cacheB := k8cache.NewClientsetCache()

	ctx := makeTestContext("cluster-iso")

	cacheA.SetClientsetCreator(func(_ *kubeconfig.Context, _ string) (*kubernetes.Clientset, error) {
		return &kubernetes.Clientset{}, nil
	})
	cacheB.SetClientsetCreator(func(_ *kubeconfig.Context, _ string) (*kubernetes.Clientset, error) {
		return &kubernetes.Clientset{}, nil
	})

	// Populate cacheA
	csA, err := cacheA.GetClientSet("cluster-iso", ctx, "token-iso")
	require.NoError(t, err)
	assert.NotNil(t, csA)

	assert.Equal(t, 1, cacheA.Len())
	assert.Equal(t, 0, cacheB.Len(), "cacheB must not observe cacheA's cached state")

	// Block prefix on cacheA
	cacheA.EvictClientsetsForCluster("cluster-iso")
	assert.True(t, cacheA.IsPrefixBlocked("cluster-iso"))
	assert.False(t, cacheB.IsPrefixBlocked("cluster-iso"), "cacheB must not observe cacheA's blocked prefix")

	csB, err := cacheB.GetClientSet("cluster-iso", ctx, "token-iso")
	require.NoError(t, err)
	assert.NotNil(t, csB)
	assert.NotSame(t, csA, csB, "cacheA and cacheB must not share clientset instances")

	assert.Equal(t, 0, cacheA.Len(), "cacheA must remain 0 because cluster-iso is blocked")
	assert.Equal(t, 1, cacheB.Len(), "cacheB must have 1 entry")
}

func TestClientsetCache_SSARAndCreatorIsolation(t *testing.T) {
	key := "cluster\x00revision\x00token\x00pods"
	cacheA := k8cache.NewClientsetCache()
	cacheB := k8cache.NewClientsetCache()

	cacheA.StoreSSARForTesting(key, true)
	cacheB.StoreSSARForTesting(key, false)

	allowedA, foundA := cacheA.GetSSARForTesting(key)
	allowedB, foundB := cacheB.GetSSARForTesting(key)

	require.True(t, foundA)
	require.True(t, foundB)
	assert.True(t, allowedA)
	assert.False(t, allowedB)

	ctx := &kubeconfig.Context{
		Name:        "cluster",
		Cluster:     &api.Cluster{Server: "https://example.test"},
		AuthInfo:    &api.AuthInfo{},
		KubeContext: &api.Context{Cluster: "cluster"},
	}
	first := &kubernetes.Clientset{}
	second := &kubernetes.Clientset{}

	cacheA.SetClientsetCreator(func(*kubeconfig.Context, string) (*kubernetes.Clientset, error) {
		return first, nil
	})
	cacheB.SetClientsetCreator(func(*kubeconfig.Context, string) (*kubernetes.Clientset, error) {
		return second, nil
	})

	clientA, err := cacheA.GetClientSet("cluster", ctx, "token")
	require.NoError(t, err)
	clientB, err := cacheB.GetClientSet("cluster", ctx, "token")
	require.NoError(t, err)

	assert.Same(t, first, clientA)
	assert.Same(t, second, clientB)
}

func TestClientsetCache_CapacityAdmissionDoesNotScanUnrelatedShards(t *testing.T) {
	cache := k8cache.NewClientsetCache(k8cache.WithClientsetCreator(
		func(*kubeconfig.Context, string) (*kubernetes.Clientset, error) {
			return &kubernetes.Clientset{}, nil
		},
	))
	require.NoError(t, cache.SetMaxClientsets(10))

	ctx := makeTestContext("capacity")
	revision, err := k8cache.ContextCacheKey("capacity", ctx)
	require.NoError(t, err)

	targetShard := cache.ShardForPrefixForTesting(revision)

	for i := range cache.ShardCountForTesting() {
		if i != targetShard {
			cache.LockShardForTesting(i)
		}
	}

	result := make(chan error, 1)

	go func() {
		_, getErr := cache.GetClientSet("capacity", ctx, "token")
		result <- getErr
	}()

	select {
	case getErr := <-result:
		require.NoError(t, getErr)
	case <-time.After(time.Second):
		for i := range cache.ShardCountForTesting() {
			if i != targetShard {
				cache.UnlockShardForTesting(i)
			}
		}

		t.Fatal("capacity admission scanned unrelated shards")
	}

	for i := range cache.ShardCountForTesting() {
		if i != targetShard {
			cache.UnlockShardForTesting(i)
		}
	}
}

func TestClientsetCache_BelowCapacityCompletionDoesNotScanUnrelatedShards(t *testing.T) {
	t.Run("failed creation", func(t *testing.T) {
		testBelowCapacityCompletionDoesNotScan(t, true, false)
	})
	t.Run("blocked creation", func(t *testing.T) {
		testBelowCapacityCompletionDoesNotScan(t, false, true)
	})
}

//nolint:funlen // The test needs explicit shard locking and completion interleaving.
func testBelowCapacityCompletionDoesNotScan(t *testing.T, fail, block bool) {
	t.Helper()

	creationStarted := make(chan struct{})
	allowCompletion := make(chan struct{})
	cache := k8cache.NewClientsetCache(
		k8cache.WithClientsetCreator(
			func(*kubeconfig.Context, string) (*kubernetes.Clientset, error) {
				close(creationStarted)
				<-allowCompletion

				if fail {
					return nil, assert.AnError
				}

				return &kubernetes.Clientset{}, nil
			},
		),
	)
	require.NoError(t, cache.SetMaxClientsets(4))

	ctx := makeTestContext("below-capacity")
	revision, err := k8cache.ContextCacheKey("below-capacity", ctx)
	require.NoError(t, err)

	targetShard := cache.ShardForPrefixForTesting(revision)
	result := make(chan error, 1)

	go func() {
		_, getErr := cache.GetClientSet("below-capacity", ctx, "token")
		result <- getErr
	}()

	<-creationStarted

	if block {
		cache.EvictClientsetsForCluster("below-capacity")
	}

	for i := range cache.ShardCountForTesting() {
		if i != targetShard {
			cache.LockShardForTesting(i)
		}
	}

	defer func() {
		for i := range cache.ShardCountForTesting() {
			if i != targetShard {
				cache.UnlockShardForTesting(i)
			}
		}
	}()

	close(allowCompletion)

	select {
	case getErr := <-result:
		if fail {
			require.ErrorIs(t, getErr, assert.AnError)
		} else {
			require.NoError(t, getErr)
		}
	case <-time.After(time.Second):
		t.Fatal("below-capacity completion scanned unrelated shards")
	}
}

func TestGetClientSet_ReplacedContext(t *testing.T) {
	firstContext := makeTestContext("reloaded")
	reloadedContext := firstContext.Copy()
	first := &kubernetes.Clientset{}
	reloaded := &kubernetes.Clientset{}

	firstKey, err := k8cache.ContextCacheKey("reloaded", firstContext)
	require.NoError(t, err)
	reloadedKey, err := k8cache.ContextCacheKey("reloaded", reloadedContext)
	require.NoError(t, err)
	require.Equal(t, firstKey, reloadedKey, "credential reload keeps the serialized connection key")

	cache := k8cache.NewClientsetCache(k8cache.WithClientsetCreator(
		func(k *kubeconfig.Context, _ string) (*kubernetes.Clientset, error) {
			if k == firstContext {
				return first, nil
			}

			return reloaded, nil
		},
	))

	created, err := cache.GetClientSet("reloaded", firstContext, "token")
	require.NoError(t, err)
	require.Same(t, first, created)

	created, err = cache.GetClientSet("reloaded", reloadedContext, "token")
	require.NoError(t, err)
	require.Same(t, reloaded, created)

	created, err = cache.GetClientSet("reloaded", reloadedContext, "token")
	require.NoError(t, err)
	require.Same(t, reloaded, created)
	require.Equal(t, 1, cache.Len())
}

func TestClientsetCache_LateReplacedContextCannotOverwriteCurrentClientset(t *testing.T) {
	firstContext := makeTestContext("reloaded-in-flight")
	reloadedContext := firstContext.Copy()
	first := &kubernetes.Clientset{}
	reloaded := &kubernetes.Clientset{}
	started := make(chan struct{})
	releaseFirst := make(chan struct{})

	cache := k8cache.NewClientsetCache(k8cache.WithClientsetCreator(
		func(k *kubeconfig.Context, _ string) (*kubernetes.Clientset, error) {
			if k == firstContext {
				close(started)
				<-releaseFirst

				return first, nil
			}

			return reloaded, nil
		},
	))
	require.NoError(t, cache.SetMaxClientsets(1))

	type result struct {
		client *kubernetes.Clientset
		err    error
	}

	firstDone := make(chan result, 1)

	go func() {
		client, getErr := cache.GetClientSet("reloaded-in-flight", firstContext, "token")
		firstDone <- result{client: client, err: getErr}
	}()

	<-started

	current, err := cache.GetClientSet("reloaded-in-flight", reloadedContext, "token")
	require.NoError(t, err)
	require.Same(t, reloaded, current)

	close(releaseFirst)

	firstResult := <-firstDone
	require.NoError(t, firstResult.err)
	require.Same(t, first, firstResult.client)
	require.Equal(t, 1, cache.Len(), "a stale creator must not evict the replacement from a full cache")

	again, err := cache.GetClientSet("reloaded-in-flight", reloadedContext, "token")
	require.NoError(t, err)
	require.Same(t, reloaded, again)
	require.Equal(t, 1, cache.Len())
	require.Zero(t, cache.InFlightLen())
}

func TestClientsetCache_DefaultCreatorIsolatesReloadedCertificateTransport(t *testing.T) {
	peerCertificates := make(chan *x509.Certificate, 2)
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		peerCertificates <- r.TLS.PeerCertificates[0]

		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("{}"))
	}))
	server.TLS = &tls.Config{ClientAuth: tls.RequireAnyClientCert}
	server.StartTLS()
	t.Cleanup(server.Close)

	credentialDir := t.TempDir()
	certFile := filepath.Join(credentialDir, "client.crt")
	keyFile := filepath.Join(credentialDir, "client.key")
	firstSerial := big.NewInt(1)
	secondSerial := big.NewInt(2)
	firstCertPEM, firstKeyPEM := clientCertificatePair(t, firstSerial)
	writeFile(t, certFile, firstCertPEM)
	writeFile(t, keyFile, firstKeyPEM)

	firstContext := makeTestContext("certificate-reload")
	firstContext.Source = kubeconfig.KubeConfig
	firstContext.Cluster.Server = server.URL
	firstContext.Cluster.CertificateAuthorityData = pem.EncodeToMemory(&pem.Block{
		Type:  "CERTIFICATE",
		Bytes: server.Certificate().Raw,
	})
	firstContext.AuthInfo.Token = ""
	firstContext.AuthInfo.ClientCertificate = certFile
	firstContext.AuthInfo.ClientKey = keyFile

	cache := k8cache.NewClientsetCache()
	firstClient, err := cache.GetClientSet("certificate-reload", firstContext, "")
	require.NoError(t, err)
	_, err = firstClient.Discovery().RESTClient().Get().AbsPath("/version").DoRaw(context.Background())
	require.NoError(t, err)
	require.Equal(t, firstSerial, (<-peerCertificates).SerialNumber)

	secondCertPEM, secondKeyPEM := clientCertificatePair(t, secondSerial)
	writeFile(t, certFile, secondCertPEM)
	writeFile(t, keyFile, secondKeyPEM)

	reloadedContext := firstContext.Copy()

	secondClient, err := cache.GetClientSet("certificate-reload", reloadedContext, "")
	require.NoError(t, err)
	require.NotSame(t, firstClient, secondClient)
	_, err = secondClient.Discovery().RESTClient().Get().AbsPath("/version").DoRaw(context.Background())
	require.NoError(t, err)
	require.Equal(t, secondSerial, (<-peerCertificates).SerialNumber)
}

func clientCertificatePair(t *testing.T, serial *big.Int) ([]byte, []byte) {
	t.Helper()

	privateKey, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)

	template := &x509.Certificate{
		SerialNumber: serial,
		Subject:      pkix.Name{CommonName: "headlamp-cache-test"},
		NotBefore:    time.Now().Add(-time.Minute),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &privateKey.PublicKey, privateKey)
	require.NoError(t, err)

	return pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}),
		pem.EncodeToMemory(&pem.Block{Type: "RSA PRIVATE KEY", Bytes: x509.MarshalPKCS1PrivateKey(privateKey)})
}

func writeFile(t *testing.T, path string, contents []byte) {
	t.Helper()
	require.NoError(t, os.WriteFile(path, contents, 0o600))
}

// 4. Context removal: eviction, prefix blocking, reactivation, and stateless isolation.
func TestClientsetCache_ContextRemoval(t *testing.T) {
	cache := k8cache.NewClientsetCache(
		k8cache.WithClientsetCreator(func(_ *kubeconfig.Context, _ string) (*kubernetes.Clientset, error) {
			return &kubernetes.Clientset{}, nil
		}),
	)

	const (
		cluster1User1 = "cluster1\x00user1"
		cluster1User2 = "cluster1\x00user2"
	)

	ctx1 := makeTestContext(cluster1User1)
	ctx2 := makeTestContext(cluster1User2)

	// Create clientsets for two stateless users on cluster1
	cs1, err := cache.GetClientSet(cluster1User1, ctx1, "tok-1")
	require.NoError(t, err)
	assert.NotNil(t, cs1)

	cs2, err := cache.GetClientSet(cluster1User2, ctx2, "tok-2")
	require.NoError(t, err)
	assert.NotNil(t, cs2)

	assert.Equal(t, 2, cache.Len())

	// Evict user1
	cache.EvictClientsetsForCluster(cluster1User1)

	// User1 is evicted and blocked
	assert.Equal(t, 1, cache.Len(), "user2's clientset must remain")
	assert.True(t, cache.IsPrefixBlocked(cluster1User1))
	assert.False(t, cache.IsPrefixBlocked(cluster1User2))

	// Creating again for user1 returns a clientset, but does NOT cache it because user1 is blocked
	cs1New, err := cache.GetClientSet(cluster1User1, ctx1, "tok-1")
	require.NoError(t, err)
	assert.NotNil(t, cs1New)
	assert.Equal(t, 1, cache.Len(), "blocked user1 clientset must not be cached")

	// Reactivate user1
	cache.ClearBlockedClientsetPrefixesForActiveContexts([]string{cluster1User1})
	assert.False(t, cache.IsPrefixBlocked(cluster1User1), "block must be cleared")

	// Creating after unblock caches it
	cs1Reactivated, err := cache.GetClientSet(cluster1User1, ctx1, "tok-1")
	require.NoError(t, err)
	assert.NotNil(t, cs1Reactivated)
	assert.Equal(t, 2, cache.Len(), "user1 should now be cached again")
}

// 5. Removal during in-flight creation: waiters get clientset, but not cached, prefix blocked.
func TestClientsetCache_RemovalDuringInFlightCreation(t *testing.T) {
	creationStarted := make(chan struct{})
	allowCompletion := make(chan struct{})

	var allowCompletionOnce sync.Once

	safeAllowCompletion := func() {
		allowCompletionOnce.Do(func() {
			close(allowCompletion)
		})
	}
	defer safeAllowCompletion()

	cache := k8cache.NewClientsetCache(
		k8cache.WithClientsetCreator(func(_ *kubeconfig.Context, _ string) (*kubernetes.Clientset, error) {
			close(creationStarted)
			<-allowCompletion

			return &kubernetes.Clientset{}, nil
		}),
	)

	ctx := makeTestContext("cluster-inflight-rem")

	var (
		wg     sync.WaitGroup
		cs     *kubernetes.Clientset
		getErr error
	)

	wg.Add(1)
	go func() {
		defer wg.Done()

		cs, getErr = cache.GetClientSet("cluster-inflight-rem", ctx, "token-x")
	}()

	// Wait until creation starts
	<-creationStarted

	// Remove context while creation is in-flight
	cache.EvictClientsetsForCluster("cluster-inflight-rem")
	assert.True(t, cache.IsPrefixBlocked("cluster-inflight-rem"))

	// Now allow creation to complete
	safeAllowCompletion()
	wg.Wait()

	// Waiter receives the clientset without error
	assert.NoError(t, getErr)
	assert.NotNil(t, cs)

	// But it must NOT be cached
	assert.Equal(t, 0, cache.Len(), "completed clientset must not be inserted into cache for removed context")
	assert.True(t, cache.IsPrefixBlocked("cluster-inflight-rem"), "prefix must remain blocked")
}

// 6. TTL: active, expired, mixed, and boundary behavior.
func TestClientsetCache_TTL(t *testing.T) {
	cache := k8cache.NewClientsetCache(
		k8cache.WithTTL(10 * time.Minute),
	)

	now := time.Now()

	// 1 active (used 2 min ago)
	cache.SeedClientset("active", now.Add(-2*time.Minute))
	// 1 expired (used 15 min ago)
	cache.SeedClientset("expired", now.Add(-15*time.Minute))
	// 1 at boundary (used 10m - 5s ago => active)
	cache.SeedClientset("at-boundary", now.Add(-10*time.Minute+5*time.Second))
	// 1 past boundary (used 10m + 5s ago => expired)
	cache.SeedClientset("past-boundary", now.Add(-10*time.Minute-5*time.Second))

	assert.Equal(t, 4, cache.Len())

	evicted := cache.EvictExpired(now)
	assert.Equal(t, 2, evicted, "expected 2 expired clientsets evicted")
	assert.Equal(t, 2, cache.Len(), "expected 2 active clientsets remaining")
}

// 7. Janitor lifecycle: cancellable context and clean shutdown without leaked goroutines.
func TestClientsetCache_JanitorLifecycle(t *testing.T) {
	t.Run("cancellation stops janitor without goroutine leak", func(t *testing.T) {
		cache := k8cache.NewClientsetCache(
			k8cache.WithJanitorInterval(10 * time.Millisecond),
		)

		ctx, cancel := context.WithCancel(context.Background())
		cache.Start(ctx)

		// Cancel context
		cancel()

		// Stop should return immediately because janitor exits on ctx.Done()
		stopped := make(chan struct{})

		go func() {
			cache.Stop()
			close(stopped)
		}()

		select {
		case <-stopped:
			// Success
		case <-time.After(2 * time.Second):
			t.Fatal("janitor failed to stop after context cancellation")
		}
	})

	t.Run("Stop stops janitor cleanly", func(t *testing.T) {
		cache := k8cache.NewClientsetCache(
			k8cache.WithJanitorInterval(10 * time.Millisecond),
		)

		cache.Start(context.Background())

		stopped := make(chan struct{})

		go func() {
			cache.Stop()
			close(stopped)
		}()

		select {
		case <-stopped:
			// Success
		case <-time.After(2 * time.Second):
			t.Fatal("janitor Stop timed out")
		}
	})
}

//nolint:funlen // Deterministic concurrent test coordinating goroutine barriers.
func TestClientsetCache_JanitorLifecycle_DeterministicRestartInterleaving(t *testing.T) {
	tickStarted := make(chan struct{})
	allowExit := make(chan struct{})

	cache := k8cache.NewClientsetCache(
		k8cache.WithJanitorInterval(5*time.Millisecond),
		k8cache.WithJanitorLoopHook(func() {
			select {
			case tickStarted <- struct{}{}:
				<-allowExit
			default:
			}
		}),
	)

	var allowExitOnce sync.Once

	safeAllowExit := func() {
		allowExitOnce.Do(func() {
			close(allowExit)
		})
	}
	defer func() {
		safeAllowExit()
		cache.SetJanitorStopHook(nil)
		cache.SetJanitorStartHook(nil)
		cache.Stop()
	}()

	cache.Start(context.Background())

	// Wait until the janitor goroutine enters the tick hook and is held.
	select {
	case <-tickStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for janitor loop tick")
	}

	stopHoldingLock := make(chan struct{})

	cache.SetJanitorStopHook(func() {
		close(stopHoldingLock)
	})

	startAttempted := make(chan struct{})

	cache.SetJanitorStartHook(func() {
		close(startAttempted)
	})

	stopDone := make(chan struct{})

	// Call Stop() in a separate goroutine. Stop() will close stopCh, trigger janitorStopHook,
	// and block on janitorWg.Wait() while holding janitorMu.
	go func() {
		cache.Stop()
		close(stopDone)
	}()

	// Wait until Stop() has acquired janitorMu and reached its wait barrier.
	select {
	case <-stopHoldingLock:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for Stop() to acquire lifecycle lock")
	}

	// Attempt a concurrent Start() while Stop() holds the lifecycle mutex.
	// Because Stop() holds janitorMu until the old goroutine fully joins, Start() must block.
	startDone := make(chan struct{})

	go func() {
		cache.Start(context.Background())
		close(startDone)
	}()

	// Wait until Start() has begun execution and reached janitorMu.Lock().
	select {
	case <-startAttempted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for Start() to attempt acquiring lifecycle lock")
	}

	// Verify Start() has not completed because Stop() holds the lifecycle mutex.
	select {
	case <-startDone:
		t.Fatal("Start() should not complete while Stop() is in progress")
	default:
	}

	// Release the held janitor goroutine so it can receive stopCh and exit cleanly.
	safeAllowExit()

	// Stop() should now complete cleanly.
	select {
	case <-stopDone:
	case <-time.After(2 * time.Second):
		t.Fatal("Stop() timed out waiting for janitor to exit")
	}

	// Once Stop() completes and releases janitorMu, the concurrent Start() should finish.
	select {
	case <-startDone:
	case <-time.After(2 * time.Second):
		t.Fatal("Start() timed out waiting to acquire lifecycle lock")
	}

	// Clear hooks before stopping the newly started janitor.
	cache.SetJanitorStopHook(nil)
	cache.SetJanitorStartHook(nil)

	// Stop the newly started janitor cleanly.
	stoppedSecond := make(chan struct{})

	go func() {
		cache.Stop()
		close(stoppedSecond)
	}()

	select {
	case <-stoppedSecond:
	case <-time.After(2 * time.Second):
		t.Fatal("second Stop() timed out")
	}
}

func TestClientsetCache_JanitorLifecycle_ConcurrentStartStop(t *testing.T) {
	cache := k8cache.NewClientsetCache(
		k8cache.WithJanitorInterval(5 * time.Millisecond),
	)

	const (
		iterations  = 50
		concurrency = 4
	)

	var wg sync.WaitGroup

	wg.Add(concurrency * 2)

	for i := 0; i < concurrency; i++ {
		go func() {
			defer wg.Done()

			for j := 0; j < iterations; j++ {
				cache.Start(context.Background())
			}
		}()

		go func() {
			defer wg.Done()

			for j := 0; j < iterations; j++ {
				cache.Stop()
			}
		}()
	}

	wg.Wait()
	cache.Stop()
}

func TestClientsetCache_JanitorLifecycle_RestartAfterContextCancel(t *testing.T) {
	cache := k8cache.NewClientsetCache(
		k8cache.WithJanitorInterval(10 * time.Millisecond),
	)
	defer cache.Stop()

	ctx, cancel := context.WithCancel(context.Background())
	cache.Start(ctx)
	janitorDone := cache.JanitorDone()

	// Cancel context to trigger janitor exit via ctx.Done()
	cancel()

	// Wait deterministically for the goroutine to observe cancellation and exit
	select {
	case <-janitorDone:
	case <-time.After(2 * time.Second):
		t.Fatal("janitor timed out waiting to exit after context cancellation")
	}

	// Subsequent Start with a new context should detect prior exit and launch a new janitor
	newCtx := context.Background()
	cache.Start(newCtx)

	stopped := make(chan struct{})

	go func() {
		cache.Stop()
		close(stopped)
	}()

	select {
	case <-stopped:
	case <-time.After(2 * time.Second):
		t.Fatal("Stop() timed out after janitor restart")
	}
}

func TestClientsetCache_JanitorLifecycle_Idempotent(t *testing.T) {
	cache := k8cache.NewClientsetCache(
		k8cache.WithJanitorInterval(10 * time.Millisecond),
	)

	// Multiple consecutive Stop calls on unstarted cache should not panic or hang
	cache.Stop()
	cache.Stop()

	// Start cache
	cache.Start(context.Background())
	// Calling Start again while already running should be a no-op
	cache.Start(context.Background())

	// Multiple consecutive Stop calls on running cache
	cache.Stop()
	cache.Stop()
}

// 8. Atomic cache lookup and in-flight registration prevents duplicate creation.
func TestClientsetCache_AtomicCacheLookupAndInFlightRegistration(t *testing.T) {
	var createCount atomic.Int32

	cache := k8cache.NewClientsetCache(
		k8cache.WithClientsetCreator(func(_ *kubeconfig.Context, _ string) (*kubernetes.Clientset, error) {
			createCount.Add(1)
			time.Sleep(10 * time.Millisecond)

			return &kubernetes.Clientset{}, nil
		}),
	)

	ctx := makeTestContext("cluster-atomic")

	const totalCallers = 20

	var wg sync.WaitGroup

	wg.Add(totalCallers)

	for i := 0; i < totalCallers; i++ {
		go func() {
			defer wg.Done()

			cs, err := cache.GetClientSet("cluster-atomic", ctx, "token-atomic")
			assert.NoError(t, err)
			assert.NotNil(t, cs)
		}()
	}

	wg.Wait()

	assert.Equal(t, int32(1), createCount.Load(), "exactly one clientset should have been created across all callers")
}

// 9. Completion boundary / second wave: arrival during creator completion does not duplicate creation.
//
//nolint:funlen // Multi-wave concurrent test covering completion boundary race.
func TestClientsetCache_CompletionBoundarySecondWave(t *testing.T) {
	var createCount atomic.Int32

	creatorUnblock := make(chan struct{})

	var creatorUnblockOnce sync.Once

	safeCreatorUnblock := func() {
		creatorUnblockOnce.Do(func() {
			close(creatorUnblock)
		})
	}
	defer safeCreatorUnblock()

	cache := k8cache.NewClientsetCache(
		k8cache.WithClientsetCreator(func(_ *kubeconfig.Context, _ string) (*kubernetes.Clientset, error) {
			createCount.Add(1)
			<-creatorUnblock

			return &kubernetes.Clientset{}, nil
		}),
	)

	ctx := makeTestContext("cluster-wave")

	wave1Started := make(chan struct{})
	wave1Done := make(chan struct{})

	var (
		wave1CS  *kubernetes.Clientset
		wave1Err error
	)

	go func() {
		close(wave1Started)

		wave1CS, wave1Err = cache.GetClientSet("cluster-wave", ctx, "tok-wave")

		close(wave1Done)
	}()

	<-wave1Started
	require.Eventually(t, func() bool {
		return cache.InFlightLen() == 1
	}, 1*time.Second, 5*time.Millisecond)

	const wave2Count = 10

	var wg sync.WaitGroup

	wg.Add(wave2Count)

	wave2CS := make([]*kubernetes.Clientset, wave2Count)
	wave2Errs := make([]error, wave2Count)

	for i := 0; i < wave2Count; i++ {
		go func(idx int) {
			defer wg.Done()

			wave2CS[idx], wave2Errs[idx] = cache.GetClientSet("cluster-wave", ctx, "tok-wave")
		}(i)
	}

	safeCreatorUnblock()
	wg.Wait()
	<-wave1Done

	require.NoError(t, wave1Err)
	assert.NotNil(t, wave1CS)
	assert.Equal(t, int32(1), createCount.Load(), "creator should only run once across both waves")

	for i := 0; i < wave2Count; i++ {
		assert.NoError(t, wave2Errs[i])
		assert.Same(t, wave1CS, wave2CS[i], "wave 2 callers must receive the exact same cached clientset")
	}
}

// 10. Repeated concurrent waves: verify consistent cleanup and single creation.
func TestClientsetCache_RepeatedConcurrentWaves(t *testing.T) {
	var createCount atomic.Int32

	cache := k8cache.NewClientsetCache(
		k8cache.WithClientsetCreator(func(_ *kubeconfig.Context, _ string) (*kubernetes.Clientset, error) {
			createCount.Add(1)

			return &kubernetes.Clientset{}, nil
		}),
	)

	ctx := makeTestContext("cluster-repeated")

	const (
		waves   = 5
		perWave = 10
	)

	for w := 0; w < waves; w++ {
		var wg sync.WaitGroup

		wg.Add(perWave)

		for i := 0; i < perWave; i++ {
			go func() {
				defer wg.Done()

				cs, err := cache.GetClientSet("cluster-repeated", ctx, "tok-repeated")
				assert.NoError(t, err)
				assert.NotNil(t, cs)
			}()
		}

		wg.Wait()
	}

	assert.Equal(t, int32(1), createCount.Load(), "creator must run exactly once across all repeated waves")
	assert.Equal(t, 0, cache.InFlightLen())
	assert.Equal(t, 1, cache.Len())
}

// 11. Regression test: Janitor cleanup releases barriers before acquiring lifecycle locks or calling Stop(),
// ensuring that a failure while the janitor is held in a loop barrier does not hang the suite in deadlock.
//
//nolint:funlen // Regression test coordinating lifecycle barrier and cleanup.
func TestClientsetCache_JanitorLifecycle_CleanupDoesNotDeadlockWhenBlocked(t *testing.T) {
	tickStarted := make(chan struct{})
	allowExit := make(chan struct{})

	cache := k8cache.NewClientsetCache(
		k8cache.WithJanitorInterval(5*time.Millisecond),
		k8cache.WithJanitorLoopHook(func() {
			select {
			case tickStarted <- struct{}{}:
				<-allowExit
			default:
			}
		}),
	)

	var allowExitOnce sync.Once

	safeAllowExit := func() {
		allowExitOnce.Do(func() {
			close(allowExit)
		})
	}

	cache.Start(context.Background())

	// Wait for janitor goroutine to enter the tick hook and be held.
	select {
	case <-tickStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for janitor loop tick")
	}

	stopStarted := make(chan struct{})

	cache.SetJanitorStopHook(func() {
		close(stopStarted)
	})

	stopDone := make(chan struct{})

	go func() {
		cache.Stop()
		close(stopDone)
	}()

	select {
	case <-stopStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for Stop to acquire lock")
	}

	// Verify that releasing allowExit first allows deferred cleanup (SetJanitorStopHook, SetJanitorStartHook, Stop)
	// to complete promptly without deadlocking while Stop is blocked on janitorWg.Wait().
	cleaned := make(chan struct{})

	go func() {
		safeAllowExit()
		cache.SetJanitorStopHook(nil)
		cache.SetJanitorStartHook(nil)
		cache.Stop()
		close(cleaned)
	}()

	select {
	case <-cleaned:
		// Succeeded promptly without deadlock.
	case <-time.After(2 * time.Second):
		t.Fatal("cleanup deadlocked while janitor was held")
	}

	select {
	case <-stopDone:
	case <-time.After(2 * time.Second):
		t.Fatal("first Stop failed to exit after cleanup unblocked janitor")
	}
}

// 12. Nil receiver and argument safety tests.
func TestClientsetCache_NilSafety(t *testing.T) {
	var nilCache *k8cache.ClientsetCache

	assert.NotPanics(t, func() {
		nilCache.Start(context.Background())
		nilCache.Stop()
		_ = nilCache.Close()
		nilCache.EvictClientsetsForCluster("prefix")
		nilCache.ClearBlockedClientsetPrefixesForActiveContexts([]string{"prefix"})
		nilCache.CollectContextKeys(make(map[string]struct{}))
		assert.Equal(t, 0, nilCache.Len())
		assert.Equal(t, 0, nilCache.InFlightLen())
		assert.False(t, nilCache.IsPrefixBlocked("prefix"))
		assert.Equal(t, 0, nilCache.EvictExpired())
	})

	ctx := makeTestContext("cluster-nil")
	cs, err := nilCache.GetClientSet("cluster-nil", ctx, "tok")
	assert.Nil(t, cs)
	assert.Error(t, err)

	req, _ := http.NewRequestWithContext(context.Background(), http.MethodGet, "/api/v1/namespaces", nil)
	allowed, authErr := nilCache.IsAllowed("cluster-nil", ctx, req)
	assert.False(t, allowed)
	assert.Error(t, authErr)

	cache := k8cache.NewClientsetCache()

	cs2, err2 := cache.GetClientSet("cluster-nil", nil, "tok")
	assert.Nil(t, cs2)
	assert.Error(t, err2)

	allowed2, authErr2 := cache.IsAllowed("cluster-nil", nil, req)
	assert.False(t, allowed2)
	assert.Error(t, authErr2)

	allowed3, authErr3 := cache.IsAllowed("cluster-nil", ctx, nil)
	assert.False(t, allowed3)
	assert.Error(t, authErr3)
}
