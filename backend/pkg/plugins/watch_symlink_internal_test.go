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
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/fsnotify/fsnotify"
	"github.com/stretchr/testify/require"
)

// startShortWatch watches root, walking it again every 50ms, and returns the
// events once the first walk is done.
func startShortWatch(t *testing.T, root string) <-chan string {
	t.Helper()

	events := make(chan string, 1000)
	ready := make(chan struct{}, 1)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	go watch(ctx, root, events, 50*time.Millisecond, ready)

	select {
	case <-ready:
	case <-time.After(10 * time.Second):
		t.Fatal("the first walk did not finish")
	}

	return events
}

// waitForEvent waits for the event, skipping others.
func waitForEvent(t *testing.T, events <-chan string, expected string) {
	t.Helper()

	timeout := time.After(10 * time.Second)

	for {
		select {
		case event := <-events:
			if event == expected {
				return
			}
		case <-timeout:
			t.Fatalf("timed out waiting for event %s", expected)
		}
	}
}

// collectEvents returns the events received during d.
func collectEvents(events <-chan string, d time.Duration) []string {
	var got []string

	timeout := time.After(d)

	for {
		select {
		case event := <-events:
			got = append(got, event)
		case <-timeout:
			return got
		}
	}
}

func symlinkOrSkip(t *testing.T, target, link string) {
	t.Helper()

	if err := os.Symlink(target, link); err != nil {
		t.Skipf("creating symlinks is not allowed here: %v", err)
	}
}

// A plugin symlink pointed at another folder must be watched there, also
// while the folder it pointed at before still exists.
func TestWatchFollowsRetargetedSymlink(t *testing.T) {
	root := t.TempDir()
	first := filepath.Join(t.TempDir(), "first")
	second := filepath.Join(t.TempDir(), "second")
	require.NoError(t, os.Mkdir(first, 0o750))
	require.NoError(t, os.Mkdir(second, 0o750))
	require.NoError(t, os.WriteFile(filepath.Join(second, "existing.js"), nil, 0o600))

	link := filepath.Join(root, "plugin")
	symlinkOrSkip(t, first, link)

	events := startShortWatch(t, root)

	require.NoError(t, os.WriteFile(filepath.Join(first, "one.js"), nil, 0o600))
	waitForEvent(t, events, filepath.Join(link, "one.js")+":CREATE")

	require.NoError(t, os.Remove(link))
	symlinkOrSkip(t, second, link)

	// The next walk watches the new folder and announces its files.
	waitForEvent(t, events, filepath.Join(link, "existing.js")+":CREATE")

	require.NoError(t, os.WriteFile(filepath.Join(second, "two.js"), nil, 0o600))
	waitForEvent(t, events, filepath.Join(link, "two.js")+":CREATE")

	// The folder the link pointed at before is no longer watched.
	require.NoError(t, os.WriteFile(filepath.Join(first, "stale.js"), nil, 0o600))

	for _, event := range collectEvents(events, 300*time.Millisecond) {
		require.NotContains(t, event, "stale.js")
	}
}

// A folder and a symlink to it are watched once, and later walks must not
// announce their files again while nothing changes.
func TestWatchKeepsDuplicateAliasesQuiet(t *testing.T) {
	root := t.TempDir()
	realDir := filepath.Join(root, "real")
	require.NoError(t, os.Mkdir(realDir, 0o750))
	require.NoError(t, os.WriteFile(filepath.Join(realDir, "main.js"), nil, 0o600))
	symlinkOrSkip(t, realDir, filepath.Join(root, "alias"))

	events := startShortWatch(t, root)

	// Let the first walk's announcements arrive, then check that about ten
	// more walks add nothing.
	_ = collectEvents(events, 100*time.Millisecond)

	got := collectEvents(events, 500*time.Millisecond)
	require.Empty(t, got, "walks of an unchanged tree must not report events")

	// Changes in the folder are reported under its own path.
	require.NoError(t, os.WriteFile(filepath.Join(realDir, "new.js"), nil, 0o600))
	waitForEvent(t, events, filepath.Join(realDir, "new.js")+":CREATE")

	for _, event := range collectEvents(events, 200*time.Millisecond) {
		require.False(t, strings.HasPrefix(event, filepath.Join(root, "alias")+string(filepath.Separator)),
			"event %s reported under the symlink", event)
	}
}

// The event loop must not wait for the walk, which may be blocked in a
// watcher call. On Windows such a call waits for the goroutine that sends
// the events, so waiting there stops all reloads.
func TestDisplayPathDoesNotWaitForWalk(t *testing.T) {
	watched := newWatchedDirs()

	watched.mu.Lock()
	defer watched.mu.Unlock()

	done := make(chan string, 1)

	go func() { done <- watched.displayPath("plugin/main.js") }()

	select {
	case got := <-done:
		require.Equal(t, "plugin/main.js", got)
	case <-time.After(2 * time.Second):
		t.Fatal("displayPath waited for the walk")
	}
}

// A relative watch root and an absolute symlink into it lead to the same
// folder, which must be watched once and not announced again by every walk.
func TestWatchKeepsDuplicateAliasesQuietWithRelativeRoot(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)

	require.NoError(t, os.MkdirAll(filepath.Join("plugins", "real"), 0o750))
	require.NoError(t, os.WriteFile(filepath.Join("plugins", "real", "main.js"), nil, 0o600))
	symlinkOrSkip(t, filepath.Join(dir, "plugins", "real"), filepath.Join("plugins", "alias"))

	events := startShortWatch(t, "plugins")

	_ = collectEvents(events, 100*time.Millisecond)

	got := collectEvents(events, 500*time.Millisecond)
	require.Empty(t, got, "walks of an unchanged tree must not report events")
}

// A walk that cannot read a folder must not drop the watches of the folders
// inside it, which it did not get to see.
func TestWatchKeepsWatchesAfterIncompleteWalk(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs a folder the test cannot read")
	}

	root := t.TempDir()
	plugin := filepath.Join(root, "plugin")
	assets := filepath.Join(plugin, "assets")
	require.NoError(t, os.MkdirAll(assets, 0o750))

	watcher, err := fsnotify.NewWatcher()
	require.NoError(t, err)

	t.Cleanup(func() { _ = watcher.Close() })

	watched := newWatchedDirs()
	notify := make(chan string, 100)

	watchNewFolders(context.Background(), watcher, watched, notify, root)
	require.Contains(t, watcher.WatchList(), assets)

	require.NoError(t, os.Chmod(plugin, 0o000))
	t.Cleanup(func() { _ = os.Chmod(plugin, 0o750) }) //nolint:gosec // Restore access for cleanup.

	watchNewFolders(context.Background(), watcher, watched, notify, root)
	require.Contains(t, watcher.WatchList(), assets)
}

// The folders inside a symlinked plugin folder are watched as well, also
// when a link inside it leads back up, and their events are reported under
// the symlink.
func TestWatchFollowsFoldersInsideSymlink(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(t.TempDir(), "linked-plugin")
	assets := filepath.Join(target, "assets")
	require.NoError(t, os.MkdirAll(assets, 0o750))
	require.NoError(t, os.WriteFile(filepath.Join(assets, "chunk.js"), nil, 0o600))

	link := filepath.Join(root, "linked-plugin")
	symlinkOrSkip(t, target, link)
	symlinkOrSkip(t, target, filepath.Join(assets, "loop"))

	events := startShortWatch(t, root)

	require.NoError(t, os.WriteFile(filepath.Join(assets, "chunk.js"), []byte("// v2"), 0o600))
	waitForEvent(t, events, filepath.Join(link, "assets", "chunk.js")+":WRITE")

	// A folder made later is watched after the next walk.
	require.NoError(t, os.Mkdir(filepath.Join(target, "later"), 0o750))
	waitForEvent(t, events, filepath.Join(link, "later")+":CREATE")
	time.Sleep(200 * time.Millisecond)
	require.NoError(t, os.WriteFile(filepath.Join(target, "later", "x.js"), nil, 0o600))
	waitForEvent(t, events, filepath.Join(link, "later", "x.js")+":CREATE")
}

// A new symlink to a folder is a new plugin folder too, so it must start a scan.
func TestIsNewFolderFollowsSymlink(t *testing.T) {
	target := t.TempDir()
	link := filepath.Join(t.TempDir(), "linked-plugin")
	symlinkOrSkip(t, target, link)

	require.True(t, isNewFolder(fsnotify.Event{Name: link, Op: fsnotify.Create}))
}
