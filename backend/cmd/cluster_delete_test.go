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
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	k8sruntime "k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

func writeClusterDeletionConfig(t *testing.T, path, contextName, customName string) {
	t.Helper()

	config := api.NewConfig()
	config.Clusters["cluster"] = &api.Cluster{Server: "https://cluster.example.com"}
	config.AuthInfos["user"] = &api.AuthInfo{Token: "test-token"}
	config.Contexts[contextName] = &api.Context{Cluster: "cluster", AuthInfo: "user"}
	config.Contexts["kept"] = &api.Context{Cluster: "cluster", AuthInfo: "user"}
	config.CurrentContext = "kept"

	if customName != "" {
		config.Contexts[contextName].Extensions = map[string]k8sruntime.Object{
			"headlamp_info": &kubeconfig.CustomObject{CustomName: customName},
		}
	}

	require.NoError(t, clientcmd.WriteToFile(*config, path))
}

func readClusterDeletionConfig(t *testing.T, path string) []byte {
	t.Helper()

	data, err := os.ReadFile(path) //nolint:gosec // Only reads kubeconfigs created in t.TempDir.
	require.NoError(t, err)

	return data
}

func newClusterDeletionTestConfig(
	t *testing.T, contextName, customName string, symlink bool,
) (*HeadlampConfig, string, string, string) {
	t.Helper()
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "test-backend-token")

	configPath := filepath.Join(t.TempDir(), "selected")
	outsidePath := filepath.Join(t.TempDir(), "outside")
	writeClusterDeletionConfig(t, configPath, contextName, customName)
	writeClusterDeletionConfig(t, outsidePath, "victim", "")

	if symlink {
		if runtime.GOOS == "windows" {
			t.Skip("creating symlinks requires additional privileges on Windows")
		}

		link := filepath.Join(t.TempDir(), "config")
		require.NoError(t, os.Symlink(configPath, link))
		configPath = link
	}

	contexts, contextErrors, err := kubeconfig.LoadContextsFromFile(configPath, kubeconfig.KubeConfig)
	require.NoError(t, err)
	require.Empty(t, contextErrors)

	store := kubeconfig.NewContextStore()
	for i := range contexts {
		require.NoError(t, store.AddContext(&contexts[i]))
	}

	name := kubeconfig.MakeDNSFriendly(contextName)
	if customName != "" {
		name = customName
	}

	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore:        store,
				KubeConfigPath:         outsidePath + string(os.PathListSeparator) + configPath,
				AllowKubeconfigChanges: true,
				EnableDynamicClusters:  true,
			},
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	return c, configPath, outsidePath, name
}

func deleteClusterTestRequest(c *HeadlampConfig, name string, query url.Values) *httptest.ResponseRecorder {
	req := httptest.NewRequestWithContext(context.Background(), http.MethodDelete, "/cluster/test?"+query.Encode(), nil)
	req = mux.SetURLVars(req, map[string]string{"name": name})
	req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "test-backend-token")

	w := httptest.NewRecorder()
	c.deleteCluster(w, req)

	return w
}

// renameClusterTestRequest sends a rename of cluster name to "renamed" through
// c and returns the response.
func renameClusterTestRequest(t *testing.T, c *HeadlampConfig, name string) *httptest.ResponseRecorder {
	t.Helper()

	req, err := makeJSONReq(http.MethodPut, "/cluster/"+name, RenameClusterRequest{
		NewClusterName: "renamed",
		Source:         kubeConfigSource,
	})
	require.NoError(t, err)

	req = mux.SetURLVars(req, map[string]string{"name": name})

	w := httptest.NewRecorder()
	c.renameCluster(w, req)

	return w
}

func TestRenameClusterKubeconfigChangesPolicy(t *testing.T) {
	c, configPath, _, name := newClusterDeletionTestConfig(t, "selected", "", false)
	before := readClusterDeletionConfig(t, configPath)

	c.AllowKubeconfigChanges = false
	denied := renameClusterTestRequest(t, c, name)
	require.Equal(t, http.StatusForbidden, denied.Code, denied.Body.String())
	assert.Equal(t, before, readClusterDeletionConfig(t, configPath))

	_, err := c.KubeConfigStore.GetContext(name)
	require.NoError(t, err, "denied rename must preserve the registered context")

	c.AllowKubeconfigChanges = true
	allowed := renameClusterTestRequest(t, c, name)
	require.Equal(t, http.StatusCreated, allowed.Code, allowed.Body.String())

	_, err = c.KubeConfigStore.GetContext("renamed")
	require.NoError(t, err, "allowed rename must publish the new name")
}

func TestRenameClusterUsesRegisteredKubeconfigOrigin(t *testing.T) {
	c, configPath, outsidePath, name := newClusterDeletionTestConfig(t, "selected", "", false)
	c.KubeConfigPath = outsidePath
	outsideBefore := readClusterDeletionConfig(t, outsidePath)

	registered := renameClusterTestRequest(t, c, name)
	require.Equal(t, http.StatusCreated, registered.Code, registered.Body.String())
	assert.Equal(t, outsideBefore, readClusterDeletionConfig(t, outsidePath))

	config, err := clientcmd.LoadFromFile(configPath)
	require.NoError(t, err)
	require.Contains(t, config.Contexts, "selected")
	info, err := MarshalCustomObject(config.Contexts["selected"].Extensions["headlamp_info"], "selected")
	require.NoError(t, err)
	assert.Equal(t, "renamed", info.CustomName)

	unregistered := renameClusterTestRequest(t, c, "victim")
	require.Equal(t, http.StatusNotFound, unregistered.Code, unregistered.Body.String())
	assert.Equal(t, outsideBefore, readClusterDeletionConfig(t, outsidePath),
		"request Source must not select a file for an unregistered context")
}

func TestRenameClusterRejectsStalePublication(t *testing.T) {
	c, configPath, _, name := newClusterDeletionTestConfig(t, "selected", "", false)
	stored, err := c.KubeConfigStore.GetContext(name)
	require.NoError(t, err)

	rename := func(newName string, expected *kubeconfig.Context) error {
		return kubeconfig.ModifyConfigFile(configPath, func(config *api.Config) error {
			return updateHeadlampInfo(
				config.Contexts["selected"],
				map[string]interface{}{"customName": newName},
			)
		}, func(config *api.Config) error {
			return errors.Join(c.updateCustomContextToCache(
				config, name, "selected", expected,
			)...)
		})
	}

	require.NoError(t, rename("first", stored))

	_, err = c.KubeConfigStore.GetContext("first")
	require.NoError(t, err)

	err = rename("stale", stored)
	require.Error(t, err)

	config, err := clientcmd.LoadFromFile(configPath)
	require.NoError(t, err)
	info, err := MarshalCustomObject(config.Contexts["selected"].Extensions["headlamp_info"], "selected")
	require.NoError(t, err)
	assert.Equal(t, "first", info.CustomName, "failed publication must roll back the file")

	_, err = c.KubeConfigStore.GetContext("stale")
	require.Error(t, err)
	_, err = c.KubeConfigStore.GetContext(name)
	require.Error(t, err)
}

// TestRenameClusterChecksNamesInUse checks which names a cluster can be renamed to when
// its file also has contexts without a custom name, and that a rejected rename leaves
// the file and the registered clusters as they are.
//
//nolint:funlen // The table shares one kubeconfig and the checks on it.
func TestRenameClusterChecksNamesInUse(t *testing.T) {
	for _, tt := range []struct {
		name, newName string
		edit          func(config *api.Config)
		status        int
		want          string
	}{
		{
			name: "shown name of another context", newName: "team--prod",
			status: http.StatusBadRequest, want: "cluster name already in use",
		},
		{
			name: "shown name of another context with tags", newName: "team--dev",
			status: http.StatusBadRequest, want: "cluster name already in use",
		},
		{
			name: "cluster of another file", newName: "elsewhere",
			status: http.StatusConflict, want: "context already exists",
		},
		{
			name: "context removed from the file", newName: "free",
			edit:   func(config *api.Config) { delete(config.Contexts, "selected") },
			status: http.StatusInternalServerError, want: `context "selected" not found in kubeconfig`,
		},
		{
			name: "free name in a file with an unreadable entry", newName: "free",
			edit: func(config *api.Config) {
				config.Contexts["unreadable"] = &api.Context{Cluster: "selected", Extensions: map[string]k8sruntime.Object{
					"headlamp_info": &k8sruntime.Unknown{Raw: []byte(`{"customName":123}`)},
				}}
			},
			status: http.StatusCreated, want: `"name":"free"`,
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			c, path := newManagedDeletionTestConfig(t)
			c.AllowKubeconfigChanges = true

			config := collisionConfig(t, "", map[string]string{"selected": "", "team/prod": "", "team/dev": ""})
			require.NoError(t, updateHeadlampInfo(config.Contexts["team/dev"],
				map[string]interface{}{"tags": map[string]string{"env": "dev"}}))

			if tt.edit != nil {
				tt.edit(config)
			}

			require.NoError(t, clientcmd.WriteToFile(*config, path))
			require.NoError(t, c.KubeConfigStore.AddContext(&kubeconfig.Context{
				Name: "elsewhere", Source: kubeconfig.KubeConfig,
				KubeContext: &api.Context{}, Cluster: &api.Cluster{},
			}))

			stored, err := c.KubeConfigStore.GetContext("selected")
			require.NoError(t, err)

			before := readClusterDeletionConfig(t, path)

			req, err := makeJSONReq(http.MethodPut, "/cluster/selected", RenameClusterRequest{NewClusterName: tt.newName})
			require.NoError(t, err)

			response := httptest.NewRecorder()
			c.renameCluster(response, mux.SetURLVars(req, map[string]string{"name": "selected"}))
			require.Equal(t, tt.status, response.Code, response.Body.String())
			assert.Contains(t, response.Body.String(), tt.want)

			if tt.status == http.StatusCreated {
				return
			}

			assert.Equal(t, before, readClusterDeletionConfig(t, path))

			current, err := c.KubeConfigStore.GetContext("selected")
			require.NoError(t, err)
			assert.Same(t, stored, current)
		})
	}
}

func TestDeleteClusterUsesPersistentOrigin(t *testing.T) {
	tests := []struct {
		name        string
		contextName string
		customName  string
		symlink     bool
	}{
		{name: "ignores attacker-selected file and context", contextName: "selected"},
		{name: "preserves original unsanitized context key", contextName: "team/cluster + dev"},
		{name: "preserves original key after custom rename", contextName: "selected", customName: "display-name"},
		{name: "supports configured symlink", contextName: "selected", symlink: true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			c, configPath, outsidePath, name := newClusterDeletionTestConfig(t, tt.contextName, tt.customName, tt.symlink)
			outsideBefore := readClusterDeletionConfig(t, outsidePath)
			stored, err := c.KubeConfigStore.GetContext(name)
			require.NoError(t, err)

			w := deleteClusterTestRequest(c, name, url.Values{
				"removeKubeConfig": {"true"},
				"configPath":       {stored.KubeConfigPath},
				"originalName":     {stored.KubeConfigContextName},
				"clusterID":        {stored.ClusterID},
			})

			require.Equal(t, http.StatusOK, w.Code, w.Body.String())
			assert.Equal(t, "application/json", w.Result().Header.Get("Content-Type"))

			_, err = c.KubeConfigStore.GetContext(name)
			require.Error(t, err)

			config, err := clientcmd.LoadFromFile(configPath)
			require.NoError(t, err)
			assert.NotContains(t, config.Contexts, tt.contextName)
			assert.Contains(t, config.Contexts, "kept")
			assert.Contains(t, config.Clusters, "cluster")
			assert.Contains(t, config.AuthInfos, "user")

			outsideAfter := readClusterDeletionConfig(t, outsidePath)
			assert.Equal(t, outsideBefore, outsideAfter)

			if tt.symlink {
				info, err := os.Lstat(configPath)
				require.NoError(t, err)
				assert.NotZero(t, info.Mode()&os.ModeSymlink)
			}
		})
	}
}

//nolint:funlen // Table-driven regression coverage for rejection before file or store mutation.
func TestDeleteClusterRejectsUnauthorizedFileMutation(t *testing.T) {
	tests := []struct {
		name    string
		prepare func(t *testing.T, c *HeadlampConfig, stored *kubeconfig.Context, path string)
		route   string
		status  int
	}{
		{
			name: "kubeconfig changes disabled",
			prepare: func(t *testing.T, c *HeadlampConfig, stored *kubeconfig.Context, path string) {
				c.AllowKubeconfigChanges = false
			},
			status: http.StatusForbidden,
		},
		{
			name: "in-cluster kubeconfig changes disabled",
			prepare: func(t *testing.T, c *HeadlampConfig, stored *kubeconfig.Context, path string) {
				c.UseInCluster = true
				c.AllowKubeconfigChanges = false
			},
			status: http.StatusForbidden,
		},
		{name: "unknown cluster", route: "unknown", status: http.StatusNotFound},
		{
			name: "no persistent file",
			prepare: func(t *testing.T, c *HeadlampConfig, stored *kubeconfig.Context, path string) {
				stored.KubeConfigPath = ""
			},
			status: http.StatusBadRequest,
		},
		{
			name: "no persistent context key",
			prepare: func(t *testing.T, c *HeadlampConfig, stored *kubeconfig.Context, path string) {
				stored.KubeConfigContextName = ""
			},
			status: http.StatusBadRequest,
		},
		{
			name: "persistent file no longer exists",
			prepare: func(t *testing.T, c *HeadlampConfig, stored *kubeconfig.Context, path string) {
				stored.KubeConfigPath = path + ".missing"
			},
			status: http.StatusInternalServerError,
		},
		{
			name: "file update fails",
			prepare: func(t *testing.T, c *HeadlampConfig, stored *kubeconfig.Context, path string) {
				writeClusterDeletionConfig(t, path, "different-context", "")
			},
			status: http.StatusInternalServerError,
		},
		{
			name: "backend token still required",
			prepare: func(t *testing.T, c *HeadlampConfig, stored *kubeconfig.Context, path string) {
				t.Setenv("HEADLAMP_BACKEND_TOKEN", "different-backend-token")
			},
			status: http.StatusForbidden,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			c, configPath, outsidePath, name := newClusterDeletionTestConfig(t, "selected", "", false)
			stored, err := c.KubeConfigStore.GetContext(name)
			require.NoError(t, err)

			if tt.prepare != nil {
				tt.prepare(t, c, stored, configPath)
			}

			before := readClusterDeletionConfig(t, configPath)
			outsideBefore := readClusterDeletionConfig(t, outsidePath)

			route := name
			if tt.route != "" {
				route = tt.route
			}

			w := deleteClusterTestRequest(c, route, url.Values{
				"removeKubeConfig": {"true"},
				"configPath":       {stored.KubeConfigPath},
				"originalName":     {stored.KubeConfigContextName},
				"clusterID":        {stored.ClusterID},
			})

			assert.Equal(t, tt.status, w.Code, w.Body.String())
			assert.NotContains(t, w.Body.String(), `"clusters":`)

			_, err = c.KubeConfigStore.GetContext(name)
			require.NoError(t, err)

			after := readClusterDeletionConfig(t, configPath)
			assert.Equal(t, before, after)

			outsideAfter := readClusterDeletionConfig(t, outsidePath)
			assert.Equal(t, outsideBefore, outsideAfter)
		})
	}
}

func TestDeleteClusterWithoutFileMutation(t *testing.T) {
	c, configPath, _, name := newClusterDeletionTestConfig(t, "selected", "", false)
	c.AllowKubeconfigChanges = false
	before := readClusterDeletionConfig(t, configPath)

	w := deleteClusterTestRequest(c, name, nil)

	require.Equal(t, http.StatusOK, w.Code, w.Body.String())

	_, err := c.KubeConfigStore.GetContext(name)
	require.Error(t, err)

	after := readClusterDeletionConfig(t, configPath)
	assert.Equal(t, before, after)
}

//nolint:funlen // Exercise import and rename through the runtime handlers before deletion.
func TestDeleteClusterAfterRuntimeChanges(t *testing.T) {
	tests := []struct {
		name        string
		imported    bool
		renamed     bool
		deleteOther bool
	}{
		{name: "import then delete", imported: true},
		{name: "rename then delete", renamed: true},
		{name: "rename preserves other contexts", renamed: true, deleteOther: true},
		{name: "import then rename then delete", imported: true, renamed: true},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			originalName := "team/cluster + dev"
			c, configPath, outsidePath, name := newClusterDeletionTestConfig(t, originalName, "", false)
			c.KubeConfigPath = configPath
			source := "kubeconfig"

			if tt.imported {
				c.KubeConfigDir = t.TempDir()
				c.KubeConfigStore = kubeconfig.NewContextStore()
				encoded := base64.StdEncoding.EncodeToString(readClusterDeletionConfig(t, configPath))
				req, err := makeJSONReq(http.MethodPost, "/cluster", ClusterReq{KubeConfig: &encoded})
				require.NoError(t, err)
				req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "test-backend-token")

				w := httptest.NewRecorder()
				c.addCluster(w, req)
				require.Equal(t, http.StatusCreated, w.Code, w.Body.String())

				configPath = filepath.Join(c.KubeConfigDir, "config")
				source = "dynamic"
			}

			if tt.renamed {
				req, err := makeJSONReq(http.MethodPut, "/cluster/test", RenameClusterRequest{
					NewClusterName: "renamed",
					Source:         source,
				})
				require.NoError(t, err)

				req = mux.SetURLVars(req, map[string]string{"name": name})

				w := httptest.NewRecorder()
				c.renameCluster(w, req)
				require.Equal(t, http.StatusCreated, w.Code, w.Body.String())

				name = "renamed"
			}

			if tt.deleteOther {
				name, originalName = "kept", "kept"
			}

			stored, err := c.KubeConfigStore.GetContext(name)
			require.NoError(t, err)
			assert.Equal(t, configPath, stored.KubeConfigPath)
			assert.Equal(t, originalName, stored.KubeConfigContextName)
			outsideBefore := readClusterDeletionConfig(t, outsidePath)

			w := deleteClusterTestRequest(c, name, url.Values{
				"removeKubeConfig": {"true"},
				"configPath":       {stored.KubeConfigPath},
				"originalName":     {stored.KubeConfigContextName},
				"clusterID":        {stored.ClusterID},
			})

			require.Equal(t, http.StatusOK, w.Code, w.Body.String())

			_, err = c.KubeConfigStore.GetContext(name)
			require.Error(t, err)

			persisted, err := clientcmd.LoadFromFile(configPath)
			require.NoError(t, err)
			assert.NotContains(t, persisted.Contexts, originalName)
			assert.Len(t, persisted.Contexts, 1)
			assert.Equal(t, outsideBefore, readClusterDeletionConfig(t, outsidePath))
		})
	}
}

func TestDeleteClusterRejectsMismatchedTargetFields(t *testing.T) {
	for _, field := range []string{"clusterID", "configPath", "originalName"} {
		t.Run(field, func(t *testing.T) {
			c, configPath, outsidePath, name := newClusterDeletionTestConfig(t, "selected", "display", false)
			stored, err := c.KubeConfigStore.GetContext(name)
			require.NoError(t, err)
			before := readClusterDeletionConfig(t, configPath)
			outside := readClusterDeletionConfig(t, outsidePath)

			query := url.Values{
				"removeKubeConfig": {"true"},
				"clusterID":        {stored.ClusterID},
				"configPath":       {stored.KubeConfigPath},
				"originalName":     {stored.KubeConfigContextName},
			}
			if field == "configPath" {
				query.Set(field, outsidePath)
			} else {
				query.Set(field, "victim")
			}

			response := deleteClusterTestRequest(c, name, query)
			require.Equal(t, http.StatusNotFound, response.Code, response.Body.String())

			current, err := c.KubeConfigStore.GetContext(name)
			require.NoError(t, err)
			require.Same(t, stored, current)
			require.Equal(t, before, readClusterDeletionConfig(t, configPath))
			require.Equal(t, outside, readClusterDeletionConfig(t, outsidePath))
		})
	}
}

// TestDeleteClusterForbidsAdministratorTargets checks that naming a cluster of the
// administrator's files is forbidden while they are read-only, even without asking to
// change the file, and that other unknown targets are only reported as missing.
func TestDeleteClusterForbidsAdministratorTargets(t *testing.T) {
	c, configPath, outsidePath, name := newClusterDeletionTestConfig(t, "selected", "", false)
	c.AllowKubeconfigChanges = false
	stored, err := c.KubeConfigStore.GetContext(name)
	require.NoError(t, err)

	before := readClusterDeletionConfig(t, configPath)
	outsideBefore := readClusterDeletionConfig(t, outsidePath)

	for _, tt := range []struct {
		name, field, value string
		status             int
	}{
		{"administrator file", "configPath", outsidePath, http.StatusForbidden},
		{"cluster of an administrator file", "clusterID", outsidePath + "+victim", http.StatusForbidden},
		{"unknown file", "configPath", outsidePath + ".other", http.StatusNotFound},
		{"cluster of an unknown file", "clusterID", outsidePath + ".other+victim", http.StatusNotFound},
		{"unknown context", "originalName", "victim", http.StatusNotFound},
	} {
		t.Run(tt.name, func(t *testing.T) {
			response := deleteClusterTestRequest(c, name, url.Values{tt.field: {tt.value}})
			assert.Equal(t, tt.status, response.Code, response.Body.String())

			current, err := c.KubeConfigStore.GetContext(name)
			require.NoError(t, err)
			assert.Same(t, stored, current)
			assert.Equal(t, before, readClusterDeletionConfig(t, configPath))
			assert.Equal(t, outsideBefore, readClusterDeletionConfig(t, outsidePath))
		})
	}
}

func TestDeleteClusterRejectsManagedPersistenceAlias(t *testing.T) {
	c, configPath, _, name := newClusterDeletionTestConfig(t, "selected", "", true)
	c.KubeConfigDir = filepath.Dir(configPath)

	deletion := deleteClusterTestRequest(c, name, url.Values{"removeKubeConfig": {"true"}})
	require.Equal(t, http.StatusInternalServerError, deletion.Code, deletion.Body.String())
	require.Contains(t, deletion.Body.String(), "kubeconfig overlaps managed persistence")

	persisted, err := clientcmd.LoadFromFile(configPath)
	require.NoError(t, err)
	assert.Contains(t, persisted.Contexts, "selected")
	assert.Contains(t, persisted.Contexts, "kept")

	info, err := os.Lstat(configPath)
	require.NoError(t, err)
	assert.NotZero(t, info.Mode()&os.ModeSymlink)
}

type interleavedDeleteStore struct {
	kubeconfig.ContextStore
	beforeDelete func()
}

func (s *interleavedDeleteStore) ReplaceContext(name string, old, replacement *kubeconfig.Context) (bool, error) {
	if s.beforeDelete != nil && replacement == nil {
		before := s.beforeDelete
		s.beforeDelete = nil

		before()
	}

	return s.ContextStore.ReplaceContext(name, old, replacement)
}

func TestDeleteClusterInterleavedReplacementPreservesStoreAndFile(t *testing.T) {
	c, configPath, _, name := newClusterDeletionTestConfig(t, "selected", "", false)
	stored, err := c.KubeConfigStore.GetContext(name)
	require.NoError(t, err)
	original := readClusterDeletionConfig(t, configPath)

	replacement := stored.Copy()
	replacement.Cluster.Server = "https://replacement.example.com"
	store := &interleavedDeleteStore{ContextStore: c.KubeConfigStore}
	store.beforeDelete = func() {
		committed, err := clientcmd.LoadFromFile(configPath)
		require.NoError(t, err)
		require.NotContains(t, committed.Contexts, "selected", "publication must run after file replacement")

		replaced, err := store.ContextStore.ReplaceContext(name, stored, replacement)
		require.NoError(t, err)
		require.True(t, replaced)
	}
	c.KubeConfigStore = store

	response := deleteClusterTestRequest(c, name, url.Values{"removeKubeConfig": {"true"}})
	require.Equal(t, http.StatusConflict, response.Code, response.Body.String())
	require.Equal(t, original, readClusterDeletionConfig(t, configPath))

	current, err := store.GetContext(name)
	require.NoError(t, err)
	require.Same(t, replacement, current)
}

func TestRemovePersistentContextReconcilesCommittedDeletion(t *testing.T) {
	store := kubeconfig.NewContextStore()
	context := &kubeconfig.Context{
		Name:   "persisted",
		Source: kubeconfig.DynamicCluster,
	}
	require.NoError(t, store.AddContext(context))

	cfg := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: store},
	}}
	durabilityErr := errors.Join(
		kubeconfig.ErrKubeconfigCommitted,
		errors.New("directory sync failed"),
	)

	err := cfg.removePersistentContextAndReconcile("persisted", context, func(publish func() error) error {
		require.NoError(t, publish())

		return durabilityErr
	})
	require.ErrorIs(t, err, kubeconfig.ErrKubeconfigCommitted)

	_, getErr := store.GetContext("persisted")
	require.Error(t, getErr)
}

func TestRemovePersistentContextRejectsCommittedReplacementWithoutPublication(t *testing.T) {
	store := kubeconfig.NewContextStore()
	context := &kubeconfig.Context{
		Name:   "persisted",
		Source: kubeconfig.DynamicCluster,
	}
	require.NoError(t, store.AddContext(context))

	cfg := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: store},
	}}
	rejected := errors.New("replacement recovery rejected")

	err := cfg.removePersistentContextAndReconcile(
		"persisted", context,
		func(func() error) error {
			return errors.Join(kubeconfig.ErrKubeconfigCommitted, rejected)
		},
	)
	require.ErrorIs(t, err, kubeconfig.ErrKubeconfigCommitted)
	require.ErrorIs(t, err, kubeconfig.ErrKubeconfigPublicationFailed)
	require.ErrorIs(t, err, rejected)

	_, getErr := store.GetContext("persisted")
	require.NoError(t, getErr)
}

// newManagedDeletionTestConfig returns a config with the imported clusters "selected"
// and "kept", and the path of the kubeconfig that Headlamp keeps them in.
func newManagedDeletionTestConfig(t *testing.T) (*HeadlampConfig, string) {
	t.Helper()
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "test-backend-token")

	c := newCmdTestConfig(t)
	c.KubeConfigPath = ""
	c.KubeConfigDir = t.TempDir()
	path := filepath.Join(c.KubeConfigDir, "config")
	collisionConfig(t, path, map[string]string{"selected": "", "kept": ""})
	loadDynamicClusters(c, path, nil)

	return c, path
}

// TestDeleteClusterRequiresReadableDeletionState checks that nothing is deleted while
// the record that tells a retry from a new deletion cannot be read.
func TestDeleteClusterRequiresReadableDeletionState(t *testing.T) {
	for _, tt := range []struct {
		name, want string
		write      func(path string) error
	}{
		{
			name: "directory", want: "not a regular file",
			write: func(path string) error { return os.Mkdir(path, 0o700) },
		},
		{
			name: "too large", want: "exceeds 1048576 bytes",
			write: func(path string) error { return os.WriteFile(path, bytes.Repeat([]byte(" "), 1024*1024+1), 0o600) },
		},
		{
			name: "incomplete", want: "unexpected end of JSON input",
			write: func(path string) error { return os.WriteFile(path, []byte(`{"selected":[`), 0o600) },
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			c, path := newManagedDeletionTestConfig(t)
			before := readClusterDeletionConfig(t, path)
			require.NoError(t, tt.write(filepath.Join(filepath.Dir(path), "deleted-clusters.json")))

			response := deleteClusterTestRequest(c, "selected", nil)
			assert.Equal(t, http.StatusInternalServerError, response.Code)
			assert.Contains(t, response.Body.String(), tt.want)

			_, err := c.KubeConfigStore.GetContext("selected")
			require.NoError(t, err)
			assert.Equal(t, before, readClusterDeletionConfig(t, path))
		})
	}
}

// TestDeleteClusterRetriesUnrecordedDeletion checks that a deletion that could not be
// recorded is reported, and that retrying it does not delete another cluster that took
// over the name.
func TestDeleteClusterRetriesUnrecordedDeletion(t *testing.T) {
	c, path := newManagedDeletionTestConfig(t)
	statePath := filepath.Join(filepath.Dir(path), "deleted-clusters.json")
	c.KubeConfigStore = &interleavedDeleteStore{
		ContextStore: c.KubeConfigStore,
		beforeDelete: func() { require.NoError(t, os.Mkdir(statePath, 0o700)) },
	}

	response := deleteClusterTestRequest(c, "selected", nil)
	require.Equal(t, http.StatusInternalServerError, response.Code, response.Body.String())

	_, err := c.KubeConfigStore.GetContext("selected")
	require.Error(t, err)

	successor := &kubeconfig.Context{
		Name: "selected", Source: kubeconfig.KubeConfig,
		KubeContext: &api.Context{}, Cluster: &api.Cluster{Server: "https://successor.example.com"},
	}
	require.NoError(t, c.KubeConfigStore.AddContext(successor))
	require.NoError(t, os.Remove(statePath))

	response = deleteClusterTestRequest(c, "selected", nil)
	require.Equal(t, http.StatusOK, response.Code, response.Body.String())

	current, err := c.KubeConfigStore.GetContext("selected")
	require.NoError(t, err)
	assert.Same(t, successor, current)

	persisted, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	assert.NotContains(t, persisted.Contexts, "selected")
	assert.Contains(t, persisted.Contexts, "kept")
}

// changingDeleteStore runs change between the two times a deletion reads its target.
type changingDeleteStore struct {
	kubeconfig.ContextStore
	reads  int
	change func()
}

func (s *changingDeleteStore) GetContext(name string) (*kubeconfig.Context, error) {
	s.reads++
	if s.reads == 2 {
		s.change()
	}

	return s.ContextStore.GetContext(name)
}

// TestDeleteClusterChangedDuringRequest checks that a deletion never removes a cluster
// other than the one that was registered when the request arrived.
//
//nolint:funlen // The table covers every way the target can change under both owners.
func TestDeleteClusterChangedDuringRequest(t *testing.T) {
	for _, tt := range []struct {
		name    string
		managed bool
		// keepFile deletes only the registered cluster and leaves its file alone.
		keepFile bool
		// change edits a copy of the registered cluster. The cluster is removed without it.
		change func(replacement *kubeconfig.Context)
		status int
	}{
		{name: "administrator cluster removed", status: http.StatusNotFound},
		{
			name:   "administrator cluster loaded from another file",
			change: func(replacement *kubeconfig.Context) { replacement.KubeConfigPath += ".other" },
			status: http.StatusNotFound,
		},
		{
			name: "administrator cluster reloaded without changing its file", keepFile: true,
			change: func(replacement *kubeconfig.Context) { replacement.Cluster.Server = "https://new.example.com" },
			status: http.StatusConflict,
		},
		{name: "imported cluster removed", managed: true, status: http.StatusNotFound},
		{
			name: "imported cluster with other credentials", managed: true,
			change: func(replacement *kubeconfig.Context) { replacement.AuthInfo = &api.AuthInfo{Token: "new-token"} },
			status: http.StatusConflict,
		},
		{
			name: "imported cluster replaced by an administrator cluster", managed: true,
			change: func(replacement *kubeconfig.Context) { replacement.Source = kubeconfig.KubeConfig },
			status: http.StatusConflict,
		},
	} {
		t.Run(tt.name, func(t *testing.T) {
			c, path, _, name := newClusterDeletionTestConfig(t, "selected", "", false)
			if tt.managed {
				c, path = newManagedDeletionTestConfig(t)
				c.AllowKubeconfigChanges = true
			}

			before := readClusterDeletionConfig(t, path)
			store := c.KubeConfigStore
			stored, err := store.GetContext(name)
			require.NoError(t, err)

			var replacement *kubeconfig.Context
			if tt.change != nil {
				replacement = stored.Copy()
				tt.change(replacement)
			}

			replace := func() {
				replaced, err := store.ReplaceContext(name, stored, replacement)
				require.NoError(t, err)
				require.True(t, replaced)
			}

			query := url.Values{"removeKubeConfig": {"true"}}
			c.KubeConfigStore = &changingDeleteStore{ContextStore: store, change: replace}

			if tt.keepFile {
				query = nil
				c.KubeConfigStore = &interleavedDeleteStore{ContextStore: store, beforeDelete: replace}
			}

			response := deleteClusterTestRequest(c, name, query)
			assert.Equal(t, tt.status, response.Code, response.Body.String())
			assert.Equal(t, before, readClusterDeletionConfig(t, path))

			current, err := store.GetContext(name)
			if replacement == nil {
				require.Error(t, err)

				return
			}

			require.NoError(t, err)
			assert.Same(t, replacement, current)
		})
	}
}
