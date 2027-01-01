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

package helm

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/gofrs/flock"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"sigs.k8s.io/yaml"

	"helm.sh/helm/v3/pkg/chart"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/getter"
	"helm.sh/helm/v3/pkg/helmpath"
	"helm.sh/helm/v3/pkg/registry"
	"helm.sh/helm/v3/pkg/repo"
)

const (
	defaultNewConfigFileMode         os.FileMode = os.FileMode(0o644)
	defaultNewConfigFolderMode       os.FileMode = os.FileMode(0o770)
	maxDynamicRepositories                       = 16
	maxRepositoryIndexBytes          int64       = 32 << 20
	maxDynamicRepositoryIndexBytes   int64       = 8 << 20
	maxDynamicRepositoryTotalBytes   int64       = 32 << 20
	maxDynamicRepositoryConfigBytes  int64       = 256 << 10
	maxRepositoryRequestBytes        int64       = 64 << 10
	maxRepositoryTLSFileSize         int64       = 1 << 20
	maxConcurrentRepositorySnapshots             = 8
	defaultRepositoryDownloadTimeout             = 30 * time.Second
	repositorySnapshotPrefix                     = ".helm-read-snapshot-"
	repositoryUpdatePrefix                       = ".helm-repository-update-"
	repositoryDirectoryLease                     = ".directory-lease"
)

// afterRepositoryIndexPublish is a test hook for pausing between the index and
// config rename while the state lock remains exclusive.
var (
	errRepositoryNotFound             = errors.New("repository not found")
	errRepositoryLockNotAcquired      = errors.New("repository lock not acquired")
	errRepositoryIndexTooLarge        = errors.New("repository index exceeds size limit")
	errRepositorySnapshotTimeout      = errors.New("timed out waiting for repository snapshot slot")
	errDynamicRepositoryLimit         = fmt.Errorf("maximum %d dynamic Helm repositories reached", maxDynamicRepositories)
	repositoryStateLocks              [64]sync.RWMutex
	afterRepositoryIndexPublish       func()
	afterRepositoryDirectoryLeaseOpen func()
	repositorySnapshotSlots           = make(chan struct{}, maxConcurrentRepositorySnapshots)
	repositorySnapshotSlotWait        = 30 * time.Second
	repositoryIndexDownloadTimeout    = defaultRepositoryDownloadTimeout
	dependencyRefreshTimeout          = defaultChartDownloadTimeout
)

// repositoryUpdateJournal records a complete staged config/index pair until both
// live paths are replaced, allowing an exclusive reader to recover after exit.
type repositoryUpdateJournal struct {
	TransactionDir string `json:"transactionDir"`
	RepositoryName string `json:"repositoryName"`
}

// repositoryStateLock stripes config/index readers and writers. Fixed stripes
// bound memory while ensuring one process cannot observe a split URL/index pair.
func repositoryStateLock(settings *cli.EnvSettings) *sync.RWMutex {
	hash := fnv.New32a()
	_, _ = hash.Write([]byte(filepath.Clean(settings.RepositoryConfig)))

	return &repositoryStateLocks[hash.Sum32()%uint32(len(repositoryStateLocks))]
}

// acquireRepositoryStateFileLock coordinates config/index snapshots across
// Headlamp processes. The caller must unlock it and must retain the
// process-local RW lock for the same operation.
func acquireRepositoryStateFileLock(settings *cli.EnvSettings) (*flock.Flock, error) {
	lockPath := settings.RepositoryConfig + ".state.lock"
	if err := os.MkdirAll(filepath.Dir(lockPath), privateRepositoryFolderMode); err != nil {
		return nil, err
	}

	lock := flock.New(lockPath)

	ctx, cancel := context.WithTimeout(context.Background(), timeoutForLock)
	defer cancel()

	locked, err := lock.TryLockContext(ctx, time.Second)
	if err := ensureRepositoryFileLocked(locked, err); err != nil {
		return nil, err
	}

	return lock, nil
}

// copyRepositorySnapshot copies the config and its referenced regular index
// files into private snapshot settings. Missing source paths are represented by
// an empty snapshot; orphaned indexes are deliberately ignored.
func copyRepositorySnapshot(
	settings, snapshotSettings *cli.EnvSettings,
) error {
	if err := copyFileForRollback(
		settings.RepositoryConfig,
		snapshotSettings.RepositoryConfig,
	); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}

	repoFile, err := repo.LoadFile(settings.RepositoryConfig)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}

	if err != nil {
		return err
	}

	for _, repository := range repoFile.Repositories {
		indexName := helmpath.CacheIndexFile(repository.Name)
		if err := copyFileForRollback(
			filepath.Join(settings.RepositoryCache, indexName),
			filepath.Join(snapshotSettings.RepositoryCache, indexName),
		); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}

	return nil
}

// snapshotRepositorySettings copies the config/index pair while both in-process
// and inter-process readers are synchronized. Network downloads may then use
// the isolated snapshot without holding either lock.
func snapshotRepositorySettings(settings *cli.EnvSettings) (*cli.EnvSettings, func(), error) {
	return snapshotRepositorySettingsWithTimeout(settings, repositorySnapshotSlotWait)
}

// snapshotRepositorySettingsWithTimeout bounds admission wait independently
// from the later network lifetime and copies only live repository state.
func snapshotRepositorySettingsWithTimeout(
	settings *cli.EnvSettings,
	slotWait time.Duration,
) (*cli.EnvSettings, func(), error) {
	parent := filepath.Dir(settings.RepositoryCache)
	if err := os.MkdirAll(parent, privateRepositoryFolderMode); err != nil {
		return nil, nil, err
	}

	if err := reclaimAbandonedRepositoryDirectories(parent, repositorySnapshotPrefix); err != nil {
		return nil, nil, err
	}

	if err := acquireRepositorySnapshotSlot(slotWait); err != nil {
		return nil, nil, err
	}

	snapshotRoot, lease, err := createRepositorySnapshotDirectory(parent)
	if err != nil {
		return nil, nil, err
	}

	cleanup := repositorySnapshotCleanup(snapshotRoot, lease)
	snapshotSettings := *settings
	snapshotSettings.RepositoryConfig = filepath.Join(snapshotRoot, "repositories.yaml")
	snapshotSettings.RepositoryCache = filepath.Join(snapshotRoot, "cache")

	if err := os.MkdirAll(snapshotSettings.RepositoryCache, privateRepositoryFolderMode); err != nil {
		cleanup()
		return nil, nil, err
	}

	stateLock := repositoryStateLock(settings)
	stateLock.Lock()

	fileStateLock, err := acquireRepositoryStateFileLock(settings)
	if err != nil {
		stateLock.Unlock()
		cleanup()

		return nil, nil, err
	}

	defer stateLock.Unlock()
	defer func() { _ = fileStateLock.Unlock() }()

	if err := recoverRepositoryUpdate(settings); err != nil {
		cleanup()
		return nil, nil, err
	}

	if err := copyRepositorySnapshot(settings, &snapshotSettings); err != nil {
		cleanup()
		return nil, nil, err
	}

	return &snapshotSettings, cleanup, nil
}

// createRepositorySnapshotDirectory reserves and leases one snapshot
// directory while preserving bounded snapshot admission.
func createRepositorySnapshotDirectory(parent string) (string, *flock.Flock, error) {
	snapshotRoot, lease, err := createRepositoryWorkingDirectory(parent, repositorySnapshotPrefix)
	if err != nil {
		<-repositorySnapshotSlots

		return "", nil, err
	}

	return snapshotRoot, lease, nil
}

// createRepositoryWorkingDirectory serializes creation with reclamation until
// the new directory's lease is owned by the caller.
func createRepositoryWorkingDirectory(parent, prefix string) (string, *flock.Flock, error) {
	admission, err := acquireRepositoryDirectoryAdmission(parent)
	if err != nil {
		return "", nil, err
	}
	defer func() { _ = admission.Unlock() }()

	directory, err := os.MkdirTemp(parent, prefix)
	if err != nil {
		return "", nil, err
	}

	lease, err := acquireRepositoryDirectoryLease(directory)
	if err != nil {
		_ = os.RemoveAll(directory)

		return "", nil, err
	}

	return directory, lease, nil
}

// acquireRepositoryDirectoryAdmission coordinates temporary directory
// creation and cleanup across Headlamp processes.
func acquireRepositoryDirectoryAdmission(parent string) (*flock.Flock, error) {
	lock := flock.New(filepath.Join(parent, ".helm-repository-directories.lock"))

	ctx, cancel := context.WithTimeout(context.Background(), timeoutForLock)
	defer cancel()

	locked, err := lock.TryLockContext(ctx, time.Second)
	if err := ensureRepositoryFileLocked(locked, err); err != nil {
		return nil, err
	}

	return lock, nil
}

// repositorySnapshotCleanup releases the directory lease and snapshot slot
// exactly once.
func repositorySnapshotCleanup(snapshotRoot string, lease *flock.Flock) func() {
	var cleanupOnce sync.Once

	return func() {
		cleanupOnce.Do(func() {
			_ = lease.Unlock()
			_ = os.RemoveAll(snapshotRoot)

			<-repositorySnapshotSlots
		})
	}
}

// acquireRepositoryDirectoryLease creates the marker used by cross-process
// reclamation to distinguish active and abandoned work.
func acquireRepositoryDirectoryLease(directory string) (*flock.Flock, error) {
	leasePath := filepath.Join(directory, repositoryDirectoryLease)

	file, err := os.OpenFile( //nolint:gosec // Directory is internally controlled.
		leasePath,
		os.O_CREATE|os.O_RDWR,
		privateRepositoryFileMode,
	)
	if err != nil {
		return nil, err
	}

	if err := file.Close(); err != nil {
		return nil, err
	}

	if afterRepositoryDirectoryLeaseOpen != nil {
		afterRepositoryDirectoryLeaseOpen()
	}

	lease := flock.New(leasePath)
	locked, err := lease.TryLock()
	if err := ensureRepositoryFileLocked(locked, err); err != nil {
		return nil, err
	}

	return lease, nil
}

// reclaimAbandonedRepositoryDirectories removes matching directories only
// when their process lease can be acquired.
func reclaimAbandonedRepositoryDirectories(parent, prefix string) error {
	admission, err := acquireRepositoryDirectoryAdmission(parent)
	if err != nil {
		return err
	}
	defer func() { _ = admission.Unlock() }()

	entries, err := os.ReadDir(parent)
	if err != nil {
		return err
	}

	for _, entry := range entries {
		if !entry.IsDir() || !strings.HasPrefix(entry.Name(), prefix) {
			continue
		}

		directory := filepath.Join(parent, entry.Name())

		leasePath := filepath.Join(directory, repositoryDirectoryLease)
		if _, err := os.Stat(leasePath); err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}

			return err
		}

		lease := flock.New(leasePath)
		locked, err := lease.TryLock()
		if errors.Is(err, os.ErrNotExist) {
			continue
		}

		if err != nil {
			return err
		}

		if !locked {
			continue
		}

		_ = lease.Unlock()

		if err := os.RemoveAll(directory); err != nil {
			return err
		}
	}

	return nil
}

// acquireRepositorySnapshotSlot bounds shared snapshot waiters.
func acquireRepositorySnapshotSlot(slotWait time.Duration) error {
	timer := time.NewTimer(slotWait)
	defer timer.Stop()

	select {
	case repositorySnapshotSlots <- struct{}{}:
	case <-timer.C:
		return errRepositorySnapshotTimeout
	}

	return nil
}

// repositoryUpdateJournalPath returns the recovery marker for one config.
func repositoryUpdateJournalPath(settings *cli.EnvSettings) string {
	return settings.RepositoryConfig + ".update"
}

// writeRepositoryUpdateJournal atomically makes an update recoverable before
// either live repository file is changed.
func writeRepositoryUpdateJournal(settings *cli.EnvSettings, journal repositoryUpdateJournal) error {
	contents, err := json.Marshal(journal)
	if err != nil {
		return err
	}

	fileMode, err := repositoryConfigFileMode(settings)
	if err != nil {
		return err
	}

	temp, err := os.CreateTemp(filepath.Dir(settings.RepositoryConfig), ".helm-repository-update-journal-*")
	if err != nil {
		return err
	}

	tempPath := temp.Name()
	defer func() { _ = os.Remove(tempPath) }()

	if err := temp.Chmod(fileMode); err != nil {
		_ = temp.Close()
		return err
	}

	if _, err := temp.Write(contents); err != nil {
		_ = temp.Close()
		return err
	}

	if err := temp.Sync(); err != nil {
		_ = temp.Close()
		return err
	}

	if err := temp.Close(); err != nil {
		return err
	}

	return os.Rename(tempPath, repositoryUpdateJournalPath(settings))
}

// installRepositoryUpdateFile atomically publishes source while keeping a
// rollback copy. The source remains available for crash recovery.
func installRepositoryUpdateFile(source, destination string) (func(), func(), error) {
	info, err := os.Stat(source)
	if err != nil {
		return nil, nil, err
	}

	staged, err := os.CreateTemp(filepath.Dir(destination), "."+filepath.Base(destination)+".staged-*")
	if err != nil {
		return nil, nil, err
	}

	stagedPath := staged.Name()

	if err := staged.Close(); err != nil {
		return nil, nil, err
	}

	_ = os.Remove(stagedPath)

	if err := copyFileForRollback(source, stagedPath); err != nil {
		return nil, nil, err
	}

	if err := os.Chmod(stagedPath, info.Mode().Perm()); err != nil {
		_ = os.Remove(stagedPath)
		return nil, nil, err
	}

	return replaceFileAtomically(stagedPath, destination)
}

// recoverRepositoryUpdate completes an interrupted config/index publication.
// The exclusive state locks must already be held. The journal remains until
// both versioned sources have been copied, making every recovery step idempotent.
func recoverRepositoryUpdate(settings *cli.EnvSettings) error {
	journalPath := repositoryUpdateJournalPath(settings)

	contents, err := os.ReadFile(journalPath) //nolint:gosec // Path derives from controlled Helm settings.
	if errors.Is(err, os.ErrNotExist) {
		return reclaimAbandonedRepositoryDirectories(
			filepath.Dir(settings.RepositoryConfig),
			repositoryUpdatePrefix,
		)
	}

	if err != nil {
		return err
	}

	var journal repositoryUpdateJournal
	if err := json.Unmarshal(contents, &journal); err != nil {
		return fmt.Errorf("decoding interrupted Helm repository update: %w", err)
	}

	if journal.RepositoryName == "" ||
		filepath.Dir(journal.TransactionDir) != filepath.Clean(filepath.Dir(settings.RepositoryConfig)) ||
		!strings.HasPrefix(filepath.Base(journal.TransactionDir), repositoryUpdatePrefix) {
		return errors.New("invalid interrupted Helm repository update journal")
	}

	configSource := filepath.Join(journal.TransactionDir, "repositories.yaml")
	indexSource := filepath.Join(journal.TransactionDir, helmpath.CacheIndexFile(journal.RepositoryName))
	indexDestination := filepath.Join(settings.RepositoryCache, helmpath.CacheIndexFile(journal.RepositoryName))

	commitIndex, rollbackIndex, err := installRepositoryUpdateFile(indexSource, indexDestination)
	if err != nil {
		return err
	}

	commitConfig, _, err := installRepositoryUpdateFile(configSource, settings.RepositoryConfig)
	if err != nil {
		rollbackIndex()
		return err
	}

	commitConfig()
	commitIndex()

	if err := os.Remove(journalPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}

	return os.RemoveAll(journal.TransactionDir)
}

// acquireRepositoryReadState serializes recovery and repository readers under
// both process-local and cross-process exclusive locks.
func acquireRepositoryReadState(settings *cli.EnvSettings) (*sync.RWMutex, *flock.Flock, error) {
	stateLock := repositoryStateLock(settings)
	stateLock.Lock()

	fileStateLock, err := acquireRepositoryStateFileLock(settings)
	if err != nil {
		stateLock.Unlock()

		return nil, nil, err
	}

	if err := recoverRepositoryUpdate(settings); err != nil {
		_ = fileStateLock.Unlock()
		stateLock.Unlock()

		return nil, nil, err
	}

	return stateLock, fileStateLock, nil
}

// recoverRepositoryUpdateWithLock recovers any interrupted update before a
// mutator starts reading the repository config under its separate file lock.
func recoverRepositoryUpdateWithLock(settings *cli.EnvSettings) error {
	stateLock, fileStateLock, err := acquireRepositoryReadState(settings)
	if err != nil {
		return err
	}

	_ = fileStateLock.Unlock()
	stateLock.Unlock()

	return nil
}

// isScopedRepositoryPath reports whether path belongs to a per-user store,
// which uses private modes, rather than the legacy shared desktop/unsafe store.
func isScopedRepositoryPath(path string) bool {
	return hasRepositoryNamespace(path, "users") ||
		hasRepositoryNamespace(path, "dynamic-users")
}

// hasRepositoryNamespace reports whether path starts with or contains an exact
// user-store namespace component, including relative Helm configuration paths.
func hasRepositoryNamespace(path, namespace string) bool {
	normalized := strings.TrimPrefix(filepath.ToSlash(filepath.Clean(path)), "./")

	return strings.HasPrefix(normalized, namespace+"/") ||
		strings.Contains(normalized, "/"+namespace+"/")
}

// isDynamicRepositoryPath selects the stricter limits for request-created
// dynamic Helm stores.
func isDynamicRepositoryPath(path string) bool {
	return hasRepositoryNamespace(path, "dynamic-users")
}

// repositoryFolderMode returns the private directory mode for scoped user
// stores and the legacy Helm mode for shared desktop/unsafe compatibility.
func repositoryFolderMode(settings *cli.EnvSettings) os.FileMode {
	if isScopedRepositoryPath(settings.RepositoryConfig) {
		return privateRepositoryFolderMode
	}

	return defaultNewConfigFolderMode
}

// repositoryConfigFileMode returns the mode for writing a repository config.
// Scoped stores are private. The shared store keeps the existing config's
// permissions, as Helm's in-place writes do, so Headlamp never widens a
// private Helm CLI config; a new shared config uses defaultNewConfigFileMode.
func repositoryConfigFileMode(settings *cli.EnvSettings) (os.FileMode, error) {
	if isScopedRepositoryPath(settings.RepositoryConfig) {
		return privateRepositoryFileMode, nil
	}

	info, err := os.Stat(settings.RepositoryConfig)
	if errors.Is(err, os.ErrNotExist) {
		return defaultNewConfigFileMode, nil
	}

	if err != nil {
		return 0, err
	}

	return info.Mode().Perm(), nil
}

// writeRepositoryFile writes the config in place under the state locks.
// Scoped stores are forced to the private mode so existing 0644 user stores
// are repaired; the shared store keeps its mode, as Helm's own writes do.
func writeRepositoryFile(repoFile *repo.File, settings *cli.EnvSettings) error {
	stateLock := repositoryStateLock(settings)
	stateLock.Lock()
	defer stateLock.Unlock()

	fileStateLock, err := acquireRepositoryStateFileLock(settings)
	if err != nil {
		return err
	}
	defer func() { _ = fileStateLock.Unlock() }()

	if err := recoverRepositoryUpdate(settings); err != nil {
		return err
	}

	fileMode, err := repositoryConfigFileMode(settings)
	if err != nil {
		return err
	}

	if err := repoFile.WriteFile(settings.RepositoryConfig, fileMode); err != nil {
		return err
	}

	if !isScopedRepositoryPath(settings.RepositoryConfig) {
		return nil
	}

	return os.Chmod(settings.RepositoryConfig, fileMode)
}

// replaceFileAtomically installs staged over destination while retaining a
// rollback copy. The caller must invoke exactly one returned commit or rollback.
func replaceFileAtomically(staged, destination string) (func(), func(), error) {
	backup, err := os.CreateTemp(filepath.Dir(destination), "."+filepath.Base(destination)+".backup-*")
	if err != nil {
		return nil, nil, err
	}

	backupPath := backup.Name()
	if err := backup.Close(); err != nil {
		_ = os.Remove(backupPath)
		return nil, nil, err
	}

	_ = os.Remove(backupPath)

	hadDestination := false
	if _, err := os.Stat(destination); err == nil {
		hadDestination = true

		if err := copyFileForRollback(destination, backupPath); err != nil {
			return nil, nil, err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, nil, err
	}

	if err := os.Rename(staged, destination); err != nil {
		if hadDestination {
			_ = os.Rename(backupPath, destination)
		}

		return nil, nil, err
	}

	commit := func() {
		if hadDestination {
			_ = os.Remove(backupPath)
		}
	}
	rollback := func() {
		if hadDestination {
			_ = os.Rename(backupPath, destination)
		} else {
			_ = os.Remove(destination)
		}
	}

	return commit, rollback, nil
}

// copyFileForRollback preserves the live path for readers while preparing an
// independent rollback copy before one atomic rename publishes replacement.
func copyFileForRollback(source, destination string) error {
	input, err := os.Open(source) //nolint:gosec // Source is a controlled Helm config/cache path.
	if err != nil {
		return err
	}
	defer func() { _ = input.Close() }()

	info, err := input.Stat()
	if err != nil {
		return err
	}

	//nolint:gosec // Destination is the same-directory controlled rollback path.
	output, err := os.OpenFile(destination, os.O_WRONLY|os.O_CREATE|os.O_EXCL, info.Mode().Perm())
	if err != nil {
		return err
	}

	_, copyErr := io.Copy(output, input)
	closeErr := output.Close()

	if copyErr != nil {
		return copyErr
	}

	return closeErr
}

// AddUpdateRepoRequest is the untrusted HTTP payload for repository add/update.
//
// CertFile, KeyFile, and CAFile are intentionally omitted from this struct.
// Accepting filesystem paths from HTTP clients would allow arbitrary local
// file reads on the server. These values are preserved from the existing
// repo entry only (server-side state).
type AddUpdateRepoRequest struct {
	Name                  string  `json:"name"`
	URL                   string  `json:"url"`
	Username              *string `json:"username"`
	Password              *string `json:"password"`
	InsecureSkipTLSverify *bool   `json:"insecureSkipTLSverify"`
	PassCredentialsAll    *bool   `json:"passCredentialsAll"`
}

// decodeAddUpdateRepoRequest bounds untrusted repository metadata before JSON
// decoding so credentials cannot consume unbounded memory.
func decodeAddUpdateRepoRequest(
	w http.ResponseWriter,
	r *http.Request,
	request *AddUpdateRepoRequest,
) error {
	r.Body = http.MaxBytesReader(w, r.Body, maxRepositoryRequestBytes)
	decoder := json.NewDecoder(r.Body)

	if err := decoder.Decode(request); err != nil {
		return err
	}

	// Read through EOF so trailing whitespace cannot bypass the body limit.
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		if err != nil {
			return err
		}

		return errors.New("request body must contain a single JSON value")
	}

	return nil
}

// Validate enforces the repository name and URL boundary accepted by the HTTP
// API. Names cannot traverse paths, and only HTTP(S) URLs with a host are
// accepted; filesystem-backed TLS and credential paths cannot be supplied.
func (r AddUpdateRepoRequest) Validate() error {
	if strings.TrimSpace(r.Name) == "" {
		return errors.New("name is required")
	}

	if strings.ContainsAny(r.Name, `/\`) || strings.Contains(r.Name, "..") {
		return errors.New("name must not contain path separators or '..'")
	}

	if strings.TrimSpace(r.URL) == "" {
		return errors.New("url is required")
	}

	u, err := url.ParseRequestURI(r.URL)
	if err != nil {
		return errors.New("invalid url")
	}

	scheme := strings.ToLower(u.Scheme)
	if scheme == "oci" {
		return errors.New("OCI registries can't be added as repositories")
	}

	if scheme != "http" && scheme != "https" {
		return errors.New("url scheme must be http or https")
	}

	if u.Hostname() == "" {
		return errors.New("url host is required")
	}

	return nil
}

// createFileIfNotThere atomically initializes an empty repository config
// without truncating a file created by a concurrent request or process.
func createFileIfNotThere(fileName string) error {
	file, err := createFullPath(fileName)
	if err == nil {
		return file.Close()
	}

	if errors.Is(err, os.ErrExist) {
		return nil
	}

	return err
}

func lockRepositoryFile(lockCtx context.Context, repositoryConfig string) (bool, *flock.Flock, error) {
	var lockPath string

	repoFileExt := filepath.Ext(repositoryConfig)

	if len(repoFileExt) > 0 && len(repoFileExt) < len(repositoryConfig) {
		lockPath = strings.TrimSuffix(repositoryConfig, repoFileExt) + ".lock"
	} else {
		lockPath = repositoryConfig + ".lock"
	}

	fileLock := flock.New(lockPath)

	// The context bounds the total wait; this duration controls how often the lock is retried.
	locked, err := fileLock.TryLockContext(lockCtx, time.Second)

	return locked, fileLock, err
}

func ensureRepositoryFileLocked(locked bool, err error) error {
	if err != nil {
		return err
	}

	if !locked {
		return errRepositoryLockNotAcquired
	}

	return nil
}

const timeoutForLock = 30 * time.Second

// applyRequestFields applies non-nil fields from request onto entry,
// leaving existing entry values unchanged for any field not set in the request.
func applyRequestFields(entry *repo.Entry, request AddUpdateRepoRequest) {
	if request.Username != nil {
		entry.Username = *request.Username
	}

	if request.Password != nil {
		entry.Password = *request.Password
	}

	if request.InsecureSkipTLSverify != nil {
		entry.InsecureSkipTLSverify = *request.InsecureSkipTLSverify
	}

	if request.PassCredentialsAll != nil {
		entry.PassCredentialsAll = *request.PassCredentialsAll
	}
}

// dropWeakenedInheritedCredentials removes administrator-provisioned secrets
// before a caller weakens transport verification or broadens credential
// forwarding. Explicit caller credentials, if any, are applied afterward.
func dropWeakenedInheritedCredentials(entry, existing *repo.Entry, request AddUpdateRepoRequest) {
	weakenedTLS := request.InsecureSkipTLSverify != nil &&
		*request.InsecureSkipTLSverify &&
		!existing.InsecureSkipTLSverify
	broadenedForwarding := request.PassCredentialsAll != nil &&
		*request.PassCredentialsAll &&
		!existing.PassCredentialsAll

	if weakenedTLS {
		entry.Password = ""
		entry.CertFile = ""
		entry.KeyFile = ""
	}

	if broadenedForwarding {
		entry.Username = ""
		entry.Password = ""
	}
}

// generalRepositoryIndexDownloadTimeout matches Helm's default HTTP timeout,
// which `helm repo add` and `helm repo update` also use. It applies to every
// store except request-supplied dynamic stores, which keep the stricter
// repositoryIndexDownloadTimeout.
var generalRepositoryIndexDownloadTimeout = getter.DefaultHTTPTimeout * time.Second

// repositoryIndexTimeout returns the per-request index download timeout for
// the store that owns settings.
func repositoryIndexTimeout(settings *cli.EnvSettings) time.Duration {
	if isDynamicRepositoryPath(settings.RepositoryConfig) {
		return repositoryIndexDownloadTimeout
	}

	return generalRepositoryIndexDownloadTimeout
}

// newConfiguredChartRepository keeps downloaded indexes inside the handler's
// settings-owned cache and bounds the download in every store mode. Dynamic
// stores retain their stricter 8 MiB per-index quota; ordinary user and
// shared/desktop stores receive a 32 MiB compatibility allowance. Helm indexes
// are uncompressed YAML and large public catalogs can exceed 8 MiB, while 32
// MiB remains bounded before Helm parses the YAML and materializes chart data.
// Likewise, dynamic stores keep a 30 second request timeout while other stores
// use Helm's default.
func newConfiguredChartRepository(entry *repo.Entry, settings *cli.EnvSettings) (*repo.ChartRepository, error) {
	return newConfiguredChartRepositoryWithTimeout(entry, settings, repositoryIndexTimeout(settings))
}

// newConfiguredChartRepositoryWithTimeout builds Helm's repository client with
// the store-specific byte limit and caller-provided request deadline.
func newConfiguredChartRepositoryWithTimeout(
	entry *repo.Entry,
	settings *cli.EnvSettings,
	timeout time.Duration,
) (*repo.ChartRepository, error) {
	chartRepo, err := repo.NewChartRepository(entry, getter.All(settings))
	if err != nil {
		return nil, err
	}

	chartRepo.CachePath = settings.RepositoryCache

	limit := maxRepositoryIndexBytes
	if isDynamicRepositoryPath(settings.RepositoryConfig) {
		limit = maxDynamicRepositoryIndexBytes
	}

	chartRepo.Client = &boundedRepositoryGetter{
		entry:   entry,
		limit:   limit,
		timeout: timeout,
	}

	return chartRepo, nil
}

// downloadRepositoryIndex downloads an index and returns a stable,
// user-facing error on failure; the details are logged.
func downloadRepositoryIndex(chartRepo *repo.ChartRepository, entry *repo.Entry) (string, error) {
	indexPath, err := chartRepo.DownloadIndexFile()
	if err != nil {
		return "", newRepositoryIndexError(entry, err)
	}

	return indexPath, nil
}

// boundedRepositoryGetter bounds index bytes and request duration before Helm
// materializes untrusted repository state.
type boundedRepositoryGetter struct {
	entry   *repo.Entry
	limit   int64
	timeout time.Duration
}

// Get fetches and bounds one repository index before Helm parses it.
func (g *boundedRepositoryGetter) Get(
	href string,
	_ ...getter.Option,
) (*bytes.Buffer, error) {
	transport, err := repositoryDownloadTransport(g.entry)
	if err != nil {
		return nil, err
	}
	defer transport.CloseIdleConnections()

	request, err := repositoryDownloadRequest(g.entry, href)
	if err != nil {
		return nil, err
	}

	client := &http.Client{
		Transport: transport,
		Timeout:   g.timeout,
	}

	response, err := client.Do(request)
	if err != nil {
		return nil, err
	}

	defer func() { _ = response.Body.Close() }()

	if response.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("failed to fetch %s: %s", href, response.Status)
	}

	if response.ContentLength > g.limit {
		return nil, errRepositoryIndexTooLarge
	}

	contents, err := io.ReadAll(io.LimitReader(response.Body, g.limit+1))
	if err != nil {
		return nil, err
	}

	if int64(len(contents)) > g.limit {
		return nil, errRepositoryIndexTooLarge
	}

	return bytes.NewBuffer(contents), nil
}

// repositoryDownloadTransport clones the default HTTP transport and applies the
// repository's private TLS and client-certificate policy.
func repositoryDownloadTransport(entry *repo.Entry) (*http.Transport, error) {
	baseTransport, ok := http.DefaultTransport.(*http.Transport)
	if !ok {
		baseTransport = &http.Transport{Proxy: http.ProxyFromEnvironment}
	}

	transport := baseTransport.Clone()
	transport.DisableCompression = true

	tlsConfig, err := repositoryDownloadTLSConfig(entry, transport.TLSClientConfig)
	if err != nil {
		transport.CloseIdleConnections()
		return nil, err
	}

	transport.TLSClientConfig = tlsConfig

	return transport, nil
}

// repositoryDownloadTLSConfig replaces, rather than augments, system roots when
// a repository CA is configured, and preserves explicit mutual TLS settings.
func repositoryDownloadTLSConfig(entry *repo.Entry, existing *tls.Config) (*tls.Config, error) {
	tlsConfig := existing
	if tlsConfig == nil {
		tlsConfig = &tls.Config{MinVersion: tls.VersionTLS12}
	} else {
		tlsConfig = tlsConfig.Clone()
	}

	if entry.CAFile != "" {
		pem, err := kubeconfig.ReadBoundedRegularFile(
			entry.CAFile,
			maxRepositoryTLSFileSize,
			"repository CA",
		)
		if err != nil {
			return nil, fmt.Errorf("read repository CA file: %w", err)
		}

		roots := x509.NewCertPool()
		if !roots.AppendCertsFromPEM(pem) {
			return nil, errors.New("repository CA file contains no certificates")
		}

		tlsConfig.RootCAs = roots
	}

	if entry.CertFile != "" || entry.KeyFile != "" {
		certificate, err := loadRepositoryClientCertificate(entry.CertFile, entry.KeyFile)
		if err != nil {
			return nil, err
		}

		tlsConfig.Certificates = append(tlsConfig.Certificates, certificate)
	}

	tlsConfig.InsecureSkipVerify = entry.InsecureSkipTLSverify

	return tlsConfig, nil
}

// loadRepositoryClientCertificate loads a bounded mutual-TLS keypair without
// blocking on Unix special files or buffering oversized credential files.
func loadRepositoryClientCertificate(certFile, keyFile string) (tls.Certificate, error) {
	certPEM, err := kubeconfig.ReadBoundedRegularFile(
		certFile,
		maxRepositoryTLSFileSize,
		"repository client certificate",
	)
	if err != nil {
		return tls.Certificate{}, fmt.Errorf("load repository client certificate: %w", err)
	}

	keyPEM, err := kubeconfig.ReadBoundedRegularFile(
		keyFile,
		maxRepositoryTLSFileSize,
		"repository client key",
	)
	if err != nil {
		return tls.Certificate{}, fmt.Errorf("load repository client certificate: %w", err)
	}

	certificate, err := tls.X509KeyPair(certPEM, keyPEM)
	if err != nil {
		return tls.Certificate{}, fmt.Errorf("load repository client certificate: %w", err)
	}

	return certificate, nil
}

// refreshDependencyRepositoryIndexes prepares all indexes required by one chart
// under a fresh total deadline.
func refreshDependencyRepositoryIndexes(
	dependencies []*chart.Dependency,
	settings *cli.EnvSettings,
) error {
	return refreshDependencyRepositoryIndexesWithDeadline(
		dependencies,
		settings,
		time.Now().Add(dependencyRefreshTimeout),
	)
}

// refreshDependencyRepositoryIndexesWithDeadline shares the caller's overall
// chart preparation deadline across configured and generated repositories.
func refreshDependencyRepositoryIndexesWithDeadline(
	dependencies []*chart.Dependency,
	settings *cli.EnvSettings,
	deadline time.Time,
) error {
	repositories, err := repo.LoadFile(settings.RepositoryConfig)
	if errors.Is(err, os.ErrNotExist) {
		repositories = repo.NewFile()
	} else if err != nil {
		return err
	}

	configured, generated := dependencyRepositoryReferences(dependencies, repositories)
	for _, entry := range configured {
		timeout, err := remainingRepositoryIndexTimeout(settings, deadline)
		if err != nil {
			return err
		}

		chartRepository, err := newConfiguredChartRepositoryWithTimeout(entry, settings, timeout)
		if err != nil {
			return newRepositoryIndexError(entry, err)
		}

		if _, err := downloadRepositoryIndex(chartRepository, entry); err != nil {
			return err
		}
	}

	return refreshGeneratedDependencyRepositoryIndexes(generated, settings, deadline)
}

// dependencyRepositoryRefreshNeeded reports whether any dependency refers to
// a repository whose index must be downloaded. Local file:// and OCI
// dependencies need no index. A repository file that can't be read counts as
// needing a refresh, so the refresh reports the error.
func dependencyRepositoryRefreshNeeded(
	dependencies []*chart.Dependency,
	settings *cli.EnvSettings,
) bool {
	repositories, err := repo.LoadFile(settings.RepositoryConfig)
	if errors.Is(err, os.ErrNotExist) {
		repositories = repo.NewFile()
	} else if err != nil {
		return true
	}

	configured, generated := dependencyRepositoryReferences(dependencies, repositories)

	return len(configured)+len(generated) > 0
}

// dependencyRepositoryReferences resolves aliases and URLs to configured
// entries, returning only HTTP(S) repositories Helm must generate.
func dependencyRepositoryReferences(
	dependencies []*chart.Dependency,
	repositories *repo.File,
) ([]*repo.Entry, []string) {
	configured := make(map[string]*repo.Entry)
	generated := make(map[string]struct{})

	byName := make(map[string]*repo.Entry, len(repositories.Repositories))
	for _, entry := range repositories.Repositories {
		if entry != nil {
			byName[entry.Name] = entry
		}
	}

	for _, dependency := range dependencies {
		if dependency == nil {
			continue
		}

		addDependencyRepositoryReference(
			dependency.Repository,
			repositories.Repositories,
			byName,
			configured,
			generated,
		)
	}

	entries := make([]*repo.Entry, 0, len(configured))
	for _, entry := range configured {
		entries = append(entries, entry)
	}

	urls := make([]string, 0, len(generated))
	for repositoryURL := range generated {
		urls = append(urls, repositoryURL)
	}

	return entries, urls
}

// addDependencyRepositoryReference records one dependency's configured entries
// or its unconfigured URL, preserving duplicate-URL identity separation.
func addDependencyRepositoryReference(
	reference string,
	repositories []*repo.Entry,
	byName, configured map[string]*repo.Entry,
	generated map[string]struct{},
) {
	if reference == "" || strings.HasPrefix(reference, "file://") || registry.IsOCI(reference) {
		return
	}

	if name, alias := repositoryAliasName(reference); alias {
		if entry := byName[name]; entry != nil {
			configured[entry.Name] = entry
		}

		return
	}

	matched := false

	for _, entry := range repositories {
		if entry != nil && repositoryURLsEqual(entry.URL, reference) {
			configured[entry.Name] = entry
			matched = true
		}
	}

	if matched {
		return
	}

	parsed, err := url.ParseRequestURI(reference)
	if err == nil && (parsed.Scheme == "http" || parsed.Scheme == "https") {
		generated[reference] = struct{}{}
	}
}

// repositoryAliasName extracts the configured entry name from Helm's @name and
// alias:name dependency syntaxes.
func repositoryAliasName(reference string) (string, bool) {
	if strings.HasPrefix(reference, "@") {
		return strings.TrimPrefix(reference, "@"), true
	}

	if strings.HasPrefix(reference, "alias:") {
		return strings.TrimPrefix(reference, "alias:"), true
	}

	return "", false
}

// repositoryURLsEqual applies URL-normalized equality for dependency references
// without conflating credentials or path names.
func repositoryURLsEqual(first, second string) bool {
	firstURL, firstErr := url.Parse(first)

	secondURL, secondErr := url.Parse(second)
	if firstErr != nil || secondErr != nil {
		return filepath.Clean(first) == filepath.Clean(second)
	}

	if firstURL.Path == "" {
		firstURL.Path = "/"
	}

	if secondURL.Path == "" {
		secondURL.Path = "/"
	}

	firstURL.Path = filepath.Clean(firstURL.Path)
	secondURL.Path = filepath.Clean(secondURL.Path)

	return firstURL.String() == secondURL.String()
}

// refreshGeneratedDependencyRepositoryIndexes gives unmanaged HTTP(S)
// dependencies the same names and bounded downloader used by Helm Manager.
func refreshGeneratedDependencyRepositoryIndexes(
	repositoryURLs []string,
	settings *cli.EnvSettings,
	deadline time.Time,
) error {
	for _, repositoryURL := range repositoryURLs {
		timeout, err := remainingRepositoryIndexTimeout(settings, deadline)
		if err != nil {
			return err
		}

		sum := sha256.Sum256([]byte(repositoryURL))
		entry := &repo.Entry{
			Name: "helm-manager-" + hex.EncodeToString(sum[:]),
			URL:  repositoryURL,
		}

		chartRepository, err := newConfiguredChartRepositoryWithTimeout(entry, settings, timeout)
		if err != nil {
			return newRepositoryIndexError(entry, err)
		}

		if _, err := downloadRepositoryIndex(chartRepository, entry); err != nil {
			return err
		}
	}

	return nil
}

// remainingRepositoryIndexTimeout caps an index request by both the store's
// per-index timeout and the remaining total chart preparation deadline.
func remainingRepositoryIndexTimeout(
	settings *cli.EnvSettings,
	deadline time.Time,
) (time.Duration, error) {
	remaining, err := remainingChartPreparationTimeout(deadline)
	if err != nil {
		return 0, err
	}

	return min(remaining, repositoryIndexTimeout(settings)), nil
}

// repositoryDownloadRequest applies Basic authentication only to the same
// origin, or when the repository explicitly allows credential forwarding.
func repositoryDownloadRequest(entry *repo.Entry, href string) (*http.Request, error) {
	request, err := http.NewRequestWithContext(context.Background(), http.MethodGet, href, nil)
	if err != nil {
		return nil, err
	}

	credentialURL, err := url.Parse(entry.URL)
	if err != nil {
		return nil, err
	}

	targetURL, err := url.Parse(href)
	if err != nil {
		return nil, err
	}

	sameOrigin := credentialURL.Scheme == targetURL.Scheme && credentialURL.Host == targetURL.Host
	if (sameOrigin || entry.PassCredentialsAll) &&
		entry.Username != "" && entry.Password != "" {
		request.SetBasicAuth(entry.Username, entry.Password)
	}

	return request, nil
}

// validateDynamicRepositoryQuota verifies the proposed config and cache state
// fit every dynamic-store limit before publication.
func validateDynamicRepositoryQuota(
	repoFile *repo.File,
	replacementName, stagedIndex string,
	settings *cli.EnvSettings,
) error {
	if !isDynamicRepositoryPath(settings.RepositoryConfig) {
		return nil
	}

	count := len(repoFile.Repositories)
	if repoFile.Get(replacementName) == nil {
		count++
	}

	if count > maxDynamicRepositories {
		return errDynamicRepositoryLimit
	}

	stagedInfo, err := os.Stat(stagedIndex)
	if err != nil {
		return err
	}

	total, err := dynamicRepositoryCacheSize(
		settings.RepositoryCache,
		replacementName,
		stagedIndex,
	)
	if err != nil {
		return err
	}

	serializedConfig, err := yaml.Marshal(repoFile)
	if err != nil {
		return err
	}

	if int64(len(serializedConfig)) > maxDynamicRepositoryConfigBytes {
		return fmt.Errorf(
			"dynamic Helm repository config exceeds %d bytes",
			maxDynamicRepositoryConfigBytes,
		)
	}

	total += int64(len(serializedConfig))

	if stagedInfo.Size() > maxDynamicRepositoryIndexBytes {
		return errRepositoryIndexTooLarge
	}

	if total > maxDynamicRepositoryTotalBytes {
		return fmt.Errorf(
			"dynamic Helm repository cache exceeds %d bytes",
			maxDynamicRepositoryTotalBytes,
		)
	}

	return nil
}

// dynamicRepositoryCacheSize totals retained cache files and the candidate
// replacement, excluding the live files that the candidate will replace.
func dynamicRepositoryCacheSize(cacheRoot, replacementName, stagedIndex string) (int64, error) {
	total := int64(0)
	oldIndex := filepath.Join(cacheRoot, helmpath.CacheIndexFile(replacementName))

	err := filepath.WalkDir(cacheRoot, func(path string, entry fs.DirEntry, walkErr error) error {
		if errors.Is(walkErr, os.ErrNotExist) {
			return nil
		}

		if walkErr != nil {
			return walkErr
		}

		if entry.IsDir() {
			return nil
		}

		if path == oldIndex {
			return nil
		}

		info, err := entry.Info()
		if err != nil {
			return err
		}

		total += info.Size()

		return nil
	})
	if err != nil {
		return 0, err
	}

	info, err := os.Stat(stagedIndex)
	if err != nil {
		return 0, err
	}

	total += info.Size()

	return total, nil
}

// prepareRepositoryEntry applies untrusted HTTP fields while preserving
// administrator-owned fields only for same-URL replacements. The bool reports
// whether the named repository already exists.
func prepareRepositoryEntry(
	repoFile *repo.File,
	request AddUpdateRepoRequest,
) (*repo.Entry, bool) {
	entry := &repo.Entry{Name: request.Name, URL: request.URL}

	existing := repoFile.Get(request.Name)
	if existing != nil {
		copyExistingRepoFields(entry, existing)
		dropWeakenedInheritedCredentials(entry, existing, request)
	}

	applyRequestFields(entry, request)

	return entry, existing != nil
}

// publishNewRepository downloads and publishes a repository that does not yet
// exist. Mutations of an existing entry must use commitUpdatedRepository.
func publishNewRepository(entry *repo.Entry, repoFile *repo.File, settings *cli.EnvSettings) error {
	chartRepo, err := newConfiguredChartRepository(entry, settings)
	if err != nil {
		return newRepositoryIndexError(entry, err)
	}

	indexPath, err := downloadRepositoryIndex(chartRepo, entry)
	if err != nil {
		return err
	}

	repoFile.Update(entry)

	if err := validateDynamicRepositoryQuota(repoFile, entry.Name, indexPath, settings); err != nil {
		_ = os.Remove(indexPath)
		_ = os.Remove(filepath.Join(settings.RepositoryCache, helmpath.CacheChartsFile(entry.Name)))

		return err
	}

	return writeRepositoryFile(repoFile, settings)
}

// addRepository adds a repository with the given request fields to the helm config.
// Returns an error if the repository cannot be created or its index downloaded.
func addRepository(request AddUpdateRepoRequest, settings *cli.EnvSettings) error {
	err := createFileIfNotThere(settings.RepositoryConfig)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "creating empty RepositoryConfig file")
		return err
	}

	lockCtx, cancel := context.WithTimeout(context.Background(), timeoutForLock)
	defer cancel()

	locked, fileLock, err := lockRepositoryFile(lockCtx, settings.RepositoryConfig)
	if err = ensureRepositoryFileLocked(locked, err); err != nil {
		logger.Log(logger.LevelError, nil, err, "locking repository config file")
		return err
	}

	defer func() {
		if err := fileLock.Unlock(); err != nil {
			logger.Log(logger.LevelError, nil, err, "unlocking repository config file")
		}
	}()

	if err := recoverRepositoryUpdateWithLock(settings); err != nil {
		return err
	}

	repoFile, err := repo.LoadFile(settings.RepositoryConfig)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "reading repo file")
		return err
	}

	newRepo, replacing := prepareRepositoryEntry(repoFile, request)
	if replacing {
		repoFile.Update(newRepo)
		return commitUpdatedRepository(repoFile, newRepo, settings)
	}

	err = publishNewRepository(newRepo, repoFile, settings)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "publishing repository")
		return err
	}

	return nil
}

// requestSecrets returns the credentials in request that must never be logged.
func requestSecrets(request AddUpdateRepoRequest) []string {
	entry := &repo.Entry{URL: request.URL}
	if request.Password != nil {
		entry.Password = *request.Password
	}

	return entrySecrets(entry)
}

// writeJSONResponse encodes data as JSON and writes it to w with the given
// HTTP status. Encoding is buffered so errors are caught before headers are
// sent.
func writeJSONResponse(w http.ResponseWriter, status int, data interface{}) {
	var buf bytes.Buffer

	if err := json.NewEncoder(&buf).Encode(data); err != nil {
		logger.Log(logger.LevelError, nil, err, "encoding response")
		http.Error(w, "failed to encode response", http.StatusInternalServerError)

		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)

	if _, err := w.Write(buf.Bytes()); err != nil {
		logger.Log(logger.LevelError, nil, err, "writing response")
	}
}

// AddRepo validates and atomically adds or replaces a repository in the
// handler's store. It returns 400 for an invalid payload, 429 after too many
// recent failed index fetches, 502 if the index can't be downloaded or parsed,
// and other failures through writeRepositoryError; successful requests return
// 200 JSON.
func (h *Handler) AddRepo(w http.ResponseWriter, r *http.Request) {
	var request AddUpdateRepoRequest

	err := decodeAddUpdateRepoRequest(w, r, &request)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "parsing request")

		status := http.StatusBadRequest

		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			status = http.StatusRequestEntityTooLarge
		}

		http.Error(w, "invalid repository request", status)

		return
	}

	if err = request.Validate(); err != nil {
		logger.Log(logger.LevelError, nil, err, "validating request")
		http.Error(w, err.Error(), http.StatusBadRequest)

		return
	}

	err = h.fetchRepositoryIndex(r.Context(), func() error { return addRepository(request, h.EnvSettings) })
	if err != nil {
		writeRepositoryError(w, err, requestSecrets(request)...)
		return
	}

	response := map[string]string{
		"message": "success",
	}

	writeJSONResponse(w, http.StatusOK, response)
}

// repositoryInfo is a credential-free name/URL projection for ListRepo;
// passwords and local TLS paths never enter the JSON response.
type repositoryInfo struct {
	Name string `json:"name"`
	URL  string `json:"url"`
}

// ListRepoResponse is the stable JSON response for repositories visible in the
// handler's owned store. It intentionally omits server-side credentials.
type ListRepoResponse struct {
	Repositories []repositoryInfo `json:"repositories"`
}

// createFullPath initializes a configured repository file and parent directory
// with private modes for scoped stores, using O_EXCL to prevent truncation.
func createFullPath(p string) (*os.File, error) {
	fileMode := defaultNewConfigFileMode
	folderMode := defaultNewConfigFolderMode

	if isScopedRepositoryPath(p) {
		fileMode = privateRepositoryFileMode
		folderMode = privateRepositoryFolderMode
	}

	if err := os.MkdirAll(filepath.Dir(p), folderMode); err != nil {
		return nil, err
	}

	if folderMode == privateRepositoryFolderMode {
		if err := os.Chmod(filepath.Dir(p), folderMode); err != nil {
			return nil, err
		}
	}

	return os.OpenFile( //nolint:gosec // Path is constructed from controlled repository configuration.
		p,
		os.O_WRONLY|os.O_CREATE|os.O_EXCL,
		fileMode,
	)
}

// listRepositories reads the handler-owned config under process and file
// shared locks and returns only public-safe name/URL projections.
func listRepositories(settings *cli.EnvSettings) ([]repositoryInfo, error) {
	stateLock, fileStateLock, err := acquireRepositoryReadState(settings)
	if err != nil {
		return nil, err
	}
	defer stateLock.Unlock()
	defer func() { _ = fileStateLock.Unlock() }()

	repoFile, err := repo.LoadFile(settings.RepositoryConfig)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []repositoryInfo{}, nil
		}

		logger.Log(logger.LevelError, nil, err, "reading repo file")

		return nil, err
	}

	repositories := make([]repositoryInfo, 0, len(repoFile.Repositories))

	for _, repo := range repoFile.Repositories {
		repositories = append(repositories, repositoryInfo{
			Name: repo.Name,
			URL:  publicRepositoryURL(repo.URL),
		})
	}

	return repositories, nil
}

// publicRepositoryURL preserves repository location while stripping any
// administrator credential embedded in URL userinfo from API responses.
func publicRepositoryURL(rawURL string) string {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return ""
	}

	parsed.User = nil

	return parsed.String()
}

// ListRepo returns repositories from the handler's scoped store without
// credential fields. Missing scoped configs remain absent until a mutation or
// template provisioning explicitly creates one.
func (h *Handler) ListRepo(w http.ResponseWriter, r *http.Request) {
	repositories, err := listRepositories(h.EnvSettings)
	if err != nil {
		writeRepositoryError(w, err)
		return
	}

	response := ListRepoResponse{
		Repositories: repositories,
	}

	writeJSONResponse(w, http.StatusOK, response)
}

// RemoveRepository removes name from settings.RepositoryConfig while holding
// its inter-process lock. It returns errRepositoryNotFound when name is absent.
// Once the config is saved, removing the cached index and chart list is
// best-effort.
func RemoveRepository(name string, settings *cli.EnvSettings) error {
	err := createFileIfNotThere(settings.RepositoryConfig)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "creating empty RepositoryConfig file")
		return err
	}

	lockCtx, cancel := context.WithTimeout(context.Background(), timeoutForLock)
	defer cancel()

	locked, fileLock, err := lockRepositoryFile(lockCtx, settings.RepositoryConfig)
	if err = ensureRepositoryFileLocked(locked, err); err != nil {
		logger.Log(logger.LevelError, nil, err, "locking repository config file")
		return err
	}

	defer func() {
		err := fileLock.Unlock()
		if err != nil {
			logger.Log(logger.LevelError, nil, err, "unlocking repository config file")
		}
	}()

	if err := recoverRepositoryUpdateWithLock(settings); err != nil {
		return err
	}

	repoFile, err := repo.LoadFile(settings.RepositoryConfig)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "reading repo file")
		return err
	}

	isRemoved := repoFile.Remove(name)
	if !isRemoved {
		logger.Log(logger.LevelError, map[string]string{"repository": name}, errRepositoryNotFound, "repository not found")
		return errRepositoryNotFound
	}

	err = writeRepositoryFile(repoFile, settings)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "writing repo file")
		return err
	}

	// The removal is already saved, so failing here would make a retry report
	// the repository as missing; stale cache files are only logged.
	//nolint:gosec // HTTP names are validated by AddUpdateRepoRequest.Validate.
	if err := os.Remove(filepath.Join(settings.RepositoryCache, helmpath.CacheIndexFile(name))); err != nil &&
		!errors.Is(err, os.ErrNotExist) {
		logger.Log(logger.LevelWarn, map[string]string{"repository": name}, err, "removing cached repository index")
	}

	//nolint:gosec // HTTP names are validated by AddUpdateRepoRequest.Validate.
	if err := os.Remove(filepath.Join(settings.RepositoryCache, helmpath.CacheChartsFile(name))); err != nil &&
		!errors.Is(err, os.ErrNotExist) {
		logger.Log(logger.LevelWarn, map[string]string{"repository": name}, err, "removing cached repository charts")
	}

	return nil
}

// RemoveRepo removes the repository named by the required name query parameter.
// It maps an absent repository to 404 and other failures through
// writeRepositoryError.
func (h *Handler) RemoveRepo(w http.ResponseWriter, r *http.Request) {
	name := r.URL.Query().Get("name")
	if name == "" {
		http.Error(w, "name query parameter is required", http.StatusBadRequest)
		return
	}

	err := RemoveRepository(name, h.EnvSettings)
	if err != nil {
		writeRepositoryError(w, err)
		return
	}

	w.WriteHeader(http.StatusOK)
}

// copyExistingRepoFields preserves administrator-owned credentials and TLS
// paths only when the repository URL is unchanged. A URL change drops them so
// credentials are never forwarded to a caller-selected destination.
func copyExistingRepoFields(updated, existing *repo.Entry) {
	if updated.URL != existing.URL {
		return
	}

	updated.Username = existing.Username
	updated.Password = existing.Password
	updated.CertFile = existing.CertFile
	updated.KeyFile = existing.KeyFile
	updated.CAFile = existing.CAFile
	updated.InsecureSkipTLSverify = existing.InsecureSkipTLSverify
	updated.PassCredentialsAll = existing.PassCredentialsAll
}

// UpdateRepository updates an existing repository entry.
// It returns errRepositoryNotFound if the named repository does not exist.
// Callers that need create-or-update behaviour should use AddRepo instead.
func UpdateRepository(name, url string, settings *cli.EnvSettings) error {
	return updateRepositoryWithRequest(AddUpdateRepoRequest{
		Name: name,
		URL:  url,
	}, settings)
}

// commitUpdatedRepository downloads a replacement index to staging and then
// publishes index and config while readers observe a consistent snapshot. The
// staged config takes repositoryConfigFileMode so the rename never widens the
// live config's permissions.
//
//nolint:funlen // Stages and commits both repository files as one rollback-protected operation.
func commitUpdatedRepository(
	repoFile *repo.File,
	updated *repo.Entry,
	settings *cli.EnvSettings,
) error {
	fileMode, err := repositoryConfigFileMode(settings)
	if err != nil {
		return err
	}

	transactionDir, lease, err := createRepositoryWorkingDirectory(
		filepath.Dir(settings.RepositoryConfig),
		repositoryUpdatePrefix,
	)
	if err != nil {
		return err
	}

	journalPath := repositoryUpdateJournalPath(settings)

	defer func() {
		_ = lease.Unlock()

		if _, err := os.Stat(journalPath); errors.Is(err, os.ErrNotExist) {
			_ = os.RemoveAll(transactionDir)
		}
	}()

	stagedSettings := *settings
	stagedSettings.RepositoryCache = transactionDir

	stagedSettings.RepositoryConfig = filepath.Join(transactionDir, "repositories.yaml")
	if err := repoFile.WriteFile(stagedSettings.RepositoryConfig, fileMode); err != nil {
		return err
	}

	// WriteFile applies the umask to the new staged config, and publishing and
	// recovery copy its mode, so set the intended mode explicitly.
	if err := os.Chmod(stagedSettings.RepositoryConfig, fileMode); err != nil {
		return err
	}

	if err := os.MkdirAll(settings.RepositoryCache, repositoryFolderMode(settings)); err != nil {
		return err
	}

	chartRepo, err := newConfiguredChartRepository(updated, &stagedSettings)
	if err != nil {
		return newRepositoryIndexError(updated, err)
	}

	if _, err := downloadRepositoryIndex(chartRepo, updated); err != nil {
		return err
	}

	stagedIndex := filepath.Join(transactionDir, helmpath.CacheIndexFile(updated.Name))
	if err := validateDynamicRepositoryQuota(repoFile, updated.Name, stagedIndex, settings); err != nil {
		return err
	}

	stateLock := repositoryStateLock(settings)
	stateLock.Lock()
	defer stateLock.Unlock()

	fileStateLock, err := acquireRepositoryStateFileLock(settings)
	if err != nil {
		return err
	}
	defer func() { _ = fileStateLock.Unlock() }()

	journal := repositoryUpdateJournal{
		TransactionDir: transactionDir,
		RepositoryName: updated.Name,
	}
	if err := writeRepositoryUpdateJournal(settings, journal); err != nil {
		return err
	}

	commitIndex, rollbackIndex, err := installRepositoryUpdateFile(
		stagedIndex,
		filepath.Join(settings.RepositoryCache, helmpath.CacheIndexFile(updated.Name)),
	)
	if err != nil {
		_ = os.Remove(journalPath)

		return err
	}

	if afterRepositoryIndexPublish != nil {
		afterRepositoryIndexPublish()
	}

	commitConfig, _, err := installRepositoryUpdateFile(
		stagedSettings.RepositoryConfig,
		settings.RepositoryConfig,
	)
	if err != nil {
		rollbackIndex()

		_ = os.Remove(journalPath)

		return err
	}

	commitConfig()
	commitIndex()

	if err := os.Remove(journalPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}

	return nil
}

func updateRepositoryWithRequest(request AddUpdateRepoRequest, settings *cli.EnvSettings) error {
	err := createFileIfNotThere(settings.RepositoryConfig)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "creating empty RepositoryConfig file")
		return err
	}

	lockCtx, cancel := context.WithTimeout(context.Background(), timeoutForLock)
	defer cancel()

	locked, fileLock, err := lockRepositoryFile(lockCtx, settings.RepositoryConfig)
	if err = ensureRepositoryFileLocked(locked, err); err != nil {
		logger.Log(logger.LevelError, nil, err, "locking repository config file")
		return err
	}

	defer func() {
		err := fileLock.Unlock()
		if err != nil {
			logger.Log(logger.LevelError, nil, err, "unlocking repository config file")
		}
	}()

	if err := recoverRepositoryUpdateWithLock(settings); err != nil {
		return err
	}

	repoFile, err := repo.LoadFile(settings.RepositoryConfig)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "reading repo file")
		return err
	}

	updated := &repo.Entry{
		Name: request.Name,
		URL:  request.URL,
	}

	existing := repoFile.Get(request.Name)
	if existing == nil {
		logger.Log(
			logger.LevelError,
			map[string]string{"repository": request.Name},
			errRepositoryNotFound,
			"repository not found",
		)

		return errRepositoryNotFound
	}

	copyExistingRepoFields(updated, existing)
	dropWeakenedInheritedCredentials(updated, existing, request)

	applyRequestFields(updated, request)
	repoFile.Update(updated)

	return commitUpdatedRepository(repoFile, updated, settings)
}

// UpdateRepository updates only an existing repository in the handler's store.
// It validates the untrusted payload, returns 404 for an unknown name, 429
// after too many recent failed index fetches, and 502 if the index can't be
// downloaded or parsed, and preserves protected fields only when the URL is
// unchanged.
func (h *Handler) UpdateRepository(w http.ResponseWriter, r *http.Request) {
	var request AddUpdateRepoRequest

	err := decodeAddUpdateRepoRequest(w, r, &request)
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "parsing request")

		status := http.StatusBadRequest

		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			status = http.StatusRequestEntityTooLarge
		}

		http.Error(w, "invalid repository request", status)

		return
	}

	if err = request.Validate(); err != nil {
		logger.Log(logger.LevelError, nil, err, "validating request")
		http.Error(w, err.Error(), http.StatusBadRequest)

		return
	}

	err = h.fetchRepositoryIndex(r.Context(), func() error {
		return updateRepositoryWithRequest(request, h.EnvSettings)
	})
	if err != nil {
		writeRepositoryError(w, err, requestSecrets(request)...)
		return
	}

	w.WriteHeader(http.StatusOK)
}
