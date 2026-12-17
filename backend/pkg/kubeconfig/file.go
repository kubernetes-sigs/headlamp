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
	"context"
	"errors"
	"fmt"
	"github.com/gofrs/flock"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"io"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	timeoutForLock       = 30 * time.Second
	kubeConfigLockSuffix = ".headlamp-lock"
)

// ErrKubeconfigHardLink indicates that atomic replacement would detach a linked kubeconfig alias.
var ErrKubeconfigHardLink = errors.New("kubeconfig has multiple hard links and cannot be replaced atomically")

var ErrKubeconfigCommitted = errors.New("kubeconfig change committed before durability failure")

// ErrKubeconfigPublicationFailed reports that a committed file change could
// not be published to the caller's in-memory state. Restoration may itself
// have encountered a durability error, but the publication did not succeed.
var ErrKubeconfigPublicationFailed = errors.New("kubeconfig publication failed")

var (
	kubeConfigOperationLocks sync.Map
	kubeConfigOperationMu    sync.Mutex
	clientGoOwnedLocks       sync.Map
)

type kubeConfigOperationLock struct {
	gate chan struct{}
	refs int
}

// clientGoKubeconfigLockKey identifies the physical .lock entry, not the
// kubeconfig symlink target: client-go can lock either spelling.
func clientGoKubeconfigLockKey(path string) string {
	_, key := clientGoKubeconfigLockLocation(path)

	return key
}

// clientGoKubeconfigLockLocation pins the physical lock path and ownership key
// together so later symlink changes cannot redirect cleanup to another file.
func clientGoKubeconfigLockLocation(path string) (string, string) {
	lockPath := path + ".lock"
	if parent, err := resolvedKubeConfigLockPath(filepath.Dir(lockPath)); err == nil {
		lockPath = filepath.Join(parent, filepath.Base(lockPath))
	}

	return lockPath, canonicalFilePath(lockPath)
}

func ownsClientGoKubeconfigLock(path string) bool {
	_, ok := clientGoOwnedLocks.Load(clientGoKubeconfigLockKey(path))

	return ok
}

// withKubeConfigLocks orders in-process reload publication with writes without
// requiring read-only kubeconfig directories to support a writable lock file.
func withKubeConfigLocks(paths string, action func() error) error {
	return withKubeConfigPaths(splitKubeConfigPath(paths), action)
}

func withKubeConfigPaths(configPaths []string, action func() error) error {
	return withKubeConfigPathsContext(context.Background(), configPaths, action)
}

func withKubeConfigPathsContext(ctx context.Context, configPaths []string, action func() error) error {
	if err := ctx.Err(); err != nil {
		return err
	}

	configPaths = slices.Clone(configPaths)
	for index, path := range configPaths {
		absolute, err := kubeConfigLockPath(path)
		if err != nil {
			return err
		}

		configPaths[index] = canonicalFilePath(absolute)
	}

	slices.Sort(configPaths)
	configPaths = slices.Compact(configPaths)

	var held []string
	defer func() {
		for i := len(held) - 1; i >= 0; i-- {
			releaseKubeConfigOperationLock(held[i])
		}
	}()

	for _, path := range configPaths {
		lock := referenceKubeConfigOperationLock(path)
		select {
		case lock.gate <- struct{}{}:
			held = append(held, path)
		case <-ctx.Done():
			unreferenceKubeConfigOperationLock(path)
			return ctx.Err()
		}
	}

	if err := ctx.Err(); err != nil {
		return err
	}

	return action()
}

func referenceKubeConfigOperationLock(path string) *kubeConfigOperationLock {
	kubeConfigOperationMu.Lock()
	defer kubeConfigOperationMu.Unlock()

	value, ok := kubeConfigOperationLocks.Load(path)
	if !ok {
		value, _ = kubeConfigOperationLocks.LoadOrStore(path, &kubeConfigOperationLock{gate: make(chan struct{}, 1)})
	}

	lock := value.(*kubeConfigOperationLock)
	lock.refs++

	return lock
}

func unreferenceKubeConfigOperationLock(path string) {
	kubeConfigOperationMu.Lock()
	defer kubeConfigOperationMu.Unlock()

	value, _ := kubeConfigOperationLocks.Load(path)
	lock := value.(*kubeConfigOperationLock)
	lock.refs--

	if lock.refs == 0 {
		kubeConfigOperationLocks.Delete(path)
	}
}

func releaseKubeConfigOperationLock(path string) {
	kubeConfigOperationMu.Lock()
	value, _ := kubeConfigOperationLocks.Load(path)
	lock := value.(*kubeConfigOperationLock)
	<-lock.gate
	kubeConfigOperationMu.Unlock()
	unreferenceKubeConfigOperationLock(path)
}

// kubeConfigLockPath unifies equivalent symlinked paths for in-process mutexes.
func kubeConfigLockPath(path string) (string, error) {
	resolved, err := resolvedKubeConfigLockPath(path)
	if err != nil {
		return "", err
	}

	return canonicalFilePath(resolved), nil
}

// resolvedKubeConfigLockPath preserves the resolved spelling used for on-disk locks.
func resolvedKubeConfigLockPath(path string) (string, error) {
	absolute, err := absolutePathWithoutCleaning(path)
	if err != nil {
		return "", err
	}

	return resolveExistingAncestor(absolute)
}

// withManagedKubeConfigReadLocks coordinates persisted startup and watcher reads
// with writers in other processes. Administrator directories need not be writable.
func withManagedKubeConfigReadLocks(paths string, source int, action func() error) error {
	return withManagedKubeConfigReadLocksContext(context.Background(), paths, source, action)
}

func withManagedKubeConfigReadLocksContext(ctx context.Context, paths string, source int, action func() error) error {
	if source != DynamicCluster {
		return action()
	}

	var held []*flock.Flock
	defer func() {
		for _, lock := range held {
			if err := lock.Unlock(); err != nil {
				logger.Log(logger.LevelError, nil, err, "unlocking managed kubeconfig reader")
			}
		}
	}()

	for _, path := range splitKubeConfigPath(paths) {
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

// lockKubeConfigFile acquires an exclusive Headlamp file lock, blocking up to
// the deadline in ctx. It returns whether the lock was acquired, the flock
// handle (so the caller can unlock), and any error.
func lockKubeConfigFile(ctx context.Context, configPath string) (bool, *flock.Flock, error) {
	if configPath == "" {
		return false, nil, fmt.Errorf("kubeconfig path is empty")
	}

	resolved, err := resolvedKubeConfigLockPath(configPath)
	if err != nil {
		return false, nil, err
	}

	lockPath := resolved + kubeConfigLockSuffix
	fileLock := flock.New(lockPath)
	locked, err := fileLock.TryLockContext(ctx, time.Second)

	return locked, fileLock, err
}

// ModifyConfigFile holds the shared file lock across loading, modifying, writing
// and publishing the committed kubeconfig to optional callbacks.
func ModifyConfigFile(
	path string, modify func(*clientcmdapi.Config) error, committed ...func(*clientcmdapi.Config) error,
) error {
	return withKubeConfigPaths([]string{path}, func() error {
		return modifyConfigFile(path, modify, committed...)
	})
}

func withClientGoKubeconfigLock(path string, action func() error) error {
	unlock, err := acquireClientGoKubeconfigLocks(path, true)
	if err != nil {
		return err
	}
	defer unlock()

	return action()
}

func clientGoKubeconfigLockPaths(path string) ([]string, error) {
	paths := []string{path}
	if resolved, err := resolvedKubeConfigLockPath(path); err == nil {
		paths = append(paths, resolved)
	} else {
		return nil, err
	}

	var unique []string

	seen := make(map[string]bool, len(paths))
	for _, candidate := range paths {
		key := clientGoKubeconfigLockKey(candidate)
		if !seen[key] {
			seen[key] = true

			unique = append(unique, candidate)
		}
	}

	slices.SortFunc(unique, func(a, b string) int {
		return strings.Compare(clientGoKubeconfigLockKey(a), clientGoKubeconfigLockKey(b))
	})

	return unique, nil
}

// acquireClientGoKubeconfigLocks coordinates both the spelling passed to
// client-go and the resolved target used by rollback. Only physical entries we
// created are marked owned, and failure releases all entries acquired so far.
func acquireClientGoKubeconfigLocks(path string, wait bool) (func(), error) {
	paths, err := clientGoKubeconfigLockPaths(path)
	if err != nil {
		return nil, err
	}

	type lockEntry struct {
		path string
		key  string
	}

	var held []lockEntry

	unlock := func() {
		for i := len(held) - 1; i >= 0; i-- {
			entry := held[i]
			_ = os.Remove(entry.path)
			clientGoOwnedLocks.Delete(entry.key)
		}

		held = nil
	}

	deadline := time.Now().Add(timeoutForLock)

	for _, entry := range paths {
		lockPath, key := clientGoKubeconfigLockLocation(entry)
		if _, owned := clientGoOwnedLocks.Load(key); owned {
			continue
		}

		for {
			//nolint:gosec // Backend-selected kubeconfig lock.
			file, err := os.OpenFile(lockPath, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
			if err == nil {
				closeErr := file.Close()
				if closeErr != nil {
					_ = os.Remove(lockPath)

					unlock()

					return nil, closeErr
				}

				clientGoOwnedLocks.Store(key, struct{}{})
				held = append(held, lockEntry{path: lockPath, key: key})

				break
			}

			if !wait || !errors.Is(err, os.ErrExist) || time.Now().After(deadline) {
				unlock()
				return nil, fmt.Errorf("locking kubeconfig rollback at %q: %w", lockPath, err)
			}

			time.Sleep(100 * time.Millisecond)
		}
	}

	return unlock, nil
}

func lockRollbackKubeconfig(path string) (func(), error) {
	return acquireClientGoKubeconfigLocks(path, false)
}

type atomicWriteOps struct {
	// createTemp creates an initially restricted staging file in dir.
	createTemp func(dir, pattern string, metadata fileMetadata) (*os.File, error)
	// write writes data to the staged file and reports the byte count.
	write func(file *os.File, data []byte) (int, error)
	// applyMetadata applies the captured target metadata to the staged file.
	applyMetadata func(file *os.File, metadata fileMetadata) error
	// secureStaging restricts inherited access before data is written.
	secureStaging func(file *os.File, name string, metadata fileMetadata) error
	// sync flushes staged file data and metadata.
	sync func(file *os.File) error
	// close closes the staged descriptor after it is synced.
	close func(file *os.File) error
	// install atomically creates target without replacing an existing entry.
	install func(oldpath, newpath string, beforeInstall func() error) error
	// rename atomically replaces target and validates the transaction around it.
	rename func(oldpath, newpath string, beforeReplace func() error) error
	// remove deletes a staged or retained path.
	remove func(name string) error
	// syncDirectory makes namespace changes durable.
	syncDirectory func(path string) error
	// cleanupTemp removes platform staging containers after the file is gone.
	cleanupTemp func(path string) error
}

func defaultAtomicWriteOps() atomicWriteOps {
	return atomicWriteOps{
		createTemp:    createStagingFile,
		write:         func(file *os.File, data []byte) (int, error) { return file.Write(data) },
		applyMetadata: applyFileMetadata,
		secureStaging: secureStagingFile,
		sync:          func(file *os.File) error { return file.Sync() },
		close:         func(file *os.File) error { return file.Close() },
		install:       installFileWithoutReplacement,
		rename:        replaceFileAtomically,
		remove:        os.Remove,
		syncDirectory: syncKubeconfigDirectory,
		cleanupTemp:   cleanupStagingFile,
	}
}

// modifyConfigFile is ModifyConfigFile for callers already holding the
// in-process lock for path. It takes the cross-process file lock itself.
func modifyConfigFile(
	path string, modify func(*clientcmdapi.Config) error, committed ...func(*clientcmdapi.Config) error,
) error {
	lockCtx, cancel := context.WithTimeout(context.Background(), timeoutForLock)
	defer cancel()

	locked, fileLock, err := lockKubeConfigFile(lockCtx, path)
	if err == nil && locked {
		defer func() {
			if unlockErr := fileLock.Unlock(); unlockErr != nil {
				logger.Log(logger.LevelError, nil, unlockErr, "unlocking kubeconfig file")
			}
		}()
	}

	if err != nil || !locked {
		if err == nil {
			err = fmt.Errorf("failed to acquire file lock for %q within %s", path, timeoutForLock)
		}

		return fmt.Errorf("locking kubeconfig file %q: %w", path, err)
	}

	config, err := clientcmd.LoadFromFile(path)
	if err != nil {
		return err
	}

	original := config.DeepCopy()

	if err := modify(config); err != nil {
		return err
	}

	if err := clientcmd.WriteToFile(*config, path); err != nil {
		return err
	}

	for _, publish := range committed {
		if err := publish(config); err != nil {
			rollbackErr := clientcmd.WriteToFile(*original, path)
			if rollbackErr != nil {
				return errors.Join(err, fmt.Errorf("rolling back kubeconfig: %w", rollbackErr))
			}

			return err
		}
	}

	return nil
}

func runFileCheck(check func(*os.File) error, file *os.File) error {
	if check == nil {
		return nil
	}

	return check(file)
}

func checkPathWithOpenedFile(path string, check func(*os.File) error) error {
	if check == nil {
		return nil
	}

	file, err := os.Open(path) //nolint:gosec // Backend-selected kubeconfig path.
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()

	return check(file)
}

func writeFileAtomically(
	targetPath string, data []byte, metadata fileMetadata, ops atomicWriteOps, beforeRename func() error,
) error {
	_, err := writeFileAtomicallyWithIdentity(
		targetPath, data, metadata, ops, beforeRename, false,
	)

	return err
}

func writeFileAtomicallyWithIdentity(
	targetPath string, data []byte, metadata fileMetadata, ops atomicWriteOps,
	beforeRename func() error, noReplace bool,
) (os.FileInfo, error) {
	tmpFile, err := ops.createTemp(
		filepath.Dir(targetPath), ".headlamp-kubeconfig-*.tmp", metadata,
	)
	if err != nil {
		return nil, fmt.Errorf("creating staged kubeconfig: %w", err)
	}

	tmpPath := tmpFile.Name()
	closed := false
	committed := false

	defer func() {
		if !closed {
			_ = ops.close(tmpFile)
		}

		if !committed {
			_ = ops.remove(tmpPath)
		}

		_ = ops.cleanupTemp(tmpPath)
	}()

	if err := ops.secureStaging(tmpFile, tmpPath, metadata); err != nil {
		return nil, fmt.Errorf("securing staged kubeconfig: %w", err)
	}

	if err := writeAndSyncTempFile(tmpFile, data, ops); err != nil {
		return nil, err
	}

	if err := ops.applyMetadata(tmpFile, metadata); err != nil {
		return nil, fmt.Errorf("preserving staged kubeconfig metadata: %w", err)
	}

	if err := syncStagedMetadata(tmpFile, ops); err != nil {
		return nil, err
	}

	stagedInfo, err := tmpFile.Stat()
	if err != nil {
		return nil, fmt.Errorf("capturing staged kubeconfig identity: %w", err)
	}

	identityProbe, err := tmpFile.Stat()
	if err != nil || !os.SameFile(stagedInfo, identityProbe) {
		return nil, fmt.Errorf("freezing staged kubeconfig identity: %w", err)
	}

	closed = true

	if err := ops.close(tmpFile); err != nil {
		return nil, fmt.Errorf("closing staged kubeconfig: %w", err)
	}

	beforeNamespaceChange := func() error {
		if err := validateStagingEntry(tmpPath, stagedInfo); err != nil {
			return err
		}

		if beforeRename != nil {
			return beforeRename()
		}

		return nil
	}

	if noReplace {
		if err := ops.install(tmpPath, targetPath, beforeNamespaceChange); err != nil {
			return nil, fmt.Errorf("installing kubeconfig %q without replacement: %w", targetPath, err)
		}
		committed = true

		if err := ops.syncDirectory(filepath.Dir(targetPath)); err != nil {
			return stagedInfo, errors.Join(
				ErrKubeconfigCommitted,
				fmt.Errorf("syncing kubeconfig directory after installation: %w", err),
			)
		}

		return stagedInfo, nil
	}

	var replacementErr error
	if err := ops.rename(tmpPath, targetPath, beforeNamespaceChange); err != nil {
		replacementErr = fmt.Errorf("replacing kubeconfig %q: %w", targetPath, err)

		if !confirmedReplacement(targetPath, stagedInfo, err) {
			if errors.Is(err, ErrKubeconfigCommitted) {
				committed = true

				return stagedInfo, replacementErr
			}

			return nil, replacementErr
		}
	}

	if err := finalizeFileReplacement(targetPath, stagedInfo, metadata, ops); err != nil {
		return stagedInfo, errors.Join(
			replacementErr, ErrKubeconfigCommitted,
			fmt.Errorf("finalizing kubeconfig replacement: %w", err),
		)
	}

	if err := ops.syncDirectory(filepath.Dir(targetPath)); err != nil {
		return stagedInfo, errors.Join(
			replacementErr, ErrKubeconfigCommitted,
			fmt.Errorf("syncing kubeconfig directory after replacement: %w", err),
		)
	}

	committed = true

	return stagedInfo, replacementErr
}

func confirmedReplacement(path string, staged os.FileInfo, err error) bool {
	if !errors.Is(err, ErrKubeconfigCommitted) || errors.Is(err, ErrKubeconfigPublicationFailed) {
		return false
	}

	current, statErr := os.Stat(path)

	return statErr == nil && os.SameFile(current, staged)
}

func syncStagedMetadata(file *os.File, ops atomicWriteOps) error {
	if err := ops.sync(file); err != nil {
		return fmt.Errorf("syncing staged kubeconfig metadata: %w", err)
	}

	return nil
}

func validateStagingEntry(path string, expected os.FileInfo) error {
	info, err := os.Lstat(path)
	if err != nil {
		return fmt.Errorf("checking staged kubeconfig entry: %w", err)
	}

	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("staged kubeconfig entry %q became a symlink", path)
	}

	if !os.SameFile(info, expected) ||
		info.Size() != expected.Size() ||
		!info.ModTime().Equal(expected.ModTime()) {
		return fmt.Errorf("staged kubeconfig entry %q changed during modification", path)
	}

	return nil
}

func writeAndSyncTempFile(tmpFile *os.File, data []byte, ops atomicWriteOps) error {
	n, err := ops.write(tmpFile, data)
	if err != nil {
		return fmt.Errorf("writing staged kubeconfig: %w", err)
	}

	if n != len(data) {
		return fmt.Errorf("short write to staged kubeconfig: wrote %d of %d bytes: %w", n, len(data), io.ErrShortWrite)
	}

	if err := ops.sync(tmpFile); err != nil {
		return fmt.Errorf("syncing staged kubeconfig: %w", err)
	}

	return nil
}

func validateFileIdentity(path string, expected os.FileInfo) error {
	current, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("kubeconfig path changed during modification: %w", err)
	}

	if !os.SameFile(current, expected) ||
		current.Size() != expected.Size() ||
		!current.ModTime().Equal(expected.ModTime()) {
		return fmt.Errorf("kubeconfig path %q changed during modification", path)
	}

	return nil
}

func validateFileMetadata(path string, expected fileMetadata) error {
	file, err := os.Open(path) //nolint:gosec // Backend-selected persistence path.
	if err != nil {
		return fmt.Errorf("checking kubeconfig access metadata: %w", err)
	}
	defer func() { _ = file.Close() }()

	info, err := file.Stat()
	if err != nil {
		return fmt.Errorf("checking kubeconfig access metadata: %w", err)
	}

	current, err := captureFileMetadata(file, info)
	if err != nil {
		return fmt.Errorf("checking kubeconfig access metadata: %w", err)
	}

	if !equalFileMetadata(current, expected) {
		return fmt.Errorf("kubeconfig path %q access metadata changed during modification", path)
	}

	return nil
}

// withKubeConfigFileLock serializes file reads, writes, and publication across processes.
func withKubeConfigFileLock(path string, action func() error) error {
	lockCtx, cancel := context.WithTimeout(context.Background(), timeoutForLock)
	defer cancel()

	locked, fileLock, err := lockKubeConfigFile(lockCtx, path)
	if err == nil && locked {
		defer func() {
			if unlockErr := fileLock.Unlock(); unlockErr != nil {
				logger.Log(logger.LevelError, nil, unlockErr, "unlocking kubeconfig file")
			}
		}()
	}

	if err != nil || !locked {
		if err == nil {
			err = fmt.Errorf("failed to acquire file lock for %q within %s", path, timeoutForLock)
		}

		return fmt.Errorf("locking kubeconfig file %q: %w", path, err)
	}

	return action()
}

// WriteToFile writes the given config to the kubeconfig file.
// If the config file already exists, the new config is merged into it.
func WriteToFile(config clientcmdapi.Config, path string) error {
	return writeToFile(config, path, false)
}

// ErrKubeconfigEntryExists reports that a non-replacing import would overwrite
// an existing cluster, user, or context definition.
var ErrKubeconfigEntryExists = errors.New("kubeconfig entry already exists")

// WriteToFileIfAbsent merges only entries that do not already exist.
func WriteToFileIfAbsent(config clientcmdapi.Config, path string) error {
	return writeToFile(config, path, true)
}

// namespaceConflictingKubeconfigEntries renames incoming clusters and users
// whose names exist in existing, updating incoming contexts to match, so an
// import cannot replace stored credentials. It returns
// ErrKubeconfigEntryExists when an incoming context name already exists.
func namespaceConflictingKubeconfigEntries(
	incoming, existing *clientcmdapi.Config,
) error {
	clusterRenames := map[string]string{}

	for name, cluster := range incoming.Clusters {
		if _, found := existing.Clusters[name]; !found {
			continue
		}

		replacement := availableKubeconfigEntryName(
			name, existing.Clusters, incoming.Clusters)
		delete(incoming.Clusters, name)
		incoming.Clusters[replacement] = cluster
		clusterRenames[name] = replacement
	}

	authRenames := map[string]string{}

	for name, authInfo := range incoming.AuthInfos {
		if _, found := existing.AuthInfos[name]; !found {
			continue
		}

		replacement := availableKubeconfigEntryName(
			name, existing.AuthInfos, incoming.AuthInfos)
		delete(incoming.AuthInfos, name)
		incoming.AuthInfos[replacement] = authInfo
		authRenames[name] = replacement
	}

	for name, context := range incoming.Contexts {
		if _, found := existing.Contexts[name]; found {
			return fmt.Errorf("%w: context %q", ErrKubeconfigEntryExists, name)
		}

		if replacement, found := clusterRenames[context.Cluster]; found {
			context.Cluster = replacement
		}

		if replacement, found := authRenames[context.AuthInfo]; found {
			context.AuthInfo = replacement
		}
	}

	return nil
}

// availableKubeconfigEntryName returns the first name of the form
// name-headlamp-N used in neither existing nor incoming.
func availableKubeconfigEntryName[T any](
	name string,
	existing, incoming map[string]T,
) string {
	for suffix := 1; ; suffix++ {
		candidate := fmt.Sprintf("%s-headlamp-%d", name, suffix)
		_, existsOnDisk := existing[candidate]

		_, existsInUpload := incoming[candidate]
		if !existsOnDisk && !existsInUpload {
			return candidate
		}
	}
}

// mergeWithExisting writes config to a temp file, then loads and merges
// it with the existing configFile. The temp file is always cleaned up.
func mergeWithExisting(config clientcmdapi.Config, dir, configFile string) (*clientcmdapi.Config, error) {
	tmpFile, err := os.CreateTemp(dir, "config_*.yaml")
	if err != nil {
		return nil, fmt.Errorf("failed to create temp kubeconfig file: %w", err)
	}

	tmpPath := tmpFile.Name()

	defer func() { _ = os.Remove(tmpPath) }()

	// Write directly to the open file descriptor to avoid a TOCTOU
	// window that would exist if we closed and re-opened by path.
	data, err := clientcmd.Write(config)
	if err != nil {
		_ = tmpFile.Close()

		return nil, fmt.Errorf("failed to serialize kubeconfig: %w", err)
	}

	n, err := tmpFile.Write(data)
	if err != nil {
		_ = tmpFile.Close()

		return nil, fmt.Errorf("failed to write temp kubeconfig file: %w", err)
	}

	if n != len(data) {
		_ = tmpFile.Close()

		return nil, fmt.Errorf("short write to temp kubeconfig file: wrote %d of %d bytes", n, len(data))
	}

	if err = tmpFile.Close(); err != nil {
		return nil, fmt.Errorf("failed to close temp kubeconfig file: %w", err)
	}

	// The incoming config comes first so that it wins over the existing file:
	// clientcmd resolves conflicts in favour of the first entry. Entries that
	// only exist in the file on disk are still preserved by the merge.
	load := clientcmd.ClientConfigLoadingRules{
		Precedence: []string{tmpPath, configFile},
	}

	merged, err := load.Load()
	if err != nil {
		return nil, fmt.Errorf("failed to load merged kubeconfig: %w", err)
	}

	return merged, nil
}

// RemoveContextFromFile removes the given context and its related
// cluster and user from the kubeconfig file.
func RemoveContextFromFile(contextName string, path string) error {
	lockCtx, cancel := context.WithTimeout(context.Background(), timeoutForLock)
	defer cancel()

	locked, fileLock, err := lockKubeConfigFile(lockCtx, path)
	if err == nil && locked {
		defer func() {
			if unlockErr := fileLock.Unlock(); unlockErr != nil {
				logger.Log(logger.LevelError, nil, unlockErr, "unlocking kubeconfig file")
			}
		}()
	}

	if err != nil || !locked {
		if err == nil {
			err = fmt.Errorf("failed to acquire file lock for %q within %s", path, timeoutForLock)
		}

		return fmt.Errorf("locking kubeconfig file %q: %w", path, err)
	}

	if _, err := os.Stat(path); err != nil {
		if os.IsNotExist(err) {
			return fmt.Errorf("kubeconfig file %q does not exist: %w", path, err)
		}

		return fmt.Errorf("stat kubeconfig file %q: %w", path, err)
	}

	config, err := clientcmd.LoadFromFile(path)
	if err != nil {
		return fmt.Errorf("failed to load kubeconfig file: %w", err)
	}

	// remove the context from the config
	contextConfig, ok := config.Contexts[contextName]
	if !ok {
		return errors.New("context not found in kubeconfig")
	}

	clusterToRemove := contextConfig.Cluster
	userToRemove := contextConfig.AuthInfo

	delete(config.Contexts, contextName)

	removeOrphanedClusterAndUser(config, clusterToRemove, userToRemove)

	return clientcmd.WriteToFile(*config, path)
}

// removeOrphanedClusterAndUser deletes the named cluster and user entries
// from config if no remaining context references them.
func removeOrphanedClusterAndUser(config *clientcmdapi.Config, clusterToRemove, userToRemove string) {
	// check if cluster is used in other contexts
	clusterUsed := false

	for _, ctxCfg := range config.Contexts {
		if ctxCfg.Cluster == clusterToRemove {
			clusterUsed = true
			break
		}
	}

	// remove the cluster from the config
	if !clusterUsed {
		delete(config.Clusters, clusterToRemove)
	}

	// check if user is used in other contexts
	userUsed := false

	for _, ctxCfg := range config.Contexts {
		if ctxCfg.AuthInfo == userToRemove {
			userUsed = true
			break
		}
	}

	// remove the user from the config
	if !userUsed {
		delete(config.AuthInfos, userToRemove)
	}
}

// writeToFile merges config into the kubeconfig file named "config" in the
// directory path, creating it if needed, while holding the file lock. When
// rejectExisting is true, incoming clusters and users whose names exist on
// disk are renamed, and an existing context name returns
// ErrKubeconfigEntryExists instead of being replaced.
func writeToFile(config clientcmdapi.Config, path string, rejectExisting bool) error {
	configFile := filepath.Join(path, "config")

	lockCtx, cancel := context.WithTimeout(context.Background(), timeoutForLock)
	defer cancel()

	locked, fileLock, err := lockKubeConfigFile(lockCtx, configFile)
	if err == nil && locked {
		defer func() {
			if unlockErr := fileLock.Unlock(); unlockErr != nil {
				logger.Log(logger.LevelError, nil, unlockErr, "unlocking kubeconfig file")
			}
		}()
	}

	if err != nil || !locked {
		if err == nil {
			err = fmt.Errorf("failed to acquire file lock for %q within %s", configFile, timeoutForLock)
		}

		return fmt.Errorf("locking kubeconfig file %q: %w", configFile, err)
	}

	// If a config file already exists, merge the new config into it.
	//nolint:nestif // Locking and non-replacing validation must share this atomic merge boundary.
	if _, err := os.Stat(configFile); err == nil {
		if rejectExisting {
			existing, loadErr := clientcmd.LoadFromFile(configFile)
			if loadErr != nil {
				return loadErr
			}

			if err := namespaceConflictingKubeconfigEntries(&config, existing); err != nil {
				return err
			}
		}

		merged, mergeErr := mergeWithExisting(config, path, configFile)
		if mergeErr != nil {
			return mergeErr
		}

		config = *merged
	}

	return clientcmd.WriteToFile(config, configFile)
}
