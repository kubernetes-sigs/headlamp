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
	"fmt"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/clusterdiscovery"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/k8cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

func serveDiscoveryClusterProfile(w http.ResponseWriter, r *http.Request) {
	const profile = `{"apiVersion":"multicluster.x-k8s.io/v1alpha1","kind":"ClusterProfile",
		"metadata":{"name":"spoke","namespace":"default","uid":"spoke-uid","resourceVersion":"1"},
		"status":{"accessProviders":[{"name":"default","cluster":{"server":"https://spoke.example.com"}}]}}`

	w.Header().Set("Content-Type", "application/json")

	if r.URL.Query().Get("watch") == "true" {
		if r.URL.Query().Get("sendInitialEvents") == "true" {
			_, _ = w.Write([]byte(`{"type":"ADDED","object":` + profile + `}` + "\n" +
				`{"type":"BOOKMARK","object":{"apiVersion":"multicluster.x-k8s.io/v1alpha1","kind":"ClusterProfile",` +
				`"metadata":{"resourceVersion":"1","annotations":{"k8s.io/initial-events-end":"true"}}}}` + "\n"))
		}

		w.(http.Flusher).Flush()
		<-r.Context().Done()

		return
	}

	_, _ = w.Write([]byte(`{"apiVersion":"multicluster.x-k8s.io/v1alpha1","kind":"ClusterProfileList",` +
		`"metadata":{"resourceVersion":"1"},"items":[` + profile + `]}`))
}

func TestDiscoveryStartupKeepsOriginalHubWhenMountedContextShadowsIt(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(serveDiscoveryClusterProfile))
	defer server.Close()

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	cfg := newCmdTestConfig(t)
	cfg.UseInCluster = true
	cfg.DiscoverySources = map[string]clusterdiscovery.Settings{"cluster_inventory": {Enabled: true}}
	cfg.OidcClientID, cfg.OidcIdpIssuerURL, cfg.OidcScopes = "client", "https://idp.example.com", []string{"openid"}
	hub := &kubeconfig.Context{
		Name: "hub", Source: kubeconfig.InCluster, KubeContext: &api.Context{Cluster: "hub"},
		Cluster: &api.Cluster{Server: server.URL},
	}
	registerInClusterContext(cfg, hub)
	want := clusterdiscovery.ManagementConnectionKey(hub)
	require.NotEmpty(t, want)
	path := filepath.Join(t.TempDir(), "kubeconfig")
	mounted := clusterdiscovery.ConfigForCluster(hub.Name, &api.Cluster{Server: "https://other.example.com"}, "default")
	require.NoError(t, clientcmd.WriteToFile(*mounted, path))
	loadKubeConfigClusters(cfg, path, nil)

	require.NoError(t, startDiscoverySources(ctx, cfg, clusterdiscovery.Options{
		HubConfig:    &rest.Config{Host: server.URL, TLSClientConfig: rest.TLSClientConfig{Insecure: true}},
		HubNamespace: "default",
	}))

	var spoke *kubeconfig.Context

	require.Eventually(t, func() bool {
		contexts, _ := cfg.KubeConfigStore.GetContexts()
		for _, c := range contexts {
			if c.Discovery != nil {
				spoke = c
				return true
			}
		}

		return false
	}, 5*time.Second, 10*time.Millisecond)
	require.Equal(t, want, spoke.Discovery.ClusterKey)
	require.Empty(t, configDiscoveryCluster(t, cfg, spoke.Name))
}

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

// TestConfigHidesKubeconfigPath: with HideKubeconfigPath no field the frontend
// displays carries the path. clusterID still embeds it, as clients send it back
// to identify the connection.
func TestConfigHidesKubeconfigPath(t *testing.T) {
	path := filepath.Join(t.TempDir(), "kubeconfig")
	mounted := clusterdiscovery.ConfigForCluster("spoke", &api.Cluster{Server: "https://spoke.example.com"}, "default")
	require.NoError(t, clientcmd.WriteToFile(*mounted, path))

	for _, hide := range []bool{false, true} {
		cfg := newCmdTestConfig(t)
		cfg.HideKubeconfigPath = hide
		loadKubeConfigClusters(cfg, path, nil)

		recorder := httptest.NewRecorder()
		cfg.getConfig(recorder, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/config", nil))

		var config clientConfig
		require.NoError(t, json.Unmarshal(recorder.Body.Bytes(), &config))
		require.Len(t, config.Clusters, 1)

		metadata := config.Clusters[0].Metadata
		require.Equal(t, "kubeconfig", metadata["source"])

		fields := metadata["presentation"].(map[string]interface{})["fields"].(map[string]interface{})
		require.NotEmpty(t, fields["context"])

		hasFileColumn := false

		for _, view := range config.ClusterSources {
			if view.ID == "kubeconfig" {
				hasFileColumn = slices.Contains(view.SummaryFields, "file")
			}
		}

		require.Equal(t, !hide, hasFileColumn)

		if hide {
			require.Equal(t, map[string]interface{}{"kubeconfig": ""}, metadata["origin"])
			require.NotContains(t, fields, "file")
		} else {
			require.Equal(t, map[string]interface{}{"kubeconfig": path}, metadata["origin"])
			require.Equal(t, path, fields["file"])
		}
	}
}

func TestPublicContextErrorHidesKubeconfigPath(t *testing.T) {
	for _, path := range []string{"/etc/headlamp/kubeconfig", `C:\Users\headlamp\.kube\config`} {
		dirErr := &fs.PathError{Op: "lstat", Path: filepath.Dir(path), Err: fs.ErrPermission}
		loadErr := fmt.Errorf("could not resolve directory of kubeconfig %q: %w", path, dirErr).Error()
		context := &kubeconfig.Context{Name: "spoke", Source: kubeconfig.KubeConfig, KubeConfigPath: path, Error: loadErr}
		cfg := newCmdTestConfig(t)

		require.Equal(t, loadErr, cfg.publicContextError(context))

		cfg.HideKubeconfigPath = true
		require.NotContains(t, cfg.publicContextError(context), "headlamp")

		require.NoError(t, cfg.KubeConfigStore.AddContext(context))

		recorder := httptest.NewRecorder()
		cfg.getConfig(recorder, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/config", nil))
		require.NotContains(t, recorder.Body.String(), "headlamp", "/config must not carry the path")

		context.Source = kubeconfig.DynamicCluster
		require.Equal(t, loadErr, cfg.publicContextError(context))
	}
}

// TestHideKubeconfigPathKeepsOtherSources: the frontend reads the origin of
// other connections, e.g. to tell in-memory dynamic clusters apart.
func TestHideKubeconfigPathKeepsOtherSources(t *testing.T) {
	cfg := newCmdTestConfig(t)
	cfg.HideKubeconfigPath = true
	context := &kubeconfig.Context{
		Name:           "dynamic",
		Source:         kubeconfig.DynamicCluster,
		KubeConfigPath: "/home/headlamp/.config/Headlamp/kubeconfigs/config",
		KubeContext:    &api.Context{},
	}
	metadata := clusterMetadata(context, nil)

	cfg.hideKubeconfigPath(context, metadata)

	require.Equal(t, map[string]interface{}{"kubeconfig": context.KubeConfigPath}, metadata["origin"])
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

func TestContextCacheKeyChangesWithAPIProxy(t *testing.T) {
	direct := &kubeconfig.Context{
		Name: "management", Source: kubeconfig.KubeConfig,
		KubeContext: &api.Context{Cluster: "management"},
		Cluster:     &api.Cluster{Server: "https://hub.example.com"},
	}
	proxied := direct.Copy()
	proxied.OidcConf = &kubeconfig.OidcConfig{
		APIProxy: &kubeconfig.APIProxySettings{URL: "https://proxy.example.com"},
	}

	directKey, err := k8cache.ContextCacheKey("management", direct)
	require.NoError(t, err)

	proxiedKey, err := k8cache.ContextCacheKey("management", proxied)
	require.NoError(t, err)

	require.NotEqual(t, directKey, proxiedKey,
		"changing APIProxy must change the cache key so responses cannot cross proxy targets")

	invalidProxy := direct.Copy()
	invalidProxy.AuthInfo = &api.AuthInfo{
		AuthProvider: &api.AuthProviderConfig{
			Name:   "oidc",
			Config: map[string]string{"api-proxy": "://bad-url"},
		},
	}
	_, err = k8cache.ContextCacheKey("management", invalidProxy)
	require.Error(t, err)
	require.Empty(t, inClusterDiscoveryKey(invalidProxy))
}
