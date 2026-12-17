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
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"testing"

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
	reads int
	first *kubeconfig.Context
	next  *kubeconfig.Context
}

func (s *snapshotDeleteStore) GetContext(name string) (*kubeconfig.Context, error) {
	s.reads++
	if s.reads == 1 {
		return s.first, nil
	}

	if s.reads == 2 {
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
