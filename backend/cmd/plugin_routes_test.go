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
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/require"
)

func TestPluginRouteCacheControl(t *testing.T) {
	pluginDir := t.TempDir()
	userPluginDir := t.TempDir()
	staticPluginDir := t.TempDir()

	for _, directory := range []string{pluginDir, userPluginDir, staticPluginDir} {
		require.NoError(t, os.WriteFile(filepath.Join(directory, "plugin.js"), []byte("plugin"), 0o600))
	}

	for _, test := range []struct {
		name          string
		path          string
		useInCluster  bool
		userPluginDir string
		staticDir     string
		status        int
		cacheControl  string
	}{
		{name: "local development plugin", path: "/plugins/plugin.js", status: http.StatusOK, cacheControl: "no-cache"},
		{name: "in-cluster development plugin", path: "/plugins/plugin.js", useInCluster: true, status: http.StatusOK},
		{
			name: "local user plugin", path: "/user-plugins/plugin.js", userPluginDir: userPluginDir,
			status: http.StatusOK, cacheControl: "no-cache",
		},
		{
			name: "in-cluster user plugin", path: "/user-plugins/plugin.js", useInCluster: true,
			userPluginDir: userPluginDir, status: http.StatusOK,
		},
		{name: "missing user plugin route", path: "/user-plugins/plugin.js", status: http.StatusNotFound},
		{
			name: "in-cluster static plugin", path: "/static-plugins/plugin.js", useInCluster: true,
			staticDir: staticPluginDir, status: http.StatusOK,
		},
		{name: "missing static plugin route", path: "/static-plugins/plugin.js", status: http.StatusNotFound},
	} {
		t.Run(test.name, func(t *testing.T) {
			config := &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						UseInCluster:    test.useInCluster,
						PluginDir:       pluginDir,
						UserPluginDir:   test.userPluginDir,
						StaticPluginDir: test.staticDir,
					},
				},
			}
			router := mux.NewRouter()
			addPluginRoutes(config, router)

			recorder := httptest.NewRecorder()
			router.ServeHTTP(
				recorder,
				httptest.NewRequestWithContext(t.Context(), http.MethodGet, test.path, nil),
			)

			require.Equal(t, test.status, recorder.Code)
			require.Equal(t, test.cacheControl, recorder.Header().Get("Cache-Control"))
		})
	}
}

func TestLocalStaticPluginCacheControl(t *testing.T) {
	staticPluginDir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(staticPluginDir, "plugin.js"), []byte("plugin"), 0o600))

	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				PluginDir:       t.TempDir(),
				StaticPluginDir: staticPluginDir,
			},
		},
	}
	router := mux.NewRouter()
	addPluginRoutes(config, router)

	recorder := httptest.NewRecorder()
	router.ServeHTTP(
		recorder,
		httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/static-plugins/plugin.js", nil),
	)

	require.Equal(t, http.StatusOK, recorder.Code)
	require.Equal(t, "no-cache", recorder.Header().Get("Cache-Control"))
}

// Outside in-cluster mode, -watch-plugins-changes=false must stop the
// backend from picking up plugin changes while it runs.
func TestWatchPluginsChangesSetting(t *testing.T) {
	for _, test := range []struct {
		name  string
		watch bool
	}{
		{name: "enabled", watch: true},
		{name: "disabled", watch: false},
	} {
		t.Run(test.name, func(t *testing.T) {
			pluginDir := t.TempDir()
			handler := createHeadlampHandler(newTestHandlerCtx(t), &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						PluginDir:           pluginDir,
						UserPluginDir:       t.TempDir(),
						KubeConfigDir:       t.TempDir(),
						KubeConfigStore:     kubeconfig.NewContextStore(),
						WatchPluginsChanges: test.watch,
					},
					Cache:           cache.New[interface{}](),
					TelemetryConfig: GetDefaultTestTelemetryConfig(),
				},
			})

			pluginListed := func() bool {
				recorder := httptest.NewRecorder()
				handler.ServeHTTP(recorder, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/plugins", nil))
				require.Equal(t, http.StatusOK, recorder.Code)

				return strings.Contains(recorder.Body.String(), "added-plugin")
			}

			require.False(t, pluginListed(), "plugin must not be listed before it is added")

			added := filepath.Join(pluginDir, "added-plugin")
			require.NoError(t, os.Mkdir(added, 0o750))
			require.NoError(t, os.WriteFile(filepath.Join(added, "main.js"), []byte("plugin"), 0o600))
			require.NoError(t, os.WriteFile(filepath.Join(added, "package.json"), []byte(`{"name":"added-plugin"}`), 0o600))

			// Keep touching the plugin folder, in case the watcher was not
			// ready yet when the plugin was added.
			listed := false

			for i := 0; i < 40 && !listed; i++ {
				touch := filepath.Join(pluginDir, "touch-"+strconv.Itoa(i))
				require.NoError(t, os.WriteFile(touch, nil, 0o600))
				time.Sleep(50 * time.Millisecond)

				listed = pluginListed()
			}

			require.Equal(t, test.watch, listed)
		})
	}
}
