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

package plugins_test

import (
	"context"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/plugins"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// reloadObservingCache records the plugin inventory at the moment the reload
// flag is published, and handles the reload notification right then, as a
// client request arriving in that interval would.
type reloadObservingCache struct {
	cache.Cache[interface{}]

	t *testing.T
	// observations holds one entry per publication of the reload flag.
	observations []reloadObservation
	handling     bool
}

type reloadObservation struct {
	refresh   interface{}
	inventory []string
	header    string
}

func (c *reloadObservingCache) Set(ctx context.Context, key string, value interface{}) error {
	if err := c.Cache.Set(ctx, key, value); err != nil {
		return err
	}

	if key != plugins.PluginRefreshKey || c.handling {
		return nil
	}

	observation := reloadObservation{refresh: value, inventory: c.inventory()}

	c.handling = true
	rec := httptest.NewRecorder()
	plugins.HandlePluginReload(c, rec)
	c.handling = false

	observation.header = rec.Header().Get("X-Reload")
	c.observations = append(c.observations, observation)

	return nil
}

func (c *reloadObservingCache) inventory() []string {
	value, err := c.Get(context.Background(), plugins.PluginListKey)
	if errors.Is(err, cache.ErrNotFound) {
		return nil
	}

	require.NoError(c.t, err)

	list, ok := value.([]plugins.PluginMetadata)
	require.True(c.t, ok)

	names := make([]string, 0, len(list))
	for _, plugin := range list {
		names = append(names, plugin.Name)
	}

	return names
}

func writeDummyPlugin(t *testing.T, dir, name string) {
	t.Helper()

	pluginPath := filepath.Join(dir, name)
	require.NoError(t, os.MkdirAll(pluginPath, 0o750))
	require.NoError(t, os.WriteFile(filepath.Join(pluginPath, "main.js"), []byte("console.log(1)"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(pluginPath, "package.json"), []byte(`{"name":"`+name+`"}`), 0o600))
}

func pluginDirs(t *testing.T) (staticDir, userDir, devDir string) {
	t.Helper()

	return t.TempDir(), t.TempDir(), t.TempDir()
}

// processPluginEvents runs HandlePluginEvents over the given events and waits
// for it to finish by closing the channel.
func processPluginEvents(staticDir, userDir, devDir string, c cache.Cache[interface{}], events ...string) {
	ch := make(chan string, len(events))
	for _, event := range events {
		ch <- event
	}

	close(ch)

	plugins.HandlePluginEvents(staticDir, userDir, devDir, ch, c)
}

func reloadHeader(c cache.Cache[interface{}]) string {
	rec := httptest.NewRecorder()
	plugins.HandlePluginReload(c, rec)

	return rec.Header().Get("X-Reload")
}

func TestHandlePluginEventsPublishesInventoryBeforeReload(t *testing.T) {
	for _, event := range []string{"example-plugin:CREATE", "example-plugin/main.js:WRITE", "example-plugin:REMOVE"} {
		t.Run(event, func(t *testing.T) {
			staticDir, userDir, devDir := pluginDirs(t)

			c := &reloadObservingCache{Cache: cache.New[interface{}](), t: t}
			plugins.PopulatePluginsCache(staticDir, userDir, devDir, c)
			require.NoError(t, c.Set(context.Background(), plugins.PluginCanSendRefreshKey, true))

			if event == "example-plugin:REMOVE" {
				writeDummyPlugin(t, devDir, "example-plugin")
				plugins.PopulatePluginsCache(staticDir, userDir, devDir, c)
				require.NoError(t, os.RemoveAll(filepath.Join(devDir, "example-plugin")))
			} else {
				writeDummyPlugin(t, devDir, "example-plugin")
			}

			c.observations = nil
			processPluginEvents(staticDir, userDir, devDir, c, event)

			require.Len(t, c.observations, 1)
			assert.Equal(t, true, c.observations[0].refresh)
			assert.Equal(t, "reload", c.observations[0].header)

			want := []string{"example-plugin"}
			if event == "example-plugin:REMOVE" {
				want = []string{}
			}

			assert.Equal(t, want, c.observations[0].inventory,
				"inventory seen when the reload notification became available")
			assert.Equal(t, want, c.inventory())
			assert.Empty(t, reloadHeader(c), "notification was consumed, no follow-up expected")
		})
	}
}

func TestHandlePluginEventsPublishesInventoryBeforeReloadForUserPlugins(t *testing.T) {
	staticDir, userDir, devDir := pluginDirs(t)

	c := &reloadObservingCache{Cache: cache.New[interface{}](), t: t}
	plugins.PopulatePluginsCache(staticDir, userDir, devDir, c)
	require.NoError(t, c.Set(context.Background(), plugins.PluginCanSendRefreshKey, true))

	writeDummyPlugin(t, userDir, "catalog-plugin")

	c.observations = nil

	processPluginEvents(staticDir, userDir, devDir, c, "catalog-plugin:CREATE")

	require.Len(t, c.observations, 1)
	assert.Equal(t, "reload", c.observations[0].header)
	assert.Equal(t, []string{"catalog-plugin"}, c.observations[0].inventory)
}

func TestHandlePluginEventsReloadDisabledStillUpdatesInventory(t *testing.T) {
	staticDir, userDir, devDir := pluginDirs(t)

	c := &reloadObservingCache{Cache: cache.New[interface{}](), t: t}
	plugins.PopulatePluginsCache(staticDir, userDir, devDir, c)

	writeDummyPlugin(t, devDir, "example-plugin")

	c.observations = nil

	processPluginEvents(staticDir, userDir, devDir, c, "example-plugin:CREATE")

	require.Len(t, c.observations, 1)
	assert.Equal(t, false, c.observations[0].refresh)
	assert.Empty(t, c.observations[0].header)
	assert.Equal(t, []string{"example-plugin"}, c.observations[0].inventory)
	assert.Equal(t, []string{"example-plugin"}, c.inventory())
}

func TestHandlePluginEventsChmodDoesNotPublishReload(t *testing.T) {
	staticDir, userDir, devDir := pluginDirs(t)

	c := &reloadObservingCache{Cache: cache.New[interface{}](), t: t}
	plugins.PopulatePluginsCache(staticDir, userDir, devDir, c)
	require.NoError(t, c.Set(context.Background(), plugins.PluginCanSendRefreshKey, true))

	writeDummyPlugin(t, devDir, "example-plugin")

	c.observations = nil

	processPluginEvents(staticDir, userDir, devDir, c, "example-plugin:CHMOD")

	assert.Empty(t, c.observations)
	assert.Empty(t, c.inventory())

	refresh, err := c.Get(context.Background(), plugins.PluginRefreshKey)
	require.NoError(t, err)
	assert.Equal(t, false, refresh)
}

func TestHandlePluginEventsBurstPublishesLatestInventory(t *testing.T) {
	staticDir, userDir, devDir := pluginDirs(t)

	c := &reloadObservingCache{Cache: cache.New[interface{}](), t: t}
	plugins.PopulatePluginsCache(staticDir, userDir, devDir, c)
	require.NoError(t, c.Set(context.Background(), plugins.PluginCanSendRefreshKey, true))

	writeDummyPlugin(t, devDir, "first-plugin")
	writeDummyPlugin(t, userDir, "second-plugin")

	c.observations = nil

	processPluginEvents(staticDir, userDir, devDir, c,
		"first-plugin:CREATE", "ignored:CHMOD", "second-plugin:CREATE")

	// Both plugins exist on disk before either event is handled, so every
	// rescan sees both of them.
	require.Len(t, c.observations, 2)

	for _, observation := range c.observations {
		assert.ElementsMatch(t, []string{"first-plugin", "second-plugin"}, observation.inventory)
	}

	for _, observation := range c.observations {
		assert.Equal(t, "reload", observation.header)
	}
}
