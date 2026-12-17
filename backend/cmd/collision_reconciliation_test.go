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
	"encoding/base64"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"testing"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

func collisionConfig(t *testing.T, path string, entries map[string]string) *api.Config {
	t.Helper()

	config := api.NewConfig()
	for key, name := range entries {
		config.Clusters[key] = &api.Cluster{Server: "https://" + key + ".example.test"}

		config.Contexts[key] = &api.Context{Cluster: key}
		if name != "" {
			require.NoError(t, updateHeadlampInfo(config.Contexts[key], map[string]interface{}{"customName": name}))
		}
	}

	if path != "" {
		require.NoError(t, clientcmd.WriteToFile(*config, path))
	}

	return config
}

func TestStartupRetainsFirstAcceptedEffectiveName(t *testing.T) {
	cfg := newCmdTestConfig(t)
	cfg.KubeConfigDir = t.TempDir()
	administrator := filepath.Join(t.TempDir(), "administrator")
	cfg.KubeConfigPath = administrator
	collisionConfig(t, administrator, map[string]string{"first": "display", "second": "display"})

	loadKubeConfigClusters(cfg, administrator, nil)
	stored, err := cfg.KubeConfigStore.GetContext("display")
	require.NoError(t, err)

	first := stored.KubeConfigContextName
	require.Equal(t, "first", first)

	loadKubeConfigClusters(cfg, administrator, nil)
	stored, err = cfg.KubeConfigStore.GetContext("display")
	require.NoError(t, err)
	require.Equal(t, first, stored.KubeConfigContextName)

	policy, err := cfg.kubeConfigFilePolicy()
	require.NoError(t, err)
	policy.LoadAndWatchFiles(t.Context(), cfg.KubeConfigStore, administrator, kubeconfig.KubeConfig, nil)
	stored, err = cfg.KubeConfigStore.GetContext("display")
	require.NoError(t, err)
	require.Equal(t, first, stored.KubeConfigContextName)

	managed := filepath.Join(cfg.KubeConfigDir, "config")
	collisionConfig(t, managed, map[string]string{"managed": "display"})
	loadDynamicClusters(cfg, managed, nil)
	stored, err = cfg.KubeConfigStore.GetContext("display")
	require.NoError(t, err)
	require.Equal(t, kubeconfig.KubeConfig, stored.Source)
	require.Equal(t, first, stored.KubeConfigContextName)
}

func TestAdministratorRemovalFallsBackToManagedSameEffectiveName(t *testing.T) {
	cfg := newCmdTestConfig(t)
	cfg.KubeConfigDir = t.TempDir()
	administrator := filepath.Join(t.TempDir(), "administrator")
	cfg.KubeConfigPath = administrator
	collisionConfig(t, administrator, map[string]string{"admin": "display"})

	managed := filepath.Join(cfg.KubeConfigDir, "config")
	collisionConfig(t, managed, map[string]string{"managed": "display"})

	loadKubeConfigClusters(cfg, administrator, nil)
	loadDynamicClusters(cfg, managed, nil)
	stored, err := cfg.KubeConfigStore.GetContext("display")
	require.NoError(t, err)
	require.Equal(t, kubeconfig.KubeConfig, stored.Source)

	collisionConfig(t, administrator, map[string]string{"other": ""})

	policy, err := cfg.kubeConfigFilePolicy()
	require.NoError(t, err)
	policy.LoadAndWatchFiles(t.Context(), cfg.KubeConfigStore, administrator, kubeconfig.KubeConfig, nil)
	stored, err = cfg.KubeConfigStore.GetContext("display")
	require.NoError(t, err)
	require.Equal(t, kubeconfig.DynamicCluster, stored.Source)
	require.Equal(t, "managed", stored.KubeConfigContextName)

	collisionConfig(t, administrator, map[string]string{"admin": "display"})
	policy.LoadAndWatchFiles(t.Context(), cfg.KubeConfigStore, administrator, kubeconfig.KubeConfig, nil)
	stored, err = cfg.KubeConfigStore.GetContext("display")
	require.NoError(t, err)
	require.Equal(t, kubeconfig.KubeConfig, stored.Source)
	require.Equal(t, "https://admin.example.test", stored.Cluster.Server)

	fresh := newCmdTestConfig(t)
	fresh.KubeConfigDir = cfg.KubeConfigDir
	fresh.KubeConfigPath = administrator
	loadKubeConfigClusters(fresh, administrator, nil)
	loadDynamicClusters(fresh, managed, nil)
	startup, err := fresh.KubeConfigStore.GetContext("display")
	require.NoError(t, err)
	require.Equal(t, startup.Source, stored.Source)
	require.Equal(t, startup.Cluster.Server, stored.Cluster.Server)
}

func TestSharedAdministratorRemovalDoesNotLoadManagedFallback(t *testing.T) {
	cfg := newCmdTestConfig(t)
	cfg.UseInCluster = true
	cfg.KubeConfigDir = t.TempDir()
	administrator := filepath.Join(t.TempDir(), "administrator")
	cfg.KubeConfigPath = administrator
	collisionConfig(t, administrator, map[string]string{"admin": "display"})

	managed := filepath.Join(cfg.KubeConfigDir, "config")
	collisionConfig(t, managed, map[string]string{"managed": "display"})

	loadKubeConfigClusters(cfg, administrator, nil)
	policy, err := cfg.kubeConfigFilePolicy()
	require.NoError(t, err)

	store := watcherContextStore(cfg)

	collisionConfig(t, administrator, map[string]string{"other": ""})
	policy.LoadAndWatchFiles(t.Context(), store, administrator, kubeconfig.KubeConfig, nil)

	_, err = cfg.KubeConfigStore.GetContext("display")
	require.Error(t, err)

	collisionConfig(t, administrator, map[string]string{"admin": "display"})
	policy.LoadAndWatchFiles(t.Context(), store, administrator, kubeconfig.KubeConfig, nil)

	stored, err := cfg.KubeConfigStore.GetContext("display")
	require.NoError(t, err)
	require.Equal(t, kubeconfig.KubeConfig, stored.Source)
	require.Equal(t, "https://admin.example.test", stored.Cluster.Server)
}

func TestAdministratorListPrecedenceAcrossStartupAndReload(t *testing.T) {
	for _, order := range []string{"first,last", "last,first"} {
		t.Run(order, func(t *testing.T) {
			cfg := newCmdTestConfig(t)
			cfg.KubeConfigDir = t.TempDir()
			first, last := filepath.Join(t.TempDir(), "first"), filepath.Join(t.TempDir(), "last")
			collisionConfig(t, first, map[string]string{"first": "display"})
			collisionConfig(t, last, map[string]string{"last": "display"})

			paths := []string{first, last}
			if order == "last,first" {
				paths = []string{last, first}
			}

			list := paths[0] + string(os.PathListSeparator) + paths[1]
			cfg.KubeConfigPath = list
			loadKubeConfigClusters(cfg, list, nil)
			stored, err := cfg.KubeConfigStore.GetContext("display")
			require.NoError(t, err)

			want := filepath.Base(paths[1])
			require.Equal(t, "https://"+want+".example.test", stored.Cluster.Server)

			policy, err := cfg.kubeConfigFilePolicy()
			require.NoError(t, err)
			policy.LoadAndWatchFiles(t.Context(), cfg.KubeConfigStore, list, kubeconfig.KubeConfig, nil)
			stored, err = cfg.KubeConfigStore.GetContext("display")
			require.NoError(t, err)
			require.Equal(t, "https://"+want+".example.test", stored.Cluster.Server)
		})
	}
}

func TestStartupAndWatcherUseEffectiveInClusterName(t *testing.T) {
	for _, mounted := range []string{"main", "renamed"} {
		t.Run(mounted, func(t *testing.T) {
			cfg := newCmdTestConfig(t)
			cfg.KubeConfigDir = t.TempDir()
			administrator := filepath.Join(t.TempDir(), "administrator")
			cfg.KubeConfigPath = administrator

			display := "main"
			if mounted == "main" {
				display = "east"
			}

			collisionConfig(t, administrator, map[string]string{mounted: display})

			local := &kubeconfig.Context{
				Name: "main", Source: kubeconfig.InCluster,
				Cluster: &api.Cluster{Server: "https://local.example.test"},
			}
			require.NoError(t, cfg.KubeConfigStore.AddContext(local))
			loadKubeConfigClusters(cfg, administrator, nil)

			policy, err := cfg.kubeConfigFilePolicy()
			require.NoError(t, err)
			policy.LoadAndWatchFiles(t.Context(), cfg.KubeConfigStore, administrator, kubeconfig.KubeConfig, nil)
			stored, err := cfg.KubeConfigStore.GetContext("main")
			require.NoError(t, err)

			if mounted == "main" {
				require.Equal(t, kubeconfig.InCluster, stored.Source)
				require.Equal(t, "https://local.example.test", stored.Cluster.Server)
				stored, err = cfg.KubeConfigStore.GetContext("east")
				require.NoError(t, err)
				require.Equal(t, "https://main.example.test", stored.Cluster.Server)
			} else {
				require.Equal(t, kubeconfig.KubeConfig, stored.Source)
				require.Equal(t, "https://renamed.example.test", stored.Cluster.Server)
			}
		})
	}
}

func TestAdministratorDeleteConfirmationDoesNotDeleteManagedFallback(t *testing.T) {
	for _, allow := range []bool{false, true} {
		t.Run(map[bool]string{false: "forbidden", true: "not found"}[allow], func(t *testing.T) {
			t.Setenv("HEADLAMP_BACKEND_TOKEN", "")
			cfg := newCmdTestConfig(t)
			cfg.KubeConfigDir = t.TempDir()
			cfg.AllowKubeconfigChanges = allow
			cfg.EnableDynamicClusters = true
			administrator := filepath.Join(t.TempDir(), "administrator")
			cfg.KubeConfigPath = administrator
			collisionConfig(t, administrator, map[string]string{"admin": "display"})

			managed := filepath.Join(cfg.KubeConfigDir, "config")
			collisionConfig(t, managed, map[string]string{"managed": "display"})
			loadKubeConfigClusters(cfg, administrator, nil)
			loadDynamicClusters(cfg, managed, nil)
			admin, err := cfg.KubeConfigStore.GetContext("display")
			require.NoError(t, err)
			require.Equal(t, kubeconfig.KubeConfig, admin.Source)

			collisionConfig(t, administrator, map[string]string{"other": ""})

			policy, err := cfg.kubeConfigFilePolicy()
			require.NoError(t, err)
			policy.LoadAndWatchFiles(t.Context(), cfg.KubeConfigStore, administrator, kubeconfig.KubeConfig, nil)
			current, err := cfg.KubeConfigStore.GetContext("display")
			require.NoError(t, err)
			require.Equal(t, "managed", current.KubeConfigContextName)
			before := readClusterDeletionConfig(t, managed)

			for _, query := range []url.Values{
				{"removeKubeConfig": {"true"}, "clusterID": {admin.ClusterID}},
				{"removeKubeConfig": {"true"}, "configPath": {administrator}},
				{"removeKubeConfig": {"true"}, "originalName": {"admin"}},
				{
					"removeKubeConfig": {"true"}, "clusterID": {admin.ClusterID},
					"configPath": {administrator}, "originalName": {"admin"},
				},
			} {
				response := deleteClusterTestRequest(cfg, "display", query)

				expected := http.StatusNotFound
				if !allow {
					expected = http.StatusForbidden
				}

				require.Equal(t, expected, response.Code, response.Body.String())
				require.Equal(t, before, readClusterDeletionConfig(t, managed))
			}

			current, err = cfg.KubeConfigStore.GetContext("display")
			require.NoError(t, err)
			require.Equal(t, "managed", current.KubeConfigContextName)
		})
	}
}

//nolint:funlen // The retry is verified against live watcher changes and a fresh store.
func TestDeleteClusterRetryDoesNotEraseWatcherCollision(t *testing.T) {
	for _, explicit := range []bool{false, true} {
		t.Run(map[bool]string{false: "legacy", true: "explicit"}[explicit], func(t *testing.T) {
			t.Setenv("HEADLAMP_BACKEND_TOKEN", "")
			cfg := newCmdTestConfig(t)
			cfg.KubeConfigDir = t.TempDir()
			cfg.EnableDynamicClusters = true
			path := filepath.Join(cfg.KubeConfigDir, "config")

			config := collisionConfig(t, "", map[string]string{"first": "display", "second": "display", "other": ""})
			for _, key := range []string{"first", "second"} {
				config.AuthInfos[key] = &api.AuthInfo{Token: key + "-token"}
				config.Contexts[key].AuthInfo = key
			}

			require.NoError(t, clientcmd.WriteToFile(*config, path))
			loadDynamicClusters(cfg, path, nil)
			first, err := cfg.KubeConfigStore.GetContext("display")
			require.NoError(t, err)
			require.Equal(t, "first", first.KubeConfigContextName)

			query := url.Values{}
			if explicit {
				query = url.Values{"clusterID": {first.ClusterID}, "configPath": {path}, "originalName": {"first"}}
			}

			response := deleteClusterTestRequest(cfg, "display", query)
			require.Equal(t, http.StatusOK, response.Code, response.Body.String())

			policy, err := cfg.kubeConfigFilePolicy()
			require.NoError(t, err)
			policy.LoadAndWatchFiles(t.Context(), cfg.KubeConfigStore, path, kubeconfig.DynamicCluster, nil)
			second, err := cfg.KubeConfigStore.GetContext("display")
			require.NoError(t, err)
			require.Equal(t, "second", second.KubeConfigContextName)
			before := readClusterDeletionConfig(t, path)

			response = deleteClusterTestRequest(cfg, "display", query)
			require.Equal(t, http.StatusOK, response.Code, response.Body.String())
			require.Equal(t, before, readClusterDeletionConfig(t, path))

			second, err = cfg.KubeConfigStore.GetContext("display")
			require.NoError(t, err)
			require.Equal(t, "second-token", second.AuthInfo.Token)

			// A new process sees the persisted tombstone, not a new selection.
			restarted := newCmdTestConfig(t)
			restarted.KubeConfigDir = cfg.KubeConfigDir
			restarted.EnableDynamicClusters = true
			loadDynamicClusters(restarted, path, nil)
			response = deleteClusterTestRequest(restarted, "display", query)
			require.Equal(t, http.StatusOK, response.Code, response.Body.String())
			require.Equal(t, before, readClusterDeletionConfig(t, path))

			second, err = restarted.KubeConfigStore.GetContext("display")
			require.NoError(t, err)
			require.Equal(t, "second-token", second.AuthInfo.Token)

			response = deleteClusterTestRequest(restarted, "other", nil)
			require.Equal(t, http.StatusOK, response.Code, response.Body.String())

			_, err = restarted.KubeConfigStore.GetContext("other")
			require.Error(t, err)

			response = deleteClusterTestRequest(restarted, "display", url.Values{
				"clusterID": {second.ClusterID}, "configPath": {path}, "originalName": {"second"},
			})
			require.Equal(t, http.StatusOK, response.Code, response.Body.String())

			persisted, err := clientcmd.LoadFromFile(path)
			require.NoError(t, err)
			require.NotContains(t, persisted.Contexts, "first")
			require.NotContains(t, persisted.Contexts, "second")
		})
	}
}

func TestDeleteClusterRouterKeepsReservedRouteNames(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "")
	cfg := newCmdTestConfig(t)
	cfg.KubeConfigDir = t.TempDir()
	cfg.EnableDynamicClusters = true
	path := filepath.Join(cfg.KubeConfigDir, "config")
	config := collisionConfig(t, "", map[string]string{
		"prod": "", "prod?replica=2": "", "alpha": "", "alpha#2": "",
		"slash": "team/cluster + dev",
	})
	require.NoError(t, clientcmd.WriteToFile(*config, path))
	loadDynamicClusters(cfg, path, nil)

	router := mux.NewRouter()
	cfg.addClusterSetupRoute(router)

	for _, name := range []string{"prod?replica=2", "alpha#2", "team/cluster + dev"} {
		request := httptest.NewRequestWithContext(t.Context(), http.MethodDelete,
			"/cluster/"+url.PathEscape(name), nil)
		response := httptest.NewRecorder()
		router.ServeHTTP(response, request)
		require.Equal(t, http.StatusOK, response.Code, response.Body.String())

		_, err := cfg.KubeConfigStore.GetContext(name)
		require.Error(t, err)
	}

	for _, name := range []string{"prod", "alpha"} {
		_, err := cfg.KubeConfigStore.GetContext(name)
		require.NoError(t, err)
	}

	persisted, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.Contains(t, persisted.Contexts, "prod")
	require.Contains(t, persisted.Contexts, "alpha")
	require.NotContains(t, persisted.Contexts, "prod?replica=2")
	require.NotContains(t, persisted.Contexts, "alpha#2")
	require.NotContains(t, persisted.Contexts, "slash")
}

func TestMixedImportSkipsConfiguredCollisionAndPersistsOnlyAccepted(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "")
	cfg := newCmdTestConfig(t)
	cfg.KubeConfigDir = t.TempDir()
	cfg.SkippedKubeContexts = "ignored"
	path := filepath.Join(cfg.KubeConfigDir, "config")
	collisionConfig(t, path, map[string]string{"ignored": ""})
	require.NoError(t, cfg.KubeConfigStore.AddContext(&kubeconfig.Context{Name: "ignored", Source: kubeconfig.KubeConfig}))

	incoming := collisionConfig(t, "", map[string]string{"ignored": "", "fresh": ""})
	data, err := clientcmd.Write(*incoming)
	require.NoError(t, err)

	encoded := base64.StdEncoding.EncodeToString(data)
	request, err := makeJSONReq(http.MethodPost, "/cluster", ClusterReq{KubeConfig: &encoded})
	require.NoError(t, err)

	response := httptest.NewRecorder()
	cfg.addCluster(response, request)
	require.Equal(t, http.StatusCreated, response.Code, response.Body.String())

	stored, err := cfg.KubeConfigStore.GetContext("fresh")
	require.NoError(t, err)
	require.Equal(t, kubeconfig.DynamicCluster, stored.Source)
	stored, err = cfg.KubeConfigStore.GetContext("ignored")
	require.NoError(t, err)
	require.Equal(t, kubeconfig.KubeConfig, stored.Source)

	persisted, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.Contains(t, persisted.Contexts, "fresh")
	require.Contains(t, persisted.Contexts, "ignored")
	require.Equal(t, "https://ignored.example.test", persisted.Clusters["ignored"].Server)
}

func TestManagedDeleteRejectsStaleRawKey(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "test-backend-token")

	for _, query := range []url.Values{{}, {"removeKubeConfig": {"false"}}} {
		t.Run(query.Encode(), func(t *testing.T) {
			cfg := newCmdTestConfig(t)
			cfg.KubeConfigDir = t.TempDir()
			path := filepath.Join(cfg.KubeConfigDir, "config")
			config := collisionConfig(t, path, map[string]string{"raw": "old"})
			loadDynamicClusters(cfg, path, nil)

			config.Clusters["raw"].Server = "https://replacement.example.test"
			require.NoError(t, updateHeadlampInfo(config.Contexts["raw"], map[string]interface{}{"customName": "new"}))
			require.NoError(t, clientcmd.WriteToFile(*config, path))

			response := deleteClusterTestRequest(cfg, "old", query)
			require.Equal(t, http.StatusConflict, response.Code, response.Body.String())

			persisted, err := clientcmd.LoadFromFile(path)
			require.NoError(t, err)
			require.Contains(t, persisted.Contexts, "raw")
			require.Equal(t, "https://replacement.example.test", persisted.Clusters["raw"].Server)
		})
	}
}

func TestAllSkippedImportReportsNoAcceptedContexts(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "")
	cfg := newCmdTestConfig(t)
	cfg.KubeConfigDir = t.TempDir()
	cfg.SkippedKubeContexts = "ignored"
	path := filepath.Join(cfg.KubeConfigDir, "config")
	incoming := collisionConfig(t, "", map[string]string{"ignored": ""})
	data, err := clientcmd.Write(*incoming)
	require.NoError(t, err)

	encoded := base64.StdEncoding.EncodeToString(data)
	request, err := makeJSONReq(http.MethodPost, "/cluster", ClusterReq{KubeConfig: &encoded})
	require.NoError(t, err)

	response := httptest.NewRecorder()
	cfg.addCluster(response, request)
	require.Equal(t, http.StatusBadRequest, response.Code, response.Body.String())
	require.Contains(t, response.Body.String(), "no kubeconfig contexts were accepted")

	contexts, err := cfg.KubeConfigStore.GetContexts()
	require.NoError(t, err)
	require.Empty(t, contexts)
	require.NoFileExists(t, path)
}

func BenchmarkPublishImportedContextsUnrelatedEntries(b *testing.B) {
	for _, size := range []int{0, 50, 250} {
		b.Run(fmt.Sprintf("unrelated-%d", size), func(b *testing.B) {
			cfg := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{
					KubeConfigDir: b.TempDir(), KubeConfigStore: kubeconfig.NewContextStore(),
				},
			}}
			config := api.NewConfig()

			for i := 0; i < size; i++ {
				key := fmt.Sprintf("unrelated-%d", i)
				config.Contexts[key] = &api.Context{Cluster: key}
				config.Clusters[key] = &api.Cluster{Server: "https://" + key + ".example.test"}
			}

			config.Contexts["accepted"] = &api.Context{Cluster: "accepted"}
			config.Clusters["accepted"] = &api.Cluster{Server: "https://accepted.example.test"}
			requested := []kubeconfig.Context{{KubeConfigContextName: "accepted"}}

			b.ResetTimer()

			for i := 0; i < b.N; i++ {
				b.StopTimer()

				_ = cfg.KubeConfigStore.RemoveContext("accepted")

				b.StartTimer()

				if err := cfg.publishImportedContexts(config, requested); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

func TestCommittedImportSubsetOnlyLoadsRequestedReferences(t *testing.T) {
	cfg := newCmdTestConfig(t)
	cfg.KubeConfigDir = t.TempDir()
	config := collisionConfig(t, "", map[string]string{"accepted": "", "unrelated": ""})
	config.Contexts["broken"] = &api.Context{Cluster: "missing"}
	requested := []kubeconfig.Context{{Name: "accepted", KubeConfigContextName: "accepted"}}
	require.NoError(t, cfg.publishImportedContexts(config, requested))
	_, err := cfg.KubeConfigStore.GetContext("accepted")
	require.NoError(t, err)
	_, err = cfg.KubeConfigStore.GetContext("unrelated")
	require.Error(t, err)
}

type snapshotDeleteStore struct {
	kubeconfig.ContextStore
	reads      int
	first      *kubeconfig.Context
	next       *kubeconfig.Context
	beforeNext func()
}

func (s *snapshotDeleteStore) GetContext(name string) (*kubeconfig.Context, error) {
	s.reads++
	if s.reads == 1 {
		return s.first, nil
	}

	if s.reads == 2 {
		if s.beforeNext != nil {
			s.beforeNext()
		}

		return s.next, nil
	}

	return s.ContextStore.GetContext(name)
}

func TestManagedDeletionRevalidatesExemptionSnapshot(t *testing.T) {
	c, path, _, name := newClusterDeletionTestConfig(t, "selected", "", false)
	original := readClusterDeletionConfig(t, path)
	stored, err := c.KubeConfigStore.GetContext(name)
	require.NoError(t, err)

	managed := stored.Copy()
	managed.Source = kubeconfig.DynamicCluster
	c.KubeConfigStore = &snapshotDeleteStore{ContextStore: c.KubeConfigStore, first: managed, next: stored}
	c.AllowKubeconfigChanges = false

	response := deleteClusterTestRequest(c, name, url.Values{})
	require.Equal(t, http.StatusForbidden, response.Code, response.Body.String())
	require.Equal(t, original, readClusterDeletionConfig(t, path))
}

func TestManagedDeletionAllowsUnchangedWatcherSnapshot(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "")
	cfg := newCmdTestConfig(t)
	cfg.KubeConfigDir = t.TempDir()
	path := filepath.Join(cfg.KubeConfigDir, "config")
	collisionConfig(t, path, map[string]string{"selected": ""})
	loadDynamicClusters(cfg, path, nil)
	stored, err := cfg.KubeConfigStore.GetContext("selected")
	require.NoError(t, err)

	refreshed := stored.Copy()
	store := &snapshotDeleteStore{ContextStore: cfg.KubeConfigStore, first: stored, next: refreshed}
	store.beforeNext = func() {
		replaced, err := store.ReplaceContext("selected", stored, refreshed)
		require.NoError(t, err)
		require.True(t, replaced)
	}
	cfg.KubeConfigStore = store

	response := deleteClusterTestRequest(cfg, "selected", nil)
	require.Equal(t, http.StatusOK, response.Code, response.Body.String())

	_, err = store.GetContext("selected")
	require.Error(t, err)
	persisted, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.NotContains(t, persisted.Contexts, "selected")
}

func TestRollbackFailureTakesPrecedenceOverConflict(t *testing.T) {
	combined := errors.Join(kubeconfig.ErrKubeconfigCommitted, kubeconfig.ErrKubeconfigRollbackFailed,
		kubeconfig.ErrContextExists, errClusterTagsConflict)
	require.False(t, isCommittedKubeconfigDurabilityError(combined))
	require.Equal(t, http.StatusInternalServerError, kubeconfigDeleteStatus(combined))
	cfg := newCmdTestConfig(t)
	response := httptest.NewRecorder()
	require.True(t, cfg.handleKubeconfigPersistenceError(response, combined))
	require.Equal(t, http.StatusInternalServerError, response.Code)
}
