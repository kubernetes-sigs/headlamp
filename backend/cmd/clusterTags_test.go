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
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gofrs/flock"
	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/require"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

func TestClusterTagsSurviveRename(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	config := api.NewConfig()
	config.Contexts["original"] = &api.Context{
		Extensions: map[string]runtime.Object{
			"headlamp_info": &runtime.Unknown{Raw: []byte(`{"customName":"before","future":{"keep":true}}`)},
			"other":         &runtime.Unknown{Raw: []byte(`{"keep":true}`)},
		},
	}
	require.NoError(t, clientcmd.WriteToFile(*config, path))
	require.NoError(t, writeClusterTags(path, "before", map[string]string{"env": "prod", "team": ""}))

	saved, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.NoError(t, customNameToExtensions(saved, "original", "after", path))
	require.NoError(t, writeClusterTags(path, "after", map[string]string{"env": "dev"}))

	saved, err = clientcmd.LoadFromFile(path)
	require.NoError(t, err)

	data, err := json.Marshal(saved.Contexts["original"].Extensions["headlamp_info"])
	require.NoError(t, err)
	require.JSONEq(t, `{"customName":"after","tags":{"env":"dev"},"future":{"keep":true}}`, string(data))
	require.NotNil(t, saved.Contexts["original"].Extensions["other"])

	require.NoError(t, customNameToExtensions(saved, "original", "", path))
	require.NoError(t, writeClusterTags(path, "original", map[string]string{}))
}

func TestValidateClusterTags(t *testing.T) {
	for _, tags := range []map[string]string{
		{}, {"env": "prod"}, {"example.com/team": "", "env": "dev"},
	} {
		require.NoError(t, validateClusterTags(tags))
	}

	for _, tags := range []map[string]string{
		{"": "prod"}, {"bad key": "prod"}, {"env": "-bad"}, {"env": "bad value"},
	} {
		require.Error(t, validateClusterTags(tags))
	}
}

func TestWriteClusterTagsMissingContext(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	require.NoError(t, clientcmd.WriteToFile(*api.NewConfig(), path))
	require.ErrorContains(t, writeClusterTags(path, "missing", map[string]string{}), "not found")
}

func TestWriteClusterTagsConcurrentContexts(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	config := api.NewConfig()

	for index := range 8 {
		config.Contexts[fmt.Sprintf("context-%d", index)] = &api.Context{}
	}

	require.NoError(t, clientcmd.WriteToFile(*config, path))

	start := make(chan struct{})
	results := make(chan error, len(config.Contexts))

	for name := range config.Contexts {
		go func() {
			<-start

			results <- writeClusterTags(path, name, map[string]string{"context": name})
		}()
	}

	close(start)

	for range config.Contexts {
		require.NoError(t, <-results)
	}

	saved, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)

	require.Len(t, saved.Contexts, len(config.Contexts))

	for name, context := range saved.Contexts {
		data, err := json.Marshal(context.Extensions["headlamp_info"])
		require.NoError(t, err)
		require.JSONEq(t, fmt.Sprintf(`{"tags":{"context":%q}}`, name), string(data))
	}
}

func TestWriteClusterTagsLoadsOnlyAfterSharedLock(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	config := api.NewConfig()
	config.Contexts["deleted"] = &api.Context{}
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	resolved, err := filepath.EvalSymlinks(path)
	require.NoError(t, err)

	lock := flock.New(resolved + ".headlamp-lock")
	require.NoError(t, lock.Lock())
	t.Cleanup(func() { require.NoError(t, lock.Unlock()) })

	result := make(chan error, 1)

	go func() {
		result <- writeClusterTags(path, "deleted", map[string]string{"env": "prod"})
	}()

	select {
	case err := <-result:
		t.Fatalf("tag update bypassed the held kubeconfig lock: %v", err)
	case <-time.After(100 * time.Millisecond):
	}

	delete(config.Contexts, "deleted")
	require.NoError(t, clientcmd.WriteToFile(*config, path))
	require.NoError(t, lock.Unlock())
	require.ErrorContains(t, <-result, "not found")

	saved, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.NotContains(t, saved.Contexts, "deleted")
}

func TestClusterTagsStaleRenamePreservesSavedTags(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	config := api.NewConfig()
	config.Contexts["original"] = &api.Context{}
	config.Contexts["other"] = &api.Context{}
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	stale, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.NoError(t, writeClusterTags(path, "other", map[string]string{"env": "prod"}))
	require.NoError(t, customNameToExtensions(stale, "original", "renamed", path))

	saved, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)

	data, err := json.Marshal(saved.Contexts["other"].Extensions["headlamp_info"])
	require.NoError(t, err)
	require.JSONEq(t, `{"tags":{"env":"prod"}}`, string(data))
	require.Equal(t, saved.Contexts["other"], stale.Contexts["other"])
}

func TestWriteClusterTagsPublishesWhileLocked(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	config := api.NewConfig()
	config.Contexts["original"] = &api.Context{}
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	published := false
	resolved, err := filepath.EvalSymlinks(path)
	require.NoError(t, err)

	require.NoError(t, writeClusterTags(path, "original", map[string]string{"env": "prod"},
		func(committed *api.Config) error {
			lock := flock.New(resolved + ".headlamp-lock")
			locked, err := lock.TryLock()
			require.NoError(t, err)

			if locked {
				require.NoError(t, lock.Unlock())
			}

			require.False(t, locked, "cache publication must retain the shared kubeconfig lock")

			saved, err := clientcmd.LoadFromFile(path)
			require.NoError(t, err)
			savedData, err := json.Marshal(saved.Contexts["original"].Extensions["headlamp_info"])
			require.NoError(t, err)
			committedData, err := json.Marshal(committed.Contexts["original"].Extensions["headlamp_info"])
			require.NoError(t, err)
			require.JSONEq(t, string(savedData), string(committedData))

			published = true

			return nil
		}))
	require.True(t, published)
}

func TestClusterTagsRenamePreservesContextIdentity(t *testing.T) {
	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name: "before", Source: kubeconfig.KubeConfig, KubeConfigPath: "config-a",
		ClusterID: "config-a+original", KubeContext: &api.Context{},
	}))
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name: "other", Source: kubeconfig.KubeConfig, KubeConfigPath: "config-b", KubeContext: &api.Context{},
	}))

	config := api.NewConfig()
	config.Contexts["original"] = &api.Context{}
	require.NoError(t, updateHeadlampInfo(config.Contexts["original"], map[string]interface{}{
		"customName": "after", "tags": map[string]string{"env": "prod"},
	}))

	cfg := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: store, UseInCluster: true},
	}}
	original, err := store.GetContext("before")
	require.NoError(t, err)
	require.Empty(t, cfg.updateCustomContextToCache(config, "before", "original", original))

	renamed, err := store.GetContext("after")
	require.NoError(t, err)
	require.Equal(t, kubeconfig.KubeConfig, renamed.Source)
	require.Equal(t, "config-a", renamed.KubeConfigPath)
	require.Equal(t, "config-a+original", renamed.ClusterID)
	require.NotNil(t, renamed.KubeContext.Extensions["headlamp_info"])

	_, err = store.GetContext("before")
	require.Error(t, err)
	other, err := store.GetContext("other")
	require.NoError(t, err)
	require.Equal(t, "config-b", other.KubeConfigPath)
}

func TestUpdateClusterTagsCacheRejectsStaleContext(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	config := api.NewConfig()
	config.Contexts["test"] = &api.Context{}
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	store := kubeconfig.NewContextStore()
	original := &kubeconfig.Context{
		Name: "test", ClusterID: path + "+test", KubeConfigPath: path, KubeContext: &api.Context{},
	}

	require.NoError(t, store.AddContext(original))

	cfg := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{
			KubeConfigStore: store,
			UseInCluster:    true,
		},
	}}
	replacement := &kubeconfig.Context{Name: "test", ClusterID: "replacement+test"}
	require.NoError(t, store.AddContext(replacement))
	require.ErrorIs(t, cfg.writeCachedClusterTags(path, original, map[string]string{"env": "prod"}),
		errClusterTagsConflict)

	current, err := store.GetContext("test")
	require.NoError(t, err)
	require.Same(t, replacement, current)
	require.NoError(t, store.RemoveContext("test"))
	require.ErrorIs(t, cfg.writeCachedClusterTags(path, original, map[string]string{"env": "prod"}),
		errClusterTagsConflict)

	_, err = store.GetContext("test")
	require.Error(t, err)

	saved, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.Empty(t, saved.Contexts["test"].Extensions)
}

//nolint:funlen // The scenario verifies cache, file, server, and authentication replacement.
func TestUpdateClusterTagsRejectsSameIDConnectionReplacement(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	config := api.NewConfig()
	config.Clusters["cluster"] = &api.Cluster{Server: "https://original.example"}
	config.AuthInfos["user"] = &api.AuthInfo{}
	config.Contexts["context"] = &api.Context{Cluster: "cluster", AuthInfo: "user"}
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, path, kubeconfig.KubeConfig, nil))
	expected, err := store.GetContext("context")
	require.NoError(t, err)

	server, authType := expected.Cluster.Server, expected.AuthType()

	replacement := expected.Copy()
	replacement.Cluster = &api.Cluster{Server: "https://replacement.example"}
	require.NoError(t, store.AddContext(replacement))
	cfg := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: store},
	}}
	require.ErrorIs(
		t,
		cfg.writeCachedClusterTags(
			path, expected, map[string]string{"env": "prod"}, &server, &authType,
		),
		errClusterTagsConflict,
	)

	require.NoError(t, store.AddContext(expected))
	replacement = expected.Copy()
	replacement.AuthInfo = &api.AuthInfo{AuthProvider: &api.AuthProviderConfig{Name: "oidc"}}
	require.NoError(t, store.AddContext(replacement))
	require.ErrorIs(
		t,
		cfg.writeCachedClusterTags(
			path, expected, map[string]string{"env": "prod"}, &server, &authType,
		),
		errClusterTagsConflict,
	)

	require.NoError(t, store.AddContext(expected))

	config.Clusters["cluster"].Server = "https://file-replacement.example"
	require.NoError(t, clientcmd.WriteToFile(*config, path))
	require.ErrorIs(
		t,
		cfg.writeCachedClusterTags(
			path, expected, map[string]string{"env": "prod"}, &server, &authType,
		),
		errClusterTagsConflict,
	)

	config.Clusters["cluster"].Server = server
	config.AuthInfos["user"].AuthProvider = &api.AuthProviderConfig{Name: "oidc"}
	require.NoError(t, clientcmd.WriteToFile(*config, path))
	require.ErrorIs(
		t,
		cfg.writeCachedClusterTags(
			path, expected, map[string]string{"env": "prod"}, &server, &authType,
		),
		errClusterTagsConflict,
	)
}

func addUnusedMalformedEntries(t *testing.T, path string) []byte {
	t.Helper()

	before, err := os.ReadFile(path) //nolint:gosec // Test-owned kubeconfig.
	require.NoError(t, err)
	// Entries without a usable name and unused malformed entries must not
	// block loading or saving metadata for an unrelated valid context.
	const unusedUsers = `users:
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
`

	const unusedClusters = `clusters:
- null
- cluster: {}
`

	withUnused := strings.Replace(string(before), "users:\n", unusedUsers, 1)
	require.NotEqual(t, string(before), withUnused)

	withUnusedClusters := strings.Replace(withUnused, "clusters:\n", unusedClusters, 1)
	require.NotEqual(t, withUnused, withUnusedClusters)
	before = []byte(withUnusedClusters)
	require.NoError(t, os.WriteFile(path, before, 0o600)) //nolint:gosec // Test-owned kubeconfig.

	return before
}

func loadMixedExternalContexts(t *testing.T, other, paths string) ([]byte, kubeconfig.ContextStore) {
	t.Helper()

	before := addUnusedMalformedEntries(t, other)

	const malformedContext = `contexts:
- name: invalid-context
  context:
    cluster: cluster
    user: user
    namespace: []
`

	withMalformed := strings.Replace(string(before), "contexts:\n", malformedContext, 1)
	require.NotEqual(t, string(before), withMalformed)
	before = []byte(withMalformed)
	require.NoError(t, os.WriteFile(other, before, 0o600))

	store := kubeconfig.NewContextStore()
	require.ErrorContains(t, kubeconfig.LoadAndStoreKubeConfigs(
		store, paths, kubeconfig.KubeConfig, nil,
	), "invalid-context")

	_, err := store.GetContext("invalid-context")
	require.Error(t, err)

	return before, store
}

func TestUpdateClusterTagsSplitReferences(t *testing.T) {
	dir := t.TempDir()
	path, other := filepath.Join(dir, "context"), filepath.Join(dir, "connection")
	config := api.NewConfig()
	config.Contexts["split"] = &api.Context{Cluster: "cluster", AuthInfo: "user"}
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	connection := api.NewConfig()
	connection.Clusters["cluster"] = &api.Cluster{Server: "https://original.example"}
	connection.AuthInfos["user"] = &api.AuthInfo{AuthProvider: &api.AuthProviderConfig{
		Name:   "oidc",
		Config: map[string]string{"idp-issuer-url": "https://issuer.example.test", "client-id": "test"},
	}}
	connection.Contexts["external"] = &api.Context{Cluster: "cluster", AuthInfo: "user"}
	require.NoError(t, clientcmd.WriteToFile(*connection, other))

	paths := path + string(os.PathListSeparator) + other
	before, store := loadMixedExternalContexts(t, other, paths)

	cfg := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: store, KubeConfigPath: paths},
	}}
	expected, err := store.GetContext("split")
	require.NoError(t, err)

	server, authType := expected.Cluster.Server, expected.AuthType()
	require.Equal(t, "oidc", authType)

	save := func() error {
		return cfg.writeCachedClusterTags(path, expected, map[string]string{"env": "prod"}, &server, &authType)
	}

	require.NoError(t, save())

	after, err := os.ReadFile(other) //nolint:gosec // Test-owned kubeconfig.
	require.NoError(t, err)
	require.Equal(t, before, after)

	saved, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.Empty(t, saved.Clusters)
	require.Empty(t, saved.AuthInfos)
	data, err := json.Marshal(saved.Contexts["split"].Extensions["headlamp_info"])
	require.NoError(t, err)
	require.JSONEq(t, `{"tags":{"env":"prod"}}`, string(data))

	connection.Clusters["cluster"].Server = "https://replacement.example"
	require.NoError(t, clientcmd.WriteToFile(*connection, other))
	require.ErrorIs(t, save(), errClusterTagsConflict)

	connection.Clusters["cluster"].Server = server
	connection.AuthInfos["user"].AuthProvider = nil
	require.NoError(t, clientcmd.WriteToFile(*connection, other))
	require.ErrorIs(t, save(), errClusterTagsConflict)
}

func TestUpdateClusterTagsAllowsMetadataOnlyFileReload(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	config := api.NewConfig()
	config.Clusters["cluster"] = &api.Cluster{Server: "https://original.example"}
	config.AuthInfos["user"] = &api.AuthInfo{}
	config.Contexts["context"] = &api.Context{Cluster: "cluster", AuthInfo: "user"}
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, path, kubeconfig.KubeConfig, nil))
	expected, err := store.GetContext("context")
	require.NoError(t, err)

	server, authType := expected.Cluster.Server, expected.AuthType()

	require.NoError(t, updateHeadlampInfo(config.Contexts["context"], map[string]interface{}{
		"customName": "metadata-only",
	}))
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	cfg := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: store},
	}}

	require.NoError(t, cfg.writeCachedClusterTags(
		path, expected, map[string]string{"env": "prod"}, &server, &authType,
	))
}

func TestUpdateClusterTagsStableTargetAfterReloadAndRename(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	config := api.NewConfig()
	config.Clusters["cluster"] = &api.Cluster{Server: "https://localhost"}
	config.AuthInfos["user"] = &api.AuthInfo{}
	config.Contexts["original"] = &api.Context{Cluster: "cluster", AuthInfo: "user"}
	config.Contexts["other"] = &api.Context{Cluster: "cluster", AuthInfo: "user"}
	require.NoError(t, updateHeadlampInfo(config.Contexts["original"], map[string]interface{}{"customName": "renamed"}))
	require.NoError(t, updateHeadlampInfo(config.Contexts["other"], map[string]interface{}{"customName": "original"}))
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, path, kubeconfig.KubeConfig, nil))

	expected, err := store.GetContext("original")
	require.NoError(t, err)
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, path, kubeconfig.KubeConfig, nil))

	cfg := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: store},
	}}
	require.NoError(t, cfg.writeCachedClusterTags(path, expected, map[string]string{"env": "first"}))
	require.NoError(t, customNameToExtensions(config, "other", "third", path))

	expected, err = store.GetContext("original")
	require.NoError(t, err)
	require.NoError(t, cfg.writeCachedClusterTags(path, expected, map[string]string{"env": "second"}))

	saved, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)

	data, err := json.Marshal(saved.Contexts["original"].Extensions["headlamp_info"])
	require.NoError(t, err)
	require.JSONEq(t, `{"customName":"renamed"}`, string(data))
	data, err = json.Marshal(saved.Contexts["other"].Extensions["headlamp_info"])
	require.NoError(t, err)
	require.JSONEq(t, `{"customName":"third","tags":{"env":"second"}}`, string(data))
}

func TestUpdateClusterTagsRejectsUnsupportedTargets(t *testing.T) {
	tests := []struct {
		name      string
		source    int
		internal  bool
		inCluster bool
		body      string
		status    int
	}{
		{"shared mutation", kubeconfig.KubeConfig, false, true, `{"tags":{"env":"prod"}}`, http.StatusForbidden},
		{"in-cluster", kubeconfig.InCluster, false, false, `{"tags":{}}`, http.StatusForbidden},
		{"inventory", kubeconfig.ClusterInventory, false, false, `{"tags":{}}`, http.StatusForbidden},
		{"private stateless context", kubeconfig.DynamicCluster, true, false, `{"tags":{}}`, http.StatusNotFound},
		{"mismatched identity", kubeconfig.KubeConfig, false, false, `{"tags":{},"clusterID":"other"}`, http.StatusNotFound},
		{"invalid tag", kubeconfig.DynamicCluster, false, false, `{"tags":{"bad key":"prod"}}`, http.StatusBadRequest},
		{"missing tags", kubeconfig.DynamicCluster, false, false, `{}`, http.StatusBadRequest},
		{"unreadable identity", kubeconfig.DynamicCluster, false, false, `{"tags":{},"clusterID":1}`, http.StatusBadRequest},
		{
			"oversized request", kubeconfig.DynamicCluster, false, false,
			`{"tags":{}` + strings.Repeat(" ", 64*1024) + `}`, http.StatusBadRequest,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			store := kubeconfig.NewContextStore()
			require.NoError(t, store.AddContext(&kubeconfig.Context{
				Name: "test", Source: tt.source, Internal: tt.internal, KubeContext: &api.Context{},
			}))

			cfg := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{
					KubeConfigStore: store,
					UseInCluster:    tt.inCluster,
				},
			}}
			req := httptest.NewRequestWithContext(t.Context(), http.MethodPut,
				"/cluster/test/tags", strings.NewReader(tt.body))
			req = mux.SetURLVars(req, map[string]string{"name": "test"})
			response := httptest.NewRecorder()
			cfg.updateClusterTags(response, req)
			require.Equal(t, tt.status, response.Code, response.Body.String())
		})
	}
}

// replacingTagStore replaces a context just before a tag update is published to it.
type replacingTagStore struct {
	kubeconfig.ContextStore
	replacement *kubeconfig.Context
}

func (s *replacingTagStore) UpdateContextIfCurrent(expected, updated *kubeconfig.Context) error {
	if s.replacement != nil {
		if err := s.AddContext(s.replacement); err != nil {
			return err
		}
	}

	return s.ContextStore.UpdateContextIfCurrent(expected, updated)
}

// TestUpdateClusterTagsLeavesChangedKubeconfigAlone checks that tags are only saved to
// the context that was loaded, and that the file stays as it is when they are not saved.
//
//nolint:funlen // The table shares one kubeconfig and the checks on it.
func TestUpdateClusterTagsLeavesChangedKubeconfigAlone(t *testing.T) {
	replacement := &kubeconfig.Context{
		Name: "team--prod", Source: kubeconfig.KubeConfig, KubeContext: &api.Context{},
		Cluster: &api.Cluster{Server: "https://replacement.example.com"},
	}

	for _, tt := range []struct {
		name        string
		edit        func(config *api.Config)
		replacement *kubeconfig.Context
		status      int
		want        string
	}{
		{
			name:   "context removed from the file",
			edit:   func(config *api.Config) { delete(config.Contexts, "team/prod") },
			status: http.StatusConflict, want: "cluster context changed during tag save",
		},
		{
			name:   "two contexts with the same cluster name",
			edit:   func(config *api.Config) { config.Contexts["team--prod"] = &api.Context{Cluster: "other"} },
			status: http.StatusInternalServerError, want: "ambiguous kubeconfig context identity",
		},
		{
			name: "settings in an unknown format",
			edit: func(config *api.Config) {
				config.Contexts["team/prod"].Extensions = map[string]runtime.Object{
					"headlamp_info": &runtime.Unknown{Raw: []byte(`"text"`)},
				}
			},
			status: http.StatusInternalServerError, want: "cannot unmarshal string",
		},
		{
			name: "cluster replaced after the file was written", replacement: replacement,
			status: http.StatusConflict, want: "cluster context changed during tag save",
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "config")
			config := collisionConfig(t, path, map[string]string{"team/prod": "", "other": ""})
			store := kubeconfig.NewContextStore()
			require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, path, kubeconfig.KubeConfig, nil))
			stored, err := store.GetContext("team--prod")
			require.NoError(t, err)

			if tt.edit != nil {
				tt.edit(config)
				require.NoError(t, clientcmd.WriteToFile(*config, path))
			}

			before := readClusterDeletionConfig(t, path)
			c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{
					KubeConfigDir:   t.TempDir(),
					KubeConfigStore: &replacingTagStore{ContextStore: store, replacement: tt.replacement},
				},
			}}

			req := httptest.NewRequestWithContext(t.Context(), http.MethodPut,
				"/cluster/team--prod/tags", strings.NewReader(`{"tags":{"env":"prod"}}`))
			req = mux.SetURLVars(req, map[string]string{"name": "team--prod"})
			response := httptest.NewRecorder()
			c.updateClusterTags(response, req)

			require.Equal(t, tt.status, response.Code, response.Body.String())
			require.Contains(t, response.Body.String(), tt.want)
			require.Equal(t, before, readClusterDeletionConfig(t, path))

			current, err := store.GetContext("team--prod")
			require.NoError(t, err)

			if tt.replacement != nil {
				stored = tt.replacement
			}

			require.Same(t, stored, current)
		})
	}
}

// TestUpdateClusterTagsOfClusterWithoutFile checks that tagging a cluster that was added
// by name and server does not change the imported clusters.
func TestUpdateClusterTagsOfClusterWithoutFile(t *testing.T) {
	c, path := newManagedDeletionTestConfig(t)
	before := readClusterDeletionConfig(t, path)

	req, err := makeJSONReq(http.MethodPost, "/cluster", map[string]string{
		"name": "manual", "server": "https://manual.example.com",
	})
	require.NoError(t, err)
	req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "test-backend-token")

	response := httptest.NewRecorder()
	c.addCluster(response, req)
	require.Equal(t, http.StatusCreated, response.Code, response.Body.String())

	req = httptest.NewRequestWithContext(t.Context(), http.MethodPut,
		"/cluster/manual/tags", strings.NewReader(`{"tags":{"env":"prod"}}`))
	req = mux.SetURLVars(req, map[string]string{"name": "manual"})
	response = httptest.NewRecorder()
	c.updateClusterTags(response, req)

	require.NotEqual(t, http.StatusOK, response.Code)
	require.Contains(t, response.Body.String(), "cluster has no stable kubeconfig identity")
	require.Equal(t, before, readClusterDeletionConfig(t, path))
}

func TestUpdateClusterTagsEndpoint(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "test-token")
	path := filepath.Join(t.TempDir(), "config")
	config := api.NewConfig()
	config.Clusters["cluster"] = &api.Cluster{Server: "https://localhost"}
	config.Contexts["original"] = &api.Context{Cluster: "cluster", AuthInfo: "user"}
	config.AuthInfos["user"] = &api.AuthInfo{}
	require.NoError(t, updateHeadlampInfo(config.Contexts["original"], map[string]interface{}{"customName": "renamed"}))
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	contexts, loadErrors, err := kubeconfig.LoadContextsFromFile(path, kubeconfig.KubeConfig)
	require.NoError(t, err)
	require.Empty(t, loadErrors)

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&contexts[0]))
	cfg := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: store, EnableDynamicClusters: true},
	}}
	router := mux.NewRouter()
	cfg.addClusterSetupRoute(router)

	unauthorized := httptest.NewRecorder()
	router.ServeHTTP(unauthorized, httptest.NewRequestWithContext(t.Context(), http.MethodPut,
		"/cluster/renamed/tags", strings.NewReader(`{"tags":{"env":"prod"}}`)))
	require.Equal(t, http.StatusForbidden, unauthorized.Code)

	req := httptest.NewRequestWithContext(t.Context(), http.MethodPut, "/cluster/renamed/tags",
		strings.NewReader(`{"tags":{"env":"prod"}}`))
	req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "test-token")

	response := httptest.NewRecorder()
	router.ServeHTTP(response, req)
	require.Equal(t, http.StatusOK, response.Code, response.Body.String())

	var result clientConfig
	require.NoError(t, json.Unmarshal(response.Body.Bytes(), &result))
	require.Len(t, result.Clusters, 1)
	require.Equal(t, "renamed", result.Clusters[0].Name)
	data, err := json.Marshal(result.Clusters[0].Metadata["extensions"])
	require.NoError(t, err)
	require.JSONEq(t, `{"headlamp_info":{"customName":"renamed","tags":{"env":"prod"}}}`, string(data))
}
