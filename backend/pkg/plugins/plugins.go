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
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/fsnotify/fsnotify"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
)

const (
	PluginRefreshKey        = "PLUGIN_REFRESH"
	PluginListKey           = "PLUGIN_LIST"
	PluginCanSendRefreshKey = "PLUGIN_CAN_SEND_REFRESH"
	subFolderWatchInterval  = 5 * time.Second
)

// Errors returned by Delete. Callers can use errors.Is to tell a missing plugin and
// bad input (client errors) apart from unexpected failures such as filesystem errors.
var (
	// ErrPluginNotFound means no deletable plugin matched the request. Its text is
	// "not found" so the messages that wrap it read naturally.
	ErrPluginNotFound = errors.New("not found")
	// ErrInvalidPluginType means the plugin type is neither "user" nor "development".
	ErrInvalidPluginType = errors.New("invalid plugin type")
	// ErrInvalidPluginName means the plugin name does not resolve to a direct
	// subdirectory of a plugin directory.
	ErrInvalidPluginName = errors.New("invalid plugin name")
)

// Structured-log field names that recur across multiple log sites.
const (
	logFieldPath = "path"
	logFieldKey  = "key"
)

// PluginMetadata represents metadata about a plugin including its source type.
type PluginMetadata struct {
	// Path is the URL path to access the plugin
	Path string `json:"path"`
	// Type controls plugin priority and migration behavior.
	Type string `json:"type"`
	// Source identifies the inventory root containing the plugin.
	Source string `json:"source"`
	// Name is the plugin's folder name
	Name string `json:"name"`
}

const (
	PluginTypeDevelopment = "development"
	PluginTypeUser        = "user"
	PluginTypeShipped     = "shipped"
)

// Watch watches the given path for changes and sends the events to the notify channel.
// It runs until the provided context is cancelled.
func Watch(ctx context.Context, watchPath string, notify chan<- string, ready ...chan<- struct{}) {
	var r chan<- struct{}
	if len(ready) > 0 {
		r = ready[0]
	}

	watch(ctx, watchPath, notify, subFolderWatchInterval, r)
}

// watch is Watch with the interval at which the path is walked again for new folders.
func watch(ctx context.Context, watchPath string, notify chan<- string, interval time.Duration, ready chan<- struct{}) {
	watcher, err := fsnotify.NewWatcher()
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "creating watcher")

		return
	}

	defer func() { _ = watcher.Close() }()

	// rescan asks the scanning goroutine to look for new folders right away.
	// One slot is enough: a request made during a scan stays queued for the next one.
	rescan := make(chan struct{}, 1)

	watched := newWatchedDirs()

	go func() {
		defer func() {
			if r := recover(); r != nil {
				logger.Log(logger.LevelError, nil,
					fmt.Errorf("panic in periodicallyWatchSubfolders: %v", r),
					"Plugin watcher recovered from panic")
			}
		}()

		watchSubfolders(ctx, watcher, watched, notify, watchPath, interval, rescan, ready)
	}()

	for {
		select {
		case <-ctx.Done():
			logger.Log(logger.LevelInfo, nil, nil, "watcher: shutting down plugin watcher")

			return
		case event := <-watcher.Events:
			if isNewFolder(event) {
				// Never block here: this loop must keep draining watcher.Events.
				select {
				case rescan <- struct{}{}:
				default:
				}
			}

			select {
			case notify <- watched.displayPath(event.Name) + ":" + event.Op.String():
			case <-ctx.Done():
				logger.Log(logger.LevelInfo, nil, nil, "watcher: shutting down plugin watcher during event notify")
				return
			}
		case err := <-watcher.Errors:
			logger.Log(logger.LevelError, nil, err, "Plugin watcher Error")
		}
	}
}

// isNewFolder reports whether the event is for a folder that was just created.
// It follows symlinks, as the scan for new folders watches symlinked folders too.
func isNewFolder(event fsnotify.Event) bool {
	if !event.Has(fsnotify.Create) {
		return false
	}

	info, err := os.Stat(event.Name)

	return err == nil && info.IsDir()
}

// periodicallyWatchSubfolders periodically walks the path and adds any new directories to the watcher.
// This is needed because fsnotify doesn't watch subfolders.
// It runs until the provided context is cancelled.
func periodicallyWatchSubfolders(
	ctx context.Context,
	watcher *fsnotify.Watcher,
	notify chan<- string,
	dirPath string,
	interval time.Duration,
	rescan <-chan struct{},
	ready chan<- struct{},
) {
	watchSubfolders(ctx, watcher, newWatchedDirs(), notify, dirPath, interval, rescan, ready)
}

// watchedDir is a folder the watcher watches, under one or more of the paths
// the walk finds it at, for example a folder and a symlink to it.
type watchedDir struct {
	// registered is the path the watch was added for. A symlinked folder is
	// watched at its resolved path: Linux keeps a watch on the folder it was
	// added for, and kqueue on macOS and BSD does not watch the files of a
	// folder added through a symlink it already knows as a file.
	registered string
	// display is the path events for the folder are reported under, the path
	// the walk found it at first.
	display string
	// aliases counts the walked paths that resolve to this folder.
	aliases int
}

// watchedDirs tracks the watched folders by their resolved path, so a folder
// found at several paths is watched once, and a symlink that is pointed at
// another folder has its watch moved there.
type watchedDirs struct {
	// mu guards byAlias and byTarget. It is held across watcher calls, so the
	// event loop must not take it: on Windows those calls wait for the
	// goroutine that sends the events.
	mu sync.Mutex
	// byAlias maps each walked path to the resolved path of its folder.
	byAlias map[string]string
	// byTarget maps a resolved path to the folder's watch.
	byTarget map[string]*watchedDir
	// displays maps the registered paths that differ from their display path
	// to it. It is replaced, never changed, so the event loop reads it without mu.
	displays atomic.Pointer[map[string]string]
}

func newWatchedDirs() *watchedDirs {
	return &watchedDirs{byAlias: map[string]string{}, byTarget: map[string]*watchedDir{}}
}

// displayPath reports an event path under the path the walk found its folder
// at, as watches on a symlink's resolved folder report events under that folder.
func (w *watchedDirs) displayPath(eventPath string) string {
	displays := w.displays.Load()
	if displays == nil {
		return eventPath
	}

	if display, ok := (*displays)[eventPath]; ok {
		return display
	}

	// The event is for a file: use its folder's watch.
	if display, ok := (*displays)[filepath.Dir(eventPath)]; ok {
		return filepath.Join(display, filepath.Base(eventPath))
	}

	return eventPath
}

// publish makes the current display paths visible to displayPath. Call it
// with mu held after changing the watches.
func (w *watchedDirs) publish() {
	displays := map[string]string{}

	for _, dir := range w.byTarget {
		if dir.registered != dir.display {
			displays[dir.registered] = dir.display
		}
	}

	w.displays.Store(&displays)
}

// dropAlias forgets that alias leads to its folder, and removes the folder's
// watch when no walked path leads to it anymore.
func (w *watchedDirs) dropAlias(watcher *fsnotify.Watcher, alias string) {
	target, ok := w.byAlias[alias]
	if !ok {
		return
	}

	delete(w.byAlias, alias)

	dir := w.byTarget[target]
	if dir == nil {
		return
	}

	dir.aliases--
	if dir.aliases > 0 {
		if dir.display == alias {
			// Report events under a path that still leads to the folder.
			for other, otherTarget := range w.byAlias {
				if otherTarget == target {
					dir.display = other
					break
				}
			}
		}

		return
	}

	delete(w.byTarget, target)
	// The folder may be gone already, which removed its watch.
	_ = watcher.Remove(dir.registered)
}

// resolveDir returns the absolute path of a folder with symlinks resolved, so
// that every path leading to the folder gives the same key.
func resolveDir(entryPath string) (string, error) {
	target, err := filepath.EvalSymlinks(entryPath)
	if err != nil {
		return "", err
	}

	return filepath.Abs(target)
}

// add watches the folder found at entryPath, whose resolved path is target,
// unless it is watched already. viaLink tells that entryPath is or goes
// through a symlink. It reports whether a new watch was added, so the files in
// it are announced.
func (w *watchedDirs) add(watcher *fsnotify.Watcher, entryPath, target string, viaLink bool) (bool, error) {
	w.mu.Lock()
	defer w.mu.Unlock()

	if known, ok := w.byAlias[entryPath]; ok {
		dir := w.byTarget[known]
		if known == target && dir != nil && slices.Contains(watcher.WatchList(), dir.registered) {
			return false, nil
		}
	}

	defer w.publish()

	if known, ok := w.byAlias[entryPath]; ok {
		dir := w.byTarget[known]

		// The symlink points at another folder now, or the folder was
		// removed and created again, which ended its watch.
		w.dropAlias(watcher, entryPath)

		if dir != nil && dir.aliases > 0 && !slices.Contains(watcher.WatchList(), dir.registered) {
			delete(w.byTarget, known)
		}
	}

	if dir, ok := w.byTarget[target]; ok && slices.Contains(watcher.WatchList(), dir.registered) {
		// Another walked path already leads to this folder. Prefer reporting
		// events under the folder's own path to a symlink's.
		w.byAlias[entryPath] = target
		dir.aliases++

		if !viaLink {
			dir.display = entryPath
		}

		return false, nil
	}

	registered := entryPath
	if viaLink {
		registered = target
	}

	if err := watcher.Add(registered); err != nil {
		return false, err
	}

	w.byAlias[entryPath] = target
	w.byTarget[target] = &watchedDir{registered: registered, display: entryPath, aliases: 1}

	return true, nil
}

// prune drops the walked paths that the last complete walk did not find.
func (w *watchedDirs) prune(watcher *fsnotify.Watcher, seen map[string]bool) {
	w.mu.Lock()
	defer w.mu.Unlock()

	for alias := range w.byAlias {
		if !seen[alias] {
			w.dropAlias(watcher, alias)
		}
	}

	w.publish()
}

// watchSubfolders periodically walks the path and adds any new directories to
// the watcher, tracking them in watched. It runs until ctx is cancelled.
func watchSubfolders(
	ctx context.Context,
	watcher *fsnotify.Watcher,
	watched *watchedDirs,
	notify chan<- string,
	dirPath string,
	interval time.Duration,
	rescan <-chan struct{},
	ready chan<- struct{},
) {
	// Initial walk
	watchNewFolders(ctx, watcher, watched, notify, dirPath)

	notifyReady(ready)

	ticker := time.NewTicker(interval)
	defer ticker.Stop()

	for waitForNextScan(ctx, ticker.C, rescan) {
		watchNewFolders(ctx, watcher, watched, notify, dirPath)
	}
}

// waitForNextScan blocks until the next scan is due, either because the interval
// passed or because a rescan was requested. It returns false once ctx is cancelled.
func waitForNextScan(ctx context.Context, tick <-chan time.Time, rescan <-chan struct{}) bool {
	select {
	case <-ctx.Done():
		return false
	case <-tick:
		return true
	case <-rescan:
		return true
	}
}

// watchNewFolders walks the path once, adds any new directories to the watcher
// and announces the files in them.
func watchNewFolders(
	ctx context.Context,
	watcher *fsnotify.Watcher,
	watched *watchedDirs,
	notify chan<- string,
	dirPath string,
) {
	walk := &folderWalk{
		ctx:     ctx,
		watcher: watcher,
		watched: watched,
		notify:  notify,
		seen:    map[string]bool{},
		walked:  map[string]bool{},
	}

	// Only a complete walk shows which paths are gone.
	if walk.walk(dirPath, dirPath, false) {
		watched.prune(watcher, walk.seen)
	}
}

// folderWalk is one walk of the watched path.
type folderWalk struct {
	ctx     context.Context
	watcher *fsnotify.Watcher
	watched *watchedDirs
	notify  chan<- string
	// seen holds the paths the walk found folders at.
	seen map[string]bool
	// walked holds the resolved paths of the folders walked, so a symlink to
	// one of them is not walked again, which also stops symlink loops.
	walked map[string]bool
}

// walk walks the folder at walkPath, reporting the paths in it under
// displayPath, and the folders that symlinks in it lead to. viaLink tells that
// displayPath goes through a symlink. It reports whether the walk was complete.
func (f *folderWalk) walk(walkPath, displayPath string, viaLink bool) bool {
	complete := true

	err := filepath.WalkDir(walkPath, func(entryPath string, d fs.DirEntry, err error) error {
		select {
		case <-f.ctx.Done():
			return f.ctx.Err()
		default:
		}

		if err != nil {
			// A folder that cannot be read hides the paths in it.
			complete = false

			return nil
		}

		if !isWatchableDir(walkPath, entryPath, d) {
			return nil
		}

		shownPath := displayPath
		if rel, _ := filepath.Rel(walkPath, entryPath); rel != "." {
			shownPath = filepath.Join(displayPath, rel)
		}

		if !f.visit(entryPath, shownPath, viaLink, !d.IsDir()) {
			complete = false
		}

		return nil
	})

	return err == nil && complete
}

// visit watches the folder found at entryPath, reported under shownPath, and
// walks it when it is a symlink. It reports whether that went without errors.
func (f *folderWalk) visit(entryPath, shownPath string, viaLink, isSymlink bool) bool {
	target, err := resolveDir(entryPath)
	if err == nil {
		var added bool

		added, err = f.watched.add(f.watcher, shownPath, target, viaLink || isSymlink)
		if err == nil && added {
			err = announceFiles(f.ctx, f.notify, shownPath)
		}
	}

	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldPath: shownPath},
			err, "adding path to watcher")

		return false
	}

	f.seen[shownPath] = true

	alreadyWalked := f.walked[target]
	f.walked[target] = true

	// WalkDir does not follow symlinks, so walk the folder a symlink leads to
	// here, unless the walk has been there already.
	if !isSymlink || alreadyWalked {
		return true
	}

	return f.walk(target, shownPath, true)
}

// announceFiles sends a create event for every entry of a newly watched folder.
func announceFiles(ctx context.Context, notify chan<- string, dirPath string) error {
	entries, err := os.ReadDir(dirPath)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldPath: dirPath},
			err, "reading dir")

		return err
	}

	for _, entry := range entries {
		select {
		case notify <- filepath.Join(dirPath, entry.Name()) + ":" + fsnotify.Create.String():
		case <-ctx.Done():
			return ctx.Err()
		}
	}

	return nil
}

// isWatchableDir reports whether a walked entry is a folder to watch. WalkDir
// does not follow symlinks, so a symlink to a folder is watched as well.
func isWatchableDir(root, entryPath string, d fs.DirEntry) bool {
	if d == nil {
		return false
	}

	return d.IsDir() || (entryPath != root && isDirOrLinkToDir(filepath.Dir(entryPath), d))
}

func notifyReady(ready chan<- struct{}) {
	if ready == nil {
		return
	}

	select {
	case ready <- struct{}{}:
	default:
	}
}

// generateSeparatePluginPaths takes the staticPluginDir, userPluginDir,
// and pluginDir (dev) and returns separate lists of plugin paths.
func generateSeparatePluginPaths(
	staticPluginDir, userPluginDir, pluginDir string,
) ([]string, []string, []string, error) {
	var pluginListURLStatic []string

	var pluginListURLUser []string

	if staticPluginDir != "" {
		var err error

		pluginListURLStatic, err = pluginBasePathListForDir(staticPluginDir, "static-plugins")
		if err != nil {
			return nil, nil, nil, err
		}
	}

	if userPluginDir != "" {
		var err error

		pluginListURLUser, err = pluginBasePathListForDir(userPluginDir, "user-plugins")
		if err != nil {
			return nil, nil, nil, err
		}
	}

	pluginListURL, err := pluginBasePathListForDir(pluginDir, "plugins")
	if err != nil {
		return nil, nil, nil, err
	}

	return pluginListURLStatic, pluginListURLUser, pluginListURL, nil
}

// GeneratePluginPaths generates a list of all plugin paths from all directories.
// Returns all plugins with their type (development, user, or shipped).
// The frontend is responsible for implementing priority-based loading and handling duplicates.
//
// Migration: Plugins in the development directory that have isManagedByHeadlampPlugin=true
// in their package.json are treated as "user" plugins instead, as they were installed via
// the catalog before the user-plugins directory was introduced.
func GeneratePluginPaths(
	staticPluginDir, userPluginDir, pluginDir string,
) ([]PluginMetadata, error) {
	pluginListURLStatic, pluginListURLUser, pluginListURLDev, err := generateSeparatePluginPaths(
		staticPluginDir, userPluginDir, pluginDir,
	)
	if err != nil {
		return nil, err
	}

	pluginList := make([]PluginMetadata, 0)

	// Add shipped plugins (lowest priority)
	for _, pluginURL := range pluginListURLStatic {
		pluginName := filepath.Base(pluginURL)
		pluginList = append(pluginList, PluginMetadata{
			Path:   pluginURL,
			Type:   PluginTypeShipped,
			Source: PluginTypeShipped,
			Name:   pluginName,
		})
	}

	// Add user-installed plugins (medium priority)
	for _, pluginURL := range pluginListURLUser {
		pluginName := filepath.Base(pluginURL)
		pluginList = append(pluginList, PluginMetadata{
			Path:   pluginURL,
			Type:   PluginTypeUser,
			Source: PluginTypeUser,
			Name:   pluginName,
		})
	}

	// Add development plugins (highest priority)
	// However, if a plugin in the development directory was installed via the catalog
	// (has isManagedByHeadlampPlugin=true), treat it as a user plugin instead.
	// This handles migration from older versions where catalog plugins were installed to plugins/ directory.
	for _, pluginURL := range pluginListURLDev {
		pluginName := filepath.Base(pluginURL)
		pluginType := PluginTypeDevelopment

		// Check if this is a catalog-installed plugin that needs migration
		if isCatalogInstalledPlugin(pluginDir, pluginName) {
			pluginType = PluginTypeUser

			logger.Log(logger.LevelInfo, map[string]string{
				"plugin": pluginName,
				"path":   pluginURL,
			}, nil, "Treating catalog-installed plugin in development directory as user plugin")
		}

		pluginList = append(pluginList, PluginMetadata{
			Path:   pluginURL,
			Type:   pluginType,
			Source: PluginTypeDevelopment,
			Name:   pluginName,
		})
	}

	return pluginList, nil
}

// isCatalogInstalledPlugin checks if a plugin was installed via the catalog.
// Catalog-installed plugins have isManagedByHeadlampPlugin: true in their package.json.
// pluginName may come from a request path, so paths escaping pluginDir are rejected
// before any file is read.
func isCatalogInstalledPlugin(pluginDir, pluginName string) bool {
	if pluginDir == "" {
		return false
	}

	absDir, err := filepath.Abs(pluginDir)
	if err != nil {
		return false
	}

	pluginPath := filepath.Join(absDir, pluginName)
	if !isSubdirectory(absDir, pluginPath) {
		return false
	}

	packageJSONPath := filepath.Join(pluginPath, "package.json")

	//nolint:gosec // Plugin path is validated to stay within plugins directory
	content, err := os.ReadFile(packageJSONPath)
	if err != nil {
		return false
	}

	var packageData struct {
		IsManagedByHeadlampPlugin bool `json:"isManagedByHeadlampPlugin"`
	}

	if err := json.Unmarshal(content, &packageData); err != nil {
		return false
	}

	return packageData.IsManagedByHeadlampPlugin
}

// getPluginName reads the plugin's package.json to extract its display name.
// If the file is missing, unreadable, or lacks a name field, it falls back to the directory basename.
func getPluginName(pluginDir string) string {
	packageJSONPath := filepath.Join(pluginDir, "package.json")

	content, err := os.ReadFile(filepath.Clean(packageJSONPath))
	if err != nil {
		return filepath.Base(pluginDir)
	}

	var packageData struct {
		Name string `json:"name"`
	}

	if err := json.Unmarshal(content, &packageData); err != nil || packageData.Name == "" {
		return strings.TrimPrefix(filepath.Base(pluginDir), "plugins/")
	}

	return packageData.Name
}

func logPluginGroup(plugins []string, baseDir, pluginType, listingMsg, emptyMsg string) {
	if len(plugins) > 0 {
		logger.Log(logger.LevelInfo, map[string]string{"directory": baseDir}, nil, listingMsg)

		for _, plugin := range plugins {
			name := getPluginName(filepath.Join(baseDir, filepath.Base(plugin)))
			logger.Log(logger.LevelInfo, map[string]string{"plugin": name, "type": pluginType}, nil, "Found plugin")
		}
	} else {
		logger.Log(logger.LevelInfo, map[string]string{"directory": baseDir, "type": pluginType}, nil, emptyMsg)
	}
}

// ListPlugins lists the plugins in the static, user-installed, and development plugin directories.
func ListPlugins(staticPluginDir, userPluginDir, pluginDir string) error {
	staticPlugins, userPlugins, devPlugins, err := generateSeparatePluginPaths(staticPluginDir, userPluginDir, pluginDir)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "listing plugins")
		return fmt.Errorf("listing plugins: %w", err)
	}

	logPluginGroup(staticPlugins, staticPluginDir, PluginTypeShipped,
		"Listing shipped plugins", "No shipped plugins found")
	logPluginGroup(userPlugins, userPluginDir, PluginTypeUser,
		"Listing user-installed plugins", "No user-installed plugins found")
	logPluginGroup(devPlugins, pluginDir, PluginTypeDevelopment,
		"Listing development plugins", "No development plugins found")

	return nil
}

// pluginBasePathListForDir returns a list of valid plugin paths for the given directory.
func pluginBasePathListForDir(pluginDir string, baseURL string) ([]string, error) {
	files, err := pluginDirEntries(pluginDir)
	if err != nil {
		return nil, err
	}

	pluginListURLs := make([]string, 0, len(files))

	for _, f := range files {
		if !isDirOrLinkToDir(pluginDir, f) {
			pluginPath := filepath.Join(pluginDir, f.Name())
			logger.Log(logger.LevelInfo, map[string]string{"pluginPath": pluginPath},
				nil, "Not including plugin path, it is not a folder")

			continue
		}

		pluginPath := filepath.Join(pluginDir, f.Name(), "main.js")

		_, err := os.Stat(pluginPath)
		if err != nil {
			// Only log if it's not a "does not exist" error (which is expected during deletion)
			if !os.IsNotExist(err) {
				logger.Log(logger.LevelInfo, map[string]string{"pluginPath": pluginPath},
					err, "Not including plugin path, error checking main.js")
			}

			continue
		}

		packageJSONPath := filepath.Join(pluginDir, f.Name(), "package.json")

		_, err = os.Stat(packageJSONPath)
		if err != nil {
			// Only log if it's not a "does not exist" error (which is expected during deletion)
			if !os.IsNotExist(err) {
				logger.Log(logger.LevelInfo, map[string]string{"packageJSONPath": packageJSONPath},
					err, `Not including plugin path, package.json not found.
				Please run 'headlamp-plugin extract' again with headlamp-plugin >= 0.6.0`)
			}
		}

		pluginFileURL := path.Join(baseURL, f.Name())
		pluginListURLs = append(pluginListURLs, pluginFileURL)
	}

	return pluginListURLs, nil
}

// isDirOrLinkToDir reports whether the entry is a folder, or a symbolic link
// to one. Plugin folders are often links, for example when they come from a
// mounted ConfigMap or a developer links a plugin build into the folder.
func isDirOrLinkToDir(pluginDir string, entry fs.DirEntry) bool {
	if entry.IsDir() {
		return true
	}

	if entry.Type()&fs.ModeSymlink == 0 {
		return false
	}

	info, err := os.Stat(filepath.Join(pluginDir, entry.Name()))

	return err == nil && info.IsDir()
}

func pluginDirEntries(pluginDir string) ([]fs.DirEntry, error) {
	if pluginDir == "" {
		return nil, nil
	}

	info, err := os.Stat(pluginDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}

		return nil, err
	}

	if !info.IsDir() {
		return nil, fmt.Errorf("%q is not a directory", pluginDir)
	}

	files, err := os.ReadDir(pluginDir)
	if err != nil && !os.IsNotExist(err) {
		logger.Log(logger.LevelError, map[string]string{"pluginDir": pluginDir},
			err, "reading plugin directory")

		return nil, err
	}

	return files, nil
}

func canSendRefresh(c cache.Cache[interface{}]) bool {
	value, err := c.Get(context.Background(), PluginCanSendRefreshKey)
	if err != nil {
		if errors.Is(err, cache.ErrNotFound) {
			return false
		}

		logger.Log(logger.LevelError, map[string]string{logFieldKey: PluginCanSendRefreshKey},
			err, "getting plugin-can-send-refresh key")
	}

	canSendRefresh, ok := value.(bool)
	if !ok {
		logger.Log(logger.LevelInfo, nil, nil, "converting plugin-can-send-refresh key to bool")
	}

	return canSendRefresh
}

// HandlePluginEvents handles the plugin events by updating the plugin list
// and plugin refresh key in the cache.
func HandlePluginEvents(staticPluginDir, userPluginDir, pluginDir string,
	notify <-chan string, cache cache.Cache[interface{}],
) {
	for event := range notify {
		// Skip CHMOD events to avoid looping on electron when user-plugins folder is watched
		// these events are not relevant to see if plugins have changed.
		if strings.HasSuffix(event, "CHMOD") {
			continue
		}

		// Set the refresh signal only if we cannot send it. We prevent it here
		// because we only want to send refresh signals that *happen after* we are
		// allowed to send them.
		err := cache.Set(context.Background(), PluginRefreshKey, canSendRefresh(cache))
		if err != nil {
			logger.Log(logger.LevelError, nil, err, "setting plugin refresh key")
		}

		// generate the plugin list
		pluginList, err := GeneratePluginPaths(staticPluginDir, userPluginDir, pluginDir)
		if err != nil && !os.IsNotExist(err) {
			logger.Log(logger.LevelError, nil, err, "generating plugins path")
		}

		err = cache.Set(context.Background(), PluginListKey, pluginList)
		if err != nil {
			logger.Log(logger.LevelError, nil, err, "setting plugin list key")
		}
	}
}

// PopulatePluginsCache populates the plugin list and plugin refresh key in the cache.
func PopulatePluginsCache(staticPluginDir, userPluginDir, pluginDir string, cache cache.Cache[interface{}]) {
	// set the plugin refresh key to false
	err := cache.Set(context.Background(), PluginRefreshKey, false)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldKey: PluginRefreshKey},
			err, "setting plugin refresh key")
	}

	// generate the plugin list
	pluginList, err := GeneratePluginPaths(staticPluginDir, userPluginDir, pluginDir)
	if err != nil && !os.IsNotExist(err) {
		logger.Log(logger.LevelError,
			map[string]string{"staticPluginDir": staticPluginDir, "userPluginDir": userPluginDir, "pluginDir": pluginDir},
			err, "generating plugins path")
	}

	err = cache.Set(context.Background(), PluginListKey, pluginList)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldKey: PluginListKey},
			err, "setting plugin list key")
	}
}

// HandlePluginReload checks if the plugin refresh key is set to true
// and sends a signal to the frontend to reload the plugins by setting
// the X-Reload header to reload.
func HandlePluginReload(cache cache.Cache[interface{}], w http.ResponseWriter) {
	// Avoid processing if we cannot send refresh signals.
	if !canSendRefresh(cache) {
		return
	}

	value, err := cache.Get(context.Background(), PluginRefreshKey)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldKey: PluginRefreshKey},
			err, "getting plugin refresh key")
	}

	valueBool, ok := value.(bool)
	if !ok {
		logger.Log(logger.LevelInfo, nil, nil, "converting plugin refresh key to bool")
	}

	if valueBool {
		// We signal back to the frontend through a header.
		// See apiProxy.ts in the frontend for how it handles this.
		logger.Log(logger.LevelInfo, nil, nil, "Sending reload plugins signal to frontend")

		// Allow JavaScript access to X-Reload header. Because denied by default.
		w.Header().Add("Access-Control-Expose-Headers", "X-Reload")
		w.Header().Set("X-Reload", "reload")

		// set the plugin refresh key to false
		err := cache.Set(context.Background(), PluginRefreshKey, false)
		if err != nil {
			logger.Log(logger.LevelError, map[string]string{logFieldKey: PluginRefreshKey},
				err, "setting plugin refresh key")
		}
	}
}

// tryDeletePlugin attempts to delete the plugin at the given directory and filename.
// It returns true if the plugin was deleted, false if it did not exist.
// It returns an error if there was an issue during deletion.
func tryDeletePlugin(dir string, filename string) (bool, error) {
	if dir == "" {
		return false, nil
	}

	absDir, err := filepath.Abs(dir)
	if err != nil {
		return false, err
	}

	absPath := filepath.Join(absDir, filename)
	if _, err := os.Stat(absPath); err != nil {
		if os.IsNotExist(err) {
			return false, nil
		}

		return false, err
	}

	if !isSubdirectory(absDir, absPath) {
		// Do not include absPath/absDir: the message can reach HTTP clients.
		return false, fmt.Errorf("%w '%s': must be a direct subdirectory of a plugin directory",
			ErrInvalidPluginName, filename)
	}

	if err := os.RemoveAll(absPath); err != nil && !os.IsNotExist(err) {
		return false, err
	}

	return true, nil
}

// Delete deletes the plugin from the appropriate plugin directory (user or development).
// Shipped plugins cannot be deleted.
// If pluginType is "development", only the development directory is checked.
// If pluginType is "user", user-plugins is checked first, then development only
// for catalog-installed plugins still under plugins/ (isManagedByHeadlampPlugin).
// If pluginType is empty, it checks user-plugins first, then development.
//
// Without the type=user catalog fallback, migrated plugins such as
// headlamp_kubescape fail to delete even though they are listed as user.
// Returns an error wrapping ErrPluginNotFound if the plugin is not found or is a
// shipped plugin, ErrInvalidPluginType or ErrInvalidPluginName for bad input, and
// any other error for unexpected failures (for example filesystem errors, whose
// messages may contain server paths and must not be shown to clients).
func Delete(userPluginDir, pluginDir, filename, pluginType string) error {
	// Validate plugin type if provided
	if pluginType != "" && pluginType != PluginTypeUser && pluginType != PluginTypeDevelopment {
		return fmt.Errorf("%w '%s': must be 'user' or 'development'", ErrInvalidPluginType, pluginType)
	}

	// Attempt deletion according to requested/implicit order
	deleted := false

	var err error

	if pluginType != PluginTypeDevelopment {
		if deleted, err = tryDeletePlugin(userPluginDir, filename); err != nil {
			return err
		}
	}

	// Check development when:
	// - no type was specified (legacy behavior), or
	// - type=development, or
	// - type=user and the plugin is a migrated catalog install under plugins/
	checkDev := pluginType == "" || pluginType == PluginTypeDevelopment
	if !deleted && pluginType == PluginTypeUser {
		checkDev = isCatalogInstalledPlugin(pluginDir, filename)
	}

	if !deleted && checkDev {
		if deleted, err = tryDeletePlugin(pluginDir, filename); err != nil {
			return err
		}

		if pluginType == PluginTypeDevelopment && !deleted {
			return fmt.Errorf("plugin '%s' %w in development directory", filename, ErrPluginNotFound)
		}
	}

	if pluginType == PluginTypeUser && !deleted {
		return fmt.Errorf("plugin '%s' %w in user-plugins or development directory", filename, ErrPluginNotFound)
	}

	if !deleted {
		return fmt.Errorf("plugin '%s' %w or cannot be deleted (shipped plugins cannot be deleted)",
			filename, ErrPluginNotFound)
	}

	return nil
}

func isSubdirectory(parentDir, dirPath string) bool {
	rel, err := filepath.Rel(parentDir, dirPath)
	if err != nil {
		return false
	}

	// filepath.Rel reports "." when the two paths are the same directory. A directory
	// is not a subdirectory of itself, and returning true here would let an empty
	// plugin name resolve to the plugin root.
	if rel == "." {
		return false
	}

	// filepath.IsLocal answers the question this guard is actually asking: does the
	// path stay inside the tree it is relative to. It inspects path components, so a
	// directory named "..foo" is recognised as a child while a real escape, which
	// always produces a ".." component, is rejected.
	if !filepath.IsLocal(rel) {
		return false
	}

	// On Windows, Win32 strips trailing dots and spaces from path components,
	// turning names like "..." or ". " into "." or ".." and allowing deletion
	// of the plugin root itself.
	if runtime.GOOS == "windows" && hasWindowsDotAlias(rel) {
		return false
	}

	return true
}

func hasWindowsDotAlias(rel string) bool {
	for _, part := range strings.FieldsFunc(rel, func(r rune) bool {
		return r == '/' || r == '\\'
	}) {
		if strings.TrimRight(part, ". ") == "" {
			return true
		}
	}

	return false
}
