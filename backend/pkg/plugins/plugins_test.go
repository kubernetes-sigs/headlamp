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

package plugins_test

import (
	"context"
	"net/http/httptest"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/plugins"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func requireEvent(t *testing.T, events <-chan string, expected string) {
	t.Helper()

	timeout := time.After(10 * time.Second)

	for {
		select {
		case event, ok := <-events:
			if !ok {
				t.Fatalf("Events channel closed while waiting for event %s", expected)
				return
			}

			if event == expected {
				return
			}

			t.Logf("Got event %s, but expected %s", event, expected)
		case <-timeout:
			t.Fatalf("Timed out waiting for event %s", expected)
			return
		}
	}
}

func TestWatch(t *testing.T) {
	t.Parallel()

	tempDir := t.TempDir()

	// create a new directory in tempDir
	dirName := filepath.Join(tempDir, uuid.NewString())
	err := os.Mkdir(dirName, 0o750)
	require.NoError(t, err)

	// create channel to receive events (buffered to avoid blocking the watcher)
	events := make(chan string, 100)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel() // Ensure the watcher goroutine is stopped when the test ends

	// create a sentinel file before starting the watcher
	// so we can wait for its creation event to ensure the watcher is setup
	sentinelFile := filepath.Join(dirName, "sentinel-"+uuid.NewString())
	sf, err := os.Create(sentinelFile) //nolint:gosec // Test helper creating mock sentinel file for directory watcher.
	require.NoError(t, err)

	require.NoError(t, sf.Close())

	// start watching the directory
	go plugins.Watch(ctx, dirName, events)

	// wait for the watcher to be setup and read existing files
	requireEvent(t, events, sentinelFile+":CREATE")
	t.Log("watcher setup complete, starting tests")

	// create a new file in the new directory
	fileName := filepath.Join(dirName, uuid.NewString())
	f, err := os.Create(fileName) //nolint:gosec // Test helper creating mock file for watcher event testing.
	require.NoError(t, err)

	require.NoError(t, f.Close())

	// wait for the watcher to pick up the new directory
	requireEvent(t, events, fileName+":CREATE")
	t.Log("Got create file event in the new directory")

	// create a new file in a subdirectory
	subDirName := filepath.Join(dirName, uuid.NewString())
	err = os.Mkdir(subDirName, 0o750)
	require.NoError(t, err)

	// wait for the watcher to pick up the new file
	requireEvent(t, events, subDirName+":CREATE")
	t.Log("Got create folder event in the directory")

	subFileName := filepath.Join(subDirName, uuid.NewString())
	subf, err := os.Create(subFileName) //nolint:gosec // Test helper creating mock subdirectory file.
	require.NoError(t, err)

	require.NoError(t, subf.Close())

	// wait for the watcher to pick up the new file
	requireEvent(t, events, subFileName+":CREATE")
	t.Log("Got create file event in the sub directory")

	// delete the file
	err = os.Remove(subFileName)
	require.NoError(t, err)

	// wait for the watcher to pick up the delete event
	requireEvent(t, events, subFileName+":REMOVE")
	t.Log("Got delete file event in the sub directory")

	// clean up
	cancel()                             // Release file handles on Windows
	<-time.After(500 * time.Millisecond) // Give it a moment to close

	err = os.RemoveAll(dirName)
	require.NoError(t, err)
}

// A plugin's main.js often arrives just after its folder is created. It must be
// noticed right away, not at the next periodic scan (every 5 seconds).
func TestWatchNoticesFilesInNewFolderBeforeNextScan(t *testing.T) {
	t.Parallel()

	pluginsDir := t.TempDir()
	events := make(chan string, 100)
	ready := make(chan struct{}, 1)

	done := make(chan struct{})

	ctx, cancel := context.WithCancel(context.Background())

	// Wait for Watch to exit before the temp dir is removed, as Windows can't
	// delete folders that are still being watched.
	defer func() {
		cancel()
		<-done
	}()

	go func() {
		defer close(done)

		plugins.Watch(ctx, pluginsDir, events, ready)
	}()

	select {
	case <-ready:
	case <-time.After(2 * time.Second):
		t.Fatal("Watch did not signal readiness")
	}

	pluginDir := filepath.Join(pluginsDir, "my-plugin")
	require.NoError(t, os.Mkdir(pluginDir, 0o750))
	requireEvent(t, events, pluginDir+":CREATE")

	mainJS := filepath.Join(pluginDir, "main.js")
	require.NoError(t, os.WriteFile(mainJS, []byte("1"), 0o600))

	timeout := time.After(2 * time.Second)

	for {
		select {
		case event := <-events:
			if event == mainJS+":CREATE" {
				return
			}
		case <-timeout:
			t.Fatal("main.js was not noticed within 2 seconds of being created")
		}
	}
}

//nolint:funlen // Subtest scenarios verify plugin catalog directory operations.
func TestGeneratePluginPaths(t *testing.T) {
	tempDir := t.TempDir()

	// create a new directory in tempDir
	testDirName := filepath.Join(tempDir, uuid.NewString())
	err := os.Mkdir(testDirName, 0o750)
	require.NoError(t, err)

	t.Run("PluginPaths", func(t *testing.T) {
		// create a new directory in dirName
		subDirName := uuid.NewString()
		subDir := filepath.Join(testDirName, subDirName)
		err = os.Mkdir(subDir, 0o750)
		require.NoError(t, err)

		// create main.js and package.json in the sub directory
		pluginPath := filepath.Join(subDir, "main.js")
		pf, err := os.Create(pluginPath) //nolint:gosec // Test helper creating mock plugin main.js file.
		require.NoError(t, err)

		require.NoError(t, pf.Close())

		packageJSONPath := filepath.Join(subDir, "package.json")
		ppf, err := os.Create(packageJSONPath) //nolint:gosec // Test helper creating mock package.json file.
		require.NoError(t, err)

		require.NoError(t, ppf.Close())

		pathList, err := plugins.GeneratePluginPaths("", "", testDirName)
		require.NoError(t, err)
		require.Len(t, pathList, 1)
		require.Equal(t, "plugins/"+subDirName, pathList[0].Path)
		require.Equal(t, "development", pathList[0].Type)

		// delete the sub directory
		err = os.RemoveAll(subDir)
		require.NoError(t, err)

		// test without any valid plugin
		pathList, err = plugins.GeneratePluginPaths("", "", testDirName)
		require.NoError(t, err)
		require.Empty(t, pathList)
	})

	t.Run("StaticPluginPaths", func(t *testing.T) {
		// create a new directory in dirName
		subDirName := uuid.NewString()
		subDir := filepath.Join(testDirName, subDirName)
		err = os.Mkdir(subDir, 0o750)
		require.NoError(t, err)

		// create main.js and package.json in the sub directory
		pluginPath := filepath.Join(subDir, "main.js")
		spf, err := os.Create(pluginPath) //nolint:gosec // Test helper creating mock static plugin file.
		require.NoError(t, err)

		require.NoError(t, spf.Close())

		packageJSONPath := filepath.Join(subDir, "package.json")
		sppf, err := os.Create(packageJSONPath) //nolint:gosec // Test helper creating mock static plugin package.json.
		require.NoError(t, err)

		require.NoError(t, sppf.Close())

		pathList, err := plugins.GeneratePluginPaths(testDirName, "", "")
		require.NoError(t, err)
		require.Len(t, pathList, 1)
		require.Equal(t, "static-plugins/"+subDirName, pathList[0].Path)
		require.Equal(t, "shipped", pathList[0].Type)

		// delete the sub directory
		err = os.RemoveAll(subDir)
		require.NoError(t, err)

		// test without any valid plugin
		pathList, err = plugins.GeneratePluginPaths(testDirName, "", "")
		require.NoError(t, err)
		require.Empty(t, pathList)
	})

	t.Run("InvalidPluginPaths", func(t *testing.T) {
		// create a new directory in test dir
		subDirName := uuid.NewString()
		subDir := filepath.Join(testDirName, subDirName)
		err = os.Mkdir(subDir, 0o750)
		require.NoError(t, err)

		// create random file in the sub directory
		fileName := filepath.Join(subDir, uuid.NewString())
		rf, err := os.Create(fileName) //nolint:gosec // Test helper creating mock file for invalid path test.
		require.NoError(t, err)

		require.NoError(t, rf.Close())

		// test with file as plugin Dir
		pathList, err := plugins.GeneratePluginPaths(fileName, "", "")
		require.Error(t, err)
		require.Nil(t, pathList)
	})

	// clean up
	err = os.RemoveAll(testDirName)
	require.NoError(t, err)
}

// createPlugin creates a plugin directory with main.js and package.json.
func createPlugin(t *testing.T, baseDir string, pluginName string) string {
	t.Helper()

	pluginDir := filepath.Join(baseDir, pluginName)
	err := os.Mkdir(pluginDir, 0o750)
	require.NoError(t, err)

	// create main.js
	mainJsPath := filepath.Join(pluginDir, "main.js")
	mjf, err := os.Create(mainJsPath) //nolint:gosec // Test helper initializing mock plugin main.js.
	require.NoError(t, err)

	require.NoError(t, mjf.Close())

	// create package.json
	packageJSONPath := filepath.Join(pluginDir, "package.json")
	pjf, err := os.Create(packageJSONPath) //nolint:gosec // Test helper initializing mock plugin package.json.
	require.NoError(t, err)

	require.NoError(t, pjf.Close())

	return pluginDir
}

// logEntry captures a structured log event for test assertions.
type logEntry struct {
	level  uint
	msg    string
	fields map[string]string
}

const (
	msgFoundPlugin    = "Found plugin"
	testDevPluginName = "dev-plugin-1"
)

func TestGeneratePluginPathsLogsDiscoveryAtDebugLevel(t *testing.T) {
	var logEntries []logEntry

	originalLogFunc := logger.SetLogFunc(
		func(level uint, fields map[string]string, _ interface{}, msg string) {
			logEntries = append(logEntries, logEntry{level: level, msg: msg, fields: fields})
		},
	)
	defer logger.SetLogFunc(originalLogFunc)

	pluginDir := t.TempDir()
	pluginPath := createPlugin(t, pluginDir, "catalog-plugin-1")
	require.NoError(t, os.WriteFile(
		filepath.Join(pluginPath, "package.json"),
		[]byte(`{"name":"catalog-plugin-1","isManagedByHeadlampPlugin":true}`),
		0o600,
	))
	require.NoError(t, os.WriteFile(filepath.Join(pluginDir, "README.md"), []byte("not a plugin"), 0o600))

	pluginList, err := plugins.GeneratePluginPaths("", "", pluginDir)
	require.NoError(t, err)
	require.Len(t, pluginList, 1)

	expected := map[string]bool{
		"Treating catalog-installed plugin in development directory as user plugin": false,
		"Not including plugin path, it is not a folder":                             false,
	}
	for _, entry := range logEntries {
		if _, ok := expected[entry.msg]; !ok {
			continue
		}

		assert.Equal(t, uint(logger.LevelDebug), entry.level, entry.msg)
		expected[entry.msg] = true
	}

	for msg, seen := range expected {
		assert.True(t, seen, "expected log message %q", msg)
	}
}

func TestGeneratePluginPathsKeepsUnexpectedAccessErrorsAtInfo(t *testing.T) {
	var logEntries []logEntry

	originalLogFunc := logger.SetLogFunc(
		func(level uint, fields map[string]string, _ interface{}, msg string) {
			logEntries = append(logEntries, logEntry{level: level, msg: msg, fields: fields})
		},
	)
	defer logger.SetLogFunc(originalLogFunc)

	pluginDir := t.TempDir()
	mainLoop := createPlugin(t, pluginDir, "main-loop")
	require.NoError(t, os.Remove(filepath.Join(mainLoop, "main.js")))
	require.NoError(t, os.Symlink("main.js", filepath.Join(mainLoop, "main.js")))

	manifestLoop := createPlugin(t, pluginDir, "manifest-loop")
	require.NoError(t, os.Remove(filepath.Join(manifestLoop, "package.json")))
	require.NoError(t, os.Symlink("package.json", filepath.Join(manifestLoop, "package.json")))

	_, err := plugins.GeneratePluginPaths("", "", pluginDir)
	require.NoError(t, err)

	var sawMainError, sawManifestError bool

	for _, entry := range logEntries {
		switch {
		case entry.msg == "Not including plugin path, error checking main.js":
			sawMainError = true

			assert.Equal(t, uint(logger.LevelInfo), entry.level, entry.msg)
		case entry.fields["packageJSONPath"] != "":
			sawManifestError = true

			assert.Contains(t, entry.msg, "Not including plugin path, package.json not found.")
			assert.Equal(t, uint(logger.LevelInfo), entry.level, entry.msg)
		}
	}

	assert.True(t, sawMainError, "expected main.js access error to be logged")
	assert.True(t, sawManifestError, "expected package.json access error to be logged")
}

func TestListPlugins(t *testing.T) { //nolint:funlen // Long test function checking plugin discovery logs and manifests.
	// Capture log output via logger.SetLogFunc.
	var logEntries []logEntry

	originalLogFunc := logger.SetLogFunc(
		func(level uint, fields map[string]string, _ interface{}, msg string) {
			logEntries = append(logEntries, logEntry{level: level, msg: msg, fields: fields})
		},
	)
	defer logger.SetLogFunc(originalLogFunc)

	// Use t.TempDir() for automatic cleanup.
	staticPluginDir := t.TempDir()
	pluginDir := t.TempDir()
	userPluginDir := t.TempDir()

	createPlugin(t, staticPluginDir, "static-plugin-1")
	createPlugin(t, userPluginDir, "user-plugin-1")
	plugin1Dir := createPlugin(t, pluginDir, testDevPluginName)

	// ListPlugins should succeed and emit log messages.
	err := plugins.ListPlugins(staticPluginDir, userPluginDir, pluginDir)
	require.NoError(t, err)

	// Collect all messages for Contains checks.
	messages := make([]string, 0, len(logEntries))
	for _, e := range logEntries {
		messages = append(messages, e.msg)
	}

	assert.Contains(t, messages, "Listing shipped plugins")
	assert.Contains(t, messages, "Listing user-installed plugins")
	assert.Contains(t, messages, "Listing development plugins")
	assert.Contains(t, messages, msgFoundPlugin)

	// Verify structured fields and info level on "Found plugin" entries.
	for _, e := range logEntries {
		if e.msg == msgFoundPlugin {
			assert.Equal(t, uint(logger.LevelInfo), e.level)
			assert.NotEmpty(t, e.fields["plugin"], "plugin field should be set")
			assert.NotEmpty(t, e.fields["type"], "type field should be set")
		}
	}

	// Reset captured logs.
	logEntries = nil

	// test missing package.json — should still succeed (falls back to folder name).
	_ = os.Remove(filepath.Join(plugin1Dir, "package.json"))

	err = plugins.ListPlugins(staticPluginDir, userPluginDir, pluginDir)
	require.NoError(t, err)

	// Verify fallback: plugin name should be the folder name when package.json is missing.
	foundFallback := false

	for _, e := range logEntries {
		if e.msg == msgFoundPlugin && e.fields["plugin"] == testDevPluginName {
			foundFallback = true

			break
		}
	}

	assert.True(t, foundFallback, "should fall back to folder name when package.json is missing")

	// Reset captured logs.
	logEntries = nil

	// test invalid package.json — should still succeed (falls back to folder name).
	err = os.WriteFile(filepath.Join(plugin1Dir, "package.json"), []byte("invalid json"), 0o600)
	require.NoError(t, err)

	err = plugins.ListPlugins(staticPluginDir, userPluginDir, pluginDir)
	require.NoError(t, err)

	// Verify fallback: plugin name should be the folder name when package.json is invalid.
	foundFallback = false

	for _, e := range logEntries {
		if e.msg == msgFoundPlugin && e.fields["plugin"] == testDevPluginName {
			foundFallback = true

			break
		}
	}

	assert.True(t, foundFallback, "should fall back to folder name when package.json is invalid")
}

//nolint:funlen // Long test function verifying filesystem watcher events for plugins.
func TestHandlePluginEvents(t *testing.T) {
	tempDir := t.TempDir()

	// create a new directory in tempDir
	testDirName := uuid.NewString()
	testDirPath := filepath.Join(tempDir, testDirName)
	err := os.Mkdir(testDirPath, 0o750)
	require.NoError(t, err)

	// create a new directory for plugin
	pluginDirName := uuid.NewString()
	pluginDirPath := filepath.Join(testDirPath, pluginDirName)
	err = os.Mkdir(pluginDirPath, 0o750)
	require.NoError(t, err)

	// create main.js and package.json in the sub directory
	pluginPath := filepath.Join(pluginDirPath, "main.js")
	pf, err := os.Create(pluginPath) //nolint:gosec // Test helper creating mock main.js for event testing.
	require.NoError(t, err)

	require.NoError(t, pf.Close())

	packageJSONPath := filepath.Join(pluginDirPath, "package.json")
	ppf, err := os.Create(packageJSONPath) //nolint:gosec // Test helper creating mock package.json for event testing.
	require.NoError(t, err)

	require.NoError(t, ppf.Close())

	// create channel to receive events
	events := make(chan string)

	// create cache
	ch := cache.New[interface{}]()

	go plugins.HandlePluginEvents("", "", testDirPath, events, ch)

	// plugin list key should be empty
	pluginList, err := ch.Get(context.Background(), plugins.PluginListKey)
	require.EqualError(t, err, cache.ErrNotFound.Error())
	require.Nil(t, pluginList)

	// plugin refresh key should be empty
	pluginRefresh, err := ch.Get(context.Background(), plugins.PluginRefreshKey)
	require.EqualError(t, err, cache.ErrNotFound.Error())
	require.Nil(t, pluginRefresh)

	// send event
	events <- "test"

	// wait for the plugin list and refresh keys to be set
	for {
		_, err = ch.Get(context.Background(), plugins.PluginListKey)
		if err == nil {
			break
		}
	}

	// check if the plugin refresh key is set
	pluginRefresh, err = ch.Get(context.Background(), plugins.PluginRefreshKey)
	require.NoError(t, err)
	require.NotNil(t, pluginRefresh)

	// Refresh should be set to false as we cannot send the refresh request
	pluginRefreshBool, ok := pluginRefresh.(bool)
	require.True(t, ok)
	require.False(t, pluginRefreshBool)

	// Allow the plugins module to send the refresh request
	err = ch.Set(context.Background(), plugins.PluginCanSendRefreshKey, true)
	require.NoError(t, err)

	// Reset the plugin list again to test the plugin handling
	err = ch.Delete(context.Background(), plugins.PluginListKey)
	require.NoError(t, err)

	go plugins.HandlePluginEvents("", "", testDirPath, events, ch)

	// send event
	events <- "test"

	// wait for the plugin list and refresh keys to be set
	for {
		_, err = ch.Get(context.Background(), plugins.PluginListKey)
		if err == nil {
			break
		}
	}

	pluginRefresh, err = ch.Get(context.Background(), plugins.PluginRefreshKey)
	require.NoError(t, err)

	// Refresh should be set to true now that we can send the refresh request
	pluginRefreshBool, ok = pluginRefresh.(bool)
	require.True(t, ok)
	require.True(t, pluginRefreshBool)

	// check if the plugin list key is set
	pluginList, err = ch.Get(context.Background(), plugins.PluginListKey)
	require.NoError(t, err)
	require.NotNil(t, pluginList)

	pluginListArr, ok := pluginList.([]plugins.PluginMetadata)
	require.True(t, ok)
	require.Len(t, pluginListArr, 1)
	require.Equal(t, path.Join("plugins", pluginDirName), pluginListArr[0].Path)
	require.Equal(t, "development", pluginListArr[0].Type)

	// clean up
	err = os.RemoveAll(testDirPath)
	require.NoError(t, err)
}

func TestGeneratePluginPathsPreservesInventorySource(t *testing.T) {
	rootDir := t.TempDir()
	userPluginDir := filepath.Join(rootDir, "user-plugins")
	developmentPluginDir := filepath.Join(rootDir, "plugins")

	for _, pluginDir := range []string{userPluginDir, developmentPluginDir} {
		pluginPath := filepath.Join(pluginDir, "shared-plugin")
		require.NoError(t, os.MkdirAll(pluginPath, 0o750))
		require.NoError(t, os.WriteFile(filepath.Join(pluginPath, "main.js"), nil, 0o600))
	}

	require.NoError(t, os.WriteFile(
		filepath.Join(userPluginDir, "shared-plugin", "package.json"),
		[]byte(`{"name":"shared-plugin"}`),
		0o600,
	))
	require.NoError(t, os.WriteFile(
		filepath.Join(developmentPluginDir, "shared-plugin", "package.json"),
		[]byte(`{"name":"shared-plugin","isManagedByHeadlampPlugin":true}`),
		0o600,
	))

	pluginList, err := plugins.GeneratePluginPaths("", userPluginDir, developmentPluginDir)
	require.NoError(t, err)
	require.Len(t, pluginList, 2)
	require.Equal(t, plugins.PluginTypeUser, pluginList[0].Type)
	require.Equal(t, plugins.PluginTypeUser, pluginList[0].Source)
	require.Equal(t, plugins.PluginTypeUser, pluginList[1].Type)
	require.Equal(t, plugins.PluginTypeDevelopment, pluginList[1].Source)
}

func TestHandlePluginReload(t *testing.T) {
	// create cache
	ch := cache.New[interface{}]()
	w := httptest.NewRecorder()

	// set plugin refresh key to true
	err := ch.Set(context.Background(), plugins.PluginRefreshKey, true)
	require.NoError(t, err)

	// call HandlePluginReload
	plugins.HandlePluginReload(ch, w)

	// verify that we cannot send the refresh request yet as the
	// canSendRefresh key is not set.
	assert.Equal(t, "", w.Header().Get("X-RELOAD"))

	err = ch.Set(context.Background(), plugins.PluginCanSendRefreshKey, false)
	require.NoError(t, err)

	// verify that we cannot send the refresh request yet as the
	// canSendRefresh key is false.
	plugins.HandlePluginReload(ch, w)
	assert.Equal(t, "", w.Header().Get("X-RELOAD"))

	err = ch.Set(context.Background(), plugins.PluginCanSendRefreshKey, true)
	require.NoError(t, err)

	// Reload responses must preserve the headers already exposed by CORS middleware.
	w.Header().Set("Access-Control-Expose-Headers", "X-Headlamp-Proxy-Error")
	plugins.HandlePluginReload(ch, w)
	assert.Equal(t, "reload", w.Header().Get("X-RELOAD"))
	assert.Equal(t, []string{"X-Headlamp-Proxy-Error", "X-Reload"}, w.Header().Values("Access-Control-Expose-Headers"))

	// create new recorder
	w = httptest.NewRecorder()

	// call HandlePluginReload again
	plugins.HandlePluginReload(ch, w)

	// X-RELOAD header should not be set
	assert.Empty(t, w.Header().Get("X-RELOAD"))
}

func TestPopulatePluginsCache(t *testing.T) {
	// create cache
	ch := cache.New[interface{}]()

	// call PopulatePluginsCache
	plugins.PopulatePluginsCache("", "", "", ch)

	// check if the plugin refresh key is set to false
	pluginRefresh, err := ch.Get(context.Background(), plugins.PluginRefreshKey)
	require.NoError(t, err)

	pluginRefreshBool, ok := pluginRefresh.(bool)
	require.True(t, ok)
	require.False(t, pluginRefreshBool)

	// check if the plugin list key is set
	pluginList, err := ch.Get(context.Background(), plugins.PluginListKey)
	require.NoError(t, err)

	pluginListArr, ok := pluginList.([]plugins.PluginMetadata)
	require.True(t, ok)
	require.Empty(t, pluginListArr)
}

// TestDelete checks the Delete function.
//
//nolint:funlen // Long test function verifying plugin deletion across multiple directories.
func TestDelete(t *testing.T) {
	tempDir, err := os.MkdirTemp("", "testdelete")
	require.NoError(t, err)

	defer func() { _ = os.RemoveAll(tempDir) }() // clean up

	// Create user-plugins directory
	userPluginDir := filepath.Join(tempDir, "user-plugins")
	err = os.Mkdir(userPluginDir, 0o750)
	require.NoError(t, err)

	// Create development plugins directory
	devPluginDir := filepath.Join(tempDir, "plugins")
	err = os.Mkdir(devPluginDir, 0o750)
	require.NoError(t, err)

	// Create a user plugin
	userPluginPath := filepath.Join(userPluginDir, "user-plugin-1")
	err = os.Mkdir(userPluginPath, 0o750)
	require.NoError(t, err)

	// Create a dev plugin
	devPluginPath := filepath.Join(devPluginDir, "dev-plugin-1")
	err = os.Mkdir(devPluginPath, 0o750)
	require.NoError(t, err)

	// Create a plugin with the same name in both directories for type-specific deletion tests
	sharedPluginUser := filepath.Join(userPluginDir, "shared-plugin")
	err = os.Mkdir(sharedPluginUser, 0o750)
	require.NoError(t, err)

	sharedPluginDev := filepath.Join(devPluginDir, "shared-plugin")
	err = os.Mkdir(sharedPluginDev, 0o750)
	require.NoError(t, err)

	// Catalog-installed plugin that still lives only under development
	// plugins/ (GeneratePluginPaths reports these as type=user).
	migratedCatalogPlugin := filepath.Join(devPluginDir, "headlamp_kubescape")
	err = os.Mkdir(migratedCatalogPlugin, 0o750)
	require.NoError(t, err)

	packageJSON := []byte(`{"name":"kubescape","isManagedByHeadlampPlugin":true}`)
	err = os.WriteFile(filepath.Join(migratedCatalogPlugin, "package.json"), packageJSON, 0o600)
	require.NoError(t, err)

	// Non-catalog development plugin: type=user must not delete this.
	plainDevPlugin := filepath.Join(devPluginDir, "plain-dev-plugin")
	err = os.Mkdir(plainDevPlugin, 0o750)
	require.NoError(t, err)

	// Catalog plugin sitting outside the development directory: the type=user
	// fallback must not follow a traversal path to it.
	outsidePlugin := filepath.Join(tempDir, "outside-plugin")
	err = os.Mkdir(outsidePlugin, 0o750)
	require.NoError(t, err)

	err = os.WriteFile(filepath.Join(outsidePlugin, "package.json"), packageJSON, 0o600)
	require.NoError(t, err)

	// Test cases
	tests := []struct {
		name          string
		userPluginDir string
		devPluginDir  string
		pluginName    string
		pluginType    string
		expectErr     bool
		errContains   string
		// errIs is a sentinel error the returned error must wrap.
		errIs error
		// deletedFrom is "user" or "development" when expectErr is false.
		deletedFrom string
		// mustExist is a path that has to survive a failed delete.
		mustExist string
	}{
		{
			name:          "Delete user plugin (no type specified)",
			userPluginDir: userPluginDir,
			devPluginDir:  devPluginDir,
			pluginName:    "user-plugin-1",
			pluginType:    "",
			expectErr:     false,
			deletedFrom:   "user",
		},
		{
			name:          "Delete dev plugin (no type specified)",
			userPluginDir: userPluginDir,
			devPluginDir:  devPluginDir,
			pluginName:    "dev-plugin-1",
			pluginType:    "",
			expectErr:     false,
			deletedFrom:   "development",
		},
		{
			name:          "Delete user plugin with type=user",
			userPluginDir: userPluginDir,
			devPluginDir:  devPluginDir,
			pluginName:    "shared-plugin",
			pluginType:    "user",
			expectErr:     false,
			deletedFrom:   "user",
		},
		{
			name:          "Delete dev plugin with type=development",
			userPluginDir: userPluginDir,
			devPluginDir:  devPluginDir,
			pluginName:    "shared-plugin",
			pluginType:    "development",
			expectErr:     false,
			deletedFrom:   "development",
		},
		{
			// Catalog plugins may still live under plugins/ while listed as
			// type=user (pre-user-plugins migration). Delete must find them.
			name:          "Delete migrated catalog plugin with type=user",
			userPluginDir: userPluginDir,
			devPluginDir:  devPluginDir,
			pluginName:    "headlamp_kubescape",
			pluginType:    "user",
			expectErr:     false,
			deletedFrom:   "development",
		},
		{
			name:          "Do not delete plain development plugin with type=user",
			userPluginDir: userPluginDir,
			devPluginDir:  devPluginDir,
			pluginName:    "plain-dev-plugin",
			pluginType:    "user",
			expectErr:     true,
			errContains:   "not found in user-plugins or development directory",
			errIs:         plugins.ErrPluginNotFound,
			mustExist:     plainDevPlugin,
		},
		{
			// The catalog check must reject names escaping plugins/ instead of
			// reading a package.json outside it.
			name:          "Do not follow traversal path in catalog check",
			userPluginDir: "",
			devPluginDir:  devPluginDir,
			pluginName:    "../outside-plugin",
			pluginType:    "user",
			expectErr:     true,
			errContains:   "not found in user-plugins or development directory",
			errIs:         plugins.ErrPluginNotFound,
			mustExist:     outsidePlugin,
		},
		{
			name:          "Invalid plugin type",
			userPluginDir: userPluginDir,
			devPluginDir:  devPluginDir,
			pluginName:    "shared-plugin",
			pluginType:    "invalid",
			expectErr:     true,
			errContains:   "invalid plugin type",
			errIs:         plugins.ErrInvalidPluginType,
		},
		{
			name:          "Non-existent plugin with type=user",
			userPluginDir: userPluginDir,
			devPluginDir:  devPluginDir,
			pluginName:    "non-existent",
			pluginType:    "user",
			expectErr:     true,
			errContains:   "not found in user-plugins or development directory",
			errIs:         plugins.ErrPluginNotFound,
		},
		{
			name:          "Non-existent plugin with type=development",
			userPluginDir: userPluginDir,
			devPluginDir:  devPluginDir,
			pluginName:    "non-existent",
			pluginType:    "development",
			expectErr:     true,
			errContains:   "not found in development directory",
			errIs:         plugins.ErrPluginNotFound,
		},
		{
			name:          "Non-existent plugin (no type specified)",
			userPluginDir: userPluginDir,
			devPluginDir:  devPluginDir,
			pluginName:    "non-existent",
			pluginType:    "",
			expectErr:     true,
			errContains:   "not found or cannot be deleted",
			errIs:         plugins.ErrPluginNotFound,
		},
		{
			name:          "Directory traversal attempt",
			userPluginDir: userPluginDir,
			devPluginDir:  devPluginDir,
			pluginName:    "../",
			pluginType:    "",
			expectErr:     true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := plugins.Delete(tt.userPluginDir, tt.devPluginDir, tt.pluginName, tt.pluginType)
			if tt.expectErr {
				assert.Error(t, err, "Delete should return an error")

				if tt.errContains != "" {
					assert.Contains(t, err.Error(), tt.errContains)
				}

				if tt.errIs != nil {
					assert.ErrorIs(t, err, tt.errIs)
				}

				if tt.mustExist != "" {
					_, statErr := os.Stat(tt.mustExist)
					assert.NoError(t, statErr, "%s should not be deleted", tt.mustExist)
				}

				return
			}

			assert.NoError(t, err, "Delete should not return an error")

			switch tt.deletedFrom {
			case "user":
				userPath := filepath.Join(tt.userPluginDir, tt.pluginName)
				_, userErr := os.Stat(userPath)
				assert.True(t, os.IsNotExist(userErr), "User plugin should be deleted")
			case "development":
				devPath := filepath.Join(tt.devPluginDir, tt.pluginName)
				_, devErr := os.Stat(devPath)
				assert.True(t, os.IsNotExist(devErr), "Plugin should be deleted from development dir")
			default:
				t.Fatalf("deletedFrom must be set for success cases, got %q", tt.deletedFrom)
			}
		})
	}
}

// TestDeleteErrorKinds checks that Delete reports bad input and unexpected failures
// with errors that callers can tell apart, and that the messages for client errors
// do not contain server filesystem paths.
func TestDeleteErrorKinds(t *testing.T) {
	root := t.TempDir()
	userPluginDir := filepath.Join(root, "user-plugins")
	devPluginDir := filepath.Join(root, "plugins")

	require.NoError(t, os.Mkdir(userPluginDir, 0o750))
	require.NoError(t, os.Mkdir(devPluginDir, 0o750))
	// The escape target must exist so the path check, not os.Stat, rejects it.
	require.NoError(t, os.Mkdir(filepath.Join(root, "outside-plugin"), 0o750))

	t.Run("name escaping the plugin directory is an invalid name", func(t *testing.T) {
		err := plugins.Delete(userPluginDir, devPluginDir, "../outside-plugin", "")
		require.ErrorIs(t, err, plugins.ErrInvalidPluginName)
		assert.NotContains(t, err.Error(), root)

		_, statErr := os.Stat(filepath.Join(root, "outside-plugin"))
		assert.NoError(t, statErr, "plugin outside the plugin directory must not be deleted")
	})

	t.Run("unknown plugin wraps ErrPluginNotFound without paths", func(t *testing.T) {
		err := plugins.Delete(userPluginDir, devPluginDir, "doesnotexist", "")
		require.ErrorIs(t, err, plugins.ErrPluginNotFound)
		assert.NotContains(t, err.Error(), root)
	})

	t.Run("filesystem failure is not a client error", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("over-long names do not fail os.Stat the same way on Windows")
		}

		longName := strings.Repeat("a", 300)

		err := plugins.Delete(userPluginDir, devPluginDir, longName, "")
		require.Error(t, err)
		assert.NotErrorIs(t, err, plugins.ErrPluginNotFound)
		assert.NotErrorIs(t, err, plugins.ErrInvalidPluginType)
		assert.NotErrorIs(t, err, plugins.ErrInvalidPluginName)
	})
}
