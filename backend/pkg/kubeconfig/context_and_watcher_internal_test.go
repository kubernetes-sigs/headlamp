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

package kubeconfig

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/fsnotify/fsnotify"
	"github.com/gofrs/flock"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

type publicationBlockingStore struct {
	ContextStore
	entered chan struct{}
	release chan struct{}
}

func (s *publicationBlockingStore) ReplaceContext(name string, old, current *Context) (bool, error) {
	if current != nil && current.Source == DynamicCluster {
		select {
		case s.entered <- struct{}{}:
		default:
		}

		<-s.release
	}

	return s.ContextStore.ReplaceContext(name, old, current)
}

func watcherTestConfig(t *testing.T, path, name string) {
	t.Helper()

	config := clientcmdapi.NewConfig()
	config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: "https://example.test"}
	config.AuthInfos["user"] = &clientcmdapi.AuthInfo{Token: "token"}
	config.Contexts[name] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
	require.NoError(t, clientcmd.WriteToFile(*config, path))
}

func TestWatcherShutdownJoinsCanceledInProcessWait(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	watcherTestConfig(t, path, "context")

	entered, release := make(chan struct{}), make(chan struct{})

	owner := make(chan error, 1)
	go func() {
		owner <- withKubeConfigPaths([]string{path}, func() error { close(entered); <-release; return nil })
	}()

	<-entered

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	started := make(chan struct{})
	go func() {
		close(started)
		NewFilePolicy().LoadAndWatchFile(ctx, NewContextStore(), path, KubeConfig, nil)
	}()

	<-started
	require.Eventually(t, func() bool {
		kubeConfigWatchers.Lock()
		defer kubeConfigWatchers.Unlock()

		return kubeConfigWatchers.active > 0
	}, 3*time.Second, 10*time.Millisecond)

	waitCtx, stop := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer stop()

	require.ErrorIs(t, WaitForKubeConfigWatchers(waitCtx), context.DeadlineExceeded)
	cancel()

	waitCtx, stop = context.WithTimeout(t.Context(), 3*time.Second)
	defer stop()

	require.NoError(t, WaitForKubeConfigWatchers(waitCtx))
	close(release)
	require.NoError(t, <-owner)
}

func TestSyncContextsCanceledBeforePublication(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	watcherTestConfig(t, path, "context")

	store := NewContextStore()
	ctx, cancel := context.WithCancel(t.Context())
	cancel()

	entries := []kubeConfigPathEntry{{raw: path, path: path}}
	require.ErrorIs(t, syncContextsLockedContext(ctx, store, entries, KubeConfig, nil, NewFilePolicy()), context.Canceled)
	contexts, err := store.GetContexts()
	require.NoError(t, err)
	require.Empty(t, contexts)
}

func TestManagedFallbackHoldsReadLockThroughPublication(t *testing.T) {
	root := t.TempDir()
	administrator, managed := filepath.Join(root, "administrator"), filepath.Join(root, "managed")
	watcherTestConfig(t, administrator, "shared")
	watcherTestConfig(t, managed, "shared")
	policy := NewFilePolicy(managed)
	require.NoError(t, policy.SetAdministratorPaths(administrator))

	store := &publicationBlockingStore{
		ContextStore: NewContextStore(), entered: make(chan struct{}, 1), release: make(chan struct{}),
	}
	require.NoError(t, policy.LoadAndStoreKubeConfig(store, administrator, KubeConfig, nil))
	require.NoError(t, os.Remove(administrator))

	done := make(chan error, 1)
	go func() { done <- policy.syncContexts(store, administrator, KubeConfig, nil) }()

	select {
	case <-store.entered:
	case err := <-done:
		t.Fatalf("sync ended before publication: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatal("fallback did not reach publication")
	}

	lock := flock.New(managed + kubeConfigLockSuffix)
	locked, err := lock.TryLock()
	require.NoError(t, err)
	require.False(t, locked)
	close(store.release)
	require.NoError(t, <-done)

	locked, err = lock.TryLock()
	require.NoError(t, err)
	require.True(t, locked)
	require.NoError(t, lock.Unlock())

	current, err := store.GetContext("shared")
	require.NoError(t, err)
	require.Equal(t, managed, current.KubeConfigPath)
}

func TestContextStoreReadersWaitForAtomicMove(t *testing.T) {
	store := NewContextStore().(*contextStore)
	original := &Context{Name: "source"}
	require.NoError(t, store.AddContext(original))

	moved := original.Copy()
	moved.Name = "destination"

	store.writeMu.Lock()
	locked := true

	t.Cleanup(func() {
		if locked {
			store.writeMu.Unlock()
		}
	})

	require.NoError(t, store.cache.Set(context.Background(), moved.Name, moved))

	started := make(chan struct{})
	result := make(chan []*Context, 1)
	readErr := make(chan error, 1)

	go func() {
		close(started)

		contexts, err := store.GetContexts()
		result <- contexts

		readErr <- err
	}()

	<-started

	select {
	case <-result:
		t.Fatal("context reader observed an in-progress two-key move")
	case <-time.After(50 * time.Millisecond):
	}

	require.NoError(t, store.cache.Delete(context.Background(), original.Name))
	store.writeMu.Unlock()

	locked = false

	require.NoError(t, <-readErr)

	contexts := <-result
	require.Len(t, contexts, 1)
	require.Equal(t, moved.Name, contexts[0].Name)
}

func TestMakeTransportForAndSourceStr(t *testing.T) {
	t.Run("makeTransportFor nil returns error", func(t *testing.T) {
		_, err := makeTransportFor(nil)
		require.ErrorContains(t, err, "cannot be nil")
	})

	t.Run("SourceStr covers all sources", func(t *testing.T) {
		assert.Equal(t, "kubeconfig", (&Context{Source: KubeConfig}).SourceStr())
		assert.Equal(t, "dynamic_cluster", (&Context{Source: DynamicCluster}).SourceStr())
		assert.Equal(t, "incluster", (&Context{Source: InCluster}).SourceStr())
		assert.Equal(t, "cluster_inventory", (&Context{Source: ClusterInventory}).SourceStr())
		assert.Equal(t, "unknown", (&Context{Source: DiscoveredCluster}).SourceStr())
		assert.Equal(t, "unknown", (&Context{Source: 999}).SourceStr())
	})
}

func TestOIDCConfigRejectsUnsafeCAFiles(t *testing.T) {
	largeCA := filepath.Join(t.TempDir(), "large-ca.crt")
	require.NoError(t, os.WriteFile(largeCA, make([]byte, maxOIDCCertificateAuthorityFileSize+1), 0o600))

	for _, tc := range []struct {
		name string
		path string
	}{
		{name: "non-regular", path: t.TempDir()},
		{name: "oversized", path: largeCA},
	} {
		t.Run(tc.name, func(t *testing.T) {
			context := &Context{
				AuthInfo: &clientcmdapi.AuthInfo{
					AuthProvider: &clientcmdapi.AuthProviderConfig{
						Name:   "oidc",
						Config: map[string]string{"idp-certificate-authority": tc.path},
					},
				},
			}

			_, err := context.OidcConfig()
			require.Error(t, err)
		})
	}
}

func TestWriteAndRemoveContextFromFile(t *testing.T) {
	dir := t.TempDir()

	cfg1 := clientcmdapi.Config{
		Clusters: map[string]*clientcmdapi.Cluster{
			"shared-cluster": {Server: "https://shared.example.com"},
		},
		AuthInfos: map[string]*clientcmdapi.AuthInfo{
			"shared-user": {Token: "tok1"},
		},
		Contexts: map[string]*clientcmdapi.Context{
			"ctx-1": {Cluster: "shared-cluster", AuthInfo: "shared-user"},
		},
	}

	require.NoError(t, WriteToFile(cfg1, dir))

	// Merge a second context sharing the same cluster and user.
	cfg2 := clientcmdapi.Config{
		Clusters: map[string]*clientcmdapi.Cluster{
			"shared-cluster": {Server: "https://shared.example.com"},
		},
		AuthInfos: map[string]*clientcmdapi.AuthInfo{
			"shared-user": {Token: "tok1"},
		},
		Contexts: map[string]*clientcmdapi.Context{
			"ctx-2": {Cluster: "shared-cluster", AuthInfo: "shared-user"},
		},
	}

	require.NoError(t, WriteToFile(cfg2, dir))

	configFile := filepath.Join(dir, "config")
	loaded, err := clientcmd.LoadFromFile(configFile)
	require.NoError(t, err)
	assert.Len(t, loaded.Contexts, 2)

	// Removing ctx-1 keeps shared-cluster and shared-user because ctx-2 still uses them.
	require.NoError(t, RemoveContextFromFile("ctx-1", configFile))

	loadedAfterFirst, err := clientcmd.LoadFromFile(configFile)
	require.NoError(t, err)
	assert.Contains(t, loadedAfterFirst.Clusters, "shared-cluster")
	assert.Contains(t, loadedAfterFirst.AuthInfos, "shared-user")

	// Removing ctx-2 orphans and removes shared-cluster and shared-user.
	require.NoError(t, RemoveContextFromFile("ctx-2", configFile))

	loadedAfterSecond, err := clientcmd.LoadFromFile(configFile)
	require.NoError(t, err)
	assert.Empty(t, loadedAfterSecond.Clusters)
	assert.Empty(t, loadedAfterSecond.AuthInfos)
}

func TestRemoveContextFromFileErrors(t *testing.T) {
	dir := t.TempDir()
	missingFile := filepath.Join(dir, "does-not-exist")
	require.Error(t, RemoveContextFromFile("ctx-1", missingFile))

	badFile := filepath.Join(dir, "bad-config")
	require.NoError(t, os.WriteFile(badFile, []byte(":::not-yaml:::"), 0o600))
	require.Error(t, RemoveContextFromFile("ctx-1", badFile))

	emptyFile := filepath.Join(dir, "empty-config")
	require.NoError(t, clientcmd.WriteToFile(clientcmdapi.Config{}, emptyFile))
	require.ErrorContains(t, RemoveContextFromFile("missing-ctx", emptyFile), "context not found")
}

func TestInClusterAndSplitHelpers(t *testing.T) {
	t.Run("deriveInClusterContextName handles invalid rest config", func(t *testing.T) {
		assert.Equal(t, "", deriveInClusterContextName(&rest.Config{Host: "://bad-host"}))
	})

	t.Run("splitKubeConfigPath", func(t *testing.T) {
		assert.Equal(t, []string{""}, splitKubeConfigPath(""))
		assert.Equal(t, []string{"/a", "/b"}, splitKubeConfigPath("/a"+string(filepath.ListSeparator)+"/b"))
	})

	t.Run("OidcConfig returns cached or error", func(t *testing.T) {
		cached := &OidcConfig{ClientID: "cid"}
		c1 := &Context{OidcConf: cached}
		got, err := c1.OidcConfig()
		require.NoError(t, err)
		assert.Equal(t, cached, got)

		c2 := &Context{AuthInfo: &clientcmdapi.AuthInfo{}}
		_, err = c2.OidcConfig()
		require.Error(t, err)
	})

	t.Run("LoadContextsFromAPIConfig loads valid and collects errors", func(t *testing.T) {
		cfg := &clientcmdapi.Config{
			Clusters: map[string]*clientcmdapi.Cluster{
				"c1": {Server: "https://example.com"},
			},
			AuthInfos: map[string]*clientcmdapi.AuthInfo{
				"u1": {Token: "tok"},
			},
			Contexts: map[string]*clientcmdapi.Context{
				"good": {Cluster: "c1", AuthInfo: "u1"},
				"bad":  {Cluster: "missing", AuthInfo: "u1"},
			},
		}
		ctxs, errs := LoadContextsFromAPIConfig(cfg, true)
		assert.Len(t, ctxs, 1)
		assert.Len(t, errs, 1)
	})
}

func TestWatcherAddFilesAndSyncContexts(t *testing.T) {
	t.Run("updateWatcherPaths handles missing and duplicate paths", func(t *testing.T) {
		w, err := fsnotify.NewWatcher()
		require.NoError(t, err)

		defer func() { _ = w.Close() }()

		dir := t.TempDir()
		f := filepath.Join(dir, "config")
		require.NoError(t, os.WriteFile(f, []byte("apiVersion: v1\nkind: Config\n"), 0o600))

		updateWatcherPaths(newFileWatcher(w), []string{f, f, filepath.Join(dir, "missing")})
		assert.Contains(t, w.WatchList(), f)
	})

	t.Run("syncContexts removes stale KubeConfig contexts and keeps others", func(t *testing.T) {
		store := NewContextStore()
		require.NoError(t, store.AddContext(&Context{
			Name:        "stale-kc",
			Source:      KubeConfig,
			KubeContext: &clientcmdapi.Context{Cluster: "c1"},
			Cluster:     &clientcmdapi.Cluster{Server: "https://example.com"},
		}))
		require.NoError(t, store.AddContext(&Context{
			Name:        "keep-dynamic",
			Source:      DynamicCluster,
			KubeContext: &clientcmdapi.Context{Cluster: "c2"},
			Cluster:     &clientcmdapi.Cluster{Server: "https://example.com"},
		}))

		err := syncContexts(store, filepath.Join(t.TempDir(), "nonexistent"), KubeConfig, nil)
		require.NoError(t, err)

		_, errStale := store.GetContext("stale-kc")
		assert.Error(t, errStale)

		_, errDyn := store.GetContext("keep-dynamic")
		assert.NoError(t, errDyn)
	})

	t.Run("toStringKeyMap and LoadContextsFromFile missing", func(t *testing.T) {
		m := map[interface{}]interface{}{"a": 1, 2: "skip"}
		assert.Equal(t, map[interface{}]interface{}{"a": 1, "2": "skip"}, toStringKeyMap(m))

		_, _, err := LoadContextsFromFile(filepath.Join(t.TempDir(), "absent"), KubeConfig)
		require.Error(t, err)
	})
}

func TestContextURLAndClientSetErrors(t *testing.T) {
	t.Run("UpstreamURL, RESTConfig, and ClientSetWithToken error cases", func(t *testing.T) {
		emptyCtx := &Context{Cluster: &clientcmdapi.Cluster{}}
		_, err := emptyCtx.RESTConfig()
		require.Error(t, err)

		badCtx := &Context{
			Name:        "bad",
			KubeContext: &clientcmdapi.Context{Cluster: "bad"},
			Cluster:     &clientcmdapi.Cluster{Server: "://bad-url"},
		}
		_, err = badCtx.UpstreamURL()
		require.Error(t, err)

		_, err = badCtx.ClientSetWithToken("tok")
		require.Error(t, err)
	})

	t.Run("ClientConfig handles empty and partial Context", func(t *testing.T) {
		assert.Nil(t, (&Context{}).ClientConfig())

		partial := &Context{Name: "p1"}
		cc := partial.ClientConfig()
		require.NotNil(t, cc)

		_, err := cc.RawConfig()
		require.NoError(t, err)
		_, _, err = cc.Namespace()
		require.Error(t, err)
		assert.Nil(t, cc.ConfigAccess())
	})

	t.Run("GetInClusterContext errors outside cluster", func(t *testing.T) {
		t.Setenv("KUBERNETES_SERVICE_HOST", "")
		t.Setenv("KUBERNETES_SERVICE_PORT", "")

		_, err := GetInClusterContext("incluster", "", "", "", "", false, "", "", "", false, false, "")
		require.Error(t, err)
	})
}

func TestContextBindAuthProviderAndApplyAPIProxy(t *testing.T) {
	t.Run("applyAPIProxy returns nil error when no proxy configured and binds authProvider", func(t *testing.T) {
		authProvider := &clientcmdapi.AuthProviderConfig{
			Name:   "oidc",
			Config: map[string]string{"idp-issuer-url": "https://idp.example.com", "client-id": "cid"},
		}
		ctx := &Context{
			Name:        "c1",
			KubeContext: &clientcmdapi.Context{Cluster: "c1", AuthInfo: "u1"},
			Cluster:     &clientcmdapi.Cluster{Server: "https://example.com"},
			AuthInfo: &clientcmdapi.AuthInfo{
				AuthProvider: authProvider,
			},
		}
		rc := &rest.Config{
			Host:         "https://example.com",
			AuthProvider: authProvider,
		}
		require.NoError(t, ctx.bindAuthProvider(rc))
		assert.NotNil(t, rc.WrapTransport)
		assert.Nil(t, rc.AuthProvider)

		out, err := ctx.applyAPIProxy(rc)
		require.NoError(t, err)
		assert.Equal(t, rc, out)
	})
}

// A CA reference through a symlink and .. names the file the OS resolves, not
// the lexically cleaned path.
func TestCertificateAuthorityFileUnavailableFollowsSymlinkBeforeDotDot(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows resolves .. before following symlinks")
	}

	ca, err := os.ReadFile(filepath.Join("test_data", "oidc_ca.pem"))
	require.NoError(t, err)

	dir := t.TempDir()
	nested := filepath.Join(dir, "real", "nested")
	require.NoError(t, os.MkdirAll(nested, 0o700))

	caFile := filepath.Join(dir, "real", "ca.crt")
	require.NoError(t, os.WriteFile(caFile, ca, 0o600)) //nolint:gosec // Test-owned temp file.

	if err := os.Symlink(nested, filepath.Join(dir, "link")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	sep := string(filepath.Separator)
	ctx := &Context{Cluster: &clientcmdapi.Cluster{
		CertificateAuthority: dir + sep + "link" + sep + ".." + sep + "ca.crt",
	}}

	assert.False(t, certificateAuthorityFileUnavailable(ctx))
}
