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
	"sync"
	"time"

	"github.com/gofrs/flock"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

const timeoutForLock = 30 * time.Second

// ErrKubeconfigHardLink indicates that atomic replacement would detach a linked kubeconfig alias.
var ErrKubeconfigHardLink = errors.New("kubeconfig has multiple hard links and cannot be replaced atomically")

var kubeConfigOperationLocks sync.Map

// withKubeConfigLocks orders in-process reload publication with writes without
// requiring read-only kubeconfig directories to support a writable lock file.
func withKubeConfigLocks(paths string, action func() error) error {
	configPaths := splitKubeConfigPath(paths)
	for index, path := range configPaths {
		absolute, err := filepath.Abs(path)
		if err != nil {
			return err
		}

		configPaths[index] = absolute
	}

	slices.Sort(configPaths)
	configPaths = slices.Compact(configPaths)

	for _, path := range configPaths {
		value, _ := kubeConfigOperationLocks.LoadOrStore(path, &sync.Mutex{})
		lock := value.(*sync.Mutex)
		lock.Lock()
		defer lock.Unlock()
	}

	return action()
}

// lockKubeConfigFile acquires an exclusive file lock on configPath + ".lock",
// blocking up to the deadline in ctx. It returns whether the lock was acquired,
// the flock handle (so the caller can unlock), and any error.
func lockKubeConfigFile(ctx context.Context, configPath string) (bool, *flock.Flock, error) {
	if configPath == "" {
		return false, nil, fmt.Errorf("kubeconfig path is empty")
	}

	lockPath := configPath + ".lock"
	fileLock := flock.New(lockPath)
	locked, err := fileLock.TryLockContext(ctx, time.Second)

	return locked, fileLock, err
}

// ModifyConfigFile holds the shared file lock across loading, modifying, writing
// and publishing the committed kubeconfig to optional callbacks.
func ModifyConfigFile(
	path string, modify func(*clientcmdapi.Config) error, committed ...func(*clientcmdapi.Config) error,
) error {
	return modifyConfigFileLocked(path, nil, modify, committed...)
}

func modifyConfigFileLocked(
	path string, check func(*os.File) error, modify func(*clientcmdapi.Config) error,
	committed ...func(*clientcmdapi.Config) error,
) error {
	return withKubeConfigLocks(path, func() error {
		return withKubeConfigFileLock(path, func() error {
			return modifyConfigFile(path, check, modify, committed...)
		})
	})
}

// ModifyConfigFile rejects persistence aliases before modification and publication.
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

type atomicWriteOps struct {
	createTemp    func(dir, pattern string) (*os.File, error)
	write         func(file *os.File, data []byte) (int, error)
	applyMetadata func(name string, metadata fileMetadata) error
	secureStaging func(file *os.File, name string, metadata fileMetadata) error
	sync          func(file *os.File) error
	close         func(file *os.File) error
	rename        func(oldpath, newpath string) error
	remove        func(name string) error
}

func defaultAtomicWriteOps() atomicWriteOps {
	return atomicWriteOps{
		createTemp:    os.CreateTemp,
		write:         func(file *os.File, data []byte) (int, error) { return file.Write(data) },
		applyMetadata: applyFileMetadata,
		secureStaging: secureStagingFile,
		sync:          func(file *os.File) error { return file.Sync() },
		close:         func(file *os.File) error { return file.Close() },
		rename:        replaceFileAtomically,
		remove:        os.Remove,
	}
}

func modifyConfigFile(
	path string, check func(*os.File) error,
	modify func(*clientcmdapi.Config) error, committed ...func(*clientcmdapi.Config) error,
) error {
	return modifyConfigFileWithOps(path, check, defaultAtomicWriteOps(), modify, committed...)
}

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

func commitStagedMutation(
	path, targetPath string, info os.FileInfo, metadata fileMetadata,
	originalData, data []byte, config *clientcmdapi.Config,
	check func(*os.File) error, ops atomicWriteOps, committed ...func(*clientcmdapi.Config) error,
) error {
	beforeRename := func() error {
		if err := validateFileIdentity(path, info); err != nil {
			return err
		}

		if err := validateFileIdentity(targetPath, info); err != nil {
			return err
		}

		current, err := os.Stat(targetPath)
		if err != nil {
			return err
		}

		if err := rejectHardLinkedFile(targetPath, current); err != nil {
			return err
		}

		return checkPathWithOpenedFile(path, check)
	}

	if err := writeFileAtomically(targetPath, data, metadata, ops, beforeRename); err != nil {
		return err
	}

	postInfo, err := os.Stat(path)
	if err != nil {
		return fmt.Errorf("kubeconfig path changed after replacement: %w", err)
	}

	if err := validateFileIdentity(targetPath, postInfo); err != nil {
		return err
	}

	if err := checkPathWithOpenedFile(path, check); err != nil {
		return err
	}

	for _, publish := range committed {
		if err := publish(config); err != nil {
			restoreErr := writeFileAtomically(targetPath, originalData, metadata, ops, func() error {
				if idErr := validateFileIdentity(path, postInfo); idErr != nil {
					return idErr
				}

				return validateFileIdentity(targetPath, postInfo)
			})
			if restoreErr != nil {
				return errors.Join(err, restoreErr)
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
	tmpFile, err := ops.createTemp(filepath.Dir(targetPath), ".headlamp-kubeconfig-*.tmp")
	if err != nil {
		return fmt.Errorf("creating staged kubeconfig: %w", err)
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
	}()

	if err := ops.secureStaging(tmpFile, tmpPath, metadata); err != nil {
		return fmt.Errorf("securing staged kubeconfig: %w", err)
	}

	if err := writeAndSyncTempFile(tmpFile, data, ops); err != nil {
		return err
	}

	closed = true

	if err := ops.close(tmpFile); err != nil {
		return fmt.Errorf("closing staged kubeconfig: %w", err)
	}

	if err := ops.applyMetadata(tmpPath, metadata); err != nil {
		return fmt.Errorf("preserving staged kubeconfig metadata: %w", err)
	}

	if err := syncStagedMetadata(tmpPath, ops); err != nil {
		return err
	}

	if beforeRename != nil {
		if err := beforeRename(); err != nil {
			return err
		}
	}

	if err := ops.rename(tmpPath, targetPath); err != nil {
		return fmt.Errorf("replacing kubeconfig %q: %w", targetPath, err)
	}

	committed = true

	return nil
}

func syncStagedMetadata(path string, ops atomicWriteOps) error {
	metadataFile, err := os.OpenFile(path, os.O_RDWR, 0) //nolint:gosec // Backend-created staging file.
	if err != nil {
		return fmt.Errorf("opening staged kubeconfig metadata for sync: %w", err)
	}

	if err := ops.sync(metadataFile); err != nil {
		_ = ops.close(metadataFile)

		return fmt.Errorf("syncing staged kubeconfig metadata: %w", err)
	}

	if err := ops.close(metadataFile); err != nil {
		return fmt.Errorf("closing synced staged kubeconfig metadata: %w", err)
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
// Validators check the complete merged config while the file lock is held.
func WriteToFile(
	config clientcmdapi.Config, path string, validators ...func(*clientcmdapi.Config) error,
) error {
	return WriteToFileAndPublish(config, path, validators, nil)
}

// WriteToFileAndPublish validates, commits, and publishes a merged config under the same locks.
func WriteToFileAndPublish(
	config clientcmdapi.Config, path string, validators []func(*clientcmdapi.Config) error,
	publish func(*clientcmdapi.Config) error,
) error {
	return writeToFileAndPublish(config, path, validators, publish, nil, nil)
}

// WriteToFileAndPublish checks storage ownership under the upload transaction lock.
func (p *FilePolicy) WriteToFileAndPublish(
	config clientcmdapi.Config, path string, source int, validators []func(*clientcmdapi.Config) error,
	publish func(*clientcmdapi.Config) error,
) error {
	return writeToFileAndPublish(config, path, validators, publish, func() error {
		return p.CheckPath(filepath.Join(path, "config"), source)
	}, nil)
}

func writeToFileAndPublish(
	config clientcmdapi.Config, path string, validators []func(*clientcmdapi.Config) error,
	publish func(*clientcmdapi.Config) error, check func() error,
	validateMerge func(existing, incoming *clientcmdapi.Config) error,
) error {
	configFile := filepath.Join(path, "config")

	return withKubeConfigLocks(configFile, func() error {
		return withKubeConfigFileLock(configFile, func() error {
			return writeMergedConfig(config, path, validators, publish, check, validateMerge)
		})
	})
}

func writeMergedConfig(
	config clientcmdapi.Config, path string, validators []func(*clientcmdapi.Config) error,
	publish func(*clientcmdapi.Config) error, check func() error,
	validateMerge func(existing, incoming *clientcmdapi.Config) error,
) error {
	return writeMergedConfigWithOpsAndMerge(
		config, path, validators, publish, check, validateMerge, defaultAtomicWriteOps(),
	)
}

func writeMergedConfigWithOps(
	config clientcmdapi.Config, path string, validators []func(*clientcmdapi.Config) error,
	publish func(*clientcmdapi.Config) error, check func() error, ops atomicWriteOps,
) error {
	return writeMergedConfigWithOpsAndMerge(config, path, validators, publish, check, nil, ops)
}

//nolint:funlen // Validation, atomic publication, and rollback form one transaction.
func writeMergedConfigWithOpsAndMerge(
	config clientcmdapi.Config, path string, validators []func(*clientcmdapi.Config) error,
	publish func(*clientcmdapi.Config) error, check func() error,
	validateMerge func(existing, incoming *clientcmdapi.Config) error,
	ops atomicWriteOps,
) error {
	configFile := filepath.Join(path, "config")

	if check != nil {
		if err := check(); err != nil {
			return err
		}
	}

	originalData, metadata, originalInfo, existed, err := loadExistingForMerge(configFile)
	if err != nil {
		return err
	}

	targetPath := configFile
	if existed {
		config, targetPath, err = prepareExistingMerge(
			originalData, config, path, configFile, validateMerge,
		)
		if err != nil {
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

	beforeRename := check
	if existed {
		beforeRename = existingMergeBeforeRename(configFile, targetPath, originalInfo, check)
	}

	if err := writeFileAtomically(targetPath, data, metadata, ops, beforeRename); err != nil {
		return err
	}

	committedInfo, err := os.Stat(configFile)
	if err != nil {
		return fmt.Errorf("checking committed kubeconfig identity: %w", err)
	}

	if publish == nil {
		return nil
	}

	if err := publish(&config); err != nil {
		if restoreErr := rollbackMergedConfig(
			configFile, targetPath, committedInfo, originalData, metadata, existed, check, ops,
		); restoreErr != nil {
			return errors.Join(err, restoreErr)
		}

		return err
	}

	return nil
}

func prepareExistingMerge(
	originalData []byte, config clientcmdapi.Config, path, configFile string,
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

	return prepareMergedConfig(config, path, configFile)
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

// WriteToFileIfAbsent preserves the import's non-replacing semantics while
// rejecting aliases of Headlamp-managed persistence.
func (p *FilePolicy) WriteToFileIfAbsent(config clientcmdapi.Config, path string, source int) error {
	return writeToFileAndPublish(
		config,
		path,
		nil,
		nil,
		func() error {
			return p.CheckPath(filepath.Join(path, "config"), source)
		},
		func(existing, incoming *clientcmdapi.Config) error {
			return namespaceConflictingKubeconfigEntries(incoming, existing)
		},
	)
}

func prepareMergedConfig(
	config clientcmdapi.Config, path, configFile string,
) (clientcmdapi.Config, string, error) {
	targetPath, err := filepath.EvalSymlinks(configFile)
	if err != nil {
		return clientcmdapi.Config{}, "", fmt.Errorf(
			"resolving kubeconfig persistence target %q: %w",
			configFile,
			err,
		)
	}

	merged, err := mergeWithExisting(config, path, configFile)
	if err != nil {
		return clientcmdapi.Config{}, "", err
	}

	return *merged, targetPath, nil
}

func existingMergeBeforeRename(
	configFile, targetPath string, originalInfo os.FileInfo, check func() error,
) func() error {
	return func() error {
		if err := validateFileIdentity(configFile, originalInfo); err != nil {
			return err
		}

		if err := validateFileIdentity(targetPath, originalInfo); err != nil {
			return err
		}

		current, err := os.Stat(targetPath)
		if err != nil {
			return err
		}

		if err := rejectHardLinkedFile(targetPath, current); err != nil {
			return err
		}

		if check != nil {
			return check()
		}

		return nil
	}
}

func loadExistingForMerge(configFile string) ([]byte, fileMetadata, os.FileInfo, bool, error) {
	file, err := os.Open(configFile) //nolint:gosec // Backend-selected persistence path.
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

func rollbackMergedConfig(
	configFile, targetPath string, committedInfo os.FileInfo,
	originalData []byte, metadata fileMetadata, existed bool,
	check func() error, ops atomicWriteOps,
) error {
	if err := validateFileIdentity(configFile, committedInfo); err != nil {
		return err
	}

	if err := validateFileIdentity(targetPath, committedInfo); err != nil {
		return err
	}

	if existed {
		return writeFileAtomically(targetPath, originalData, metadata, ops, check)
	}

	if err := ops.remove(targetPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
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
	return ModifyConfigFile(path, func(config *clientcmdapi.Config) error {
		return removeContextFromConfig(config, contextName)
	})
}

// RemoveContextFromFile rejects managed aliases before deleting a persisted context.
func (p *FilePolicy) RemoveContextFromFile(contextName, path string, source int) error {
	return p.ModifyConfigFile(path, source, func(config *clientcmdapi.Config, _ int) error {
		return removeContextFromConfig(config, contextName)
	}, nil)
}

func removeContextFromConfig(config *clientcmdapi.Config, contextName string) error {
	contextConfig, ok := config.Contexts[contextName]
	if !ok {
		return errors.New("context not found in kubeconfig")
	}

	clusterToRemove := contextConfig.Cluster
	userToRemove := contextConfig.AuthInfo

	delete(config.Contexts, contextName)

	removeOrphanedClusterAndUser(config, clusterToRemove, userToRemove)

	return nil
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
