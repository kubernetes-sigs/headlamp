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
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/gofrs/flock"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"gopkg.in/yaml.v2"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

const (
	timeoutForLock       = 30 * time.Second
	kubeConfigLockSuffix = ".headlamp-lock"
)

// ErrKubeconfigHardLink indicates that atomic replacement would detach a linked kubeconfig alias.
var ErrKubeconfigHardLink = errors.New("kubeconfig has multiple hard links and cannot be replaced atomically")

// ErrKubeconfigCommitted reports that the file namespace changed before a
// later durability operation failed. Callers must reconcile with the
// committed disk state rather than treat it as a pre-commit failure.
var ErrKubeconfigCommitted = errors.New("kubeconfig change committed before durability failure")

// ErrKubeconfigPublicationFailed reports that a committed file change could
// not be published to the caller's in-memory state. Restoration may itself
// have encountered a durability error, but the publication did not succeed.
var ErrKubeconfigPublicationFailed = errors.New("kubeconfig publication failed")

// ErrKubeconfigRollbackFailed reports that the disk state could not be safely restored.
var ErrKubeconfigRollbackFailed = errors.New("kubeconfig rollback failed; disk state unresolved")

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
	if parent, base, err := kubeconfigRawParent(lockPath); err == nil {
		if parent, err := resolvedKubeConfigLockPath(parent); err == nil {
			lockPath = filepath.Join(parent, base)
		}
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

		configPaths[index] = absolute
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

// ModifyConfigFile holds the shared path lock across loading, modifying,
// writing, and publication. modify receives the parsed config; committed
// callbacks run only after durable replacement and receive that same config.
func ModifyConfigFile(
	path string, modify func(*clientcmdapi.Config) error, committed ...func(*clientcmdapi.Config) error,
) error {
	return modifyConfigFileLocked(path, nil, modify, committed...)
}

// modifyConfigFileLocked serializes path before loading, mutating, committing,
// and publishing it. The callbacks run in that order while the file lock is held.
func modifyConfigFileLocked(
	path string, check func(*os.File) error, modify func(*clientcmdapi.Config) error,
	committed ...func(*clientcmdapi.Config) error,
) error {
	return withKubeConfigPaths([]string{path}, func() error {
		return withKubeConfigFileLock(path, func() error {
			return withClientGoKubeconfigLock(path, func() error {
				return modifyConfigFile(path, check, modify, committed...)
			})
		})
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

type clientGoKubeconfigLockEntry struct {
	configPath string
	path       string
	key        string
}

func clientGoKubeconfigLockPaths(path string) ([]string, error) {
	entries, err := clientGoKubeconfigLockEntries(path)
	if err != nil {
		return nil, err
	}

	paths := make([]string, 0, len(entries))
	for _, entry := range entries {
		paths = append(paths, entry.configPath)
	}

	return paths, nil
}

func clientGoKubeconfigLockEntries(path string) ([]clientGoKubeconfigLockEntry, error) {
	resolved, err := resolvedKubeConfigLockPath(path)
	if err != nil {
		return nil, err
	}

	var unique []clientGoKubeconfigLockEntry

	seen := make(map[string]bool, 2)

	for _, candidate := range []string{path, resolved} {
		lockPath, key := clientGoKubeconfigLockLocation(candidate)
		if !seen[key] {
			seen[key] = true
			unique = append(unique, clientGoKubeconfigLockEntry{configPath: candidate, path: lockPath, key: key})
		}
	}

	slices.SortFunc(unique, func(a, b clientGoKubeconfigLockEntry) int {
		return strings.Compare(a.key, b.key)
	})

	return unique, nil
}

// acquireClientGoKubeconfigLocks coordinates both the spelling passed to
// client-go and the resolved target used by rollback. Only physical entries we
// created are marked owned, and failure releases all entries acquired so far.
func acquireClientGoKubeconfigLocks(path string, wait bool) (func(), error) {
	entries, err := clientGoKubeconfigLockEntries(path)
	if err != nil {
		return nil, err
	}

	var held []clientGoKubeconfigLockEntry

	unlock := func() {
		for i := len(held) - 1; i >= 0; i-- {
			entry := held[i]
			_ = os.Remove(entry.path)
			clientGoOwnedLocks.Delete(entry.key)
		}

		held = nil
	}

	deadline := time.Now().Add(timeoutForLock)

	for _, entry := range entries {
		if _, owned := clientGoOwnedLocks.Load(entry.key); owned {
			continue
		}

		for {
			file, err := os.OpenFile(entry.path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
			if err == nil {
				closeErr := file.Close()
				if closeErr != nil {
					_ = os.Remove(entry.path)

					unlock()

					return nil, closeErr
				}

				clientGoOwnedLocks.Store(entry.key, struct{}{})
				held = append(held, entry)

				break
			}

			if !wait || !errors.Is(err, os.ErrExist) || time.Now().After(deadline) {
				unlock()
				return nil, clientGoKubeconfigLockError(entry.path, err)
			}

			time.Sleep(100 * time.Millisecond)
		}
	}

	return unlock, nil
}

func clientGoKubeconfigLockError(path string, err error) error {
	if errors.Is(err, os.ErrExist) {
		return fmt.Errorf(
			"locking kubeconfig at %q: %w; if this is a stale lock from an earlier Headlamp version, "+
				"verify that no Headlamp, kubectl, or other kubeconfig writer is active, then manually remove %q and retry",
			path, err, path,
		)
	}

	return fmt.Errorf("locking kubeconfig at %q: %w", path, err)
}

func lockRollbackKubeconfig(path string) (func(), error) {
	return acquireClientGoKubeconfigLocks(path, false)
}

// ModifyConfigFile rejects persistence aliases before modification and
// publication. It passes source to both callbacks and returns any validation,
// commit, rollback, or publication error.
func (p *FilePolicy) ModifyConfigFile(
	path string, source int, modify func(*clientcmdapi.Config, int) error,
	publish func(*clientcmdapi.Config, int) error,
) error {
	check, err := p.fileCheck(path, source, source != KubeConfig)
	if err != nil {
		return err
	}

	return modifyConfigFileLocked(path, check, func(config *clientcmdapi.Config) error {
		return modify(config, source)
	}, func(config *clientcmdapi.Config) error {
		if publish != nil {
			return publish(config, source)
		}

		return nil
	})
}

// atomicWriteOps supplies injectable filesystem operations for atomic writes
// and fault-path tests. Each operation must preserve the identity and callback
// contracts used by writeFileAtomicallyWithIdentity.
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

// defaultAtomicWriteOps returns the production filesystem implementations.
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

// modifyConfigFile applies modify under the production atomic-write operations
// and runs committed callbacks only after the replacement is validated.
func modifyConfigFile(
	path string, check func(*os.File) error,
	modify func(*clientcmdapi.Config) error, committed ...func(*clientcmdapi.Config) error,
) error {
	return modifyConfigFileWithOps(path, check, defaultAtomicWriteOps(), modify, committed...)
}

// modifyConfigFileWithOps implements the mutation transaction with injectable
// filesystem operations. It returns before publication if any pre-commit check fails.
func modifyConfigFileWithOps(
	path string, check func(*os.File) error, ops atomicWriteOps,
	modify func(*clientcmdapi.Config) error, committed ...func(*clientcmdapi.Config) error,
) error {
	file, err := os.OpenFile(path, os.O_RDWR, 0) //nolint:gosec // Backend-selected kubeconfig path.
	if err != nil {
		return err
	}

	closed := false
	defer func() {
		if !closed {
			_ = file.Close()
		}
	}()

	info, err := file.Stat()
	if err != nil {
		return err
	}

	if err := runFileCheck(check, file); err != nil {
		return err
	}

	if err := rejectHardLinkedFile(path, info); err != nil {
		return err
	}

	metadata, err := captureFileMetadata(file, info)
	if err != nil {
		return fmt.Errorf("capturing kubeconfig metadata: %w", err)
	}

	config, originalData, err := loadOpenedConfig(file, path)
	if err != nil {
		return err
	}

	if err := modify(config); err != nil {
		return err
	}

	data, targetPath, err := prepareMutationCommit(file, path, info, config, check)
	if err != nil {
		return err
	}

	// Close before atomic rename so Windows allows replacing the target file.
	closed = true

	if err := file.Close(); err != nil {
		return err
	}

	return commitStagedMutation(path, targetPath, info, metadata, originalData, data, config, check, ops, committed...)
}

// prepareMutationCommit serializes config, revalidates the opened path, and
// resolves its target. The returned bytes and path describe the commit input.
func prepareMutationCommit(
	file *os.File, path string, info os.FileInfo, config *clientcmdapi.Config, check func(*os.File) error,
) ([]byte, string, error) {
	data, err := clientcmd.Write(*config)
	if err != nil {
		return nil, "", err
	}

	if err := validateFileIdentity(path, info); err != nil {
		return nil, "", err
	}

	if err := runFileCheck(check, file); err != nil {
		return nil, "", err
	}

	targetPath, err := resolveMutationTarget(path, info)
	if err != nil {
		return nil, "", err
	}

	return data, targetPath, nil
}

// resolveMutationTarget resolves path through symlinks and verifies that the
// result still identifies expected. It returns the resolved target path.
func resolveMutationTarget(path string, expected os.FileInfo) (string, error) {
	resolved, err := filepath.EvalSymlinks(path)
	if err != nil {
		return "", fmt.Errorf("resolving kubeconfig path %q: %w", path, err)
	}

	if err := validateFileIdentity(resolved, expected); err != nil {
		return "", err
	}

	return resolved, nil
}

// commitStagedMutation atomically installs data, validates the committed
// identity, runs callbacks, and restores originalData if publication fails.
//
//nolint:funlen // Identity validation, publication, and rollback form one transaction.
func commitStagedMutation(
	path, targetPath string, info os.FileInfo, metadata fileMetadata,
	originalData, data []byte, config *clientcmdapi.Config,
	check func(*os.File) error, ops atomicWriteOps, committed ...func(*clientcmdapi.Config) error,
) error {
	original := replacementSnapshot{info: info, data: originalData, metadata: metadata}

	beforeRename := func() error {
		if err := validateReplacementSnapshot(path, original); err != nil {
			return err
		}

		if err := validateReplacementSnapshot(targetPath, original); err != nil {
			return err
		}

		current, err := os.Stat(targetPath)
		if err != nil {
			return err
		}

		if err := rejectHardLinkedFile(targetPath, current); err != nil {
			return err
		}

		if err := validateFileMetadata(targetPath, metadata); err != nil {
			return err
		}

		return checkPathWithOpenedFile(path, check)
	}

	committedInfo, err := writeFileAtomicallyWithIdentity(
		targetPath, data, metadata, ops, beforeRename, false,
	)
	postCommitErr := err

	if err != nil && (!errors.Is(err, ErrKubeconfigCommitted) || errors.Is(err, ErrKubeconfigPublicationFailed)) {
		return err
	}

	committedSnapshot, err := validateCommittedMutation(
		path, targetPath, committedInfo, data, metadata, check,
	)
	if err != nil {
		return rollbackCommittedMutation(
			targetPath, committedSnapshot, originalData, metadata, ops,
			errors.Join(postCommitErr, err),
		)
	}

	for _, publish := range committed {
		if err := publish(config); err != nil {
			publicationErr := errors.Join(postCommitErr,
				fmt.Errorf("%w: %w", ErrKubeconfigPublicationFailed, err))

			return rollbackCommittedMutation(
				targetPath, committedSnapshot, originalData, metadata, ops, publicationErr,
			)
		}
	}

	return postCommitErr
}

// validateCommittedMutation captures the committed target snapshot and
// verifies both path and target identities, metadata, policy, and content.
func validateCommittedMutation(
	path, targetPath string, committedInfo os.FileInfo, data []byte,
	metadata fileMetadata, check func(*os.File) error,
) (replacementSnapshot, error) {
	committed, err := captureCommittedReplacementSnapshot(targetPath, committedInfo, data)
	if err != nil {
		return replacementSnapshot{}, err
	}

	for _, candidate := range []string{path, targetPath} {
		if err := validateFileIdentity(candidate, committedInfo); err != nil {
			return committed, err
		}
	}

	if err := validateFileMetadata(targetPath, metadata); err != nil {
		return committed, err
	}

	if err := checkPathWithOpenedFile(path, check); err != nil {
		return committed, err
	}

	return committed, validateReplacementSnapshot(targetPath, committed)
}

// rollbackCommittedMutation classifies cause as committed publication failure
// and restores originalData only while the committed snapshot still matches.
func rollbackCommittedMutation(
	targetPath string, committed replacementSnapshot, originalData []byte,
	metadata fileMetadata, ops atomicWriteOps, cause error,
) error {
	publicationErr := committedPublicationError(cause)
	if err := rollbackMergedConfig(
		targetPath, committed, originalData, metadata, true, ops,
	); err != nil {
		return errors.Join(publicationErr, fmt.Errorf("%w: %w", ErrKubeconfigRollbackFailed, err))
	}

	return publicationErr
}

// runFileCheck runs check against file when a policy callback is configured.
func runFileCheck(check func(*os.File) error, file *os.File) error {
	if check == nil {
		return nil
	}

	return check(file)
}

// checkPathWithOpenedFile opens path and validates its descriptor with check.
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

// loadOpenedConfig reads and parses one open kubeconfig, returning the config
// and original bytes used for rollback.
func loadOpenedConfig(file *os.File, path string) (*clientcmdapi.Config, []byte, error) {
	data, err := io.ReadAll(file)
	if err != nil {
		return nil, nil, err
	}

	config, err := clientcmd.Load(data)
	if err != nil {
		return nil, nil, err
	}

	for _, cluster := range config.Clusters {
		cluster.LocationOfOrigin = path
	}

	for _, authInfo := range config.AuthInfos {
		authInfo.LocationOfOrigin = path
	}

	for _, context := range config.Contexts {
		context.LocationOfOrigin = path
	}

	return config, data, nil
}

// writeFileAtomically stages data in the target directory, fsyncs it, and atomically replaces targetPath.
func writeFileAtomically(
	targetPath string, data []byte, metadata fileMetadata, ops atomicWriteOps, beforeRename func() error,
) error {
	_, err := writeFileAtomicallyWithIdentity(
		targetPath, data, metadata, ops, beforeRename, false,
	)

	return err
}

//nolint:funlen // Staging, metadata, identity, and publication form one transaction.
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

// syncStagedMetadata flushes the staged file after metadata has been applied.
func syncStagedMetadata(file *os.File, ops atomicWriteOps) error {
	if err := ops.sync(file); err != nil {
		return fmt.Errorf("syncing staged kubeconfig metadata: %w", err)
	}

	return nil
}

// validateStagingEntry verifies that path still names the staged inode and has
// the size and modification time captured after the final sync.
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

// writeAndSyncTempFile writes all data to tmpFile and syncs it, returning an
// error for partial writes or sync failures.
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

// validateFileIdentity verifies inode, size, and modification time at path
// against expected without reopening the path during comparison.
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

// validateFileMetadata compares access metadata currently at path with expected.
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
// Use WriteToFileAndPublish to supply validators or a post-commit publisher.
func WriteToFile(config clientcmdapi.Config, path string) error {
	return WriteToFileAndPublish(config, path, nil, nil)
}

// WriteToFileAndPublish merges config below path, runs validators against the
// merged result, and atomically commits before calling publish. A nil publish
// performs no external publication. It returns any validation, I/O, durability,
// rollback, or publication error.
func WriteToFileAndPublish(
	config clientcmdapi.Config, path string, validators []func(*clientcmdapi.Config) error,
	publish func(*clientcmdapi.Config) error,
) error {
	return writeToFileAndPublish(config, path, validators, publish, nil, nil)
}

// writeToFileAndPublish holds in-process and cross-process locks while merging,
// validating, committing, and optionally publishing a kubeconfig.
func writeToFileAndPublish(
	config clientcmdapi.Config, path string, validators []func(*clientcmdapi.Config) error,
	publish func(*clientcmdapi.Config) error, check func() error,
	validateMerge func(existing, incoming *clientcmdapi.Config) error,
) error {
	configFile := joinPathWithoutCleaning(path, "config")

	if check != nil {
		if err := check(); err != nil {
			return err
		}
	}

	return withKubeConfigPaths([]string{configFile}, func() error {
		return withKubeConfigFileLock(configFile, func() error {
			return withClientGoKubeconfigLock(configFile, func() error {
				return writeMergedConfig(config, path, validators, publish, check, validateMerge)
			})
		})
	})
}

// writeMergedConfig merges config with the production atomic-write operations.
func writeMergedConfig(
	config clientcmdapi.Config, path string, validators []func(*clientcmdapi.Config) error,
	publish func(*clientcmdapi.Config) error, check func() error,
	validateMerge func(existing, incoming *clientcmdapi.Config) error,
) error {
	return writeMergedConfigWithOpsAndMerge(
		config, path, validators, publish, check, validateMerge, defaultAtomicWriteOps(),
	)
}

// writeMergedConfigWithOps runs a merge with injectable operations for tests.
func writeMergedConfigWithOps(
	config clientcmdapi.Config, path string,
	publish func(*clientcmdapi.Config) error, ops atomicWriteOps,
) error {
	return writeMergedConfigWithOpsAndMerge(config, path, nil, publish, nil, nil, ops)
}

//nolint:funlen // Validation, atomic publication, and rollback form one transaction.
func writeMergedConfigWithOpsAndMerge(
	config clientcmdapi.Config, path string, validators []func(*clientcmdapi.Config) error,
	publish func(*clientcmdapi.Config) error, check func() error,
	validateMerge func(existing, incoming *clientcmdapi.Config) error,
	ops atomicWriteOps,
) error {
	config = *config.DeepCopy()
	configFile := joinPathWithoutCleaning(path, "config")

	if check != nil {
		if err := check(); err != nil {
			return err
		}
	}

	originalData, metadata, originalInfo, existed, err := loadExistingForMerge(configFile)
	if err != nil {
		return err
	}

	var targetPath string
	if existed {
		config, targetPath, err = prepareExistingMerge(
			originalData, config, configFile, validateMerge,
		)
		if err != nil {
			return err
		}
	} else {
		targetPath, err = resolveFirstImportTarget(configFile)
		if err != nil {
			return err
		}

		if err := resolveIncomingReferences(&config); err != nil {
			return err
		}
	}

	for _, validate := range validators {
		if err := validate(&config); err != nil {
			return err
		}
	}

	data, err := clientcmd.Write(config)
	if err != nil {
		return err
	}

	beforeRename := firstImportBeforeInstall(configFile, targetPath, check)
	if existed {
		beforeRename = existingMergeBeforeRename(
			configFile, targetPath, originalInfo, originalData, metadata, check,
		)
	}

	committedInfo, err := writeFileAtomicallyWithIdentity(
		targetPath, data, metadata, ops, beforeRename, !existed,
	)
	postCommitErr := err

	if err != nil && (!errors.Is(err, ErrKubeconfigCommitted) || errors.Is(err, ErrKubeconfigPublicationFailed)) {
		if !existed && errors.Is(err, os.ErrExist) {
			return fmt.Errorf(
				"%w: kubeconfig persistence target appeared during staged import",
				ErrKubeconfigEntryExists,
			)
		}

		return err
	}

	committedSnapshot, err := validateCommittedMergePublication(
		configFile, targetPath, committedInfo, data, metadata, existed, check,
	)
	if err != nil {
		publicationErr := committedPublicationError(errors.Join(postCommitErr, err))
		if committedSnapshot.info == nil {
			return errors.Join(publicationErr, ErrKubeconfigRollbackFailed)
		}

		if restoreErr := rollbackMergedConfig(
			targetPath, committedSnapshot, originalData, metadata, existed, ops,
		); restoreErr != nil {
			return errors.Join(publicationErr, fmt.Errorf("%w: %w", ErrKubeconfigRollbackFailed, restoreErr))
		}

		return publicationErr
	}

	if publish == nil {
		return postCommitErr
	}

	if err := publish(&config); err != nil {
		publicationErr := errors.Join(postCommitErr,
			fmt.Errorf("%w: %w", ErrKubeconfigPublicationFailed, err))
		if restoreErr := rollbackMergedConfig(
			targetPath, committedSnapshot, originalData, metadata, existed, ops,
		); restoreErr != nil {
			return errors.Join(publicationErr, fmt.Errorf("%w: %w", ErrKubeconfigRollbackFailed, restoreErr))
		}

		return publicationErr
	}

	return postCommitErr
}

// validateCommittedMergePublication captures and validates the committed
// snapshot. On a post-capture failure it returns that snapshot so rollback can
// restore the resolved target without following a retargeted configured path.
func validateCommittedMergePublication(
	configFile, targetPath string, committedInfo os.FileInfo, data []byte,
	metadata fileMetadata, existed bool, check func() error,
) (replacementSnapshot, error) {
	committedSnapshot, err := captureCommittedReplacementSnapshot(
		targetPath, committedInfo, data,
	)
	if err != nil {
		if identityErr := validateFileIdentity(targetPath, committedInfo); identityErr != nil {
			return replacementSnapshot{}, identityErr
		}

		return replacementSnapshot{}, err
	}

	if err := validateFileIdentity(targetPath, committedInfo); err != nil {
		return committedSnapshot, err
	}

	if existed {
		if err := validateFileMetadata(targetPath, metadata); err != nil {
			return committedSnapshot, err
		}
	}

	if err := validateFileIdentity(configFile, committedInfo); err != nil {
		return committedSnapshot, err
	}

	if check != nil {
		if err := check(); err != nil {
			return committedSnapshot, err
		}
	}

	if err := validateReplacementSnapshot(targetPath, committedSnapshot); err != nil {
		return committedSnapshot, err
	}

	return committedSnapshot, nil
}

// committedPublicationError marks err as a committed write that failed before
// durable external publication completed.
func committedPublicationError(err error) error {
	if errors.Is(err, ErrKubeconfigPublicationFailed) {
		return errors.Join(ErrKubeconfigCommitted, err)
	}

	return errors.Join(
		ErrKubeconfigCommitted,
		fmt.Errorf("%w: %w", ErrKubeconfigPublicationFailed, err),
	)
}

// prepareExistingMerge validates and merges config with originalData, returning
// the merged config and resolved target path.
func prepareExistingMerge(
	originalData []byte, config clientcmdapi.Config, configFile string,
	validateMerge func(existing, incoming *clientcmdapi.Config) error,
) (clientcmdapi.Config, string, error) {
	existing, err := clientcmd.Load(originalData)
	if err != nil {
		return clientcmdapi.Config{}, "", err
	}

	if validateMerge != nil {
		if err := validateMerge(existing, &config); err != nil {
			return clientcmdapi.Config{}, "", err
		}
	}

	return prepareMergedConfig(config, configFile, originalData)
}

// ErrKubeconfigEntryExists reports that a non-replacing import would overwrite
// an existing cluster, user, or context definition.
var ErrKubeconfigEntryExists = errors.New("kubeconfig entry already exists")

// WriteToFileIfAbsent merges only entries that do not already exist.
func WriteToFileIfAbsent(config clientcmdapi.Config, path string) error {
	return writeToFileAndPublish(
		config, path, nil, nil, nil,
		func(existing, incoming *clientcmdapi.Config) error {
			return namespaceConflictingKubeconfigEntries(incoming, existing)
		},
	)
}

// WriteToFileIfAbsentAndPublish checks source ownership while merging entries
// without replacing existing names. publish runs only after commit and receives
// the merged config; either publish or the returned error can be nil.
func (p *FilePolicy) WriteToFileIfAbsentAndPublish(
	config clientcmdapi.Config,
	path string,
	source int,
	publish func(*clientcmdapi.Config) error,
) error {
	return writeToFileAndPublish(
		config,
		path,
		nil,
		publish,
		func() error {
			return p.CheckPath(joinPathWithoutCleaning(path, "config"), source)
		},
		func(existing, incoming *clientcmdapi.Config) error {
			return namespaceConflictingKubeconfigEntries(incoming, existing)
		},
	)
}

func kubeconfigRawParent(path string) (string, string, error) {
	absolute, err := absolutePathWithoutCleaning(path)
	if err != nil {
		return "", "", err
	}

	parent, base := splitParentPathWithoutCleaning(absolute)

	return parent, base, nil
}

// resolveFirstImportTarget resolves the existing parent directory for a
// first-time import so post-install rollback targets the real directory even
// if a managed-directory symlink is retargeted after installation.
func resolveFirstImportTarget(configFile string) (string, error) {
	parentDir, base, err := kubeconfigRawParent(configFile)
	if err != nil {
		return "", err
	}

	resolvedDir, err := resolvedKubeConfigLockPath(parentDir)
	if err != nil {
		return "", fmt.Errorf(
			"resolving kubeconfig persistence directory %q: %w",
			parentDir,
			err,
		)
	}

	return filepath.Join(resolvedDir, base), nil
}

// firstImportBeforeInstall verifies that configFile's parent directory still
// resolves to targetPath's parent and runs any policy check before installation.
func firstImportBeforeInstall(configFile, targetPath string, check func() error) func() error {
	expectedDir := filepath.Dir(targetPath)
	parentDir, _, err := kubeconfigRawParent(configFile)

	return func() error {
		if err != nil {
			return err
		}

		resolvedDir, err := resolvedKubeConfigLockPath(parentDir)
		if err != nil {
			return fmt.Errorf(
				"verifying kubeconfig persistence directory %q: %w",
				parentDir,
				err,
			)
		}

		if !sameFilePath(resolvedDir, expectedDir) {
			return fmt.Errorf(
				"kubeconfig persistence directory %q changed during staged import",
				parentDir,
			)
		}

		if check != nil {
			return check()
		}

		return nil
	}
}

// prepareMergedConfig merges incoming config with originalData and resolves the
// existing config file's target path for the atomic transaction.
func prepareMergedConfig(
	config clientcmdapi.Config, configFile string, originalData []byte,
) (clientcmdapi.Config, string, error) {
	targetPath, err := filepath.EvalSymlinks(configFile)
	if err != nil {
		return clientcmdapi.Config{}, "", fmt.Errorf(
			"resolving kubeconfig persistence target %q: %w",
			configFile,
			err,
		)
	}

	merged, err := mergeWithExisting(config, originalData, configFile)
	if err != nil {
		return clientcmdapi.Config{}, "", err
	}

	return *merged, targetPath, nil
}

// existingMergeBeforeRename builds the pre-rename callback that verifies the
// original alias and target snapshots, hard-link count, metadata, and policy.
func existingMergeBeforeRename(
	configFile, targetPath string, originalInfo os.FileInfo, originalData []byte,
	metadata fileMetadata, check func() error,
) func() error {
	original := replacementSnapshot{
		info: originalInfo, data: originalData, metadata: metadata,
	}

	return func() error {
		if err := validateReplacementSnapshot(configFile, original); err != nil {
			return err
		}

		if err := validateReplacementSnapshot(targetPath, original); err != nil {
			return err
		}

		current, err := os.Stat(targetPath)
		if err != nil {
			return err
		}

		if err := rejectHardLinkedFile(targetPath, current); err != nil {
			return err
		}

		if err := validateFileMetadata(targetPath, metadata); err != nil {
			return err
		}

		if check != nil {
			return check()
		}

		return nil
	}
}

// loadExistingForMerge returns the original bytes, metadata, identity, and
// existence flag for configFile. A missing file is represented by existed=false.
func loadExistingForMerge(configFile string) ([]byte, fileMetadata, os.FileInfo, bool, error) {
	file, err := os.OpenFile(configFile, os.O_RDWR, 0) //nolint:gosec // Backend-selected persistence path.
	if errors.Is(err, os.ErrNotExist) {
		return nil, defaultFileMetadata(0o600), nil, false, nil
	}

	if err != nil {
		return nil, fileMetadata{}, nil, false, err
	}

	defer func() { _ = file.Close() }()

	info, err := file.Stat()
	if err != nil {
		return nil, fileMetadata{}, nil, false, err
	}

	if err := rejectHardLinkedFile(configFile, info); err != nil {
		return nil, fileMetadata{}, nil, false, err
	}

	metadata, err := captureFileMetadata(file, info)
	if err != nil {
		return nil, fileMetadata{}, nil, false, fmt.Errorf("capturing kubeconfig metadata: %w", err)
	}

	data, err := io.ReadAll(file)
	if err != nil {
		return nil, fileMetadata{}, nil, false, err
	}

	return data, metadata, info, true, nil
}

// rollbackMergedConfig restores originalData for an existing target or removes
// a newly created target, but only while committed still matches targetPath.
func rollbackMergedConfig(
	targetPath string, committed replacementSnapshot,
	originalData []byte, metadata fileMetadata, existed bool,
	ops atomicWriteOps,
) error {
	if committed.info == nil {
		return errors.New("committed kubeconfig snapshot unavailable for rollback")
	}

	if err := validateReplacementSnapshot(targetPath, committed); err != nil {
		return err
	}

	if existed {
		return writeFileAtomically(targetPath, originalData, metadata, ops, func() error {
			if err := validateReplacementSnapshot(targetPath, committed); err != nil {
				return err
			}

			if err := validateFileMetadata(targetPath, metadata); err != nil {
				return err
			}

			return nil
		})
	}

	return rollbackFirstImport(targetPath, committed, ops)
}

func rollbackFirstImport(targetPath string, committed replacementSnapshot, ops atomicWriteOps) error {
	retainedPath, err := retainedKubeconfigPath(filepath.Dir(targetPath))
	if err != nil {
		return err
	}

	if err := ops.install(targetPath, retainedPath, func() error {
		return validateReplacementSnapshot(targetPath, committed)
	}); err != nil {
		// The retained path was absent and never ours to remove on a failed install.
		return err
	}

	if err := validateReplacementSnapshot(retainedPath, committed); err != nil {
		if restoreErr := ops.install(retainedPath, targetPath, nil); restoreErr != nil {
			return errors.Join(
				ErrKubeconfigCommitted,
				err,
				fmt.Errorf("retained unexpected kubeconfig at %q: %w", retainedPath, restoreErr),
			)
		}

		return err
	}

	if err := ops.remove(retainedPath); err != nil {
		return errors.Join(
			ErrKubeconfigCommitted,
			fmt.Errorf("removing retained rollback candidate %q: %w", retainedPath, err),
		)
	}

	if err := ops.syncDirectory(filepath.Dir(targetPath)); err != nil {
		return fmt.Errorf("syncing kubeconfig directory after rollback removal: %w", err)
	}

	return nil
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

// mergeWithExisting merges incoming entries into bytes captured from the
// already-validated existing file. Incoming entries take priority.
func mergeWithExisting(
	config clientcmdapi.Config, originalData []byte, configFile string,
) (*clientcmdapi.Config, error) {
	existing, err := clientcmd.Load(originalData)
	if err != nil {
		return nil, fmt.Errorf("failed to load existing kubeconfig: %w", err)
	}

	setMergeOrigin(existing, configFile)

	if err := resolveIncomingReferences(&config); err != nil {
		return nil, err
	}

	setMergeOrigin(&config, configFile)

	merged := existing.DeepCopy()
	if config.Kind != "" {
		merged.Kind = config.Kind
	}

	if config.APIVersion != "" {
		merged.APIVersion = config.APIVersion
	}

	if config.Preferences.Colors {
		merged.Preferences.Colors = true
	}

	merged.Preferences.Extensions = mergeMapValues(
		merged.Preferences.Extensions, config.Preferences.Extensions,
	)
	merged.Extensions = mergeMapValues(merged.Extensions, config.Extensions)
	merged.Clusters = mergeMapValues(merged.Clusters, config.Clusters)
	merged.AuthInfos = mergeMapValues(merged.AuthInfos, config.AuthInfos)
	merged.Contexts = mergeMapValues(merged.Contexts, config.Contexts)

	if config.CurrentContext != "" {
		merged.CurrentContext = config.CurrentContext
	}

	if err := resolveMergedKubeconfigPaths(merged); err != nil {
		return nil, err
	}

	return merged, nil
}

// resolveMergedKubeconfigPaths resolves each entry against its own origin. The
// existing file and request can have different origins, and a symlink-sensitive
// reference must not be cleaned before resolving its parent.
func resolveMergedKubeconfigPaths(config *clientcmdapi.Config) error {
	groups := make(map[string]*clientcmdapi.Config)

	for name, cluster := range config.Clusters {
		if cluster == nil || cluster.LocationOfOrigin == "" {
			continue
		}

		group := mergeOriginGroup(groups, cluster.LocationOfOrigin)
		group.Clusters[name] = cluster
	}

	for name, authInfo := range config.AuthInfos {
		if authInfo == nil || authInfo.LocationOfOrigin == "" {
			continue
		}

		group := mergeOriginGroup(groups, authInfo.LocationOfOrigin)
		group.AuthInfos[name] = authInfo
	}

	for origin, group := range groups {
		if err := resolveKubeconfigPaths(group, origin); err != nil {
			return err
		}

		for _, cluster := range group.Clusters {
			cluster.LocationOfOrigin = origin
		}

		for _, authInfo := range group.AuthInfos {
			authInfo.LocationOfOrigin = origin
		}
	}

	return nil
}

func mergeOriginGroup(groups map[string]*clientcmdapi.Config, origin string) *clientcmdapi.Config {
	if group := groups[origin]; group != nil {
		return group
	}

	group := &clientcmdapi.Config{
		Clusters:  make(map[string]*clientcmdapi.Cluster),
		AuthInfos: make(map[string]*clientcmdapi.AuthInfo),
	}
	groups[origin] = group

	return group
}

func resolveIncomingReferences(config *clientcmdapi.Config) error {
	for _, cluster := range config.Clusters {
		if cluster != nil && cluster.LocationOfOrigin != "" && cluster.CertificateAuthority != "" {
			config := &clientcmdapi.Config{Clusters: map[string]*clientcmdapi.Cluster{"cluster": cluster}}
			if err := resolveKubeconfigPaths(config, cluster.LocationOfOrigin); err != nil {
				return err
			}
		}
	}

	for _, auth := range config.AuthInfos {
		if auth != nil && auth.LocationOfOrigin != "" {
			config := &clientcmdapi.Config{AuthInfos: map[string]*clientcmdapi.AuthInfo{"auth": auth}}
			if err := resolveKubeconfigPaths(config, auth.LocationOfOrigin); err != nil {
				return err
			}
		}
	}

	return nil
}

func setMergeOrigin(config *clientcmdapi.Config, origin string) {
	for _, cluster := range config.Clusters {
		if cluster != nil && cluster.LocationOfOrigin == "" {
			cluster.LocationOfOrigin = origin
		}
	}

	for _, authInfo := range config.AuthInfos {
		if authInfo != nil && authInfo.LocationOfOrigin == "" {
			authInfo.LocationOfOrigin = origin
		}
	}
}

// mergeMapValues copies source entries into destination, replacing equal keys.
func mergeMapValues[K comparable, V any](destination, source map[K]V) map[K]V {
	if destination == nil {
		destination = make(map[K]V, len(source))
	}

	for key, value := range source {
		destination[key] = value
	}

	return destination
}

// configsForUpdate keeps the locked origin in path-list order. Other files
// are read through the policy and never merged into the file being written.
func (p *FilePolicy) configsForUpdate(
	path string, source int, config *clientcmdapi.Config,
) ([]*clientcmdapi.Config, error) {
	if source != KubeConfig || len(p.administratorPaths) < 2 {
		return []*clientcmdapi.Config{config}, nil
	}

	origin, err := absolutePathWithoutCleaning(path)
	if err != nil {
		return nil, err
	}

	originInfo, err := os.Stat(origin)
	if err != nil {
		return nil, err
	}

	// Freeze the identity now; Windows may defer identity lookup until SameFile.
	_ = os.SameFile(originInfo, originInfo)

	if !configuredUpdateOrigin(p.administratorPaths, origin, originInfo) {
		return []*clientcmdapi.Config{config}, nil
	}

	files := make([]*clientcmdapi.Config, 0, len(p.administratorPaths))
	addedOrigin := false

	for _, candidate := range p.administratorPaths {
		other, err := p.configForUpdate(candidate, origin, originInfo, config)
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, ErrPersistenceOverlap) {
			continue
		}

		if err != nil {
			return nil, err
		}

		if other == config {
			if addedOrigin {
				continue
			}

			addedOrigin = true
		}

		files = append(files, other)
	}

	return files, nil
}

func configuredUpdateOrigin(paths []string, origin string, info os.FileInfo) bool {
	if slices.Contains(paths, origin) {
		return true
	}

	for _, path := range paths {
		candidate, err := os.Stat(path)
		if err == nil && os.SameFile(info, candidate) {
			return true
		}
	}

	return false
}

func (p *FilePolicy) configForUpdate(candidate, origin string, originInfo os.FileInfo,
	config *clientcmdapi.Config,
) (*clientcmdapi.Config, error) {
	if candidate == origin {
		return config, nil
	}

	data, info, err := p.readFileWithIdentity(candidate, KubeConfig)
	if err != nil {
		return nil, err
	}

	// Aliases of the locked file refer to its writable snapshot, not
	// another copy whose selected entries have different identities.
	if os.SameFile(originInfo, info) {
		return config, nil
	}

	other, err := loadExternalUpdateConfig(data)
	if err != nil {
		return nil, fmt.Errorf("loading kubeconfig %q: %w", candidate, err)
	}

	return other, nil
}

// loadExternalUpdateConfig decodes external entries individually, like the
// context loader. An unused malformed entry does not prevent an unrelated
// write; a named invalid entry remains present so it cannot be skipped in
// favor of a lower-precedence definition.
func loadExternalUpdateConfig(data []byte) (*clientcmdapi.Config, error) {
	raw, err := UnmarshalKubeconfig(data)
	if err != nil {
		return nil, err
	}

	config := clientcmdapi.NewConfig()

	config.Contexts, err = externalUpdateContextReferences(raw)
	if err != nil {
		return nil, err
	}

	config.Clusters, err = externalUpdateEntries(raw, "clusters",
		func(c *clientcmdapi.Config) map[string]*clientcmdapi.Cluster { return c.Clusters },
	)
	if err != nil {
		return nil, err
	}

	config.AuthInfos, err = externalUpdateEntries(raw, "users",
		func(c *clientcmdapi.Config) map[string]*clientcmdapi.AuthInfo { return c.AuthInfos },
	)

	return config, err
}

// externalUpdateContextReferences reads each context's references independently.
// The update snapshot uses external contexts only for orphan pruning; it does
// not load them for connections. Keep any usable references even when another
// field (or the context name) is malformed, so deletion cannot discard a
// cluster or user still referenced in an untouched file.
func externalUpdateContextReferences(raw map[string]interface{}) (map[string]*clientcmdapi.Context, error) {
	result := make(map[string]*clientcmdapi.Context)
	if raw["contexts"] == nil {
		return result, nil
	}

	items, ok := raw["contexts"].([]interface{})
	if !ok {
		return nil, errors.New("invalid kubeconfig contexts collection")
	}

	for i, item := range items {
		entry, ok := item.(map[interface{}]interface{})
		if !ok {
			continue
		}

		contextData, ok := entry["context"].(map[interface{}]interface{})
		if !ok {
			continue
		}

		cluster, _ := contextData["cluster"].(string)
		user, _ := contextData["user"].(string)

		if cluster == "" && user == "" {
			continue
		}

		// Only the values are used for pruning. Index keys retain every
		// reference, including those from duplicate context names.
		result[fmt.Sprint(i)] = &clientcmdapi.Context{Cluster: cluster, AuthInfo: user}
	}

	return result, nil
}

func externalUpdateEntries[T any](raw map[string]interface{}, section string,
	entries func(*clientcmdapi.Config) map[string]*T,
) (map[string]*T, error) {
	result := make(map[string]*T)
	if raw[section] == nil {
		return result, nil
	}

	items, ok := raw[section].([]interface{})
	if !ok {
		return nil, fmt.Errorf("invalid kubeconfig %s collection", section)
	}

	for _, item := range items {
		entry, ok := item.(map[interface{}]interface{})
		if !ok {
			continue
		}

		// Match the context loader: an entry without a usable name cannot
		// be selected by a context. Keep the sentinel for named entries.
		name, ok := entry["name"].(string)
		if !ok || name == "" {
			continue
		}

		if _, exists := result[name]; exists {
			continue
		}

		result[name] = nil

		encoded, err := yaml.Marshal(map[string]interface{}{
			"apiVersion": "v1", "kind": "Config", section: []interface{}{entry},
		})
		if err != nil {
			continue
		}

		parsed, err := clientcmd.Load(encoded)
		if err == nil {
			result[name] = entries(parsed)[name]
		}
	}

	return result, nil
}

// ResolveContextReferences looks up the connection for a context during a
// file update without copying external entries into the writable config.
func (p *FilePolicy) ResolveContextReferences(
	path string, source int, config *clientcmdapi.Config, ctx *clientcmdapi.Context,
) (*clientcmdapi.Cluster, *clientcmdapi.AuthInfo, error) {
	cluster, user, err := resolveContextReferences(config, ctx, nil)
	if err != nil || (cluster != nil && (ctx.AuthInfo == "" || user != nil)) {
		return cluster, user, err
	}

	files, err := p.configsForUpdate(path, source, config)
	if err != nil {
		return nil, nil, err
	}

	return resolveContextReferences(config, ctx, files)
}

// Match findKubeconfigEntry's local-first precedence for client-go configs.
// A present nil entry is an invalid external definition, not an absent one.
func resolveContextReferences(
	config *clientcmdapi.Config, ctx *clientcmdapi.Context, files []*clientcmdapi.Config,
) (*clientcmdapi.Cluster, *clientcmdapi.AuthInfo, error) {
	cluster, clusterFound := config.Clusters[ctx.Cluster]
	user, userFound := config.AuthInfos[ctx.AuthInfo]

	for _, file := range files {
		if clusterFound && (userFound || ctx.AuthInfo == "") {
			break
		}

		if !clusterFound {
			cluster, clusterFound = file.Clusters[ctx.Cluster]
		}

		if !userFound && ctx.AuthInfo != "" {
			user, userFound = file.AuthInfos[ctx.AuthInfo]
		}
	}

	if (clusterFound && cluster == nil) || (ctx.AuthInfo != "" && userFound && user == nil) {
		return cluster, user, errors.New("invalid referenced kubeconfig entry")
	}

	return cluster, user, nil
}

// RemoveContextFromFile removes the given context and its related
// cluster and user from the kubeconfig file.
func RemoveContextFromFile(contextName string, path string) error {
	return ModifyConfigFile(path, func(config *clientcmdapi.Config) error {
		return removeContextFromConfig(config, contextName, []*clientcmdapi.Config{config})
	})
}

// RemoveContextFromFileAndPublish removes contextName from path after checking
// source ownership. A non-nil publish runs only after the replacement commits;
// publication failure rolls the file back and returns the callback error.
func (p *FilePolicy) RemoveContextFromFileAndPublish(
	contextName, path string, source int, publish func() error,
) error {
	var committed func(*clientcmdapi.Config, int) error
	if publish != nil {
		committed = func(*clientcmdapi.Config, int) error {
			return publish()
		}
	}

	return p.ModifyConfigFile(
		path,
		source,
		func(config *clientcmdapi.Config, _ int) error {
			files, err := p.configsForUpdate(path, source, config)
			if err != nil {
				return err
			}

			return removeContextFromConfig(config, contextName, files)
		},
		committed,
	)
}

// RemoveContextFromFileIfCurrentAndPublish deletes contextName only if its
// persisted identity still matches expected. Publication runs after commit.
func (p *FilePolicy) RemoveContextFromFileIfCurrentAndPublish(
	contextName, path string, source int, expected *Context, publish func() error,
) error {
	var committed func(*clientcmdapi.Config, int) error
	if publish != nil {
		committed = func(*clientcmdapi.Config, int) error { return publish() }
	}

	return p.ModifyConfigFile(path, source, func(config *clientcmdapi.Config, _ int) error {
		files, err := p.configsForUpdate(path, source, config)
		if err != nil {
			return err
		}

		if err := currentKubeconfigContextMatches(config, contextName, expected, files); err != nil {
			return err
		}

		return removeContextFromConfig(config, contextName, files)
	}, committed)
}

func currentKubeconfigContextMatches(
	config *clientcmdapi.Config, contextName string, expected *Context, files []*clientcmdapi.Config,
) error {
	mismatch := func() error {
		return fmt.Errorf("%w: cluster %q changed in kubeconfig", ErrContextExists, contextName)
	}

	current := config.Contexts[contextName]
	if expected == nil || expected.KubeConfigContextName != contextName || expected.KubeContext == nil || current == nil {
		return mismatch()
	}

	if expected.KubeContext.Cluster != current.Cluster || expected.KubeContext.AuthInfo != current.AuthInfo {
		return mismatch()
	}

	currentName, err := storeName(&Context{Name: MakeDNSFriendly(contextName), KubeContext: current})
	if err != nil {
		return fmt.Errorf("%w: %w", mismatch(), err)
	}

	expectedName, err := storeName(expected)
	if err != nil {
		return fmt.Errorf("%w: %w", mismatch(), err)
	}

	if expectedName != currentName {
		return mismatch()
	}

	cluster, _, err := resolveContextReferences(config, current, files)
	if err != nil || cluster == nil || expected.Cluster == nil || cluster.Server != expected.Cluster.Server {
		return mismatch()
	}

	return nil
}

// removeContextFromConfig removes contextName and any cluster/user it orphaned.
func removeContextFromConfig(config *clientcmdapi.Config, contextName string, files []*clientcmdapi.Config) error {
	removed, ok := config.Contexts[contextName]
	if !ok {
		return errors.New("context not found in kubeconfig")
	}

	delete(config.Contexts, contextName)

	// Compare the selected entries, since another file can define its
	// own cluster or user with the same name.
	cluster, user := config.Clusters[removed.Cluster], config.AuthInfos[removed.AuthInfo]
	clusterUsed, userUsed := false, false

	for _, file := range files {
		for _, ctx := range file.Contexts {
			selectedCluster, selectedUser, _ := resolveContextReferences(file, ctx, files)
			clusterUsed = clusterUsed || selectedCluster == cluster
			userUsed = userUsed || selectedUser == user
		}
	}

	if !clusterUsed {
		delete(config.Clusters, removed.Cluster)
	}

	if !userUsed {
		delete(config.AuthInfos, removed.AuthInfo)
	}

	return nil
}
