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

package kubeconfig

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/fsnotify/fsnotify"
	"github.com/gofrs/flock"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
)

const watchInterval = 10 * time.Second

var kubeConfigWatchers = struct {
	sync.Mutex
	active int
	done   chan struct{}
}{}

func registerKubeConfigWatcher() func() {
	kubeConfigWatchers.Lock()
	defer kubeConfigWatchers.Unlock()

	if kubeConfigWatchers.active == 0 {
		kubeConfigWatchers.done = make(chan struct{})
	}

	kubeConfigWatchers.active++

	return func() {
		kubeConfigWatchers.Lock()
		defer kubeConfigWatchers.Unlock()

		kubeConfigWatchers.active--
		if kubeConfigWatchers.active == 0 {
			close(kubeConfigWatchers.done)
		}
	}
}

// WaitForKubeConfigWatchers joins watcher startup and shutdown after their
// contexts have been canceled. The wait itself can be bounded by ctx.
func WaitForKubeConfigWatchers(ctx context.Context) error {
	kubeConfigWatchers.Lock()
	if kubeConfigWatchers.active == 0 {
		kubeConfigWatchers.Unlock()
		return nil
	}

	done := kubeConfigWatchers.done
	kubeConfigWatchers.Unlock()

	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// WaitForWatchers joins all kubeconfig watchers, including policy-created ones.
func WaitForWatchers(ctx context.Context) error { return WaitForKubeConfigWatchers(ctx) }

// logFieldPath is the structured-log field name for filesystem paths.
const logFieldPath = "path"

// fileWatcher is an fsnotify watcher that remembers the file each watched path
// resolved to when it was added. A watch follows symlinks to the target file,
// so a symlink retargeted to another file needs a new watch.
type fileWatcher struct {
	*fsnotify.Watcher
	files   map[string]os.FileInfo
	blocked map[string]bool
	origins map[string]string
	retry   bool
	policy  *FilePolicy
}

// newFileWatcher wraps watcher with file identity, rejection, and policy state.
func newFileWatcher(watcher *fsnotify.Watcher) *fileWatcher {
	return &fileWatcher{
		Watcher: watcher, files: make(map[string]os.FileInfo), blocked: make(map[string]bool),
		origins: make(map[string]string), policy: NewFilePolicy(),
	}
}

// unwatch stops watching path. A path that shares another path's watch, as
// described in watches, is not in the watch list, so a removal error is
// expected and ignored.
func (w *fileWatcher) unwatch(path string) {
	_ = w.Remove(path)
	delete(w.files, path)
	delete(w.blocked, path)
}

// watches reports whether a watch is registered on the file info describes.
// On Linux, paths that resolve to the same file share one watch, which
// fsnotify lists only under the path added first.
func (w *fileWatcher) watches(info os.FileInfo) bool {
	for _, path := range w.WatchList() {
		if watched, ok := w.files[path]; ok && os.SameFile(watched, info) {
			return true
		}
	}

	return false
}

// LoadAndWatchFiles watches paths and referenced credential files, then starts
// reloading them into kubeConfigStore as files change. source labels loaded
// contexts and ignoreFunc filters them. Use FilePolicy.LoadAndWatchFiles to
// reject persistence overlaps.
func LoadAndWatchFiles(
	ctx context.Context,
	kubeConfigStore ContextStore,
	paths string,
	source int,
	ignoreFunc shouldBeSkippedFunc,
) {
	NewFilePolicy().LoadAndWatchFiles(ctx, kubeConfigStore, paths, source, ignoreFunc)
}

// LoadAndWatchFile watches one literal path without interpreting path-list delimiters.
func LoadAndWatchFile(
	ctx context.Context, kubeConfigStore ContextStore, path string, source int, ignoreFunc shouldBeSkippedFunc,
) {
	NewFilePolicy().LoadAndWatchFile(ctx, kubeConfigStore, path, source, ignoreFunc)
}

// LoadAndWatchKubeConfig watches one literal kubeconfig path.
func LoadAndWatchKubeConfig(
	ctx context.Context, kubeConfigStore ContextStore, path string, source int, ignoreFunc shouldBeSkippedFunc,
) {
	LoadAndWatchFile(ctx, kubeConfigStore, path, source, ignoreFunc)
}

// LoadAndWatchFiles uses p to reject persistence overlaps while loading and
// watching paths. It preserves rejected origins across reloads until the process exits.
func (p *FilePolicy) LoadAndWatchFiles(
	ctx context.Context, kubeConfigStore ContextStore, paths string, source int, ignoreFunc shouldBeSkippedFunc,
) {
	if paths == "" {
		return
	}

	p.loadAndWatchPaths(ctx, kubeConfigStore, kubeConfigPathEntries(paths), source, ignoreFunc)
}

// LoadAndWatchFile watches one literal kubeconfig path, without interpreting
// platform path-list separators or quotes. It is intended for managed paths.
func (p *FilePolicy) LoadAndWatchFile(
	ctx context.Context, kubeConfigStore ContextStore, path string, source int, ignoreFunc shouldBeSkippedFunc,
) {
	if path != "" {
		p.loadAndWatchPaths(ctx, kubeConfigStore, []kubeConfigPathEntry{{raw: path, path: path}}, source, ignoreFunc)
	}
}

// LoadAndWatchKubeConfig is the explicit single-path counterpart of LoadAndWatchFiles.
func (p *FilePolicy) LoadAndWatchKubeConfig(
	ctx context.Context, kubeConfigStore ContextStore, path string, source int, ignoreFunc shouldBeSkippedFunc,
) {
	p.LoadAndWatchFile(ctx, kubeConfigStore, path, source, ignoreFunc)
}

func (p *FilePolicy) loadAndWatchPaths(
	ctx context.Context, kubeConfigStore ContextStore, paths []kubeConfigPathEntry, source int,
	ignoreFunc shouldBeSkippedFunc,
) {
	if ctx.Err() != nil {
		return
	}

	finish := registerKubeConfigWatcher()
	// create watcher
	watcher, err := fsnotify.NewWatcher()
	if err != nil {
		finish()
		logger.Log(logger.LevelError, nil, err, "creating watcher")

		return
	}

	watched := newFileWatcher(watcher)
	watched.policy = p

	updateWatcherPaths(watched, watchedPathEntries(kubeConfigStore, paths, source, p))

	// Reload once the files are watched, in case one changed or was deleted
	// after the contexts were loaded but before its watch was registered.
	if err := p.syncContextPathsContext(ctx, kubeConfigStore, paths, source, ignoreFunc); err != nil {
		watched.retry = transientSyncError(err)
		if ctx.Err() == nil {
			logger.Log(logger.LevelError, nil, err, "watcher: error synchronizing contexts")
		}
	}

	// The reload can reference credential files that are not watched yet.
	reAddMissingPathEntriesContext(ctx, watched, kubeConfigStore, paths, source, ignoreFunc)

	go func() {
		defer finish()

		watchFiles(ctx, watched, kubeConfigStore, paths, source, ignoreFunc)
	}()
}

// watchFiles reloads the contexts when a watched file changes, until ctx is
// cancelled.
//
//nolint:nestif // Event cancellation and retry publication are a single watcher boundary.
func watchFiles(
	ctx context.Context,
	watched *fileWatcher,
	kubeConfigStore ContextStore,
	paths []kubeConfigPathEntry,
	source int,
	ignoreFunc shouldBeSkippedFunc,
) {
	defer func() { _ = watched.Close() }()

	ticker := time.NewTicker(watchInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			logger.Log(logger.LevelInfo, nil, nil, "watcher: shutting down kubeconfig watcher")

			return
		case <-ticker.C:
			reAddMissingPathEntriesContext(ctx, watched, kubeConfigStore, paths, source, ignoreFunc)

		case event, ok := <-watched.Events:
			if !ok || ctx.Err() != nil {
				return
			}

			if isEventTrigger(event.Op) {
				logger.Log(logger.LevelInfo, map[string]string{"event": event.Name},
					nil, "watcher: file changed, reloading contexts")

				// A removed or renamed file's watch is stale; drop it so the
				// replacement file is watched once it exists.
				if event.Op.Has(fsnotify.Remove) || event.Op.Has(fsnotify.Rename) {
					watched.unwatch(event.Name)
				}

				err := watched.policy.syncContextPathsContext(ctx, kubeConfigStore, paths, source, ignoreFunc)
				if err != nil {
					watched.retry = transientSyncError(err)
					if ctx.Err() == nil {
						logger.Log(logger.LevelError, nil, err, "watcher: error synchronizing contexts")
					}
				} else {
					watched.retry = false
				}

				// In a remove-and-recreate rotation the new file can appear
				// before this point, so reload again if it was re-added.
				reAddMissingPathEntriesContext(ctx, watched, kubeConfigStore, paths, source, ignoreFunc)
			}

		case err, ok := <-watched.Errors:
			if !ok {
				return
			}

			logger.Log(logger.LevelError, nil, err, "watcher: error watching kubeconfig files")
		}
	}
}

// maxWatchReloads bounds the reloads of one reAddMissingFiles call.
const maxWatchReloads = 3

// reAddMissingFiles watches the kubeconfig and credential files that were
// missing or that a symlink now resolves to, and reloads the kubeconfig when
// it starts watching one or a watched one is gone. No event fires when a
// symlink is retargeted or deleted while its target stays, so this reload also
// removes the contexts that are gone.
//
// A reload can reference credential files that are not watched yet, such as
// those of a context it added or changed. One of them could change before it
// is watched, so watch them and reload again. Watched paths only change when
// files do, so this ends; the bound keeps a file system that keeps changing
// from holding it up.
func reAddMissingFiles(
	watcher *fileWatcher,
	kubeConfigStore ContextStore,
	paths string,
	source int,
	ignoreFunc shouldBeSkippedFunc,
) {
	reAddMissingPathEntries(watcher, kubeConfigStore, kubeConfigPathEntries(paths), source, ignoreFunc)
}

func reAddMissingPathEntries(
	watcher *fileWatcher, kubeConfigStore ContextStore, paths []kubeConfigPathEntry,
	source int, ignoreFunc shouldBeSkippedFunc,
) {
	reAddMissingPathEntriesContext(context.Background(), watcher, kubeConfigStore, paths, source, ignoreFunc)
}

func reAddMissingPathEntriesContext(
	ctx context.Context, watcher *fileWatcher, kubeConfigStore ContextStore, paths []kubeConfigPathEntry,
	source int, ignoreFunc shouldBeSkippedFunc,
) {
	for range maxWatchReloads {
		if ctx.Err() != nil {
			return
		}

		missingStored := missingStoredWatcherOrigin(watcher, kubeConfigStore, paths, source)
		changed := updateWatcherPaths(watcher, watchedPathEntries(kubeConfigStore, paths, source, watcher.policy))

		changed = changed || missingStored
		if !changed && !watcher.retry {
			return
		}

		if ctx.Err() != nil {
			return
		}

		if changed {
			logger.Log(logger.LevelInfo, nil, nil, "watcher: re-added missing files")
		}

		err := watcher.policy.syncContextPathsContext(ctx, kubeConfigStore, paths, source, ignoreFunc)

		watcher.retry = transientSyncError(err)
		if err != nil && ctx.Err() == nil {
			logger.Log(logger.LevelError, nil, err, "watcher: error synchronizing contexts")
		}

		if !changed {
			return
		}
	}
}

// missingStoredWatcherOrigin catches a configured origin that disappeared
// before the watcher first observed it, without repeatedly reloading a missing
// path that has already been reconciled.
func missingStoredWatcherOrigin(
	watcher *fileWatcher, store ContextStore, paths []kubeConfigPathEntry, source int,
) bool {
	for _, entry := range paths {
		origin, err := absolutePathWithoutCleaning(entry.path)
		if err != nil || entry.path == "" {
			continue
		}

		if _, known := watcher.origins[origin]; known {
			continue
		}

		if _, err := os.Stat(entry.path); !errors.Is(err, fs.ErrNotExist) {
			continue
		}

		stored, err := store.GetContexts()
		if err != nil {
			continue
		}

		for _, current := range stored {
			if current.Source == source && current.KubeConfigPath == entry.path {
				return true
			}
		}
	}

	return false
}

// transientSyncError distinguishes a retryable failure from a permanent policy
// rejection. A joined error remains retryable if any unrelated failure remains.
func transientSyncError(err error) bool {
	if err == nil || errors.Is(err, context.Canceled) || errors.Is(err, ErrPersistenceHistoryLimit) {
		return false
	}

	if joined, ok := err.(interface{ Unwrap() []error }); ok {
		for _, child := range joined.Unwrap() {
			if transientSyncError(child) {
				return true
			}
		}

		return false
	}

	if wrapped, ok := err.(interface{ Unwrap() error }); ok {
		return transientSyncError(wrapped.Unwrap())
	}

	return !errors.Is(err, ErrPersistenceOverlap) && !isSymlinkLoopError(err)
}

// isEventTrigger returns true if the fsnotify operation is one of the triggers we care about.
func isEventTrigger(op fsnotify.Op) bool {
	// Chmod, as restoring a credential file's read permission fires nothing else.
	triggers := []fsnotify.Op{fsnotify.Create, fsnotify.Write, fsnotify.Remove, fsnotify.Rename, fsnotify.Chmod}
	for _, trigger := range triggers {
		if op.Has(trigger) {
			return true
		}
	}

	return false
}

// syncContexts synchronizes the contexts in the store with the ones in the kubeconfig files.
//
// The first accepted origin keeps an effective name while it remains defined.
// If that origin is gone, the first remaining loadable definition takes its
// place. A currently accepted definition whose proxy can't be set up yet, as
// one with an API proxy while its token file is missing, keeps its origin.
//
// The store is changed with ReplaceContext, against the contexts read from it
// before, so that a context stored meanwhile, such as a dynamic cluster, is not
// replaced or removed. Files overlapping managedPaths (shared path first,
// optional local path second) are rejected.
func syncContexts(
	kubeConfigStore ContextStore,
	paths string,
	source int,
	ignoreFunc shouldBeSkippedFunc,
	managedPaths ...string,
) error {
	policy := NewFilePolicy(managedPaths...)
	return policy.syncContexts(kubeConfigStore, paths, source, ignoreFunc)
}

// syncContexts serializes and applies one policy-aware kubeconfig reload.
func (p *FilePolicy) syncContexts(
	kubeConfigStore ContextStore, paths string, source int, ignoreFunc shouldBeSkippedFunc,
) error {
	return p.syncContextPaths(kubeConfigStore, kubeConfigPathEntries(paths), source, ignoreFunc)
}

func (p *FilePolicy) syncContextPaths(
	kubeConfigStore ContextStore, paths []kubeConfigPathEntry, source int, ignoreFunc shouldBeSkippedFunc,
) error {
	return p.syncContextPathsContext(context.Background(), kubeConfigStore, paths, source, ignoreFunc)
}

func (p *FilePolicy) syncContextPathsContext(
	ctx context.Context, kubeConfigStore ContextStore, paths []kubeConfigPathEntry, source int,
	ignoreFunc shouldBeSkippedFunc,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}

	lockPaths := lockableWatcherPaths(paths)
	if source == KubeConfig && len(p.paths) != 0 && len(p.administratorPaths) != 0 {
		// Reserve the managed path in the same ordered acquisition, even when
		// fallback is selected later, to avoid inverse lock ordering with writers.
		if _, err := kubeConfigLockPath(p.paths[0]); err == nil {
			lockPaths = append(lockPaths, p.paths[0])
		}
	}

	ran := false

	err := withKubeConfigPathsContext(ctx, lockPaths, func() error {
		if err := ctx.Err(); err != nil {
			return err
		}

		return withManagedKubeConfigPathReadLocksContext(ctx, lockableWatcherPaths(paths), source, func() error {
			ran = true

			if ctx.Done() == nil {
				return syncContextsLocked(kubeConfigStore, paths, source, ignoreFunc, p)
			}

			return syncContextsLockedContext(ctx, kubeConfigStore, paths, source, ignoreFunc, p)
		})
	})
	if err != nil && !ran {
		if ctx.Err() != nil {
			return ctx.Err()
		}

		policyErr := p.checkPathEntries(paths, source)
		rejectedErr := removeRejectedContexts(kubeConfigStore, source, p, nil)

		return errors.Join(err, policyErr, rejectedErr)
	}

	return err
}

// lockableWatcherPaths leaves resolution failures to per-path policy and load
// errors instead of allowing one failure to abort rejection of other origins.
func lockableWatcherPaths(paths []kubeConfigPathEntry) []string {
	var lockable []string

	for _, entry := range paths {
		if entry.path == "" || watchOriginLoops(entry.path) {
			continue
		}

		if _, err := kubeConfigLockPath(entry.path); err != nil {
			continue
		}

		lockable = append(lockable, entry.path)
	}

	return lockable
}

// withManagedKubeConfigPathReadLocks takes literal paths, including managed
// filenames with path-list delimiters, and coordinates with external writers.
func withManagedKubeConfigPathReadLocks(paths []string, source int, action func() error) error {
	return withManagedKubeConfigPathReadLocksContext(context.Background(), paths, source, action)
}

//nolint:funlen,gocognit // Lock acquisition, cancellation and cleanup must stay ordered.
func withManagedKubeConfigPathReadLocksContext(
	ctx context.Context, paths []string, source int, action func() error,
) error {
	if source != DynamicCluster {
		return action()
	}

	if os.PathListSeparator == ';' || !slices.ContainsFunc(paths, func(path string) bool {
		return strings.ContainsRune(path, os.PathListSeparator)
	}) {
		var entries []string

		for _, path := range paths {
			if os.PathListSeparator == ';' && strings.ContainsRune(path, ';') {
				path = `"` + path + `"`
			}

			entries = append(entries, path)
		}

		return withManagedKubeConfigReadLocksContext(ctx, strings.Join(entries, string(os.PathListSeparator)), source, action)
	}

	// POSIX path lists cannot quote literal delimiters. Keep these managed
	// filenames literal while using the same context-aware flock acquisition.
	var held []*flock.Flock
	defer func() {
		for _, lock := range held {
			if err := lock.Unlock(); err != nil {
				logger.Log(logger.LevelError, nil, err, "unlocking managed kubeconfig reader")
			}
		}
	}()

	for _, path := range paths {
		if path == "" {
			continue
		}

		resolved, err := resolvedKubeConfigLockPath(path)
		if err != nil {
			return err
		}

		if _, err := os.Stat(filepath.Dir(resolved)); errors.Is(err, os.ErrNotExist) {
			continue
		} else if err != nil {
			return err
		}

		if err := ctx.Err(); err != nil {
			return err
		}

		lock := flock.New(resolved + kubeConfigLockSuffix)
		waitCtx, cancel := context.WithTimeout(ctx, timeoutForLock)
		locked, err := lock.TryRLockContext(waitCtx, time.Second)

		cancel()

		if err != nil || !locked {
			if err == nil {
				err = fmt.Errorf("timed out acquiring managed kubeconfig read lock")
			}

			return err
		}

		held = append(held, lock)
	}

	if err := ctx.Err(); err != nil {
		return err
	}

	return action()
}

// syncContextsLocked loads all readable configured paths, evicts rejected
// origins, and reconciles the store. It joins unrelated load and rejection errors.
func syncContextsLocked(
	kubeConfigStore ContextStore, paths []kubeConfigPathEntry, source int,
	ignoreFunc shouldBeSkippedFunc, policy *FilePolicy,
) error {
	return syncContextsLockedContext(context.Background(), kubeConfigStore, paths, source, ignoreFunc, policy)
}

func syncContextsLockedContext(
	ctx context.Context, kubeConfigStore ContextStore, paths []kubeConfigPathEntry, source int,
	ignoreFunc shouldBeSkippedFunc, policy *FilePolicy,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}

	existing, missing := kubeConfigEntryExistence(paths)
	policyErr := policy.checkPathEntries(paths, source)

	loaded, definitions, contextErrors, err := loadKubeConfigEntriesContext(ctx, existing, source, policy)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}

		rejectedErr := removeRejectedContexts(kubeConfigStore, source, policy, nil)

		return errors.Join(
			fmt.Errorf("error reading kubeconfig files: %w", err),
			policyErr,
			rejectedErr,
		)
	}

	if errors.Is(policyErr, ErrPersistenceOverlap) {
		for _, entry := range missing {
			if err := ctx.Err(); err != nil {
				return err
			}

			if err := policy.CheckPath(entry.path, source); err != nil {
				contextErrors = append(contextErrors, ContextLoadError{ContextName: entry.path, Error: err})
			}
		}
	}

	if err := ctx.Err(); err != nil {
		return err
	}

	reloaded := lastLoaded(loaded, preferredDefinitions(definitions, loaded, nil, source, ignoreFunc))

	rejectedErr := removeRejectedContextsContext(ctx, kubeConfigStore, source, policy, reloaded)
	if ctx.Err() != nil {
		return ctx.Err()
	}

	if ctx.Done() == nil {
		return syncLoadedContexts(kubeConfigStore, source, ignoreFunc, loaded, definitions, contextErrors,
			policyErr, rejectedErr, kubeConfigEntryList(paths), policy)
	}

	return syncLoadedContextsContext(
		ctx, kubeConfigStore, source, ignoreFunc, loaded, definitions, contextErrors, policyErr, rejectedErr,
		kubeConfigEntryList(paths), policy,
	)
}

// syncLoadedContexts reconciles loaded and defined contexts with the store and
// returns replacement, context-load, policy, and rejected-origin errors.
func syncLoadedContexts(
	kubeConfigStore ContextStore, source int, ignoreFunc shouldBeSkippedFunc,
	loaded, definitions []Context, contextErrors []ContextLoadError,
	policyErr, rejectedErr error, paths string, policy *FilePolicy,
) error {
	return syncLoadedContextsContext(context.Background(), kubeConfigStore, source, ignoreFunc, loaded, definitions,
		contextErrors, policyErr, rejectedErr, paths, policy)
}

func syncLoadedContextsContext(
	ctx context.Context, kubeConfigStore ContextStore, source int, ignoreFunc shouldBeSkippedFunc,
	loaded, definitions []Context, contextErrors []ContextLoadError,
	policyErr, rejectedErr error, paths string, policy *FilePolicy,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}

	if err := nonOverlapPolicyErrors(policyErr); err != nil {
		contextErrors = append(contextErrors, ContextLoadError{
			ContextName: paths, Error: err,
		})
	}

	stored, err := kubeConfigStore.GetContexts()
	if err != nil {
		return fmt.Errorf("error getting existing contexts: %w", err)
	}

	storedByName := make(map[string]*Context, len(stored))
	for _, c := range stored {
		storedByName[c.Name] = c
	}

	if err := ctx.Err(); err != nil {
		return err
	}

	defined := preferredDefinitions(definitions, loaded, stored, source, ignoreFunc)

	var wanted map[string]bool
	if !managedFallbackDisabled(kubeConfigStore) {
		wanted = managedFallbackWanted(policy, source, stored, defined)
	}

	if len(wanted) != 0 {
		return withManagedKubeConfigPathReadLocksContext(ctx, []string{policy.paths[0]}, DynamicCluster, func() error {
			return reconcileLoadedContexts(ctx, kubeConfigStore, source, ignoreFunc, loaded, contextErrors,
				stored, storedByName, defined, rejectedErr, policy)
		})
	}

	return reconcileLoadedContexts(ctx, kubeConfigStore, source, ignoreFunc, loaded, contextErrors,
		stored, storedByName, defined, rejectedErr, policy)
}

//nolint:funlen // Source precedence, pending state and store publication share one boundary.
func reconcileLoadedContexts(
	ctx context.Context, kubeConfigStore ContextStore, source int, ignoreFunc shouldBeSkippedFunc,
	loaded []Context, contextErrors []ContextLoadError, stored []*Context, storedByName map[string]*Context,
	defined map[string]*Context, rejectedErr error, policy *FilePolicy,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}

	var fallback map[string]*Context
	if !managedFallbackDisabled(kubeConfigStore) {
		fallback = managedFallbackContexts(policy, source, stored, defined, ignoreFunc)
	}

	for _, candidate := range fallback {
		loaded = append(loaded, *candidate)
		name, _ := storeName(candidate)
		defined[name] = candidate
	}

	reloaded := lastLoaded(loaded, defined)

	if ctx.Done() == nil {
		removeUnloadedContexts(kubeConfigStore, stored, source, defined, reloaded, contextErrors)
	} else if err := removeUnloadedContextsContext(
		ctx, kubeConfigStore, stored, source, defined, reloaded, contextErrors,
	); err != nil {
		return err
	}

	failed := failedContextDefinitions(contextErrors, nil)

	var errs []error

	for i := range loaded {
		if err := ctx.Err(); err != nil {
			return err
		}

		name, err := storeName(&loaded[i])
		if err != nil || reloaded[name] != &loaded[i] {
			continue
		}

		s := storedByName[name]

		// The stored context is retained because its own source file failed to
		// reload, for example a rewrite caught before the context's name was
		// written back. Publishing a same-named context from another file in
		// its place would silently switch its server and credentials, so keep
		// the stored one until its own file reloads.
		if s != nil && s.KubeConfigPath != loaded[i].KubeConfigPath &&
			failedContextMatchesStored(s, failed) {
			continue
		}

		if s != nil && ((s.Source != source && fallback[name] == nil &&
			(source != KubeConfig || !persistedManagedFallback(policy, s))) ||
			(s.Source == DynamicCluster && (s.Internal || s.KubeConfigPath == "")) ||
			keepStoredContext(s, defined[name])) {
			continue
		}

		if _, err := kubeConfigStore.ReplaceContext(name, s, &loaded[i]); err != nil {
			errs = append(errs, err)
		}
	}

	for _, contextError := range contextErrors {
		errs = append(errs, fmt.Errorf("error in context %s: %w", contextError.ContextName, contextError.Error))
	}

	if rejectedErr != nil {
		errs = append(errs, rejectedErr)
	}

	if err := ctx.Err(); err != nil {
		return err
	}

	if len(errs) > 0 {
		return fmt.Errorf("error loading kubeconfig files: %w", errors.Join(errs...))
	}

	return nil
}

// managedFallbackDisabled allows shared deployments to reject persisted fallback
// without disabling overlap protection for administrator paths.
func managedFallbackDisabled(store ContextStore) bool {
	settings, ok := store.(interface{ ManagedFallbackEnabled() bool })
	return ok && !settings.ManagedFallbackEnabled()
}

// persistedManagedFallback identifies a stored managed context that an administrator
// definition may reclaim when it returns; unrelated transient state remains protected.
func persistedManagedFallback(policy *FilePolicy, stored *Context) bool {
	return stored != nil && stored.Source == DynamicCluster && !stored.Internal && stored.KubeConfigPath != "" &&
		len(policy.paths) > 0 && sameFilePath(stored.KubeConfigPath, policy.paths[0])
}

// nonOverlapPolicyErrors retains other CheckPaths failures when one entry also overlaps.
func nonOverlapPolicyErrors(err error) error {
	if joined, ok := err.(interface{ Unwrap() []error }); ok {
		var errs []error

		for _, child := range joined.Unwrap() {
			if child = nonOverlapPolicyErrors(child); child != nil {
				errs = append(errs, child)
			}
		}

		return errors.Join(errs...)
	}

	if err == nil || errors.Is(err, ErrPersistenceOverlap) {
		return nil
	}

	return err
}

// removeRejectedContexts removes stored kubeconfig contexts whose recorded
// origin is now rejected by policy, preserving unrelated dynamic contexts and
// contexts that can be replaced directly from an allowed origin.
func removeRejectedContexts(
	kubeConfigStore ContextStore, source int, policy *FilePolicy, reloaded map[string]*Context,
) error {
	return removeRejectedContextsContext(context.Background(), kubeConfigStore, source, policy, reloaded)
}

func removeRejectedContextsContext(
	ctx context.Context, kubeConfigStore ContextStore, source int, policy *FilePolicy, reloaded map[string]*Context,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}

	stored, err := kubeConfigStore.GetContexts()
	if err != nil {
		return fmt.Errorf("error getting existing contexts for rejected origins: %w", err)
	}

	if err := ctx.Err(); err != nil {
		return err
	}

	var errs []error

	for _, storedContext := range stored {
		if err := ctx.Err(); err != nil {
			return err
		}

		if storedContext.Source != source ||
			storedContext.KubeConfigPath == "" ||
			!policy.Rejected(storedContext.KubeConfigPath) ||
			reloaded[storedContext.Name] != nil {
			continue
		}

		if _, err := kubeConfigStore.ReplaceContext(
			storedContext.Name, storedContext, nil,
		); err != nil {
			errs = append(errs, err)
		}
	}

	return errors.Join(errs...)
}

// failedContextDefinitions groups the definitions of contexts that failed to
// load this reload by ClusterID, so a stored context can be matched against
// the source context whose reload failed even after a rename.
func failedContextDefinitions(
	contextErrors []ContextLoadError,
	ignoreFunc shouldBeSkippedFunc,
) map[string][]*Context {
	failed := make(map[string][]*Context, len(contextErrors))

	for _, contextError := range contextErrors {
		context := contextError.Context
		if context == nil || context.ClusterID == "" {
			continue
		}

		if ignoreFunc != nil && ignoreFunc(*context) {
			continue
		}

		failed[context.ClusterID] = append(failed[context.ClusterID], context)
	}

	return failed
}

// A partial rewrite can omit a referenced cluster or user, or interrupt a
// write of inline certificate data. Keep the same stored context only while
// its readable configuration still matches.
func failedContextMatchesStored(stored *Context, failed map[string][]*Context) bool {
	if failedFileHasNamelessContext(stored.KubeConfigPath, failed) {
		return true
	}

	for _, definition := range failed[stored.ClusterID] {
		if stored.KubeConfigPath == definition.KubeConfigPath &&
			stored.KubeConfigContextName == definition.KubeConfigContextName &&
			reflect.DeepEqual(stored.KubeContext, definition.KubeContext) &&
			failedClusterMatches(stored, definition) &&
			failedAuthInfoMatches(stored, definition) {
			return true
		}
	}

	return false
}

func failedClusterMatches(stored, definition *Context) bool {
	if definition.invalidInlineData&invalidCAData == 0 {
		return definition.Cluster == nil || reflect.DeepEqual(stored.Cluster, definition.Cluster)
	}

	if stored.Cluster == nil || len(stored.Cluster.CertificateAuthorityData) == 0 {
		return false
	}

	cluster := *stored.Cluster
	cluster.CertificateAuthorityData = nil

	return reflect.DeepEqual(&cluster, definition.Cluster)
}

func failedAuthInfoMatches(stored, definition *Context) bool {
	ignoreCertificate := definition.invalidInlineData&invalidClientCertificateData != 0
	ignoreKey := definition.invalidInlineData&invalidClientKeyData != 0

	if !ignoreCertificate && !ignoreKey {
		return definition.AuthInfo == nil || reflect.DeepEqual(stored.AuthInfo, definition.AuthInfo)
	}

	if stored.AuthInfo == nil ||
		(ignoreCertificate && len(stored.AuthInfo.ClientCertificateData) == 0) ||
		(ignoreKey && len(stored.AuthInfo.ClientKeyData) == 0) {
		return false
	}

	authInfo := *stored.AuthInfo
	if ignoreCertificate {
		authInfo.ClientCertificateData = nil
	}

	if ignoreKey {
		authInfo.ClientKeyData = nil
	}

	return reflect.DeepEqual(&authInfo, definition.AuthInfo)
}

// A rewrite can be caught after a context stanza is written but before its
// name is. Such an entry cannot say which of the file's contexts it is, so
// every stored context of that file is kept. Contexts of the other files are
// still reconciled, so one genuinely removed elsewhere is still removed.
func failedFileHasNamelessContext(path string, failed map[string][]*Context) bool {
	if path == "" {
		return false
	}

	for _, definition := range failed[contextClusterID(path, "")] {
		if definition.KubeConfigPath == path && definition.KubeConfigContextName == "" {
			return true
		}
	}

	return false
}

// removeUnloadedContexts removes the stored kubeconfig contexts that are no
// longer defined, or whose definition no longer loads, unless that is only
// because a credential file it needs can't be used yet (see keepStoredContext),
// or because the reload failed to parse that same source context.
func removeUnloadedContexts(
	kubeConfigStore ContextStore,
	stored []*Context,
	source int,
	defined, reloaded map[string]*Context,
	contextErrors []ContextLoadError,
) {
	_ = removeUnloadedContextsContext(
		context.Background(), kubeConfigStore, stored, source, defined, reloaded, contextErrors,
	)
}

func removeUnloadedContextsContext(
	ctx context.Context, kubeConfigStore ContextStore, stored []*Context, source int,
	defined, reloaded map[string]*Context, contextErrors []ContextLoadError,
) error {
	failed := failedContextDefinitions(contextErrors, nil)

	for _, s := range stored {
		if err := ctx.Err(); err != nil {
			return err
		}

		if s.Source != source ||
			(s.Source == DynamicCluster && (s.Internal || s.KubeConfigPath == "")) ||
			reloaded[s.Name] != nil || hasSymlinkLoopError(contextErrors, s.KubeConfigPath) {
			continue
		}

		if failedContextMatchesStored(s, failed) {
			continue
		}

		if d, ok := defined[s.Name]; ok && keepStoredContext(s, d) {
			continue
		}

		if _, err := kubeConfigStore.ReplaceContext(s.Name, s, nil); err != nil {
			logger.Log(logger.LevelError, nil, err, "error removing context")
		}
	}

	return ctx.Err()
}

// hasSymlinkLoopError reports whether path could not be read because it loops.
func hasSymlinkLoopError(contextErrors []ContextLoadError, path string) bool {
	for _, entry := range contextErrors {
		if entry.ContextName == path && isSymlinkLoopError(entry.Error) {
			return true
		}
	}

	return false
}

func isSymlinkLoopError(err error) bool {
	if err == nil {
		return false
	}

	return errors.Is(err, syscall.ELOOP) ||
		errors.Is(err, syscall.Errno(1921)) || // Windows ERROR_CANT_RESOLVE_FILENAME.
		errors.Is(err, syscall.Errno(1142)) || // Windows ERROR_TOO_MANY_LINKS.
		strings.Contains(err.Error(), "too many symlink levels")
}

// loadKubeConfigs loads the contexts of the kubeconfig files, and returns them
// with the contexts the files define, from parseKubeConfig. Both come from one
// read of each file, so a file rewritten in between can't define other
// contexts than were loaded. It fails if a file can't be read or parsed, as
// while it is being rewritten, so a reload then leaves the store unchanged,
// rather than removing the file's contexts, until the next one. Symlink loops
// are isolated to their path so other rejected origins can still be evicted.
func loadKubeConfigs(
	paths string, source int, policy *FilePolicy,
) (loaded, defined []Context, contextErrors []ContextLoadError, err error) {
	if paths == "" {
		return nil, nil, nil, nil
	}

	return loadKubeConfigEntries(kubeConfigPathEntries(paths), source, policy)
}

func loadKubeConfigEntries(
	paths []kubeConfigPathEntry, source int, policy *FilePolicy,
) (loaded, defined []Context, contextErrors []ContextLoadError, err error) {
	return loadKubeConfigEntriesContext(context.Background(), paths, source, policy)
}

func loadKubeConfigEntriesContext(
	ctx context.Context, paths []kubeConfigPathEntry, source int, policy *FilePolicy,
) (loaded, defined []Context, contextErrors []ContextLoadError, err error) {
	for _, entry := range paths {
		if err := ctx.Err(); err != nil {
			return nil, nil, nil, err
		}

		path := entry.path

		data, fileSource, err := policy.ReadFile(path, source)

		if ctx.Err() != nil {
			return nil, nil, nil, ctx.Err()
		}

		if err != nil {
			if errors.Is(err, ErrPersistenceOverlap) || isSymlinkLoopError(err) {
				contextErrors = append(contextErrors, ContextLoadError{ContextName: path, Error: err})
				continue
			}

			return nil, nil, nil, fmt.Errorf("error reading kubeconfig file: %w", err)
		}

		contexts, errs, err := loadContextsFromFileData(data, path, fileSource)
		if err != nil {
			return nil, nil, nil, err
		}

		parsed, err := parseKubeConfig(data, path, fileSource)
		if err != nil {
			return nil, nil, nil, err
		}

		loaded = append(loaded, contexts...)
		defined = append(defined, parsed...)
		contextErrors = append(contextErrors, errs...)
	}

	return loaded, defined, contextErrors, nil
}

// parseKubeConfig returns the contexts the kubeconfig file at path, with the
// contents data, defines, without setting up their proxies, so those whose
// proxy setup fails are included. A context that can't be processed, such as
// one with an invalid api-proxy URL, is included with just its name, so an
// earlier kubeconfig's context of that name doesn't take its place.
func parseKubeConfig(data []byte, path string, source int) ([]Context, error) {
	contexts, contextErrors, err := loadContextsFromData(data, source, true, path)
	if err != nil {
		return nil, err
	}

	for _, contextError := range contextErrors {
		failed := Context{
			Name:                  MakeDNSFriendly(contextError.ContextName),
			KubeConfigContextName: contextError.ContextName,
			Error:                 contextError.Error.Error(),
		}
		if contextError.Context != nil {
			failed = *contextError.Context.Copy()
			failed.Error = contextError.Error.Error()
		}

		contexts = append(contexts, failed)
	}

	for i := range contexts {
		contexts[i].KubeConfigPath = path
	}

	return contexts, nil
}

// parseKubeConfigs returns the contexts defined in the kubeconfig files, as
// parseKubeConfig does, leaving out the files that can't be read or parsed.
func parseKubeConfigs(paths string, source int, policy *FilePolicy) []Context {
	return parseKubeConfigEntries(kubeConfigPathEntries(paths), source, policy)
}

func parseKubeConfigEntries(paths []kubeConfigPathEntry, source int, policy *FilePolicy) []Context {
	var contexts []Context

	for _, entry := range paths {
		path := entry.path

		data, fileSource, err := policy.ReadFile(path, source)
		if err != nil {
			continue
		}

		if parsed, err := parseKubeConfig(data, path, fileSource); err == nil {
			contexts = append(contexts, parsed...)
		}
	}

	return contexts
}

// preferredDefinitions preserves the origin already accepted under a name.
// This includes the last administrator file selected at startup, even if
// its credentials are temporarily missing. For an unowned name the first
// loadable definition wins, or the first failed one if none load.
func preferredDefinitions(
	definitions, loaded []Context, stored []*Context, source int, ignoreFunc shouldBeSkippedFunc,
) map[string]*Context {
	preferred := make(map[string]*Context, len(definitions))

	accepted := make(map[string]bool, len(loaded))
	for i := range loaded {
		if ignoreFunc != nil && ignoreFunc(loaded[i]) {
			continue
		}

		if name, err := storeName(&loaded[i]); err == nil {
			accepted[name] = true
		}
	}

	for _, current := range stored {
		if current.Source != source {
			continue
		}

		for i := range definitions {
			definition := &definitions[i]

			name, err := storeName(definition)
			if err == nil && name == current.Name && definition.KubeConfigPath == current.KubeConfigPath &&
				definition.KubeConfigContextName == current.KubeConfigContextName &&
				(ignoreFunc == nil || !ignoreFunc(*definition)) {
				preferred[name] = definition
				break
			}
		}
	}

	for i := range definitions {
		definition := &definitions[i]
		if ignoreFunc != nil && ignoreFunc(*definition) {
			continue
		}

		name, err := storeName(definition)
		if err != nil || preferred[name] != nil {
			continue
		}

		if !accepted[name] || definitionLoads(definition, loaded) {
			preferred[name] = definition
		}
	}

	return preferred
}

func definitionLoads(definition *Context, loaded []Context) bool {
	for i := range loaded {
		if definition.KubeConfigPath == loaded[i].KubeConfigPath &&
			definition.KubeConfigContextName == loaded[i].KubeConfigContextName {
			return true
		}
	}

	return false
}

// managedFallbackContexts supplies an already configured, persisted context
// when the administrator origin that owned its effective name is removed.
func managedFallbackContexts(
	policy *FilePolicy, source int, stored []*Context, defined map[string]*Context, ignoreFunc shouldBeSkippedFunc,
) map[string]*Context {
	return managedFallbackContextsWanted(policy, managedFallbackWanted(policy, source, stored, defined), ignoreFunc)
}

func managedFallbackWanted(
	policy *FilePolicy, source int, stored []*Context, defined map[string]*Context,
) map[string]bool {
	if source != KubeConfig || len(policy.paths) == 0 || len(policy.administratorPaths) == 0 {
		return nil
	}

	wanted := make(map[string]bool)

	for _, current := range stored {
		if current.Source != source || current.KubeConfigPath == "" || defined[current.Name] != nil ||
			policy.Rejected(current.KubeConfigPath) {
			continue
		}

		for _, administrator := range policy.administratorPaths {
			if sameFilePath(rejectedPathKey(current.KubeConfigPath), rejectedPathKey(administrator)) {
				wanted[current.Name] = true
				break
			}
		}
	}

	return wanted
}

func managedFallbackContextsWanted(
	policy *FilePolicy, wanted map[string]bool, ignoreFunc shouldBeSkippedFunc,
) map[string]*Context {
	if len(wanted) == 0 {
		return nil
	}

	managed := policy.paths[0]
	if _, err := os.Stat(managed); err != nil {
		return nil
	}

	loaded, _, err := policy.loadContextsFromPaths([]string{managed}, DynamicCluster)
	if err != nil {
		return nil
	}

	fallback := make(map[string]*Context)

	for i := range loaded {
		candidate := &loaded[i]

		name, err := storeName(candidate)
		if err == nil && wanted[name] && fallback[name] == nil && (ignoreFunc == nil || !ignoreFunc(*candidate)) {
			fallback[name] = candidate
		}
	}

	return fallback
}

// lastLoaded returns, for each store name, the loaded context of its selected
// definition, if that loaded.
func lastLoaded(loaded []Context, defined map[string]*Context) map[string]*Context {
	reloaded := make(map[string]*Context, len(defined))

	for i := range loaded {
		name, err := storeName(&loaded[i])
		if err != nil {
			continue
		}

		if d, ok := defined[name]; ok && d.KubeConfigPath == loaded[i].KubeConfigPath &&
			d.KubeConfigContextName == loaded[i].KubeConfigContextName {
			reloaded[name] = &loaded[i]
		}
	}

	return reloaded
}

// keepStoredContext reports whether the stored kubeconfig context should be
// kept rather than replaced by, or removed for, its definition, while a
// credential file it needs can't be used yet, as in a remove-and-recreate
// rotation or while the file is rewritten. Its proxy could not set up a
// transport, so this keeps the stored context with its working proxy, and the
// reload when the file changes again replaces it. Only the stored context's
// files are watched, so this needs the definition to be configured the same,
// in the same kubeconfig: then only the files' contents differ. A context with
// any other change, such as a new server or credential file, is replaced, or
// removed if it can't load, so the change applies and its files get watched.
func keepStoredContext(stored, definition *Context) bool {
	return stored.usesPersistedFileTransport() && definition != nil &&
		sameConfig(stored, definition) && credentialFileUnavailable(definition)
}

// sameConfig reports whether the kubeconfig contexts stored and reloaded are
// configured the same, from the same kubeconfig, so that only the contents of
// the files they reference can differ.
func sameConfig(stored, reloaded *Context) bool {
	return stored.KubeConfigPath == reloaded.KubeConfigPath &&
		reflect.DeepEqual(stored.Cluster, reloaded.Cluster) &&
		reflect.DeepEqual(stored.AuthInfo, reloaded.AuthInfo) &&
		reflect.DeepEqual(stored.KubeContext, reloaded.KubeContext)
}

// ExistingKubeConfigPaths drops the watched paths that do not exist on disk.
// A watched kubeconfig file can be deleted or not created yet, and the watcher
// treats that as a file with no contexts rather than as a load error.
func ExistingKubeConfigPaths(paths string) string {
	existing, _ := kubeConfigPathExistence(paths)
	return strings.Join(existing, string(os.PathListSeparator))
}

func kubeConfigPathExistence(paths string) (existing []string, missing []kubeConfigPathEntry) {
	present, missing := kubeConfigEntryExistence(kubeConfigPathEntries(paths))
	for _, entry := range present {
		existing = append(existing, entry.raw)
	}

	return existing, missing
}

func kubeConfigEntryExistence(paths []kubeConfigPathEntry) (existing, missing []kubeConfigPathEntry) {
	for _, entry := range paths {
		if _, err := os.Stat(entry.path); errors.Is(err, fs.ErrNotExist) {
			missing = append(missing, entry)
			continue
		}

		existing = append(existing, entry)
	}

	return existing, missing
}

func kubeConfigEntryList(paths []kubeConfigPathEntry) string {
	raw := make([]string, 0, len(paths))
	for _, entry := range paths {
		raw = append(raw, entry.raw)
	}

	return strings.Join(raw, string(os.PathListSeparator))
}

// credentialPaths returns the absolute paths of the credential/certificate
// files the context references.
func credentialPaths(ctx *Context) []string {
	if ctx.AuthInfo == nil {
		return nil
	}

	var paths []string

	for _, relPath := range []string{ctx.AuthInfo.ClientCertificate, ctx.AuthInfo.ClientKey, ctx.AuthInfo.TokenFile} {
		if absPath, ok := credentialPath(ctx, relPath); ok {
			paths = append(paths, absPath)
		}
	}

	return paths
}

// credentialPath returns the absolute path of a credential file the context
// references, resolved against the directory of its kubeconfig.
func credentialPath(ctx *Context, relPath string) (string, bool) {
	if relPath == "" {
		return "", false
	}

	absPath := relPath
	if !filepath.IsAbs(relPath) && ctx.KubeConfigPath != "" {
		origin, err := absolutePathWithoutCleaning(ctx.KubeConfigPath)
		if err != nil {
			return "", false
		}

		parent, _ := splitParentPathWithoutCleaning(origin)
		if parent, err = resolvedKubeconfigParent(parent); err != nil {
			return "", false
		}

		absPath, err = credentialReferencePath(parent, relPath)
		if err != nil {
			return "", false
		}
	}

	absPath, err := absolutePathWithoutCleaning(absPath)

	return absPath, err == nil
}

func credentialReferencePath(parent, reference string) (string, error) {
	raw := joinPathWithoutCleaning(parent, reference)
	if !hasSymlinkParentTraversal(raw) {
		return filepath.Join(parent, reference), nil
	}

	refParent, base := splitParentPathWithoutCleaning(raw)
	if resolved, err := resolveExistingAncestor(refParent); err != nil {
		return "", err
	} else {
		return joinPathWithoutCleaning(resolved, base), nil
	}
}

// credentialFileUnavailable reports whether a credential file the context
// needs can't be used: it is missing, can't be read, or is empty, as while it
// is being rewritten, or it holds a client certificate or key that doesn't
// match the other, as between writing one and the other in a rotation. A token
// file is not needed when the context also has an inline token, which
// client-go uses when the file can't be read. Client certificate and key files
// that are empty or don't match are fine for a context with an API proxy,
// which doesn't use them.
func credentialFileUnavailable(ctx *Context) bool {
	needed := ctx
	apiProxy, apiProxyErr := ctx.APIProxy()

	if ctx.AuthInfo != nil && ctx.AuthInfo.Token != "" && ctx.AuthInfo.TokenFile != "" {
		authInfo := *ctx.AuthInfo
		authInfo.TokenFile = ""
		needed = &Context{AuthInfo: &authInfo, KubeConfigPath: ctx.KubeConfigPath}
	}

	for _, path := range credentialPaths(needed) {
		data, err := os.ReadFile(filepath.Clean(path))
		if err != nil {
			return true
		}

		unusedTLSFile := false

		if apiProxyErr == nil && apiProxy != nil && needed.AuthInfo != nil {
			if relCertPath, certOK := credentialPath(needed, needed.AuthInfo.ClientCertificate); certOK &&
				relCertPath == path {
				unusedTLSFile = true
			}

			if relKeyPath, keyOK := credentialPath(needed, needed.AuthInfo.ClientKey); keyOK &&
				relKeyPath == path {
				unusedTLSFile = true
			}
		}

		if len(bytes.TrimSpace(data)) == 0 && !unusedTLSFile {
			return true
		}
	}

	if apiProxyErr == nil && apiProxy != nil {
		return false
	}

	return clientKeyPairMismatched(ctx)
}

// clientKeyPairMismatched reports whether the context's client certificate and
// key, at least one of them read from a file, don't form a key pair. Like
// client-go, it takes inline data over a file.
func clientKeyPairMismatched(ctx *Context) bool {
	if ctx.AuthInfo == nil || (ctx.AuthInfo.ClientCertificate == "" && ctx.AuthInfo.ClientKey == "") {
		return false
	}

	read := func(data []byte, relPath string) []byte {
		if len(data) > 0 {
			return data
		}

		path, ok := credentialPath(ctx, relPath)
		if !ok {
			return nil
		}

		data, _ = os.ReadFile(filepath.Clean(path))

		return data
	}

	certPEM := read(ctx.AuthInfo.ClientCertificateData, ctx.AuthInfo.ClientCertificate)
	keyPEM := read(ctx.AuthInfo.ClientKeyData, ctx.AuthInfo.ClientKey)

	if len(certPEM) == 0 || len(keyPEM) == 0 {
		return false
	}

	_, err := tls.X509KeyPair(certPEM, keyPEM)

	return err != nil
}

// getReferencedCredentialPaths retrieves external credential/certificate files
// referenced in KubeConfig and persisted DynamicCluster contexts in the store.
func getReferencedCredentialPaths(kubeConfigStore ContextStore, source int) []string {
	contexts, err := kubeConfigStore.GetContexts()
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "watcher: error getting contexts to extract credential paths")
		return nil
	}

	var paths []string

	for _, ctx := range contexts {
		if ctx.Source != source || !watchesContextCredentials(ctx) {
			continue
		}

		for _, absPath := range credentialPaths(ctx) {
			if !slices.Contains(paths, absPath) {
				paths = append(paths, absPath)
			}
		}
	}

	return paths
}

// watchesContextCredentials excludes transient and internal dynamic contexts.
func watchesContextCredentials(ctx *Context) bool {
	return ctx.Source == KubeConfig ||
		(ctx.Source == DynamicCluster && !ctx.Internal && ctx.KubeConfigPath != "")
}

// normalizedWatchPath retains raw policy origins alongside one filesystem watch target.
type normalizedWatchPath struct {
	// path is the cleaned or symlink-resolved filesystem watch target.
	path string
	// origins are raw configured paths whose rejection state applies to path.
	origins []string
}

// normalizePaths resolves filesystem semantics while retaining raw policy origins.
func normalizePaths(desiredPaths []string) []normalizedWatchPath {
	normalizedDesired := make([]normalizedWatchPath, 0, len(desiredPaths))

	seen := make(map[string]int, len(desiredPaths))
	for _, p := range desiredPaths {
		if p == "" {
			continue
		}

		origin, err := absolutePathWithoutCleaning(p)
		if err != nil {
			logger.Log(logger.LevelError, map[string]string{logFieldPath: p}, err, "getting absolute path")
			continue
		}

		if watchOriginLoops(origin) {
			continue
		}

		absPath := filepath.Clean(origin)
		if hasSymlinkParentTraversal(origin) {
			resolved, ok, err := resolvedPathLocation(origin)
			if err != nil {
				logger.Log(logger.LevelError, map[string]string{logFieldPath: p}, err, "resolving watch path")
				continue
			}

			if !ok {
				continue
			}

			absPath = resolved
		} else if target, err := deepWatchTarget(absPath); err != nil {
			logger.Log(logger.LevelError, map[string]string{logFieldPath: p}, err, "resolving watch path")
			continue
		} else if target != "" {
			absPath = target
		}

		if index, ok := seen[absPath]; ok {
			normalizedDesired[index].origins = append(
				normalizedDesired[index].origins, origin,
			)

			continue
		}

		seen[absPath] = len(normalizedDesired)
		normalizedDesired = append(normalizedDesired, normalizedWatchPath{
			path: absPath, origins: []string{origin},
		})
	}

	return normalizedDesired
}

// deepWatchTarget resolves a chain before handing it to fsnotify. Darwin's
// watcher follows only one link itself; the OS may also have a lower symlink
// limit than our resolver. Keep simple symlink watch names unchanged.
func deepWatchTarget(path string) (string, error) {
	info, err := os.Lstat(path)
	if err != nil || info.Mode()&os.ModeSymlink == 0 {
		return "", nil
	}

	link, err := os.Readlink(path)
	if err != nil {
		return "", err
	}

	if !filepath.IsAbs(link) {
		link = symlinkTargetPath(filepath.Dir(path), link)
	}

	if info, err = os.Lstat(link); err == nil && info.Mode()&os.ModeSymlink == 0 {
		return "", nil
	}

	return resolveExistingAncestor(path)
}

// watchedPaths returns the kubeconfig files plus the credential files their
// contexts reference. Those of the contexts defined in the files are included,
// as a context whose proxy can't be set up, as one with an API proxy while its
// token file is missing, is not stored, but loads once the file exists.
func watchedPathEntries(
	kubeConfigStore ContextStore, paths []kubeConfigPathEntry, source int, policy *FilePolicy,
) []string {
	var watched []string
	for _, entry := range paths {
		watched = append(watched, entry.path)
	}

	watched = append(watched, getReferencedCredentialPaths(kubeConfigStore, source)...)

	existing, _ := kubeConfigEntryExistence(paths)

	readable := make([]kubeConfigPathEntry, 0, len(existing))
	for _, entry := range existing {
		if !watchOriginLoops(entry.path) {
			readable = append(readable, entry)
		}
	}

	defined := parseKubeConfigEntries(readable, source, policy)
	for i := range defined {
		if watchesContextCredentials(&defined[i]) {
			watched = append(watched, credentialPaths(&defined[i])...)
		}
	}

	return watched
}

// updateWatcherPaths registers desired paths to be watched and deregisters stale ones.
// It reports whether any path was newly added, re-added because it now
// resolves to a different file, or dropped because it is gone. A missing file
// is skipped and is added once it exists.
func updateWatcherPaths(watcher *fileWatcher, desiredPaths []string) bool {
	normalizedPaths := normalizePaths(desiredPaths)
	changed := updateWatcherOrigins(watcher, desiredPaths)

	watchPaths := make([]string, len(normalizedPaths))
	for i := range normalizedPaths {
		watchPaths[i] = normalizedPaths[i].path
	}

	if pruneWatcherPaths(watcher, watchPaths) {
		changed = true
	}

	for _, desired := range normalizedPaths {
		if updated := updateWatcherPath(watcher, desired); updated {
			changed = true
		}
	}

	return changed
}

// updateWatcherOrigins detects retargets even when another origin already
// watches the new target, or a simple symlink is watched under its own name.
func updateWatcherOrigins(watcher *fileWatcher, desired []string) bool {
	current := make(map[string]string, len(desired))
	for _, path := range desired {
		if path == "" {
			continue
		}

		origin, err := absolutePathWithoutCleaning(path)
		if err != nil {
			continue
		}

		var target string

		if !watchOriginLoops(origin) {
			var err error

			target, _, err = resolvedPathLocation(origin)
			if err != nil {
				target = ""
			}
		}

		current[origin] = target
	}

	changed := false

	for origin, target := range watcher.origins {
		if next, ok := current[origin]; !ok || next != target {
			changed = true
		}
	}

	watcher.origins = current

	return changed
}

// watchOriginLoops detects a leaf symlink cycle without walking its parents
// repeatedly on platforms where filesystem symlink checks are expensive.
func watchOriginLoops(path string) bool {
	if hasParentPathComponent(path) {
		return false
	}

	seen := make(map[string]bool)

	for range 41 {
		key := canonicalFilePath(filepath.Clean(path))
		if seen[key] {
			return true
		}

		seen[key] = true

		info, err := os.Lstat(path)
		if err != nil || info.Mode()&os.ModeSymlink == 0 {
			return false
		}

		target, err := os.Readlink(path)
		if err != nil || hasParentPathComponent(target) {
			return false
		}

		if !filepath.IsAbs(target) {
			target = symlinkTargetPath(filepath.Dir(path), target)
		}

		path = target
	}

	return false
}

// pruneWatcherPaths removes obsolete files and blocked paths that were never watched.
func pruneWatcherPaths(watcher *fileWatcher, desired []string) bool {
	changed := false

	for path := range watcher.files {
		if !slices.Contains(desired, path) {
			watcher.unwatch(path)

			changed = true
		}
	}

	for path := range watcher.blocked {
		if !slices.Contains(desired, path) {
			delete(watcher.blocked, path)
		}
	}

	return changed
}

func updateWatcherPath(watcher *fileWatcher, desired normalizedWatchPath) bool {
	absPath := desired.path
	blocked, changed := syncBlockedWatch(watcher, absPath, desired.origins)

	if blocked {
		return changed
	}

	info, err := os.Stat(absPath)
	if err != nil {
		// Don't keep a stale watch on a file that is gone or unreadable.
		if _, ok := watcher.files[absPath]; ok {
			watcher.unwatch(absPath)

			changed = true
		}

		delete(watcher.blocked, absPath)

		if !errors.Is(err, fs.ErrNotExist) {
			logger.Log(logger.LevelError, map[string]string{logFieldPath: absPath}, err, "stat path")
		}

		return changed
	}

	// Compare file identities: fsnotify omits paths sharing another path's watch.
	if watched, ok := watcher.files[absPath]; ok && os.SameFile(watched, info) && watcher.watches(info) {
		return changed
	}

	_ = watcher.Remove(absPath)

	if err := watcher.Add(absPath); err != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldPath: absPath}, err, "adding path to watcher")
		return changed
	}

	watcher.files[absPath] = info

	return true
}

// syncBlockedWatch updates the remembered rejection state for absPath and all
// raw origins. It reports both current blocking and whether reconciliation
// must reload contexts.
func syncBlockedWatch(
	watcher *fileWatcher, absPath string, origins []string,
) (blocked, changed bool) {
	blocked = true

	for _, origin := range origins {
		if !watcher.policy.Rejected(origin) {
			blocked = false

			break
		}
	}

	if len(origins) == 0 {
		blocked = watcher.policy.Rejected(absPath)
	}

	previous := watcher.blocked[absPath]
	changed = previous != blocked

	if blocked {
		if _, ok := watcher.files[absPath]; ok {
			watcher.unwatch(absPath)

			changed = true
		}

		watcher.blocked[absPath] = true
	} else {
		delete(watcher.blocked, absPath)
	}

	return blocked, changed
}
