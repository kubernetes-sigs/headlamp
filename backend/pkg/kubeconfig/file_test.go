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
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

func TestModifyConfigFileRejectsPathReplacement(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows does not allow renaming an open file")
	}

	dir := t.TempDir()
	path, original := filepath.Join(dir, "config"), filepath.Join(dir, "original")
	require.NoError(t, os.WriteFile(path, []byte(clusterConf), 0o600))

	replacement := []byte("replacement must not be overwritten")
	published := false
	err := kubeconfig.ModifyConfigFile(path, func(config *api.Config) error {
		config.CurrentContext = "changed"

		require.NoError(t, os.Rename(path, original))

		return os.WriteFile(path, replacement, 0o600)
	}, func(*api.Config) error {
		published = true
		return nil
	})
	require.ErrorContains(t, err, "changed during modification")
	require.False(t, published)

	data, err := os.ReadFile(path) //nolint:gosec // Test-owned kubeconfig path.
	require.NoError(t, err)
	require.Equal(t, replacement, data)
	data, err = os.ReadFile(original) //nolint:gosec // Test-owned original kubeconfig.
	require.NoError(t, err)
	require.Equal(t, clusterConf, string(data))
}

func TestModifyConfigFileRejectsAdministratorAlias(t *testing.T) {
	dir := t.TempDir()
	shared, local := filepath.Join(dir, "shared"), filepath.Join(dir, "local")
	require.NoError(t, os.WriteFile(shared, []byte(clusterConf), 0o600))
	require.NoError(t, os.Link(shared, local))

	policy := kubeconfig.NewFilePolicy(shared)

	published := false
	err := policy.ModifyConfigFile(local, kubeconfig.KubeConfig,
		func(_ *api.Config, _ int) error {
			t.Fatal("an overlapping file must not be modified")
			return nil
		}, func(*api.Config, int) error {
			published = true
			return nil
		})
	require.ErrorIs(t, err, kubeconfig.ErrPersistenceOverlap)
	require.False(t, published)

	data, err := os.ReadFile(shared) //nolint:gosec // Test-owned shared kubeconfig.
	require.NoError(t, err)
	require.Equal(t, clusterConf, string(data))
}

func TestModifyConfigFileRestoresOnPublishError(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	require.NoError(t, os.WriteFile(path, []byte(clusterConf), 0o600))

	conflict := errors.New("publish conflict")
	err := kubeconfig.ModifyConfigFile(path, func(config *api.Config) error {
		config.CurrentContext = "changed"
		return nil
	}, func(*api.Config) error {
		return conflict
	})
	require.ErrorIs(t, err, conflict)

	data, err := os.ReadFile(path) //nolint:gosec // Test-owned kubeconfig path.
	require.NoError(t, err)
	require.Equal(t, clusterConf, string(data))
}

const clusterConf = `apiVersion: v1
clusters:
- cluster:
    certificate-authority-data: dGVzdA==
    server: https://kubernetes.docker.internal:6443
  name: random-cluster-4
contexts:
- context:
    cluster: random-cluster-4
    user: random-cluster-4
  name: random-cluster-4
current-context: random-cluster-4
kind: Config
preferences: {}
users:
- name: random-cluster-4
  user:
  client-certificate-data: dGVzdA==
  client-key-data: dGVzdA==`

func TestWriteToFile(t *testing.T) {
	dir := t.TempDir()
	// create kubeconfig3 file that doesn't exist
	conf, err := clientcmd.Load([]byte(clusterConf))
	require.NoError(t, err)
	require.NotNil(t, conf)

	// write kubeconfig file
	err = kubeconfig.WriteToFile(*conf, dir)
	assert.NoError(t, err)

	// read kubeconfig file
	apiConf, err := clientcmd.LoadFromFile(filepath.Join(dir, "config"))
	require.NoError(t, err)

	// check if the random-cluster-4 context exists
	_, ok := apiConf.Contexts["random-cluster-4"]
	assert.True(t, ok)
}

// TestWriteToFileMerge covers the merge branch of WriteToFile:
// when a config file already exists, the new config is merged into it.
func TestWriteToFileMerge(t *testing.T) {
	dir := t.TempDir()

	// Seed an initial config so the merge branch is taken.
	initial, err := clientcmd.Load([]byte(clusterConf))
	require.NoError(t, err)

	err = kubeconfig.WriteToFile(*initial, dir)
	require.NoError(t, err)

	// Write a second config with a different context.
	second, err := clientcmd.Load([]byte(`apiVersion: v1
clusters:
- cluster:
    server: https://second-cluster:6443
  name: second-cluster
contexts:
- context:
    cluster: second-cluster
    user: second-user
  name: second-context
current-context: second-context
kind: Config
users:
- name: second-user
  user:
    token: second-token`))
	require.NoError(t, err)

	err = kubeconfig.WriteToFile(*second, dir)
	require.NoError(t, err)

	// The resulting file must contain both contexts.
	merged, err := clientcmd.LoadFromFile(filepath.Join(dir, "config"))
	require.NoError(t, err)

	_, hasOriginal := merged.Contexts["random-cluster-4"]
	assert.True(t, hasOriginal, "expected original context to survive merge")

	_, hasSecond := merged.Contexts["second-context"]
	assert.True(t, hasSecond, "expected new context to be merged in")
}

func TestWriteToFileIfAbsentNamespacesUnderlyingEntryCollisions(t *testing.T) {
	dir := t.TempDir()
	initial := api.NewConfig()
	initial.Clusters["shared-cluster"] = &api.Cluster{Server: "https://original.example"}
	initial.AuthInfos["shared-user"] = &api.AuthInfo{Token: "original-token"}
	initial.Contexts["first"] = &api.Context{
		Cluster: "shared-cluster", AuthInfo: "shared-user",
	}
	require.NoError(t, kubeconfig.WriteToFile(*initial, dir))

	incoming := api.NewConfig()
	incoming.Clusters["shared-cluster"] = &api.Cluster{Server: "https://replacement.example"}
	incoming.AuthInfos["shared-user"] = &api.AuthInfo{Token: "replacement-token"}
	incoming.Contexts["second"] = &api.Context{
		Cluster: "shared-cluster", AuthInfo: "shared-user",
	}

	err := kubeconfig.WriteToFileIfAbsent(*incoming, dir)
	require.NoError(t, err)

	persisted, err := clientcmd.LoadFromFile(filepath.Join(dir, "config"))
	require.NoError(t, err)
	assert.Equal(t, "https://original.example", persisted.Clusters["shared-cluster"].Server)
	assert.Equal(t, "original-token", persisted.AuthInfos["shared-user"].Token)
	require.Contains(t, persisted.Contexts, "second")
	assert.NotEqual(t, "shared-cluster", persisted.Contexts["second"].Cluster)
	assert.NotEqual(t, "shared-user", persisted.Contexts["second"].AuthInfo)
	assert.Equal(t, "https://replacement.example",
		persisted.Clusters[persisted.Contexts["second"].Cluster].Server)
	assert.Equal(t, "replacement-token",
		persisted.AuthInfos[persisted.Contexts["second"].AuthInfo].Token)
	assert.Equal(t, "shared-cluster", incoming.Contexts["second"].Cluster)
	assert.Equal(t, "shared-user", incoming.Contexts["second"].AuthInfo)
	assert.Contains(t, incoming.Clusters, "shared-cluster")
	assert.Contains(t, incoming.AuthInfos, "shared-user")

	incoming.Contexts["first"] = &api.Context{Cluster: "shared-cluster", AuthInfo: "shared-user"}
	require.ErrorIs(t, kubeconfig.WriteToFileIfAbsent(*incoming, dir), kubeconfig.ErrKubeconfigEntryExists)
	assert.Equal(t, "shared-cluster", incoming.Contexts["first"].Cluster)
	assert.Equal(t, "shared-user", incoming.Contexts["first"].AuthInfo)
	assert.Contains(t, incoming.Clusters, "shared-cluster")
	assert.Contains(t, incoming.AuthInfos, "shared-user")
}

// TestWriteToFileMergeUpdatesExistingEntry verifies that writing a config whose
// entries already exist under the same names replaces the stored values instead
// of keeping the ones already on disk.
func TestWriteToFileMergeUpdatesExistingEntry(t *testing.T) {
	dir := t.TempDir()

	confFor := func(server, token string) string {
		return fmt.Sprintf(`apiVersion: v1
clusters:
- cluster:
    server: %s
  name: prod
contexts:
- context:
    cluster: prod
    user: prod
  name: prod
kind: Config
users:
- name: prod
  user:
    token: %s`, server, token)
	}

	initial, err := clientcmd.Load([]byte(confFor("https://old.example.com:6443", "old-token")))
	require.NoError(t, err)
	require.NoError(t, kubeconfig.WriteToFile(*initial, dir))

	// Same names, new values: the API server moved and the credentials changed.
	updated, err := clientcmd.Load([]byte(confFor("https://new.example.com:6443", "new-token")))
	require.NoError(t, err)
	require.NoError(t, kubeconfig.WriteToFile(*updated, dir))

	merged, err := clientcmd.LoadFromFile(filepath.Join(dir, "config"))
	require.NoError(t, err)

	require.Contains(t, merged.Clusters, "prod")
	assert.Equal(t, "https://new.example.com:6443", merged.Clusters["prod"].Server)

	require.Contains(t, merged.AuthInfos, "prod")
	assert.Equal(t, "new-token", merged.AuthInfos["prod"].Token)
}

// TestWriteToFileMergeKeepsUnrelatedEntries verifies that updating one entry
// does not drop entries that exist only in the file on disk.
func TestWriteToFileMergeKeepsUnrelatedEntries(t *testing.T) {
	dir := t.TempDir()

	initial, err := clientcmd.Load([]byte(clusterConf))
	require.NoError(t, err)
	require.NoError(t, kubeconfig.WriteToFile(*initial, dir))

	other, err := clientcmd.Load([]byte(`apiVersion: v1
clusters:
- cluster:
    server: https://staging:6443
  name: staging
contexts:
- context:
    cluster: staging
    user: staging
  name: staging
kind: Config
users:
- name: staging
  user:
    token: staging-token`))
	require.NoError(t, err)
	require.NoError(t, kubeconfig.WriteToFile(*other, dir))

	merged, err := clientcmd.LoadFromFile(filepath.Join(dir, "config"))
	require.NoError(t, err)

	assert.Contains(t, merged.Contexts, "random-cluster-4", "pre-existing context must survive")
	assert.Contains(t, merged.Contexts, "staging", "new context must be added")
}

// runConcurrentWriteConfig spawns the given number of goroutines, each writing
// a unique kubeconfig context via WriteToFile. A barrier ensures all goroutines
// start simultaneously to maximise contention on the file lock.
func runConcurrentWriteConfig(dir string, errs chan error, goroutines int) {
	// Use a barrier so all goroutines call WriteToFile at roughly the same
	// time, stressing concurrent callers and validating the lock/merge
	// behavior under contention.
	//
	// Each goroutine signals readiness via the "ready" WaitGroup, then
	// waits on startCh. Once all goroutines are ready, the main goroutine
	// closes startCh to release them at roughly the same time.
	var (
		wg    sync.WaitGroup
		ready sync.WaitGroup
	)

	startCh := make(chan struct{})

	ready.Add(goroutines)

	for i := 0; i < goroutines; i++ {
		wg.Add(1)

		go func(i int) {
			defer wg.Done()

			cfg, err := clientcmd.Load([]byte(fmt.Sprintf(`apiVersion: v1
clusters:
- cluster:
    server: https://concurrent-%d:6443
  name: concurrent-%d
contexts:
- context:
    cluster: concurrent-%d
    user: user-%d
  name: concurrent-%d
kind: Config
users:
- name: user-%d
  user:
    token: token-%d`, i, i, i, i, i, i, i)))

			// Signal readiness, then wait for the start signal.
			ready.Done()
			<-startCh

			if err != nil {
				errs <- err

				return
			}

			errs <- kubeconfig.WriteToFile(*cfg, dir)
		}(i)
	}

	// Wait until every goroutine is parked, then release simultaneously.
	ready.Wait()
	close(startCh)

	wg.Wait()
}

// TestWriteToFileConcurrentMerge verifies that concurrent callers can
// safely invoke WriteToFile and that all merged contexts are preserved.
// Writes are serialized by the file lock, so this validates merge
// correctness under concurrent callers rather than temp-file collisions.
func TestWriteToFileConcurrentMerge(t *testing.T) {
	dir := t.TempDir()

	// Seed an initial config so every goroutine takes the merge branch.
	initial, err := clientcmd.Load([]byte(clusterConf))
	require.NoError(t, err)

	err = kubeconfig.WriteToFile(*initial, dir)
	require.NoError(t, err)

	const goroutines = 5

	errs := make(chan error, goroutines)

	runConcurrentWriteConfig(dir, errs, goroutines)

	close(errs)

	for err := range errs {
		assert.NoError(t, err)
	}

	// Verify all contexts survived the concurrent merges.
	merged, err := clientcmd.LoadFromFile(filepath.Join(dir, "config"))
	require.NoError(t, err)

	_, hasSeed := merged.Contexts["random-cluster-4"]
	assert.True(t, hasSeed, "seed context must survive concurrent merges")

	for i := 0; i < goroutines; i++ {
		ctxName := fmt.Sprintf("concurrent-%d", i)
		_, hasCtx := merged.Contexts[ctxName]
		assert.Truef(t, hasCtx, "context %s must survive concurrent merges", ctxName)
	}
}

func TestRemoveContextFromFileSplitReferences(t *testing.T) {
	for _, localUser := range []bool{false, true} {
		t.Run(fmt.Sprintf("localUser=%t", localUser), func(t *testing.T) {
			dir := t.TempDir()
			path, other := filepath.Join(dir, "a"), filepath.Join(dir, "b")
			config := api.NewConfig()
			config.Contexts["a"] = &api.Context{Cluster: "cluster", AuthInfo: "user"}
			config.Clusters["cluster"] = &api.Cluster{Server: "https://cluster.example"}
			config.AuthInfos["user"] = &api.AuthInfo{Token: "shared"}
			require.NoError(t, clientcmd.WriteToFile(*config, path))

			split := api.NewConfig()
			split.Contexts["b"] = config.Contexts["a"]

			if localUser {
				split.AuthInfos["user"] = &api.AuthInfo{Token: "local"}
			}

			require.NoError(t, clientcmd.WriteToFile(*split, other))

			paths := path + string(os.PathListSeparator) + other
			policy := kubeconfig.NewFilePolicy()
			require.NoError(t, policy.SetAdministratorPaths(paths))
			require.NoError(t, policy.RemoveContextFromFileAndPublish("a", path, kubeconfig.KubeConfig, nil))

			saved, err := clientcmd.LoadFromFile(path)
			require.NoError(t, err)
			require.Empty(t, saved.Contexts)
			require.Contains(t, saved.Clusters, "cluster")
			require.Equal(t, !localUser, saved.AuthInfos["user"] != nil)

			contexts, errs, err := policy.LoadContextsFromMultipleFiles(paths, kubeconfig.KubeConfig)
			require.NoError(t, err)
			require.Empty(t, errs)
			require.Len(t, contexts, 1)
			require.Equal(t, "b", contexts[0].Name)
			require.Equal(t, "https://cluster.example", contexts[0].Cluster.Server)
		})
	}
}

func TestRemoveContextFromFileSplitAliasAndUnusedInvalidEntry(t *testing.T) {
	dir := t.TempDir()
	path, other := filepath.Join(dir, "a"), filepath.Join(dir, "b")
	alias := dir + string(os.PathSeparator) + "." + string(os.PathSeparator) + "a"
	config := api.NewConfig()
	config.Contexts["a"] = &api.Context{Cluster: "cluster", AuthInfo: "user"}
	config.Clusters["cluster"] = &api.Cluster{Server: "https://cluster.example"}
	config.AuthInfos["user"] = &api.AuthInfo{Token: "shared"}
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	const split = `apiVersion: v1
kind: Config
clusters: []
contexts:
- name: b
  context:
    cluster: cluster
    user: user
users:
- null
- user: {}
- name: null
  user: {}
- name: 42
  user: {}
- name: ""
  user: {}
- name: unused
  user:
    client-certificate-data: invalid%base64
- name: valid-unrelated
  user: {}
`
	require.NoError(t, os.WriteFile(other, []byte(split), 0o600))
	paths := path + string(os.PathListSeparator) + alias + string(os.PathListSeparator) + other
	policy := kubeconfig.NewFilePolicy()
	require.NoError(t, policy.SetAdministratorPaths(paths))
	require.NoError(t, policy.RemoveContextFromFileAndPublish("a", alias, kubeconfig.KubeConfig, nil))

	saved, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.Empty(t, saved.Contexts)
	require.Contains(t, saved.Clusters, "cluster")
	require.Contains(t, saved.AuthInfos, "user")

	contexts, errs, err := policy.LoadContextsFromMultipleFiles(paths, kubeconfig.KubeConfig)
	require.NoError(t, err)
	require.Empty(t, errs)
	require.Len(t, contexts, 1)
	require.Equal(t, "b", contexts[0].Name)
	require.Equal(t, "https://cluster.example", contexts[0].Cluster.Server)
}

func TestRemoveContextFromFileMixedExternalContexts(t *testing.T) {
	for _, refs := range []struct {
		name, validCluster, validUser, invalidCluster, invalidUser string
		keepCluster, keepUser                                      bool
	}{
		{"valid refs", "cluster", "user", "other", "other", true, true},
		{"invalid context refs", "other", "other", "cluster", "user", true, true},
		{"orphaned refs", "other", "other", "other", "other", false, false},
		{"independent refs", "other", "other", "cluster", "other", true, false},
	} {
		t.Run(refs.name, func(t *testing.T) {
			dir := t.TempDir()
			path, other := filepath.Join(dir, "a"), filepath.Join(dir, "b")
			config := api.NewConfig()
			config.Contexts["a"] = &api.Context{Cluster: "cluster", AuthInfo: "user"}
			config.Clusters["cluster"] = &api.Cluster{Server: "https://cluster.example"}
			config.AuthInfos["user"] = &api.AuthInfo{Token: "synthetic"}
			require.NoError(t, clientcmd.WriteToFile(*config, path))

			split := fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: other
  cluster:
    server: https://other.example
users:
- name: other
  user: {}
contexts:
- name: valid
  context:
    cluster: %s
    user: %s
- name: invalid
  context:
    cluster: %s
    user: %s
    namespace: []
`, refs.validCluster, refs.validUser, refs.invalidCluster, refs.invalidUser)
			require.NoError(t, os.WriteFile(other, []byte(split), 0o600))

			paths := path + string(os.PathListSeparator) + other
			policy := kubeconfig.NewFilePolicy()
			require.NoError(t, policy.SetAdministratorPaths(paths))
			require.NoError(t, policy.RemoveContextFromFileAndPublish("a", path, kubeconfig.KubeConfig, nil))

			saved, err := clientcmd.LoadFromFile(path)
			require.NoError(t, err)
			require.Empty(t, saved.Contexts)
			require.Equal(t, refs.keepCluster, saved.Clusters["cluster"] != nil)
			require.Equal(t, refs.keepUser, saved.AuthInfos["user"] != nil)

			after, err := os.ReadFile(other) //nolint:gosec // Test-owned kubeconfig.
			require.NoError(t, err)
			require.Equal(t, split, string(after))
		})
	}
}

func TestResolveContextReferencesRejectsSelectedInvalidEntry(t *testing.T) {
	dir := t.TempDir()
	path, other, later := filepath.Join(dir, "context"), filepath.Join(dir, "first"), filepath.Join(dir, "later")
	config := api.NewConfig()
	config.Contexts["split"] = &api.Context{Cluster: "cluster", AuthInfo: "user"}
	config.Clusters["cluster"] = &api.Cluster{Server: "https://cluster.example"}
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	const malformed = `apiVersion: v1
kind: Config
contexts: []
clusters: []
users:
- name: user
  user:
    client-certificate-data: invalid%base64
`
	require.NoError(t, os.WriteFile(other, []byte(malformed), 0o600))

	valid := api.NewConfig()
	valid.AuthInfos["user"] = &api.AuthInfo{Token: "other"}
	require.NoError(t, clientcmd.WriteToFile(*valid, later))

	policy := kubeconfig.NewFilePolicy()
	require.NoError(t, policy.SetAdministratorPaths(path, other, later))
	_, user, err := policy.ResolveContextReferences(path, kubeconfig.KubeConfig, config, config.Contexts["split"])
	require.Error(t, err)
	require.Nil(t, user)
}

func TestRemoveContextFromFile(t *testing.T) {
	data, err := os.ReadFile("./test_data/kubeconfig1")
	require.NoError(t, err)
	require.NotNil(t, data)

	path := filepath.Join(t.TempDir(), "config_copy")
	//nolint:gosec // Test-owned copy of a fixed fixture; not external input.
	err = os.WriteFile(path, data, 0o600)
	require.NoError(t, err)

	// remove context from kubeconfig file
	err = kubeconfig.RemoveContextFromFile("minikube", path)
	assert.NoError(t, err)

	apiConf, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)

	// check if the minikube context exists
	_, ok := apiConf.Contexts["minikube"]
	assert.False(t, ok)
}

func TestRemoveContextFromFile_NonExistentContext(t *testing.T) {
	data, err := os.ReadFile("./test_data/kubeconfig1")
	require.NoError(t, err)
	require.NotNil(t, data)

	path := filepath.Join(t.TempDir(), "config_copy_nonexistent")
	//nolint:gosec // Test-owned copy of a fixed fixture; not external input.
	err = os.WriteFile(path, data, 0o600)
	require.NoError(t, err)

	err = kubeconfig.RemoveContextFromFile("non-existent-context", path)
	require.ErrorContains(t, err, "context not found in kubeconfig")
}

func TestRemoveContextFromFile_EmptyPath(t *testing.T) {
	err := kubeconfig.RemoveContextFromFile("some-context", "")
	require.ErrorContains(t, err, "kubeconfig path is empty")
}
