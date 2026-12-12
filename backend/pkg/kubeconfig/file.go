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

// kubeConfigLockSuffix is added to a kubeconfig path to get the file Headlamp
// takes its flock on. It can't be ".lock": client-go (so kubectl too) treats an
// existing "<kubeconfig>.lock" as a lock someone else holds, and a flock file
// stays on disk after Unlock, so kubectl couldn't write the kubeconfig anymore.
const kubeConfigLockSuffix = ".headlamp.lock"

// lockKubeConfigFile acquires an exclusive file lock on configPath +
// kubeConfigLockSuffix, blocking up to the deadline in ctx. It returns whether
// the lock was acquired, the flock handle (so the caller can unlock), and any error.
func lockKubeConfigFile(ctx context.Context, configPath string) (bool, *flock.Flock, error) {
	if configPath == "" {
		return false, nil, fmt.Errorf("kubeconfig path is empty")
	}

	lockPath := configPath + kubeConfigLockSuffix
	fileLock := flock.New(lockPath)
	locked, err := fileLock.TryLockContext(ctx, time.Second)

	return locked, fileLock, err
}

// ModifyConfigFile holds the shared file lock across loading, modifying, writing
// and publishing the committed kubeconfig to optional callbacks.
func ModifyConfigFile(
	path string, modify func(*clientcmdapi.Config) error, committed ...func(*clientcmdapi.Config) error,
) error {
	return withKubeConfigLocks(path, func() error {
		return modifyConfigFile(path, modify, committed...)
	})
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
