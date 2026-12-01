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
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/clusterdiscovery"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

func TestConfigPublishesRegisteredSourceMetadata(t *testing.T) {
	for _, source := range []string{"cluster_api", "third_source"} {
		t.Run(source, func(t *testing.T) {
			connection := clusterInventoryConfigContext()
			connection.Source = kubeconfig.DiscoveredCluster
			connection.ClusterInventory = nil
			connection.Discovery = &kubeconfig.DiscoveryOrigin{
				Source: source, DisplayName: "Example discovery source", Namespace: "fleet", Name: "spoke",
				ClusterKey: "unavailable", ResourceAPIVersion: "example.com/v1", ResourcePlural: "fleetmembers",
				ResourceUID: "uid-spoke", Entry: "default",
			}
			require.NoError(t, connection.SetDiscoveryMetadata(map[string]json.RawMessage{
				"example": json.RawMessage(`{"name":"spoke"}`),
				// A source cannot replace the origin that the engine recorded.
				"discoveryOrigin": json.RawMessage(`"spoofed"`),
			}))

			store := kubeconfig.NewContextStore()
			require.NoError(t, store.AddContext(connection))
			c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: store},
			}}
			recorder := httptest.NewRecorder()
			c.getConfig(recorder, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/config", nil))

			var config clientConfig
			require.NoError(t, json.Unmarshal(recorder.Body.Bytes(), &config))
			require.Len(t, config.Clusters, 1)
			metadata := config.Clusters[0].Metadata
			require.Equal(t, source, metadata["source"])
			require.Equal(t, "Example discovery source", metadata["sourceLabel"])
			require.Equal(t, false, metadata["canRename"])
			require.Equal(t, map[string]interface{}{"name": "spoke"}, metadata["example"])
			require.Equal(t, map[string]interface{}{
				"cluster":  "",
				"entryKey": "default",
				"resource": map[string]interface{}{
					"apiVersion": "example.com/v1", "plural": "fleetmembers",
					"namespace": "fleet", "name": "spoke", "uid": "uid-spoke",
				},
			}, metadata["discoveryOrigin"])
		})
	}
}

func TestConfigOmitsDiscoveryOriginForOtherConnections(t *testing.T) {
	metadata := clusterMetadata(clusterInventoryConfigContext(), nil)

	require.NotContains(t, metadata, "discoveryOrigin")
}

// /config resolves a discovered connection against the management connection it
// actually lists, even when the discovery runner has not processed a change yet.
func TestConfigResolvesDiscoveryOriginAgainstCurrentManagementConnection(t *testing.T) {
	const name = "management"

	hub := &kubeconfig.Context{
		Name: name, Source: kubeconfig.InCluster, KubeContext: &api.Context{Cluster: name},
		Cluster: &api.Cluster{Server: "https://hub.example.com"},
	}

	cfg := newCmdTestConfig(t)
	store := cfg.KubeConfigStore
	require.NoError(t, store.AddContext(hub))

	spoke := clusterInventoryConfigContext()
	spoke.Discovery = &kubeconfig.DiscoveryOrigin{ClusterKey: inClusterDiscoveryKey(hub)}

	// A mounted kubeconfig is loaded after the in-cluster connection at startup.
	path := filepath.Join(t.TempDir(), "kubeconfig")
	mounted := clusterdiscovery.ConfigForCluster(name, &api.Cluster{Server: "https://seed.example.com"}, "default")
	require.NoError(t, clientcmd.WriteToFile(*mounted, path))
	loadKubeConfigClusters(cfg, path, nil)
	require.NoError(t, store.AddContext(spoke))
	require.Empty(t, configDiscoveryCluster(t, cfg, spoke.Name))

	// A store-backed watch initially identifies that mounted connection.
	seed, err := store.GetContext(name)
	require.NoError(t, err)

	spoke = spoke.Copy()
	spoke.Discovery.ClusterKey = clusterdiscovery.ManagementConnectionKey(seed)
	require.NoError(t, store.AddContext(spoke))
	require.Equal(t, name, configDiscoveryCluster(t, cfg, spoke.Name))

	replacement := seed.Copy()
	replacement.Cluster.Server = "https://replacement.example.com"
	require.NoError(t, store.AddContext(replacement))
	require.Empty(t, configDiscoveryCluster(t, cfg, spoke.Name))

	// The new watch publishes the origin for the replacement.
	spoke = spoke.Copy()
	spoke.Discovery.ClusterKey = clusterdiscovery.ManagementConnectionKey(replacement)
	require.NoError(t, store.AddContext(spoke))
	require.Equal(t, name, configDiscoveryCluster(t, cfg, spoke.Name))
	require.NoError(t, store.RemoveContext(name))
	require.Empty(t, configDiscoveryCluster(t, cfg, spoke.Name))

	// A different API proxy also changes where the same cluster URL sends requests.
	proxied := replacement.Copy()
	proxied.OidcConf = &kubeconfig.OidcConfig{APIProxy: &kubeconfig.APIProxySettings{URL: "https://proxy.example.com"}}
	require.NoError(t, store.AddContext(proxied))
	require.Empty(t, configDiscoveryCluster(t, cfg, spoke.Name))
}

// In-cluster discovery uses the pod's API server. A mounted discovery root
// uses its own REST config, including its configured proxy.
func TestConfigResolvesDiscoveryOriginForProxiedManagementConnections(t *testing.T) {
	for _, tt := range []struct {
		name   string
		source int
		proxy  bool
		want   string
	}{
		{"direct in-cluster connection", kubeconfig.InCluster, false, "management"},
		{"proxied in-cluster connection", kubeconfig.InCluster, true, ""},
		{"proxied mounted connection", kubeconfig.KubeConfig, true, "management"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			hub := &kubeconfig.Context{
				Name: "management", Source: tt.source, KubeContext: &api.Context{Cluster: "management"},
				Cluster: &api.Cluster{Server: "https://hub.example.com"},
			}
			if tt.proxy {
				hub.OidcConf = &kubeconfig.OidcConfig{APIProxy: &kubeconfig.APIProxySettings{URL: "https://proxy.example.com"}}
			}

			key := clusterdiscovery.ManagementConnectionKey(hub)
			if tt.source == kubeconfig.InCluster {
				key = inClusterDiscoveryKey(hub)
			}

			cfg := newCmdTestConfig(t)
			require.NoError(t, cfg.KubeConfigStore.AddContext(hub))

			spoke := clusterInventoryConfigContext()
			spoke.Discovery = &kubeconfig.DiscoveryOrigin{ClusterKey: key}
			require.NoError(t, cfg.KubeConfigStore.AddContext(spoke))
			require.Equal(t, tt.want, configDiscoveryCluster(t, cfg, spoke.Name))
		})
	}
}

func configDiscoveryCluster(t *testing.T, cfg *HeadlampConfig, name string) string {
	t.Helper()

	recorder := httptest.NewRecorder()
	cfg.getConfig(recorder, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/config", nil))

	var config clientConfig
	require.NoError(t, json.Unmarshal(recorder.Body.Bytes(), &config))

	for _, cluster := range config.Clusters {
		if cluster.Name == name {
			origin, ok := cluster.Metadata["discoveryOrigin"].(map[string]interface{})
			require.True(t, ok)
			value, ok := origin["cluster"].(string)
			require.True(t, ok)

			return value
		}
	}

	t.Fatal("discovered connection missing from /config")

	return ""
}
