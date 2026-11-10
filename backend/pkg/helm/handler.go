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
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash/fnv"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/gofrs/flock"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"

	"helm.sh/helm/v3/pkg/action"
	"helm.sh/helm/v3/pkg/cli"
	"helm.sh/helm/v3/pkg/helmpath"
	"helm.sh/helm/v3/pkg/repo"
	"k8s.io/apimachinery/pkg/api/meta"
	"k8s.io/cli-runtime/pkg/genericclioptions"
	"k8s.io/client-go/discovery"
	"k8s.io/client-go/discovery/cached/memory"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/restmapper"
	"k8s.io/client-go/tools/clientcmd"
	"sigs.k8s.io/yaml"
)

var (
	_                              genericclioptions.RESTClientGetter = &restConfigGetter{}
	settings                                                          = cli.New()
	statusCacheTimeout                                                = 20 * time.Minute
	maxUserRepositoryStores                                           = 256
	maxActionStatusNamespaces                                         = 64
	maxActionStatusNamespaceLength                                    = 63
	userRepositoryStoreMu          sync.Mutex
	activeUserRepositoryStores     = map[string]int{}
	userRepositoryAdmissionLocks   [64]sync.Mutex
	actionStatusAliasMu            sync.Mutex
)

const (
	repositoryTemplateConfigEnv = "HEADLAMP_HELM_REPOSITORY_TEMPLATE_CONFIG"
	repositoryTemplateCacheEnv  = "HEADLAMP_HELM_REPOSITORY_TEMPLATE_CACHE"
	maxRepositoryTemplateSize   = 32 << 20
	maxReclaimableConfigSize    = 4 << 10
	privateRepositoryFileMode   = os.FileMode(0o600)
	privateRepositoryFolderMode = os.FileMode(0o700)
)

// Handler owns Helm operation dependencies. Its EnvSettings determines where
// repository configuration and indexes are read and written; authenticated
// routes must call ForUser before exposing repository or chart operations.
type Handler struct {
	*cli.EnvSettings
	Cache cache.Cache[interface{}]

	userRepositoryStoreLease *userRepositoryStoreLease
	actionStatusScope        string
	userRepositoryStoreID    string
	chartDownloadOwnerID     string
}

// NewActionConfig builds the Configuration an install/upgrade/uninstall/rollback/list/get
// action runs against. impersonationExpiry, when non-zero, bounds every Kubernetes API call the
// action's clients make to that absolute deadline (see restConfigGetter.ToRESTConfig): without
// it, a single impersonationExpired() check made once before Run() only catches an identity
// already expired at that instant, not one that expires while Run() -- a single call for
// install/upgrade/uninstall/rollback, which can run long enough for a verified token's lifetime
// to pass during it -- is still in flight, letting it keep mutating the cluster under
// Headlamp's own ServiceAccount past the point the user's session authorized it for. Pass the
// zero Time for read-only actions (list/get/history), which need no such bound.
func NewActionConfig(
	clientConfig clientcmd.ClientConfig, namespace string, impersonationExpiry time.Time,
) (*action.Configuration, error) {
	actionConfig := new(action.Configuration)
	restConfGetter := &restConfigGetter{
		clientConfig:        clientConfig,
		namespace:           namespace,
		impersonationExpiry: impersonationExpiry,
	}
	logger := func(format string, a ...interface{}) {
		logger.Log(logger.LevelInfo, map[string]string{"namespace": namespace},
			nil, fmt.Sprintf(format, a...))
	}

	err := actionConfig.Init(restConfGetter, namespace, "secret", logger)
	if err != nil {
		return nil, err
	}

	return actionConfig, nil
}

// NewHandler creates a Helm handler using the process-default EnvSettings.
// It returns an error signature for compatibility; construction currently
// does not fail.
func NewHandler(cache cache.Cache[interface{}],
) (*Handler, error) {
	return NewHandlerWithSettings(cache, settings)
}

// NewHandlerWithSettings creates a Helm handler using settings as its shared
// repository configuration. Call ForUser before authenticated user operations.
// The handler borrows settings; callers must not mutate repository paths while
// operations are in flight.
func NewHandlerWithSettings(cache cache.Cache[interface{}], settings *cli.EnvSettings) (*Handler, error) {
	return &Handler{
		EnvSettings: settings,
		Cache:       cache,
	}, nil
}

// scopedRepositorySettings chooses the trusted or dynamic storage namespace and
// derives an opaque key from the verified user and connection authority. It
// owns neither the returned directories nor their later lifecycle.
func (h *Handler) scopedRepositorySettings(
	username string,
	authorityScope []string,
	trustedConnection bool,
) (*cli.EnvSettings, string, string, string) {
	baseSettings := h.EnvSettings
	if baseSettings == nil {
		baseSettings = settings
	}

	sumInput := username
	for _, scope := range authorityScope {
		sumInput += "\x00" + scope
	}

	sum := sha256.Sum256([]byte(sumInput))
	userKey := hex.EncodeToString(sum[:])

	userSettings := cli.New()

	baseConfig := baseSettings.RepositoryConfig
	if baseConfig == "" {
		baseConfig = userSettings.RepositoryConfig
	}

	baseCache := baseSettings.RepositoryCache
	if baseCache == "" {
		baseCache = userSettings.RepositoryCache
	}

	storeNamespace := "dynamic-users"
	if trustedConnection {
		storeNamespace = "users"
	}

	userSettings.RepositoryConfig = filepath.Join(
		filepath.Dir(baseConfig),
		storeNamespace,
		userKey,
		"repositories.yaml",
	)
	userSettings.RepositoryCache = filepath.Join(baseCache, storeNamespace, userKey)

	return userSettings,
		userKey,
		filepath.Join(filepath.Dir(baseConfig), storeNamespace),
		filepath.Join(baseCache, storeNamespace)
}

// ForUser returns a new Handler whose repository config and cache are isolated
// by a one-way key derived from the verified username and authorityScope. Scope
// must identify the selected connection's source, identity, and trust roots so
// the same username cannot share state across clusters. The input handler is
// unchanged. An empty username preserves legacy shared desktop/unsafe mode.
// provisionTemplates must be true only for independently trusted connections;
// request-supplied dynamic authorities receive an empty store.
func (h *Handler) ForUser(
	username string,
	provisionTemplates bool,
	authorityScope ...string,
) (*Handler, error) {
	if h == nil || username == "" {
		return h, nil
	}

	userSettings, userKey, configRoot, cacheRoot := h.scopedRepositorySettings(
		username,
		authorityScope,
		provisionTemplates,
	)
	userHandler := &Handler{
		EnvSettings:           userSettings,
		Cache:                 h.Cache,
		actionStatusScope:     userKey,
		userRepositoryStoreID: filepath.Join(configRoot, userKey),
		chartDownloadOwnerID:  userKey,
	}

	storeLease, err := reserveUserRepositoryStore(userKey, configRoot, cacheRoot)
	if err != nil {
		return nil, err
	}

	userHandler.userRepositoryStoreLease = storeLease
	if err := secureUserRepositoryPaths(userHandler.EnvSettings); err != nil {
		userHandler.ReleaseUser()
		return nil, err
	}

	if err := os.MkdirAll(userHandler.RepositoryCache, privateRepositoryFolderMode); err != nil {
		userHandler.ReleaseUser()
		return nil, err
	}

	if err := os.Chmod(userHandler.RepositoryCache, privateRepositoryFolderMode); err != nil {
		userHandler.ReleaseUser()
		return nil, err
	}

	if provisionTemplates {
		if err := provisionUserRepositories(userHandler.EnvSettings); err != nil {
			userHandler.ReleaseUser()
			return nil, err
		}
	}

	return userHandler, nil
}

// secureUserRepositoryPaths repairs permissions on an existing scoped store so
// stores created by older versions do not keep operator secrets group-readable.
func secureUserRepositoryPaths(userSettings *cli.EnvSettings) error {
	paths := []struct {
		path string
		mode os.FileMode
	}{
		{path: filepath.Dir(userSettings.RepositoryConfig), mode: privateRepositoryFolderMode},
		{path: userSettings.RepositoryConfig, mode: privateRepositoryFileMode},
		{path: userSettings.RepositoryCache, mode: privateRepositoryFolderMode},
	}

	for _, item := range paths {
		if err := os.Chmod(item.path, item.mode); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}

	return nil
}

// ReleaseUser releases the process-local active lease for a ForUser handler.
// Route callers defer it so store eviction never removes an active operation's
// files.
func (h *Handler) ReleaseUser() {
	if h == nil || h.userRepositoryStoreLease == nil {
		return
	}

	h.userRepositoryStoreLease.release()
	h.userRepositoryStoreLease = nil
}

// ForAuthority returns a shallow handler copy scoped only for action status.
// Repository settings remain shared for desktop and unsafe compatibility modes.
func (h *Handler) ForAuthority(authorityScope ...string) *Handler {
	if h == nil {
		return nil
	}

	sumInput := strings.Join(authorityScope, "\x00")
	sum := sha256.Sum256([]byte(sumInput))
	scoped := *h
	scoped.actionStatusScope = hex.EncodeToString(sum[:])

	return &scoped
}

// RetainUser returns a release function for an asynchronous operation that
// continues using this handler after the request route returns.
func (h *Handler) RetainUser() func() {
	if h == nil || h.userRepositoryStoreID == "" {
		return func() {}
	}

	lease := h.userRepositoryStoreLease
	if lease == nil {
		return func() {}
	}

	lease.retain()

	var once sync.Once

	return func() {
		once.Do(func() {
			lease.release()
		})
	}
}

// userRepositoryStoreLease keeps a striped shared file lock for the lifetime of
// a route and any asynchronous Helm worker, coordinating eviction across
// Headlamp processes. Its reference count owns exactly one lock and active-map
// increment per retained request.
type userRepositoryStoreLease struct {
	mu       sync.Mutex
	refs     int
	storeID  string
	fileLock *flock.Flock
}

// retain extends the route lease and the matching active-store admission count.
func (l *userRepositoryStoreLease) retain() {
	l.mu.Lock()
	l.refs++
	l.mu.Unlock()

	userRepositoryStoreMu.Lock()
	activeUserRepositoryStores[l.storeID]++
	userRepositoryStoreMu.Unlock()
}

// release drops one route reference and unlocks only after the final worker or
// request owner has finished using the scoped store.
func (l *userRepositoryStoreLease) release() {
	l.mu.Lock()
	if l.refs == 0 {
		l.mu.Unlock()
		return
	}

	l.refs--
	last := l.refs == 0
	l.mu.Unlock()

	userRepositoryStoreMu.Lock()

	activeUserRepositoryStores[l.storeID]--
	if activeUserRepositoryStores[l.storeID] == 0 {
		delete(activeUserRepositoryStores, l.storeID)
	}
	userRepositoryStoreMu.Unlock()

	if last {
		_ = l.fileLock.Unlock()
	}
}

// userRepositoryStoreEntry is an eviction candidate for one store root. It
// intentionally carries no repository contents or user identifiers.
type userRepositoryStoreEntry struct {
	name    string
	modTime time.Time
}

// listUserRepositoryStores reports eviction candidates without creating or
// modifying paths. Callers first check the requested directory directly.
func listUserRepositoryStores(root string) ([]userRepositoryStoreEntry, error) {
	entries, err := os.ReadDir(root)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}

	if err != nil {
		return nil, err
	}

	stores := make([]userRepositoryStoreEntry, 0, len(entries))

	for _, entry := range entries {
		if !entry.IsDir() || !isUserRepositoryStoreName(entry.Name()) {
			continue
		}

		info, err := entry.Info()
		if err != nil {
			return nil, err
		}

		stores = append(stores, userRepositoryStoreEntry{name: entry.Name(), modTime: info.ModTime()})
	}

	return stores, nil
}

// isUserRepositoryStoreName recognizes hashed durable-store directories while
// excluding temporary snapshots, journals, and legacy Helm paths from quotas.
func isUserRepositoryStoreName(name string) bool {
	if len(name) != sha256.Size*2 {
		return false
	}

	_, err := hex.DecodeString(name)

	return err == nil
}

// acquireUserRepositoryStoreLease coordinates route lifetimes and eviction
// through bounded stripes, avoiding one lock file per untrusted identity.
func acquireUserRepositoryStoreLease(
	configUsersRoot, userKey string,
	exclusive bool,
) (*flock.Flock, error) {
	leaseRoot := configUsersRoot + ".leases"
	if err := os.MkdirAll(leaseRoot, privateRepositoryFolderMode); err != nil {
		return nil, err
	}

	sum := fnv.New32a()
	_, _ = sum.Write([]byte(userKey))
	lock := flock.New(filepath.Join(leaseRoot, fmt.Sprintf("%02x.lock", sum.Sum32()%64)))

	ctx, cancel := context.WithTimeout(context.Background(), timeoutForLock)
	defer cancel()

	var (
		locked bool
		err    error
	)
	if exclusive {
		locked, err = lock.TryLock()
	} else {
		locked, err = lock.TryRLockContext(ctx, time.Second)
	}

	if err := ensureRepositoryFileLocked(locked, err); err != nil {
		return nil, err
	}

	return lock, nil
}

// userRepositoryAdmissionLock releases the process and file admission barriers.
type userRepositoryAdmissionLock struct {
	processLock *sync.Mutex
	fileLock    *flock.Flock
}

// Unlock releases cross-process admission before making the local stripe
// available to another same-process waiter.
func (l *userRepositoryAdmissionLock) Unlock() {
	_ = l.fileLock.Unlock()
	l.processLock.Unlock()
}

// userRepositoryAdmissionProcessLock prevents same-process callers from
// polling the cross-process flock every second while another admission waits.
func userRepositoryAdmissionProcessLock(configUsersRoot string) *sync.Mutex {
	sum := fnv.New32a()
	_, _ = sum.Write([]byte(filepath.Clean(configUsersRoot)))

	return &userRepositoryAdmissionLocks[sum.Sum32()%uint32(len(userRepositoryAdmissionLocks))]
}

// acquireUserRepositoryAdmissionLock serializes store admission and eviction
// across Headlamp processes sharing one Helm configuration volume.
func acquireUserRepositoryAdmissionLock(configUsersRoot string) (*userRepositoryAdmissionLock, error) {
	lockPath := configUsersRoot + ".admission.lock"
	if err := os.MkdirAll(filepath.Dir(lockPath), privateRepositoryFolderMode); err != nil {
		return nil, err
	}

	processLock := userRepositoryAdmissionProcessLock(configUsersRoot)

	ctx, cancel := context.WithTimeout(context.Background(), timeoutForLock)
	defer cancel()

	if err := acquireUserRepositoryAdmissionProcessLock(ctx, processLock); err != nil {
		return nil, err
	}

	lock := flock.New(lockPath)

	locked, err := lock.TryLockContext(ctx, time.Second)
	if err := ensureRepositoryFileLocked(locked, err); err != nil {
		processLock.Unlock()

		return nil, err
	}

	return &userRepositoryAdmissionLock{
		processLock: processLock,
		fileLock:    lock,
	}, nil
}

// acquireUserRepositoryAdmissionProcessLock observes the same deadline as the
// file lock instead of allowing local waiters to queue indefinitely.
func acquireUserRepositoryAdmissionProcessLock(ctx context.Context, lock *sync.Mutex) error {
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()

	for {
		if lock.TryLock() {
			return nil
		}

		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
		}
	}
}

// repositoryStoreHasDurableState reports whether quota admission must keep a
// store. Its config is durable when it lists at least one repository, is not a
// regular file, or cannot be read and parsed, so admission never deletes state
// it cannot inspect. When repository templates are configured, every config in
// the operator-trusted root is durable: it records that the templates were
// copied in, and reclaiming it would restore repositories the user removed.
// Otherwise a config without repositories, such as one left by a failed add or
// by removing or updating a missing repository, is reclaimable.
// Configs larger than maxReclaimableConfigSize are kept unparsed: an empty one
// is far smaller, and the bound limits the work done under the admission lock.
func repositoryStoreHasDurableState(configUsersRoot, storeName string) (bool, error) {
	configPath := filepath.Join(configUsersRoot, storeName, "repositories.yaml")

	info, err := os.Lstat(configPath)
	switch {
	case errors.Is(err, os.ErrNotExist):
		return false, nil
	case err != nil:
		return false, err
	case !info.Mode().IsRegular():
		return true, nil
	case filepath.Base(configUsersRoot) == "users" && repositoryTemplatesConfigured():
		return true, nil
	}

	contents, err := kubeconfig.ReadBoundedRegularFile(
		configPath,
		maxReclaimableConfigSize,
		"Helm repository config",
	)
	if err != nil {
		return true, nil
	}

	var repositories repo.File
	if err := yaml.Unmarshal(contents, &repositories); err != nil {
		return true, nil
	}

	return len(repositories.Repositories) > 0, nil
}

// repositoryTemplatesConfigured reports whether new operator-trusted stores
// are provisioned from administrator repository templates.
func repositoryTemplatesConfigured() bool {
	return os.Getenv(repositoryTemplateConfigEnv) != "" && os.Getenv(repositoryTemplateCacheEnv) != ""
}

// evictInactiveUserRepositoryStore reports whether it removed the oldest
// inactive store without durable state in one root. Configs that list
// repositories or cannot be inspected are retained even in caller-controlled
// dynamic roots.
func evictInactiveUserRepositoryStore(
	stores []userRepositoryStoreEntry,
	configUsersRoot, cacheUsersRoot string,
) (bool, error) {
	sort.Slice(stores, func(i, j int) bool { return stores[i].modTime.Before(stores[j].modTime) })

	for _, store := range stores {
		storeID := filepath.Join(configUsersRoot, store.name)

		userRepositoryStoreMu.Lock()
		active := activeUserRepositoryStores[storeID] != 0
		userRepositoryStoreMu.Unlock()

		if active {
			continue
		}

		lease, err := acquireUserRepositoryStoreLease(configUsersRoot, store.name, true)
		if errors.Is(err, errRepositoryLockNotAcquired) {
			continue
		}

		if err != nil {
			return false, err
		}

		hasDurableState, err := repositoryStoreHasDurableState(configUsersRoot, store.name)
		if err != nil {
			_ = lease.Unlock()

			return false, err
		}

		if hasDurableState {
			_ = lease.Unlock()
			continue
		}

		if err := os.RemoveAll(filepath.Join(configUsersRoot, store.name)); err != nil {
			_ = lease.Unlock()
			return false, err
		}

		removeErr := os.RemoveAll(filepath.Join(cacheUsersRoot, store.name))
		_ = lease.Unlock()

		return true, removeErr
	}

	return false, nil
}

// admitNewUserRepositoryStore reclaims stores without saved repositories and
// applies the dynamic-root hard cap. Durable stores are never eviction
// candidates; when they fill the cap, admission fails until an operator or
// owner retires them.
func admitNewUserRepositoryStore(configUsersRoot, cacheUsersRoot string) error {
	stores, err := listUserRepositoryStores(configUsersRoot)
	if err != nil {
		return err
	}

	if len(stores) < maxUserRepositoryStores {
		return nil
	}

	evicted, err := evictInactiveUserRepositoryStore(stores, configUsersRoot, cacheUsersRoot)
	if err != nil {
		return err
	}

	if !evicted && filepath.Base(configUsersRoot) == "dynamic-users" {
		return errors.New("maximum dynamic Helm user repository stores reached")
	}

	return nil
}

// reserveUserRepositoryStore evicts stores without saved repositories before
// admitting a new key. Durable stores survive quota pressure. Operator-trusted
// roots use a soft target; caller-supplied dynamic roots reject new identities
// when durable state fills the hard cap rather than deleting another user's
// saved repositories.
func reserveUserRepositoryStore(
	userKey, configUsersRoot, cacheUsersRoot string,
) (*userRepositoryStoreLease, error) {
	storeID := filepath.Join(configUsersRoot, userKey)
	storePath := filepath.Join(configUsersRoot, userKey)

	storeLease, err := acquireUserRepositoryStoreLease(configUsersRoot, userKey, false)
	if err != nil {
		return nil, err
	}

	_, statErr := os.Stat(storePath)
	if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
		_ = storeLease.Unlock()

		return nil, statErr
	}

	if statErr == nil {
		return recordUserRepositoryStoreLease(storeID, storeLease), nil
	}

	_ = storeLease.Unlock()

	admissionLock, err := acquireUserRepositoryAdmissionLock(configUsersRoot)
	if err != nil {
		return nil, err
	}
	defer admissionLock.Unlock()

	_, statErr = os.Stat(storePath)
	if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
		return nil, statErr
	}

	if statErr == nil {
		storeLease, err := acquireUserRepositoryStoreLease(configUsersRoot, userKey, false)
		if err != nil {
			return nil, err
		}

		return recordUserRepositoryStoreLease(storeID, storeLease), nil
	}

	if err := admitNewUserRepositoryStore(configUsersRoot, cacheUsersRoot); err != nil {
		return nil, err
	}

	if err := os.MkdirAll(storePath, privateRepositoryFolderMode); err != nil {
		return nil, err
	}

	storeLease, err = acquireUserRepositoryStoreLease(configUsersRoot, userKey, false)
	if err != nil {
		_ = os.RemoveAll(storePath)

		return nil, err
	}

	return recordUserRepositoryStoreLease(storeID, storeLease), nil
}

// recordUserRepositoryStoreLease publishes the in-process reference while the
// caller retains the corresponding shared inter-process lease.
func recordUserRepositoryStoreLease(
	storeID string,
	storeLease *flock.Flock,
) *userRepositoryStoreLease {
	userRepositoryStoreMu.Lock()
	activeUserRepositoryStores[storeID]++
	userRepositoryStoreMu.Unlock()

	return &userRepositoryStoreLease{
		refs:     1,
		storeID:  storeID,
		fileLock: storeLease,
	}
}

// readRepositoryTemplateSnapshot reads one stable, bounded config/index set and
// rechecks every source before publishing the completion marker.
//
//nolint:funlen // Keeps the snapshot and stability checks as one transaction.
func readRepositoryTemplateSnapshot(
	templateConfig, templateCache string,
) ([]byte, map[string][]byte, error) {
	templateContents, err := kubeconfig.ReadBoundedRegularFile(
		templateConfig,
		maxRepositoryTemplateSize,
		"Helm repository template config",
	)
	if err != nil {
		return nil, nil, fmt.Errorf("reading Helm repository template config: %w", err)
	}

	templateRepositories := repo.NewFile()
	if err := yaml.Unmarshal(templateContents, templateRepositories); err != nil {
		return nil, nil, fmt.Errorf("decoding Helm repository template config: %w", err)
	}

	indexTemplates := make(map[string][]byte, len(templateRepositories.Repositories))
	for index, repository := range templateRepositories.Repositories {
		if repository == nil {
			return nil, nil, fmt.Errorf(
				"helm repository template entry %d must not be null",
				index,
			)
		}

		parsedURL, err := url.Parse(repository.URL)
		if err != nil {
			return nil, nil, fmt.Errorf("parsing Helm repository template URL for %q: %w", repository.Name, err)
		}

		if parsedURL.User != nil {
			return nil, nil, fmt.Errorf(
				"helm repository template %q URL must not contain userinfo",
				repository.Name,
			)
		}

		if parsedURL.RawQuery != "" {
			return nil, nil, fmt.Errorf(
				"helm repository template %q URL must not contain a query",
				repository.Name,
			)
		}

		cacheName := helmpath.CacheIndexFile(repository.Name)

		contents, err := kubeconfig.ReadBoundedRegularFile(
			filepath.Join(templateCache, cacheName),
			maxRepositoryTemplateSize,
			"Helm repository template index",
		)
		if err != nil {
			return nil, nil, fmt.Errorf(
				"reading Helm repository template cache entry %q: %w",
				cacheName,
				err,
			)
		}

		indexTemplates[cacheName] = contents
	}

	currentConfig, err := kubeconfig.ReadBoundedRegularFile(
		templateConfig,
		maxRepositoryTemplateSize,
		"Helm repository template config",
	)
	if err != nil {
		return nil, nil, fmt.Errorf("rechecking Helm repository template config: %w", err)
	}

	if !bytes.Equal(templateContents, currentConfig) {
		return nil, nil, errors.New("helm repository template config changed while provisioning")
	}

	for cacheName, contents := range indexTemplates {
		currentIndex, err := kubeconfig.ReadBoundedRegularFile(
			filepath.Join(templateCache, cacheName),
			maxRepositoryTemplateSize,
			"Helm repository template index",
		)
		if err != nil {
			return nil, nil, fmt.Errorf(
				"rechecking Helm repository template cache entry %q: %w",
				cacheName,
				err,
			)
		}

		if !bytes.Equal(contents, currentIndex) {
			return nil, nil, fmt.Errorf(
				"helm repository template cache entry %q changed while provisioning",
				cacheName,
			)
		}
	}

	return templateContents, indexTemplates, nil
}

// provisionUserRepositories atomically publishes administrator-controlled
// repository defaults into one user-owned storage namespace. The config file is
// the completion marker and is written last; partial or unsafe template inputs
// return an error rather than exposing a partially provisioned store.
//
//nolint:funlen // Keeps locking, completion-marker ordering, and source validation in one transaction.
func provisionUserRepositories(userSettings *cli.EnvSettings) error {
	templateConfig := os.Getenv(repositoryTemplateConfigEnv)
	templateCache := os.Getenv(repositoryTemplateCacheEnv)

	if templateConfig == "" && templateCache == "" {
		return nil
	}

	if templateConfig == "" || templateCache == "" {
		return errors.New(
			"both " + repositoryTemplateConfigEnv + " and " + repositoryTemplateCacheEnv + " are required",
		)
	}

	if _, err := os.Stat(userSettings.RepositoryConfig); err == nil {
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	if err := os.MkdirAll(filepath.Dir(userSettings.RepositoryConfig), privateRepositoryFolderMode); err != nil {
		return err
	}

	if err := os.Chmod(filepath.Dir(userSettings.RepositoryConfig), privateRepositoryFolderMode); err != nil {
		return err
	}

	lockContext, cancel := context.WithTimeout(context.Background(), timeoutForLock)
	defer cancel()

	locked, fileLock, err := lockRepositoryFile(lockContext, userSettings.RepositoryConfig)
	if err := ensureRepositoryFileLocked(locked, err); err != nil {
		return fmt.Errorf("locking Helm repository provisioning: %w", err)
	}

	defer func() {
		_ = fileLock.Unlock()
	}()

	_, provisionErr := os.Stat(userSettings.RepositoryConfig)
	if provisionErr == nil {
		return nil
	}

	if !errors.Is(provisionErr, os.ErrNotExist) {
		return provisionErr
	}

	templateContents, indexTemplates, err := readRepositoryTemplateSnapshot(
		templateConfig,
		templateCache,
	)
	if err != nil {
		return err
	}

	for cacheName, contents := range indexTemplates {
		if err := copyRepositoryTemplate(
			contents,
			filepath.Join(userSettings.RepositoryCache, cacheName),
		); err != nil {
			return fmt.Errorf("provisioning Helm repository cache entry %q: %w", cacheName, err)
		}
	}

	// The config is the completion marker. Cache copies must finish first so a
	// request cannot observe a provisioned config before its chart indexes.
	if err := copyRepositoryTemplate(templateContents, userSettings.RepositoryConfig); err != nil {
		return fmt.Errorf("provisioning Helm repository config: %w", err)
	}

	return nil
}

// copyRepositoryTemplate publishes contents through a same-directory temporary
// file, fsync, and rename so readers observe a complete template or no file.
func copyRepositoryTemplate(contents []byte, destination string) error {
	private := isScopedRepositoryPath(destination)
	folderMode := defaultNewConfigFolderMode
	fileMode := defaultNewConfigFileMode

	if private {
		folderMode = privateRepositoryFolderMode
		fileMode = privateRepositoryFileMode
	}

	if err := os.MkdirAll(filepath.Dir(destination), folderMode); err != nil {
		return err
	}

	if private {
		if err := os.Chmod(filepath.Dir(destination), folderMode); err != nil {
			return err
		}
	}

	tempFile, err := os.CreateTemp(
		filepath.Dir(destination),
		"."+filepath.Base(destination)+".tmp-*",
	)
	if err != nil {
		return err
	}

	tempPath := tempFile.Name()
	defer func() {
		_ = tempFile.Close()
		_ = os.Remove(tempPath)
	}()

	written, err := tempFile.Write(contents)
	if err != nil {
		return err
	}

	if written != len(contents) {
		return errors.New("incomplete Helm repository template copy")
	}

	if int64(written) > maxRepositoryTemplateSize {
		return fmt.Errorf("template exceeds %d bytes", maxRepositoryTemplateSize)
	}

	if err := tempFile.Chmod(fileMode); err != nil {
		return err
	}

	if err := tempFile.Sync(); err != nil {
		return err
	}

	if err := tempFile.Close(); err != nil {
		return err
	}

	return os.Rename(tempPath, destination)
}

// https://github.com/helm/helm/issues/6910#issuecomment-601277026
type restConfigGetter struct {
	clientConfig clientcmd.ClientConfig
	namespace    string
	// impersonationExpiry, when non-zero, is enforced on every REST call made through the
	// config this returns (see deadlineEnforcingRoundTripper).
	impersonationExpiry time.Time
}

func (r *restConfigGetter) ToRESTConfig() (*rest.Config, error) {
	config, err := r.clientConfig.ClientConfig()
	if err != nil {
		return nil, err
	}

	if !r.impersonationExpiry.IsZero() {
		deadline := r.impersonationExpiry

		config.WrapTransport = func(base http.RoundTripper) http.RoundTripper {
			return &deadlineEnforcingRoundTripper{base: base, deadline: deadline}
		}
	}

	return config, nil
}

// deadlineEnforcingRoundTripper bounds every request through it to an absolute wall-clock
// deadline. rest.Config's own Timeout field cannot do this: it is a fixed per-request duration
// set once when the config is built, so a call that happens to start late (for example after a
// slow chart download earlier in the same action) would still run for that config's full
// original duration from whenever it starts, potentially well past deadline. Recomputing
// time.Until(deadline) for each request instead enforces what a deadline actually is: an
// absolute cutoff, independent of how many calls an action makes or when any one of them begins.
type deadlineEnforcingRoundTripper struct {
	base     http.RoundTripper
	deadline time.Time
}

func (rt *deadlineEnforcingRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	ctx, cancel := context.WithDeadline(req.Context(), rt.deadline)

	resp, err := rt.base.RoundTrip(req.WithContext(ctx))
	if err != nil {
		cancel()
		return nil, err
	}

	// cancel is tied to the response body's own Close, not called here: the caller (client-go)
	// reads resp.Body after RoundTrip returns, and cancelling ctx immediately would fail that
	// read even on a fully successful response. The deadline's own timer still fires and aborts
	// an in-flight read if it is reached first.
	resp.Body = &cancelOnCloseBody{ReadCloser: resp.Body, cancel: cancel}

	return resp, nil
}

type cancelOnCloseBody struct {
	io.ReadCloser
	cancel context.CancelFunc
}

func (b *cancelOnCloseBody) Close() error {
	defer b.cancel()
	return b.ReadCloser.Close()
}

func (r *restConfigGetter) ToRawKubeConfigLoader() clientcmd.ClientConfig {
	return r.clientConfig
}

func (r *restConfigGetter) ToDiscoveryClient() (discovery.CachedDiscoveryInterface, error) {
	config, err := r.ToRESTConfig()
	if err != nil {
		return nil, err
	}

	// The more groups you have, the more discovery requests you need to make.
	// given 25 groups (our groups + a few custom conf) with one-ish version each, discovery needs to make 50 requests
	// double it just so we don't end up here again for a while.  This config is only used for discovery.
	config.Burst = 100

	discoveryClient, err := discovery.NewDiscoveryClientForConfig(config)
	if err != nil {
		return nil, err
	}

	return memory.NewMemCacheClient(discoveryClient), nil
}

func (r *restConfigGetter) ToRESTMapper() (meta.RESTMapper, error) {
	discoveryClient, err := r.ToDiscoveryClient()
	if err != nil {
		logger.Log(logger.LevelError, nil, err, "unable to create discovery client")

		return nil, err
	}

	mapper := restmapper.NewDeferredDiscoveryRESTMapper(discoveryClient)
	expander := restmapper.NewShortcutExpander(mapper, discoveryClient, nil)

	return expander, nil
}

// stat is the public-safe action cache value; Err is a terminal error string,
// never an upstream credential-bearing object.
type stat struct {
	Status string
	Err    *string
}

// actionStatusAlias tracks live namespace candidates for legacy status polling
// that omits namespace. Expired candidates are ignored when resolving aliases.
type actionStatusAlias struct {
	Namespaces    map[string]time.Time
	Overflow      bool
	OverflowUntil time.Time
}

// releaseStatusKey hashes owner scope, namespace, action, and release into an
// unguessable cache key, preventing cross-user and cross-cluster collisions.
func (h *Handler) releaseStatusKey(actionName, namespace, releaseName string) string {
	sum := sha256.Sum256([]byte(
		h.actionStatusScope + "\x00" + namespace + "\x00" + actionName + "\x00" + releaseName,
	))

	return "helm_status_" + hex.EncodeToString(sum[:])
}

// actionStatusAliasKey identifies a compatibility alias within one owner scope.
func (h *Handler) actionStatusAliasKey(actionName, releaseName string) string {
	sum := sha256.Sum256([]byte(
		h.actionStatusScope + "\x00" + actionName + "\x00" + releaseName,
	))

	return "helm_status_alias_" + hex.EncodeToString(sum[:])
}

// getReleaseStatus returns the status from the handler's scope and namespace.
func (h *Handler) getReleaseStatus(actionName, releaseName string) (*stat, error) {
	return h.getReleaseStatusForNamespace(actionName, "", releaseName)
}

// getReleaseStatusForNamespace returns status only from the handler's owner
// scope and exact namespace; a miss is never retried across other namespaces.
func (h *Handler) getReleaseStatusForNamespace(actionName, namespace, releaseName string) (*stat, error) {
	key := h.releaseStatusKey(actionName, namespace, releaseName)

	value, err := h.Cache.Get(context.Background(), key)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{"key": key},
			err, "unable to get cache value")

		return nil, err
	}

	valueBytes, err := json.Marshal(value)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{"key": key},
			err, "unable to marshal cache value")

		return nil, err
	}

	var stat stat

	err = json.Unmarshal(valueBytes, &stat)
	if err != nil {
		logger.Log(logger.LevelError, map[string]string{"key": key},
			err, "unable to unmarshal cache value")

		return nil, err
	}

	return &stat, nil
}

// setReleaseStatus sets the status of the release
// Key of the object is action_name + "_" + release_name
// action_name is the name of the action, e.g. install, upgrade, delete
// status is one of the following: processing, success, failed.
func (h *Handler) setReleaseStatus(actionName, releaseName, status string, err error) error {
	return h.setReleaseStatusForNamespace(actionName, "", releaseName, status, err)
}

// setReleaseStatusForNamespace stores processing/success/failure status in the
// caller's owner and namespace scope, then updates the compatibility alias.
func (h *Handler) setReleaseStatusForNamespace(
	actionName, namespace, releaseName, status string,
	err error,
) error {
	key := h.releaseStatusKey(actionName, namespace, releaseName)

	stat := stat{
		Status: status,
	}

	if err != nil {
		errString := err.Error()
		stat.Err = &errString
	}

	cacheErr := h.Cache.SetWithTTL(context.Background(), key, stat, statusCacheTimeout)
	if cacheErr != nil {
		logger.Log(logger.LevelError, map[string]string{"key": key, "status": status},
			cacheErr, "unable to set cache value")

		return cacheErr
	}

	return h.recordActionStatusNamespace(actionName, namespace, releaseName)
}

// recordActionStatusNamespace records a live namespace candidate for legacy
// namespace-less polling while retaining expiration timestamps for each entry.
func (h *Handler) recordActionStatusNamespace(actionName, namespace, releaseName string) error {
	if len(namespace) > maxActionStatusNamespaceLength {
		return fmt.Errorf("namespace is longer than %d characters", maxActionStatusNamespaceLength)
	}

	actionStatusAliasMu.Lock()
	defer actionStatusAliasMu.Unlock()

	key := h.actionStatusAliasKey(actionName, releaseName)
	alias := actionStatusAlias{Namespaces: map[string]time.Time{}}

	value, err := h.Cache.Get(context.Background(), key)
	if err == nil {
		data, marshalErr := json.Marshal(value)
		if marshalErr != nil {
			return marshalErr
		}

		if unmarshalErr := json.Unmarshal(data, &alias); unmarshalErr != nil {
			return unmarshalErr
		}
	}

	if alias.Namespaces == nil {
		alias.Namespaces = map[string]time.Time{}
	}

	now := time.Now()
	for candidate, expires := range alias.Namespaces {
		if !expires.After(now) {
			delete(alias.Namespaces, candidate)
		}
	}

	if alias.Overflow && !alias.OverflowUntil.After(now) {
		alias.Overflow = false
		alias.OverflowUntil = time.Time{}
	}

	_, exists := alias.Namespaces[namespace]
	if !exists && len(alias.Namespaces) >= maxActionStatusNamespaces {
		alias.Overflow = true
		alias.OverflowUntil = now.Add(statusCacheTimeout)
	} else {
		alias.Namespaces[namespace] = now.Add(statusCacheTimeout)
	}

	return h.Cache.SetWithTTL(context.Background(), key, alias, statusCacheTimeout)
}

// readActionStatusAlias loads the namespace candidates retained for one
// verified owner/action/release compatibility lookup.
func (h *Handler) readActionStatusAlias(actionName, releaseName string) (actionStatusAlias, error) {
	value, err := h.Cache.Get(context.Background(), h.actionStatusAliasKey(actionName, releaseName))
	if err != nil {
		return actionStatusAlias{}, err
	}

	data, err := json.Marshal(value)
	if err != nil {
		return actionStatusAlias{}, err
	}

	var alias actionStatusAlias
	if err := json.Unmarshal(data, &alias); err != nil {
		return actionStatusAlias{}, err
	}

	return alias, nil
}

// actionStatusNamespace resolves legacy namespace-less polling to the live
// namespace candidate with the latest expiry. Each expiry is the candidate's
// last status update plus statusCacheTimeout, so this is the most recently
// updated status; exact ties resolve to the lexicographically smallest
// namespace. Overflowed aliases and aliases without live candidates are errors.
func (h *Handler) actionStatusNamespace(actionName, releaseName string) (string, error) {
	alias, err := h.readActionStatusAlias(actionName, releaseName)
	if err != nil {
		return "", err
	}

	now := time.Now()
	if alias.Overflow && alias.OverflowUntil.After(now) {
		return "", errors.New("namespace is required for ambiguous release status")
	}

	var (
		latestNamespace string
		latestExpiry    time.Time
		found           bool
	)

	for namespace, expires := range alias.Namespaces {
		if !expires.After(now) {
			continue
		}

		if !found || expires.After(latestExpiry) ||
			(expires.Equal(latestExpiry) && namespace < latestNamespace) {
			latestNamespace = namespace
			latestExpiry = expires
			found = true
		}
	}

	if !found {
		return "", errors.New("namespace is required for expired release status")
	}

	return latestNamespace, nil
}

func (h *Handler) setReleaseStatusSilent(actionName, releaseName, status string, err error) {
	h.setReleaseStatusSilentForNamespace(actionName, "", releaseName, status, err)
}

// setReleaseStatusSilentForNamespace records a namespace-scoped terminal status
// and logs cache failures because worker goroutines cannot write to the client.
func (h *Handler) setReleaseStatusSilentForNamespace(
	actionName, namespace, releaseName, status string,
	err error,
) {
	cacheErr := h.setReleaseStatusForNamespace(actionName, namespace, releaseName, status, err)
	if cacheErr != nil {
		logger.Log(logger.LevelError, map[string]string{logFieldReleaseName: releaseName, "status": status},
			cacheErr, "unable to set status")
	}
}
