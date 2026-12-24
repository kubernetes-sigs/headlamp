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
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd/api"
)

// newDynamicSecurityConfig returns a config with dynamic clusters enabled and
// an empty store, in shared mode when inCluster is true.
func newDynamicSecurityConfig(inCluster bool) *HeadlampConfig {
	return &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:          inCluster,
				EnableDynamicClusters: true,
				KubeConfigStore:       kubeconfig.NewContextStore(),
			},
			Cache:            cache.New[interface{}](),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}
}

func TestInClusterDynamicMutationsAreDisabled(t *testing.T) {
	handlers := []struct {
		method  string
		path    string
		handler http.HandlerFunc
		vars    map[string]string
		body    string
	}{
		{http.MethodPost, "/cluster", nil, nil, `{"name":"new","server":"https://new.example"}`},
		{http.MethodDelete, "/cluster/protected", nil, map[string]string{"name": "protected"}, ""},
		{
			method: http.MethodPut,
			path:   "/cluster/protected",
			vars:   map[string]string{"name": "protected"},
			body:   `{"source":"kubeconfig","newClusterName":"renamed"}`,
		},
		{
			method: http.MethodPut,
			path:   "/cluster/protected/tags",
			vars:   map[string]string{"name": "protected"},
			body:   `{"tags":{"team":"red"}}`,
		},
	}

	for i := range handlers {
		tc := handlers[i]
		t.Run(tc.method+" "+tc.path, func(t *testing.T) {
			c := newDynamicSecurityConfig(true)

			switch i {
			case 0:
				tc.handler = c.addCluster
			case 1:
				tc.handler = c.deleteCluster
			case 2:
				tc.handler = c.renameCluster
			case 3:
				tc.handler = c.updateClusterTags
			}

			req := httptest.NewRequestWithContext(t.Context(), tc.method, tc.path, strings.NewReader(tc.body))
			if tc.vars != nil {
				req = mux.SetURLVars(req, tc.vars)
			}

			resp := httptest.NewRecorder()
			tc.handler.ServeHTTP(resp, req)

			require.Equal(t, http.StatusForbidden, resp.Code)
			assert.Contains(t, resp.Body.String(), "disabled in-cluster")
		})
	}
}

func TestConfigDoesNotAdvertiseSharedKubeconfigWrites(t *testing.T) {
	for _, inCluster := range []bool{false, true} {
		t.Run(map[bool]string{true: "shared", false: "desktop"}[inCluster], func(t *testing.T) {
			c := newDynamicSecurityConfig(inCluster)
			c.AllowKubeconfigChanges = true

			response := httptest.NewRecorder()
			c.getConfig(response, httptest.NewRequestWithContext(
				t.Context(), http.MethodGet, "/config", nil))

			var config clientConfig
			require.NoError(t, json.Unmarshal(response.Body.Bytes(), &config))
			assert.Equal(t, !inCluster, config.AllowKubeconfigChanges)
		})
	}
}

func TestDesktopDynamicManagementStillRequiresBackendToken(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "desktop-token")

	c := newDynamicSecurityConfig(false)

	req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/cluster",
		strings.NewReader(`{"name":"desktop","server":"https://desktop.example"}`))
	resp := httptest.NewRecorder()
	c.addCluster(resp, req)
	require.Equal(t, http.StatusForbidden, resp.Code)

	req = httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/cluster",
		strings.NewReader(`{"name":"desktop","server":"https://desktop.example"}`))
	req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "desktop-token")

	resp = httptest.NewRecorder()
	c.addCluster(resp, req)
	require.Equal(t, http.StatusCreated, resp.Code, resp.Body.String())
}

func TestDynamicClusterCannotOverwriteProtectedContext(t *testing.T) {
	c := newDynamicSecurityConfig(false)
	protected := &kubeconfig.Context{
		Name:        "main",
		Source:      kubeconfig.InCluster,
		Cluster:     &api.Cluster{Server: "https://trusted.example"},
		KubeContext: &api.Context{},
	}
	require.NoError(t, c.KubeConfigStore.AddContext(protected))

	req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/cluster",
		strings.NewReader(`{"name":"main","server":"https://attacker.example"}`))
	resp := httptest.NewRecorder()
	c.addCluster(resp, req)

	require.Equal(t, http.StatusConflict, resp.Code)

	stored, err := c.KubeConfigStore.GetContext("main")
	require.NoError(t, err)
	require.Same(t, protected, stored)
	assert.Equal(t, "https://trusted.example", stored.Cluster.Server)
}

func TestConfigHidesInClusterDynamicDestinations(t *testing.T) {
	c := newDynamicSecurityConfig(true)
	require.NoError(t, c.KubeConfigStore.AddContext(&kubeconfig.Context{
		Name:        "trusted",
		Source:      kubeconfig.InCluster,
		Cluster:     &api.Cluster{Server: "https://trusted.example"},
		KubeContext: &api.Context{},
	}))
	require.NoError(t, c.KubeConfigStore.AddContext(&kubeconfig.Context{
		Name:        "secret-destination",
		Source:      kubeconfig.DynamicCluster,
		Cluster:     &api.Cluster{Server: "https://private.example"},
		KubeContext: &api.Context{},
	}))

	resp := httptest.NewRecorder()
	c.getConfig(resp, httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/config", nil))

	var config clientConfig
	require.NoError(t, json.Unmarshal(resp.Body.Bytes(), &config))
	require.Len(t, config.Clusters, 1)
	assert.Equal(t, "trusted", config.Clusters[0].Name)
	assert.NotContains(t, resp.Body.String(), "private.example")
	assert.NotContains(t, resp.Body.String(), "secret-destination")
}
