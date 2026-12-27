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

package plugins

import (
	"context"
	"fmt"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fsnotify/fsnotify"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestListPluginsAndDirEntries(t *testing.T) {
	t.Run("ListPlugins with empty and populated dirs", func(t *testing.T) {
		staticDir := t.TempDir()
		userDir := t.TempDir()
		devDir := t.TempDir()

		pDir := filepath.Join(userDir, "my-plugin")
		require.NoError(t, os.MkdirAll(pDir, 0o750))
		require.NoError(t, os.WriteFile(filepath.Join(pDir, "main.js"), []byte("console.log(1)"), 0o600))
		require.NoError(t, os.WriteFile(filepath.Join(pDir, "package.json"), []byte(`{"name":"my-plugin"}`), 0o600))

		// Also add a non-dir file to exercise non-folder skip branch.
		require.NoError(t, os.WriteFile(filepath.Join(devDir, "not-a-dir.txt"), []byte("x"), 0o600))

		require.NoError(t, ListPlugins(staticDir, userDir, devDir))
	})

	t.Run("pluginDirEntries handles non-directory file", func(t *testing.T) {
		filePath := filepath.Join(t.TempDir(), "regular-file")
		require.NoError(t, os.WriteFile(filePath, []byte("hi"), 0o600))

		_, err := pluginDirEntries(filePath)
		require.ErrorContains(t, err, "not a directory")
	})

	t.Run("ListPlugins errors when dir is a regular file", func(t *testing.T) {
		filePath := filepath.Join(t.TempDir(), "regular-file")
		require.NoError(t, os.WriteFile(filePath, []byte("hi"), 0o600))

		require.Error(t, ListPlugins(filePath, "", ""))
	})
}

func TestHandlePluginEventsAndReload(t *testing.T) {
	t.Run("HandlePluginEvents skips CHMOD and updates cache on write", func(t *testing.T) {
		c := cache.New[interface{}]()
		require.NoError(t, c.Set(context.Background(), PluginCanSendRefreshKey, true))

		userDir := t.TempDir()
		pDir := filepath.Join(userDir, "p1")
		require.NoError(t, os.MkdirAll(pDir, 0o750))
		require.NoError(t, os.WriteFile(filepath.Join(pDir, "main.js"), []byte("1"), 0o600))

		ch := make(chan string, 2)
		ch <- "p1:CHMOD"

		ch <- "p1:WRITE"

		close(ch)

		HandlePluginEvents("", userDir, "", ch, c)

		val, err := c.Get(context.Background(), PluginRefreshKey)
		require.NoError(t, err)
		assert.Equal(t, true, val)

		rec := httptest.NewRecorder()
		HandlePluginReload(c, rec)
		assert.Equal(t, "reload", rec.Header().Get("X-Reload"))
	})

	t.Run("PopulatePluginsCache sets refresh false and populates list", func(t *testing.T) {
		c := cache.New[interface{}]()
		PopulatePluginsCache("", t.TempDir(), "", c)

		val, err := c.Get(context.Background(), PluginRefreshKey)
		require.NoError(t, err)
		assert.Equal(t, false, val)
	})

	t.Run("Delete rejects traversal and missing plugin", func(t *testing.T) {
		userDir := t.TempDir()
		require.Error(t, Delete(userDir, "", "../escape", ""))
		require.Error(t, Delete(userDir, "", "nonexistent", ""))

		pDir := filepath.Join(userDir, "deletable")
		require.NoError(t, os.MkdirAll(pDir, 0o750))
		require.NoError(t, Delete(userDir, "", "deletable", PluginTypeUser))

		_, err := os.Stat(pDir)
		assert.True(t, os.IsNotExist(err))
	})
}

func TestPluginsWatchAndCatalogHelpers(t *testing.T) {
	t.Run("Watch exits on cancelled context", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()

		notify := make(chan string, 1)
		Watch(ctx, t.TempDir(), notify)
	})

	t.Run("generateSeparatePluginPaths errors on non-dir userPluginDir or pluginDir", func(t *testing.T) {
		f := filepath.Join(t.TempDir(), "not-a-dir")
		require.NoError(t, os.WriteFile(f, []byte("x"), 0o600))

		_, _, _, err := generateSeparatePluginPaths("", f, "")
		require.Error(t, err)

		_, _, _, err2 := generateSeparatePluginPaths("", "", f)
		require.Error(t, err2)
	})

	t.Run("isCatalogInstalledPlugin handles invalid JSON and missing file", func(t *testing.T) {
		parent := t.TempDir()
		require.NoError(t, os.MkdirAll(filepath.Join(parent, "p1"), 0o750))
		assert.False(t, isCatalogInstalledPlugin(parent, "p1"))

		require.NoError(t, os.WriteFile(filepath.Join(parent, "p1", "package.json"), []byte("{bad"), 0o600))
		assert.False(t, isCatalogInstalledPlugin(parent, "p1"))
	})

	t.Run("periodicallyWatchSubfolders walks subdirs and exits on cancel", func(t *testing.T) {
		rootDir := t.TempDir()
		subDir := filepath.Join(rootDir, "sub")
		require.NoError(t, os.MkdirAll(subDir, 0o750))
		require.NoError(t, os.WriteFile(filepath.Join(subDir, "main.js"), []byte("1"), 0o600))

		w, err := fsnotify.NewWatcher()
		require.NoError(t, err)

		defer func() { _ = w.Close() }()

		ctx, cancel := context.WithCancel(context.Background())
		notify := make(chan string, 10)
		ready := make(chan struct{}, 1)

		go func() {
			<-ready
			cancel()
		}()

		periodicallyWatchSubfolders(ctx, w, notify, rootDir, time.Hour, nil, ready)
		assert.NotEmpty(t, notify)
	})
}

// Only new folders need a scan. Scanning for every new file would keep the
// scans running back to back while a plugin's files are copied.
func TestIsNewFolder(t *testing.T) {
	folder := t.TempDir()
	file := filepath.Join(folder, "main.js")
	require.NoError(t, os.WriteFile(file, []byte("1"), 0o600))

	assert.True(t, isNewFolder(fsnotify.Event{Name: folder, Op: fsnotify.Create}))
	assert.False(t, isNewFolder(fsnotify.Event{Name: folder, Op: fsnotify.Chmod}))
	assert.False(t, isNewFolder(fsnotify.Event{Name: file, Op: fsnotify.Create}))
	assert.False(t, isNewFolder(fsnotify.Event{Name: filepath.Join(folder, "gone"), Op: fsnotify.Create}))
}

// pluginListSetCounter counts how often the plugin list is written to the cache.
type pluginListSetCounter struct {
	cache.Cache[interface{}]
	listSets atomic.Int32
}

func (c *pluginListSetCounter) Set(ctx context.Context, key string, value interface{}) error {
	if key == PluginListKey {
		c.listSets.Add(1)
	}

	return c.Cache.Set(ctx, key, value)
}

func TestHandlePluginEventsRescansOncePerBurst(t *testing.T) {
	c := &pluginListSetCounter{Cache: cache.New[interface{}]()}
	userDir := t.TempDir()
	notify := make(chan string)
	done := make(chan struct{})

	go func() {
		HandlePluginEvents("", userDir, "", notify, c)
		close(done)
	}()

	// The watcher reports every file of every plugin when it starts.
	for i := range 20 {
		notify <- fmt.Sprintf("plugin/file-%d:CREATE", i)
	}

	require.Eventually(t, func() bool { return c.listSets.Load() == 1 }, 2*time.Second, 10*time.Millisecond)
	time.Sleep(3 * pluginEventSettleDelay)
	assert.Equal(t, int32(1), c.listSets.Load(), "a burst of events should cost one rescan")

	// A later change still regenerates the list.
	notify <- "plugin/main.js:WRITE"

	require.Eventually(t, func() bool { return c.listSets.Load() == 2 }, 2*time.Second, 10*time.Millisecond)

	close(notify)
	<-done
}

// startPluginEventHandler runs HandlePluginEvents on userDir, with the cache
// populated as it is at startup. The returned function stops it.
func startPluginEventHandler(t *testing.T, userDir string) (*pluginListSetCounter, chan<- string, func()) {
	t.Helper()

	c := &pluginListSetCounter{Cache: cache.New[interface{}]()}
	PopulatePluginsCache("", userDir, "", c.Cache)

	notify := make(chan string)
	done := make(chan struct{})

	go func() {
		HandlePluginEvents("", userDir, "", notify, c)
		close(done)
	}()

	return c, notify, func() {
		close(notify)
		<-done
	}
}

// allowRefreshDuringBurst simulates the first plugin list request completing
// while the burst that event starts is settling.
func allowRefreshDuringBurst(t *testing.T, c *pluginListSetCounter, notify chan<- string, event string) {
	t.Helper()

	notify <- event
	// The handler checks whether it can refresh before it reads the next event,
	// so receiving this ignored event means that check is done.
	notify <- "plugin:CHMOD"

	require.NoError(t, c.Set(context.Background(), PluginCanSendRefreshKey, true))
}

func pluginRefreshKey(t *testing.T, c *pluginListSetCounter) interface{} {
	t.Helper()

	value, err := c.Get(context.Background(), PluginRefreshKey)
	require.NoError(t, err)

	return value
}

func TestHandlePluginEventsRefreshesOnlyForEventsAfterRefreshIsAllowed(t *testing.T) {
	c, notify, stop := startPluginEventHandler(t, t.TempDir())
	defer stop()

	// A startup event that does not change the plugin list.
	allowRefreshDuringBurst(t, c, notify, "plugin/main.js:CREATE")

	require.Eventually(t, func() bool { return c.listSets.Load() == 1 }, 2*time.Second, 10*time.Millisecond)
	assert.Equal(t, false, pluginRefreshKey(t, c), "an event from before the refresh was allowed should not refresh")

	// An event that arrives once the refresh is allowed does refresh.
	notify <- "plugin/main.js:WRITE"

	require.Eventually(t, func() bool { return c.listSets.Load() == 2 }, 2*time.Second, 10*time.Millisecond)
	assert.Equal(t, true, pluginRefreshKey(t, c))
}

func TestHandlePluginEventsRefreshesWhenThePluginListChangesDuringTheBurst(t *testing.T) {
	userDir := t.TempDir()

	c, notify, stop := startPluginEventHandler(t, userDir)
	defer stop()

	// A plugin is added, and the first plugin list request completes while the
	// burst is settling: the client gets the list without the new plugin.
	pDir := filepath.Join(userDir, "p1")
	require.NoError(t, os.MkdirAll(pDir, 0o750))
	require.NoError(t, os.WriteFile(filepath.Join(pDir, "main.js"), []byte("1"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(pDir, "package.json"), []byte(`{"name":"p1"}`), 0o600))

	allowRefreshDuringBurst(t, c, notify, "p1:CREATE")

	require.Eventually(t, func() bool { return c.listSets.Load() == 1 }, 2*time.Second, 10*time.Millisecond)
	assert.Equal(t, true, pluginRefreshKey(t, c), "a client holding the list from before the burst should refresh")
}
