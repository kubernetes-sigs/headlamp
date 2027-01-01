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

package kubeconfig_test

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/fsnotify/fsnotify"
	"github.com/gofrs/flock"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"github.com/stretchr/testify/require"
	k8sruntime "k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
	"k8s.io/client-go/transport"
)

func TestSyncContextsEvictsRejectedOriginAfterLockResolutionFailure(t *testing.T) {
	dir := t.TempDir()
	trusted, managed, alias := filepath.Join(dir, "trusted"), filepath.Join(dir, "managed"), filepath.Join(dir, "alias")
	blockedParent := filepath.Join(dir, "file")
	require.NoError(t, os.WriteFile(blockedParent, []byte("not a directory"), 0o600))
	bad := filepath.Join(blockedParent, "config")

	writeTokenFileKubeConfig(t, trusted, "", "rejected")
	writeTokenFileKubeConfig(t, managed, "", "rejected")

	if err := os.Symlink(trusted, alias); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, alias, kubeconfig.KubeConfig, nil))
	require.NoError(t, os.Remove(alias))
	require.NoError(t, os.Symlink(managed, alias))
	paths := strings.Join([]string{bad, alias}, string(os.PathListSeparator))
	err := kubeconfig.SyncContexts(store, paths, kubeconfig.KubeConfig, nil, managed)
	require.Error(t, err)
	require.ErrorIs(t, err, kubeconfig.ErrPersistenceOverlap)
	_, err = store.GetContext("rejected")
	require.ErrorIs(t, err, cache.ErrNotFound)
}

func TestManagedSinglePathDoesNotSplitDelimiters(t *testing.T) {
	dir := t.TempDir()
	name := "managed" + string(os.PathListSeparator) + "config"
	path := filepath.Join(dir, name)
	writeTokenFileKubeConfig(t, path, "", "single")

	store := kubeconfig.NewContextStore()
	policy := kubeconfig.NewFilePolicy(path)
	require.NoError(t, policy.LoadAndStoreKubeConfig(store, path, kubeconfig.DynamicCluster, nil))
	stored, err := store.GetContext("single")
	require.NoError(t, err)
	require.Equal(t, path, stored.KubeConfigPath)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	policy.LoadAndWatchFile(ctx, store, path, kubeconfig.DynamicCluster, nil)
	writeTokenFileKubeConfig(t, path, "", "replacement")
	require.Eventually(t, func() bool {
		_, err := store.GetContext("replacement")
		return err == nil
	}, 3*time.Second, 25*time.Millisecond)

	_, err = store.GetContext("single")
	require.ErrorIs(t, err, cache.ErrNotFound)
}

func TestSyncContextsRemovesRetargetedExcludedPath(t *testing.T) {
	dir := t.TempDir()
	trustedPath := filepath.Join(dir, "trusted")
	excludedPath := filepath.Join(dir, "dynamic")
	aliasPath := filepath.Join(dir, "alias")
	otherPath := filepath.Join(dir, "other")

	config := clientcmdapi.NewConfig()
	config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: "https://cluster.example.test"}
	config.AuthInfos["user"] = &clientcmdapi.AuthInfo{Token: "token"}
	config.Contexts["context"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
	config.CurrentContext = "context"
	require.NoError(t, clientcmd.WriteToFile(*config, trustedPath))
	require.NoError(t, clientcmd.WriteToFile(*config, excludedPath))

	otherConfig := clientcmdapi.NewConfig()
	otherConfig.Clusters["other-cluster"] = &clientcmdapi.Cluster{Server: "https://other.example.test"}
	otherConfig.AuthInfos["other-user"] = &clientcmdapi.AuthInfo{Token: "other-token"}
	otherConfig.Contexts["other"] = &clientcmdapi.Context{
		Cluster: "other-cluster", AuthInfo: "other-user",
	}
	otherConfig.CurrentContext = "other"
	require.NoError(t, clientcmd.WriteToFile(*otherConfig, otherPath))

	if err := os.Symlink(trustedPath, aliasPath); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	store := kubeconfig.NewContextStore()
	paths := strings.Join([]string{aliasPath, otherPath}, string(os.PathListSeparator))
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, paths, kubeconfig.KubeConfig, nil))
	_, err := store.GetContext("context")
	require.NoError(t, err)
	_, err = store.GetContext("other")
	require.NoError(t, err)

	require.NoError(t, os.Remove(aliasPath))
	require.NoError(t, os.Symlink(excludedPath, aliasPath))
	// A rejected retarget must remove the previously trusted connection.
	config.AuthInfos["user"].Exec = &clientcmdapi.ExecConfig{Command: "credential-helper"}
	require.NoError(t, clientcmd.WriteToFile(*config, excludedPath))
	require.NoError(t, os.WriteFile(otherPath, []byte("{"), 0o600))
	require.Error(t, kubeconfig.SyncContexts(store, paths, kubeconfig.KubeConfig, nil, excludedPath))

	_, err = store.GetContext("context")
	require.ErrorIs(t, err, cache.ErrNotFound)
	_, err = store.GetContext("other")
	require.NoError(t, err)
}

func TestReAddMissingFilesRemovesRejectedPathBeforeUnrelatedLoadError(t *testing.T) {
	dir := t.TempDir()
	trustedPath := filepath.Join(dir, "trusted")
	excludedPath := filepath.Join(dir, "dynamic")
	aliasPath := filepath.Join(dir, "alias")
	otherPath := filepath.Join(dir, "other")

	config := clientcmdapi.NewConfig()
	config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: "https://cluster.example.test"}
	config.AuthInfos["user"] = &clientcmdapi.AuthInfo{Token: "token"}
	config.Contexts["rejected"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
	require.NoError(t, clientcmd.WriteToFile(*config, trustedPath))
	require.NoError(t, clientcmd.WriteToFile(*config, excludedPath))

	otherConfig := clientcmdapi.NewConfig()
	otherConfig.Clusters["other-cluster"] = &clientcmdapi.Cluster{Server: "https://other.example.test"}
	otherConfig.AuthInfos["other-user"] = &clientcmdapi.AuthInfo{Token: "other-token"}
	otherConfig.Contexts["unaffected"] = &clientcmdapi.Context{
		Cluster: "other-cluster", AuthInfo: "other-user",
	}
	require.NoError(t, clientcmd.WriteToFile(*otherConfig, otherPath))

	if err := os.Symlink(trustedPath, aliasPath); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	watcher, err := fsnotify.NewWatcher()
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, watcher.Close()) })

	watched := kubeconfig.NewFileWatcher(watcher)
	kubeconfig.SetWatcherPolicy(watched, kubeconfig.NewFilePolicy(excludedPath))

	store := kubeconfig.NewContextStore()
	paths := strings.Join([]string{otherPath, aliasPath}, string(os.PathListSeparator))
	kubeconfig.ReAddMissingFiles(watched, store, paths, kubeconfig.KubeConfig, nil)

	_, err = store.GetContext("rejected")
	require.NoError(t, err)
	_, err = store.GetContext("unaffected")
	require.NoError(t, err)

	// A remove event clears both the watched-file and blocked-state entries
	// before the periodic reconciliation sees the managed alias.
	kubeconfig.UnwatchFile(watched, aliasPath)
	require.NoError(t, os.Remove(aliasPath))
	require.NoError(t, os.Symlink(excludedPath, aliasPath))
	require.NoError(t, os.WriteFile(otherPath, []byte("{"), 0o600))

	kubeconfig.ReAddMissingFiles(watched, store, paths, kubeconfig.KubeConfig, nil)

	_, err = store.GetContext("rejected")
	require.ErrorIs(t, err, cache.ErrNotFound)
	_, err = store.GetContext("unaffected")
	require.NoError(t, err)
}

func TestReAddMissingFilesTracksRejectedRawSymlinkOrigin(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows path traversal does not preserve symlink/parent semantics")
	}

	root := t.TempDir()
	trustedNested := filepath.Join(root, "trusted", "nested")
	managedNested := filepath.Join(root, "managed", "nested")

	require.NoError(t, os.MkdirAll(trustedNested, 0o700))
	require.NoError(t, os.MkdirAll(managedNested, 0o700))

	link := filepath.Join(root, "link")
	if err := os.Symlink(trustedNested, link); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	configured := link + string(os.PathSeparator) + ".." + string(os.PathSeparator) + "config"
	managed := filepath.Join(root, "managed", "config")
	trusted := filepath.Join(root, "trusted", "config")
	token := filepath.Join(root, "token")
	require.NoError(t, os.WriteFile(token, []byte("token"), 0o600))
	writeTokenFileKubeConfig(t, trusted, token, "raw-origin")
	writeTokenFileKubeConfig(t, managed, token, "raw-origin")

	store := kubeconfig.NewContextStore()
	fsWatcher, err := fsnotify.NewWatcher()
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, fsWatcher.Close()) })

	watcher := kubeconfig.NewFileWatcher(fsWatcher)
	kubeconfig.SetWatcherPolicy(watcher, kubeconfig.NewFilePolicy(managed))
	kubeconfig.ReAddMissingFiles(watcher, store, configured, kubeconfig.KubeConfig, nil)

	_, err = store.GetContext("raw-origin")
	require.NoError(t, err)

	require.NoError(t, os.Remove(link))
	require.NoError(t, os.Symlink(managedNested, link))
	kubeconfig.ReAddMissingFiles(watcher, store, configured, kubeconfig.KubeConfig, nil)

	_, err = store.GetContext("raw-origin")
	require.ErrorIs(t, err, cache.ErrNotFound)
}

func TestSyncContextsPreservesFirstAcceptedEffectiveName(t *testing.T) {
	dir := t.TempDir()
	first, second := filepath.Join(dir, "first"), filepath.Join(dir, "second")
	writeTokenFileKubeConfig(t, first, "", "shared")
	writeTokenFileKubeConfig(t, second, "", "shared")
	paths := strings.Join([]string{first, second}, string(os.PathListSeparator))
	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.SyncContexts(store, paths, kubeconfig.KubeConfig, nil))
	firstAccepted, err := store.GetContext("shared")
	require.NoError(t, err)
	require.Equal(t, first, firstAccepted.KubeConfigPath)
	require.NoError(t, store.RemoveContext("shared"))
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, first, kubeconfig.KubeConfig, nil))
	initial, err := store.GetContext("shared")
	require.NoError(t, err)

	for range 2 {
		require.NoError(t, kubeconfig.SyncContexts(store, paths, kubeconfig.KubeConfig, nil))
		current, err := store.GetContext("shared")
		require.NoError(t, err)
		require.Equal(t, first, current.KubeConfigPath)
	}

	require.NoError(t, os.Remove(first))
	require.NoError(t, kubeconfig.SyncContexts(store, paths, kubeconfig.KubeConfig, nil))
	current, err := store.GetContext("shared")
	require.NoError(t, err)
	require.NotSame(t, initial, current)
	require.Equal(t, second, current.KubeConfigPath)
}

func TestSyncContextsFallsBackToManagedAfterAdministratorRemoval(t *testing.T) {
	dir := t.TempDir()
	administrator, managed := filepath.Join(dir, "administrator"), filepath.Join(dir, "managed")
	writeTokenFileKubeConfig(t, administrator, "", "shared")
	writeTokenFileKubeConfig(t, managed, "", "shared")
	policy := kubeconfig.NewFilePolicy(managed)
	require.NoError(t, policy.SetAdministratorPaths(administrator))

	store := kubeconfig.NewContextStore()
	require.NoError(t, policy.LoadAndStoreKubeConfig(store, administrator, kubeconfig.KubeConfig, nil))

	require.NoError(t, os.Remove(administrator))
	require.ErrorIs(t, policy.LoadAndStoreKubeConfig(store, managed, kubeconfig.DynamicCluster, nil),
		kubeconfig.ErrContextExists)
	// The administrator watcher must publish fallback even if the managed
	// watcher has not seen an event; startup insertion cannot overwrite it.
	_, err := store.GetContext("shared")
	require.NoError(t, err)
	fsWatcher, err := fsnotify.NewWatcher()
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, fsWatcher.Close()) })

	watcher := kubeconfig.NewFileWatcher(fsWatcher)
	kubeconfig.SetWatcherPolicy(watcher, policy)
	kubeconfig.ReAddMissingFiles(watcher, store, administrator, kubeconfig.KubeConfig, nil)
	current, err := store.GetContext("shared")
	require.NoError(t, err)
	require.Equal(t, managed, current.KubeConfigPath)
	require.Equal(t, kubeconfig.DynamicCluster, current.Source)
}

func TestSyncContextsReplacesRejectedOriginDirectlyWithFallback(t *testing.T) {
	dir := t.TempDir()
	fallback := filepath.Join(dir, "fallback")
	managed := filepath.Join(dir, "managed")
	trusted := filepath.Join(dir, "trusted")
	alias := filepath.Join(dir, "alias")

	for _, path := range []string{fallback, managed, trusted} {
		writeTokenFileKubeConfig(t, path, "", "shared")
	}

	if err := os.Symlink(trusted, alias); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	store := &removalRecorder{ContextStore: kubeconfig.NewContextStore()}
	paths := strings.Join([]string{fallback, alias}, string(os.PathListSeparator))
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, paths, kubeconfig.KubeConfig, nil))
	original, err := store.GetContext("shared")
	require.NoError(t, err)
	require.Equal(t, alias, original.KubeConfigPath)

	require.NoError(t, os.Remove(alias))
	require.NoError(t, os.Symlink(managed, alias))
	err = kubeconfig.SyncContexts(store, paths, kubeconfig.KubeConfig, nil, managed)
	require.ErrorIs(t, err, kubeconfig.ErrPersistenceOverlap)
	require.Empty(t, store.removed, "the fallback must replace the rejected origin without a removal")

	current, err := store.GetContext("shared")
	require.NoError(t, err)
	require.NotSame(t, original, current)
	require.Equal(t, fallback, current.KubeConfigPath)
}

func TestSyncContextsPreservesMissingOverlapCheckError(t *testing.T) {
	dir := t.TempDir()
	trusted := filepath.Join(dir, "trusted")
	managed := filepath.Join(dir, "managed")
	alias := filepath.Join(dir, "alias")

	writeTokenFileKubeConfig(t, trusted, "", "trusted")

	if err := os.Symlink(managed, alias); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	store := kubeconfig.NewContextStore()

	paths := strings.Join([]string{trusted, alias}, string(os.PathListSeparator))
	err := kubeconfig.SyncContexts(store, paths, kubeconfig.KubeConfig, nil, managed)

	require.ErrorIs(t, err, kubeconfig.ErrPersistenceOverlap)

	require.ErrorContains(t, err, alias)

	_, err = store.GetContext("trusted")

	require.NoError(t, err)
}

func TestReAddMissingFilesExcludesRejectedRawOriginsIndividually(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows path traversal does not preserve symlink/parent semantics")
	}

	root := t.TempDir()
	trustedNested := filepath.Join(root, "trusted", "nested")
	managedNested := filepath.Join(root, "managed", "nested")

	require.NoError(t, os.MkdirAll(trustedNested, 0o700))

	require.NoError(t, os.MkdirAll(managedNested, 0o700))

	link := filepath.Join(root, "link")

	if err := os.Symlink(managedNested, link); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	raw := link + string(os.PathSeparator) + ".." + string(os.PathSeparator) + "config"
	trusted := filepath.Join(root, "trusted", "config")
	managed := filepath.Join(root, "managed", "config")

	writeTokenFileKubeConfig(t, trusted, "", "trusted")
	writeTokenFileKubeConfig(t, managed, "", "managed")

	policy := kubeconfig.NewFilePolicy(managed)

	require.ErrorIs(t, policy.CheckPath(raw, kubeconfig.KubeConfig), kubeconfig.ErrPersistenceOverlap)

	require.True(t, policy.Rejected(raw))

	require.NoError(t, os.Remove(link))

	require.NoError(t, os.Symlink(trustedNested, link))

	fsWatcher, err := fsnotify.NewWatcher()

	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, fsWatcher.Close()) })

	watcher := kubeconfig.NewFileWatcher(fsWatcher)
	kubeconfig.SetWatcherPolicy(watcher, policy)

	store := kubeconfig.NewContextStore()

	paths := strings.Join([]string{raw, trusted}, string(os.PathListSeparator))
	kubeconfig.ReAddMissingFiles(watcher, store, paths, kubeconfig.KubeConfig, nil)

	require.Contains(t, fsWatcher.WatchList(), trusted)

	_, err = store.GetContext("trusted")

	require.NoError(t, err)

	reloads := reloadCounter(store)
	kubeconfig.ReAddMissingFiles(watcher, store, paths, kubeconfig.KubeConfig, nil)

	require.Zero(t, reloads())
}

func TestReAddMissingFilesWatchesPersistedDynamicReferences(t *testing.T) {
	dir := fixtureKubeconfigParent(t, t.TempDir())
	configPath := filepath.Join(dir, "config")
	token := filepath.Join(dir, "token")
	internalToken := filepath.Join(dir, "internal-token")
	transientToken := filepath.Join(dir, "transient-token")

	for _, path := range []string{token, internalToken, transientToken} {
		require.NoError(t, os.WriteFile(path, []byte("token"), 0o600))
	}

	writeTokenFileKubeConfig(t, configPath, "token", "")

	store := kubeconfig.NewContextStore()

	require.NoError(t, kubeconfig.NewFilePolicy(configPath).LoadAndStoreKubeConfigs(
		store, configPath, kubeconfig.DynamicCluster, nil,
	))

	for _, ctx := range []*kubeconfig.Context{
		{
			Name: "internal", Source: kubeconfig.DynamicCluster, Internal: true, KubeConfigPath: configPath,
			AuthInfo: &clientcmdapi.AuthInfo{TokenFile: internalToken},
		},
		{
			Name: "transient", Source: kubeconfig.DynamicCluster,
			AuthInfo: &clientcmdapi.AuthInfo{TokenFile: transientToken},
		},
	} {
		require.NoError(t, store.AddContext(ctx))
	}

	fsWatcher, err := fsnotify.NewWatcher()

	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, fsWatcher.Close()) })

	watcher := kubeconfig.NewFileWatcher(fsWatcher)
	kubeconfig.SetWatcherPolicy(watcher, kubeconfig.NewFilePolicy(configPath))
	kubeconfig.ReAddMissingFiles(watcher, store, configPath, kubeconfig.DynamicCluster, nil)

	require.Contains(t, fsWatcher.WatchList(), token)

	require.NotContains(t, fsWatcher.WatchList(), internalToken)

	require.NotContains(t, fsWatcher.WatchList(), transientToken)

	_, err = store.GetContext("test-context")

	require.NoError(t, err)
}

func TestWatcherKubeconfigRelativePKIUsesSymlinkAwareDirectory(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows path traversal does not preserve symlink/parent semantics")
	}

	root := t.TempDir()
	trusted := filepath.Join(root, "trusted")
	nested := filepath.Join(trusted, "nested")

	require.NoError(t, os.MkdirAll(nested, 0o700))

	link := filepath.Join(root, "link")
	if err := os.Symlink(nested, link); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	writeSymlinkAwarePKIFixture(t, trusted)

	raw := link + string(os.PathSeparator) + ".." + string(os.PathSeparator) + "config"

	contexts, contextErrors, err := kubeconfig.LoadContextsFromFile(raw, kubeconfig.KubeConfig)

	require.NoError(t, err)

	require.Empty(t, contextErrors)

	require.Len(t, contexts, 1)
	ctx := contexts[0]

	require.Equal(t, raw, ctx.KubeConfigPath)

	require.Equal(t, raw, ctx.KubeContext.LocationOfOrigin)

	canonicalTrusted, err := filepath.EvalSymlinks(trusted)
	require.NoError(t, err)
	require.Equal(t, filepath.Join(canonicalTrusted, "pki", "ca.pem"), ctx.Cluster.CertificateAuthority)

	require.Equal(t, filepath.Join(canonicalTrusted, "pki", "admin.pem"), ctx.AuthInfo.ClientCertificate)

	require.Equal(t, filepath.Join(canonicalTrusted, "pki", "admin.key"), ctx.AuthInfo.ClientKey)

	require.Equal(t, filepath.Join(canonicalTrusted, "pki", "token"), ctx.AuthInfo.TokenFile)

	store := kubeconfig.NewContextStore()

	require.NoError(t, store.AddContext(&ctx))

	fsWatcher, err := fsnotify.NewWatcher()

	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, fsWatcher.Close()) })

	watcher := kubeconfig.NewFileWatcher(fsWatcher)
	kubeconfig.ReAddMissingFiles(watcher, store, raw, kubeconfig.KubeConfig, nil)

	require.Contains(t, fsWatcher.WatchList(), filepath.Join(canonicalTrusted, "pki", "token"))
}

func TestResolveKubeconfigExecUsesClientGoReferences(t *testing.T) {
	root := fixtureKubeconfigParent(t, t.TempDir())
	config := clientcmdapi.NewConfig()
	config.AuthInfos["path"] = &clientcmdapi.AuthInfo{Exec: &clientcmdapi.ExecConfig{
		Command: "." + string(os.PathSeparator) + "plugin",
	}}
	config.AuthInfos["bare"] = &clientcmdapi.AuthInfo{Exec: &clientcmdapi.ExecConfig{Command: "plugin"}}
	require.NoError(t, kubeconfig.ResolveKubeconfigPaths(config, filepath.Join(root, "config")))
	require.Equal(t, filepath.Join(root, "plugin"), config.AuthInfos["path"].Exec.Command)
	require.Equal(t, "plugin", config.AuthInfos["bare"].Exec.Command)
}

func TestResolveKubeconfigPathBasedExecReferences(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows path traversal does not preserve symlink/parent semantics")
	}

	root := fixtureKubeconfigParent(t, t.TempDir())
	trusted := filepath.Join(root, "trusted")
	nested := filepath.Join(trusted, "nested")
	require.NoError(t, os.MkdirAll(nested, 0o700))

	link := filepath.Join(root, "link")
	if err := os.Symlink(nested, link); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	config := clientcmdapi.NewConfig()
	config.AuthInfos["path"] = &clientcmdapi.AuthInfo{Exec: &clientcmdapi.ExecConfig{
		Command: "link" + string(os.PathSeparator) + ".." + string(os.PathSeparator) + "plugin",
	}}
	config.AuthInfos["bare"] = &clientcmdapi.AuthInfo{Exec: &clientcmdapi.ExecConfig{Command: "plugin"}}
	config.AuthInfos["absolute"] = &clientcmdapi.AuthInfo{
		Exec: &clientcmdapi.ExecConfig{Command: filepath.Join(root, "plugin")},
	}
	require.NoError(t, kubeconfig.ResolveKubeconfigPaths(config, filepath.Join(root, "config")))
	require.Equal(t, filepath.Join(trusted, "plugin"), config.AuthInfos["path"].Exec.Command)
	require.Equal(t, "plugin", config.AuthInfos["bare"].Exec.Command)
	require.Equal(t, filepath.Join(root, "plugin"), config.AuthInfos["absolute"].Exec.Command)
}

func writeSymlinkAwarePKIFixture(t *testing.T, trusted string) {
	t.Helper()

	configPath := writeRelativePKIFixture(t, trusted, "raw-origin")
	pkiNested := filepath.Join(trusted, "pki", "nested")

	require.NoError(t, os.Mkdir(pkiNested, 0o700))

	if err := os.Symlink(pkiNested, filepath.Join(trusted, "pki-link")); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	config, err := clientcmd.LoadFromFile(configPath)

	require.NoError(t, err)

	config.AuthInfos["raw-origin-admin"].TokenFile = "pki-link" + string(os.PathSeparator) +
		".." + string(os.PathSeparator) + "token"

	require.NoError(t, clientcmd.WriteToFile(*config, configPath))
}

func TestWatcherSymlinkDepthAllowsFortyLinks(t *testing.T) {
	type depthCase struct {
		depth int
		allow bool
	}

	tests := []depthCase{{39, true}, {40, true}, {41, false}}
	if runtime.GOOS == "darwin" {
		// Darwin's kernel follows fewer links than the policy's 40-link limit.
		tests = []depthCase{{31, true}, {32, true}, {33, false}, {40, false}, {41, false}}
	}

	for _, tc := range tests {
		for _, ancestor := range []bool{false, true} {
			name := "file"
			if ancestor {
				name = "ancestor"
			}

			t.Run(name+"-"+fmt.Sprint(tc.depth), func(t *testing.T) {
				dir, err := filepath.EvalSymlinks(t.TempDir())
				require.NoError(t, err)

				target := filepath.Join(dir, "target")

				if ancestor {
					require.NoError(t, os.Mkdir(target, 0o700))

					require.NoError(t, os.WriteFile(filepath.Join(target, "config"), []byte("config"), 0o600))
				} else {
					require.NoError(t, os.WriteFile(target, []byte("config"), 0o600))
				}

				for i := tc.depth - 1; i >= 0; i-- {
					link := filepath.Join(dir, fmt.Sprint(i))
					if err := os.Symlink(target, link); err != nil {
						t.Skipf("symlinks are not supported here: %v", err)
					}

					target = link
				}

				if ancestor {
					target = filepath.Join(target, "config")
				}

				policy := kubeconfig.NewFilePolicy()
				err = policy.CheckPath(target, kubeconfig.KubeConfig)

				switch {
				case tc.allow:
					require.NoError(t, err)
				case runtime.GOOS == "darwin" && tc.depth <= 40:
					require.ErrorIs(t, err, syscall.ELOOP)
				default:
					require.ErrorContains(t, err, "too many symlink levels")
				}
			})
		}
	}
}

func TestWatcherSymlinkLoopDoesNotBlockRejectedOrigins(t *testing.T) {
	for _, loopFirst := range []bool{true, false} {
		t.Run(fmt.Sprint(loopFirst), func(t *testing.T) {
			dir := t.TempDir()
			trusted, managed := filepath.Join(dir, "trusted"), filepath.Join(dir, "managed")
			alias, loop := filepath.Join(dir, "alias"), filepath.Join(dir, "loop")
			other := filepath.Join(dir, "other")

			writeTokenFileKubeConfig(t, trusted, "", "rejected")
			writeTokenFileKubeConfig(t, managed, "", "rejected")
			writeTokenFileKubeConfig(t, other, "", "other")

			if err := os.Symlink(trusted, alias); err != nil {
				t.Skipf("symlinks are not supported here: %v", err)
			}

			if err := os.Symlink(loop, loop); err != nil {
				t.Skipf("symlinks are not supported here: %v", err)
			}

			store := kubeconfig.NewContextStore()

			paths := []string{alias, other}
			if loopFirst {
				paths = append([]string{loop}, paths...)
			} else {
				paths = append(paths, loop)
			}

			pathList := strings.Join(paths, string(os.PathListSeparator))

			require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, alias, kubeconfig.KubeConfig, nil))
			_, err := store.GetContext("rejected")
			require.NoError(t, err)

			require.NoError(t, os.Remove(alias))
			require.NoError(t, os.Symlink(managed, alias))

			watcher, err := fsnotify.NewWatcher()
			require.NoError(t, err)
			t.Cleanup(func() { require.NoError(t, watcher.Close()) })

			watched := kubeconfig.NewFileWatcher(watcher)
			kubeconfig.SetWatcherPolicy(watched, kubeconfig.NewFilePolicy(managed))
			kubeconfig.ReAddMissingFiles(watched, store, pathList, kubeconfig.KubeConfig, nil)

			_, err = store.GetContext("rejected")
			require.ErrorIs(t, err, cache.ErrNotFound)
			_, err = store.GetContext("other")
			require.NoError(t, err)
			require.Contains(t, watcher.WatchList(), other)
		})
	}
}

func TestManagedWatcherStartsMissingAndWatchesCredentials(t *testing.T) {
	dir := fixtureKubeconfigParent(t, t.TempDir())
	config, token := filepath.Join(dir, "config"), filepath.Join(dir, "token")
	administratorToken := filepath.Join(dir, "administrator-token")

	require.NoError(t, os.WriteFile(token, []byte("initial"), 0o600))
	require.NoError(t, os.WriteFile(administratorToken, []byte("administrator"), 0o600))

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name: "administrator", Source: kubeconfig.KubeConfig,
		AuthInfo: &clientcmdapi.AuthInfo{TokenFile: administratorToken},
	}))

	watcher, err := fsnotify.NewWatcher()
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, watcher.Close()) })

	watched := kubeconfig.NewFileWatcher(watcher)
	policy := kubeconfig.NewFilePolicy(config)
	kubeconfig.SetWatcherPolicy(watched, policy)
	kubeconfig.ReAddMissingFiles(watched, store, config, kubeconfig.DynamicCluster, nil)
	require.Empty(t, watcher.WatchList())
	writeTokenFileKubeConfig(t, config, token, "")
	kubeconfig.ReAddMissingFiles(watched, store, config, kubeconfig.DynamicCluster, nil)
	stored, err := store.GetContext("test-context")
	require.NoError(t, err)
	require.Equal(t, kubeconfig.DynamicCluster, stored.Source)
	require.Contains(t, watcher.WatchList(), token)
	require.NotContains(t, watcher.WatchList(), administratorToken)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	policy.LoadAndWatchFiles(ctx, store, config, kubeconfig.DynamicCluster, nil)
	reloads := reloadCounter(store)

	require.NoError(t, os.WriteFile(token, []byte("updated"), 0o600))
	require.Eventually(t, func() bool { return reloads() > 0 }, 3*time.Second, 25*time.Millisecond)
}

func TestWatcherReloadsOriginRetargetToAlreadyWatchedTarget(t *testing.T) {
	dir := fixtureKubeconfigParent(t, t.TempDir())

	first, second := filepath.Join(dir, "first"), filepath.Join(dir, "second")
	for _, path := range []string{first, second} {
		require.NoError(t, os.WriteFile(path, []byte("token"), 0o600))
	}

	alias := filepath.Join(dir, "alias")
	if err := os.Symlink(first, alias); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	config := clientcmdapi.NewConfig()
	config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: "https://cluster.example.test"}
	config.AuthInfos["alias"] = &clientcmdapi.AuthInfo{TokenFile: alias}
	config.AuthInfos["target"] = &clientcmdapi.AuthInfo{TokenFile: second}
	config.Contexts["alias"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "alias"}
	config.Contexts["target"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "target"}
	path := filepath.Join(dir, "config")
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	store := kubeconfig.NewContextStore()
	fsWatcher, err := fsnotify.NewWatcher()
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, fsWatcher.Close()) })

	watcher := kubeconfig.NewFileWatcher(fsWatcher)
	kubeconfig.ReAddMissingFiles(watcher, store, path, kubeconfig.KubeConfig, nil)
	reloads := reloadCounter(store)
	kubeconfig.ReAddMissingFiles(watcher, store, path, kubeconfig.KubeConfig, nil)
	require.Zero(t, reloads())

	old, err := store.GetContext("alias")
	require.NoError(t, err)

	tmp := filepath.Join(dir, "replacement")
	require.NoError(t, os.Symlink(second, tmp))
	require.NoError(t, os.Rename(tmp, alias))
	kubeconfig.ReAddMissingFiles(watcher, store, path, kubeconfig.KubeConfig, nil)
	current, err := store.GetContext("alias")
	require.NoError(t, err)
	require.NotSame(t, old, current)
	require.Positive(t, reloads())

	before := reloads()

	kubeconfig.ReAddMissingFiles(watcher, store, path, kubeconfig.KubeConfig, nil)
	require.Equal(t, before, reloads())
}

func TestWatcherCancellationInterruptsManagedReadLock(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	writeTokenFileKubeConfig(t, path, "", "context")
	lock := flock.New(path + ".headlamp-lock")
	locked, err := lock.TryLock()
	require.NoError(t, err)
	require.True(t, locked)
	t.Cleanup(func() { require.NoError(t, lock.Unlock()) })

	store := kubeconfig.NewContextStore()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	done := make(chan struct{})

	go func() {
		kubeconfig.NewFilePolicy(path).LoadAndWatchFile(ctx, store, path, kubeconfig.DynamicCluster, nil)
		close(done)
	}()

	select {
	case <-done:
		t.Fatal("watcher bypassed the managed read lock")
	case <-time.After(100 * time.Millisecond):
	}

	cancel()

	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("watcher did not stop waiting for the managed read lock")
	}

	_, err = store.GetContext("context")
	require.ErrorIs(t, err, cache.ErrNotFound)
}

func TestWatcherRetriesTransientSyncWithUnchangedIdentity(t *testing.T) {
	dir := fixtureKubeconfigParent(t, t.TempDir())
	path := filepath.Join(dir, "config")
	writeTokenFileKubeConfig(t, path, "", "initial")

	store := kubeconfig.NewContextStore()
	fsWatcher, err := fsnotify.NewWatcher()
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, fsWatcher.Close()) })

	watcher := kubeconfig.NewFileWatcher(fsWatcher)

	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, path, kubeconfig.KubeConfig, nil))
	_, err = store.GetContext("initial")
	require.NoError(t, err)

	before, err := os.Stat(path)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(path, []byte("clusters: ["), 0o600))
	kubeconfig.ReAddMissingFiles(watcher, store, path, kubeconfig.KubeConfig, nil)
	_, err = store.GetContext("initial")
	require.NoError(t, err)

	writeTokenFileKubeConfig(t, path, "", "recovered")
	after, err := os.Stat(path)
	require.NoError(t, err)
	require.True(t, os.SameFile(before, after))
	kubeconfig.ReAddMissingFiles(watcher, store, path, kubeconfig.KubeConfig, nil)
	_, err = store.GetContext("recovered")
	require.NoError(t, err)
	_, err = store.GetContext("initial")
	require.ErrorIs(t, err, cache.ErrNotFound)
}

func TestWatcherFollowsDeepSymlinkTarget(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	require.NoError(t, err)

	target := filepath.Join(dir, "target")
	require.NoError(t, os.WriteFile(target, []byte("token"), 0o600))
	link := target

	for i := range 10 {
		alias := filepath.Join(dir, fmt.Sprint(i))
		if err := os.Symlink(link, alias); err != nil {
			t.Skipf("symlinks are not supported here: %v", err)
		}

		link = alias
	}

	config := filepath.Join(dir, "config")
	writeTokenFileKubeConfig(t, config, link, "")

	store := kubeconfig.NewContextStore()
	watcher, err := fsnotify.NewWatcher()
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, watcher.Close()) })

	watched := kubeconfig.NewFileWatcher(watcher)
	kubeconfig.ReAddMissingFiles(watched, store, config, kubeconfig.KubeConfig, nil)
	_, err = store.GetContext("test-context")
	require.NoError(t, err)
	require.Contains(t, watcher.WatchList(), target)
	require.NotContains(t, watcher.WatchList(), link)
}

func TestWatchRejectsRetargetedPersistenceAlias(t *testing.T) {
	if os.Getenv("HEADLAMP_RUN_INTEGRATION_TESTS") != "true" {
		t.Skip("skipping integration test")
	}

	dir := t.TempDir()
	trustedPath := filepath.Join(dir, "trusted")
	excludedPath := filepath.Join(dir, "dynamic")
	aliasPath := filepath.Join(dir, "alias")

	config := clientcmdapi.NewConfig()
	config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: "https://cluster.example.test"}
	config.AuthInfos["user"] = &clientcmdapi.AuthInfo{Token: "token"}
	config.Contexts["context"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
	config.CurrentContext = "context"
	require.NoError(t, clientcmd.WriteToFile(*config, trustedPath))
	require.NoError(t, clientcmd.WriteToFile(*config, excludedPath))

	if err := os.Symlink(trustedPath, aliasPath); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	store := kubeconfig.NewContextStore()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	kubeconfig.NewFilePolicy(excludedPath).LoadAndWatchFiles(
		ctx, store, aliasPath, kubeconfig.KubeConfig, nil,
	)
	_, err := store.GetContext("context")
	require.NoError(t, err)

	require.NoError(t, os.Remove(aliasPath))
	require.NoError(t, os.Symlink(excludedPath, aliasPath))
	require.Eventually(t, func() bool {
		_, err := store.GetContext("context")

		return errors.Is(err, cache.ErrNotFound)
	}, 25*time.Second, 200*time.Millisecond)

	require.NoError(t, os.Remove(excludedPath))

	config.AuthInfos["user"].TokenFile = filepath.Join(dir, "secret")
	require.NoError(t, clientcmd.WriteToFile(*config, excludedPath))
	require.Never(t, func() bool {
		contexts, err := store.GetContexts()

		return err == nil && len(contexts) != 0
	}, 12*time.Second, 50*time.Millisecond)

	require.NoError(t, os.Remove(excludedPath))
}

func TestConfiguredPersistenceIsRejected(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	config := clientcmdapi.NewConfig()
	config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: "https://cluster.example.test"}
	config.AuthInfos["user"] = &clientcmdapi.AuthInfo{Token: "alice"}
	config.Contexts["context"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	store := kubeconfig.NewContextStore()
	require.Error(t, kubeconfig.SyncContexts(store, path, kubeconfig.KubeConfig, nil, path))
	contexts, err := store.GetContexts()
	require.NoError(t, err)
	require.Empty(t, contexts)
}

func TestPathListRejectsOverlapWithoutBlockingTrustedFiles(t *testing.T) {
	dir := t.TempDir()
	trustedPath := filepath.Join(dir, "trusted")
	untrustedPath := filepath.Join(dir, "dynamic")
	config := clientcmdapi.NewConfig()
	config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: "https://cluster.example.test"}
	config.AuthInfos["user"] = &clientcmdapi.AuthInfo{Token: "alice"}
	config.Contexts["shared"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
	require.NoError(t, clientcmd.WriteToFile(*config, untrustedPath))
	config.Contexts = map[string]*clientcmdapi.Context{
		"trusted": {Cluster: "cluster", AuthInfo: "user"},
	}
	config.AuthInfos["user"].TokenFile = filepath.Join(dir, "missing-token")
	require.NoError(t, clientcmd.WriteToFile(*config, trustedPath))
	paths := trustedPath + string(os.PathListSeparator) + untrustedPath
	store := kubeconfig.NewContextStore()
	require.Error(t, kubeconfig.NewFilePolicy(untrustedPath).LoadAndStoreKubeConfigs(
		store, paths, kubeconfig.KubeConfig, nil,
	))
	require.Error(t, kubeconfig.SyncContexts(store, paths, kubeconfig.KubeConfig, nil, untrustedPath))
	context, err := store.GetContext("trusted")
	require.NoError(t, err)
	require.Equal(t, kubeconfig.KubeConfig, context.Source)

	_, err = store.GetContext("shared")
	require.ErrorIs(t, err, cache.ErrNotFound)
}

func TestWatchDynamicClusterDoesNotPoisonPolicy(t *testing.T) {
	dir := t.TempDir()
	managedPath := filepath.Join(dir, "config")
	config := clientcmdapi.NewConfig()
	config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: "https://cluster.example.test"}
	config.AuthInfos["user"] = &clientcmdapi.AuthInfo{Token: "alice"}
	config.Contexts["dynamic"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
	require.NoError(t, clientcmd.WriteToFile(*config, managedPath))

	policy := kubeconfig.NewFilePolicy(managedPath)
	store := kubeconfig.NewContextStore()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	policy.LoadAndWatchFiles(ctx, store, managedPath, kubeconfig.DynamicCluster, nil)

	require.False(t, policy.Rejected(managedPath))
	require.NoError(t, policy.CheckPath(managedPath, kubeconfig.DynamicCluster))

	loaded, err := store.GetContext("dynamic")
	require.NoError(t, err)
	require.Equal(t, kubeconfig.DynamicCluster, loaded.Source)
}

func TestExportedSignaturesPreserveCompatibility(t *testing.T) {
	type (
		loadMultipleFn func(string, int) ([]kubeconfig.Context, []kubeconfig.ContextLoadError, error)
		loadStoreFn    func(kubeconfig.ContextStore, string, int, func(kubeconfig.Context) bool) error
		loadWatchFn    func(context.Context, kubeconfig.ContextStore, string, int, func(kubeconfig.Context) bool)
		writeToFileFn  func(clientcmdapi.Config, string) error
	)

	var (
		_ loadMultipleFn = kubeconfig.LoadContextsFromMultipleFiles
		_ loadStoreFn    = kubeconfig.LoadAndStoreKubeConfigs
		_ loadWatchFn    = kubeconfig.LoadAndWatchFiles
		_ writeToFileFn  = kubeconfig.WriteToFile
	)
}

func TestWatcherNoChangePreservesDeletionAndProxy(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	config := clientcmdapi.NewConfig()
	config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: "https://cluster.example.test"}
	config.AuthInfos["user"] = &clientcmdapi.AuthInfo{Token: "alice"}
	config.Contexts["context"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	store := kubeconfig.NewContextStore()
	watcher, err := fsnotify.NewWatcher()
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, watcher.Close()) })

	watched := kubeconfig.NewFileWatcher(watcher)
	kubeconfig.ReAddMissingFiles(watched, store, path, kubeconfig.KubeConfig, nil)
	first, err := store.GetContext("context")
	require.NoError(t, err)

	kubeconfig.ReAddMissingFiles(watched, store, path, kubeconfig.KubeConfig, nil)
	current, err := store.GetContext("context")
	require.NoError(t, err)
	require.Same(t, first, current)
	require.NoError(t, store.RemoveContext("context"))
	kubeconfig.ReAddMissingFiles(watched, store, path, kubeconfig.KubeConfig, nil)
	_, err = store.GetContext("context")
	require.ErrorIs(t, err, cache.ErrNotFound)
}

func TestLocalOnlyChangesDoNotReloadConfiguredContexts(t *testing.T) {
	dir := t.TempDir()
	path, local := filepath.Join(dir, "config"), filepath.Join(dir, "local")
	config := clientcmdapi.NewConfig()
	config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: "https://cluster.example.test"}
	config.AuthInfos["user"] = &clientcmdapi.AuthInfo{Token: "token"}
	config.Contexts["context"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	watcher, err := fsnotify.NewWatcher()
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, watcher.Close()) })

	watched := kubeconfig.NewFileWatcher(watcher)
	store := kubeconfig.NewContextStore()

	kubeconfig.SetWatcherPolicy(watched, kubeconfig.NewFilePolicy(filepath.Join(dir, "shared"), local))
	kubeconfig.ReAddMissingFiles(watched, store, path, kubeconfig.KubeConfig, nil)
	require.NoError(t, store.RemoveContext("context"))

	for range 2 {
		require.NoError(t, clientcmd.WriteToFile(*config, local))
		kubeconfig.ReAddMissingFiles(watched, store, path, kubeconfig.KubeConfig, nil)
		_, err := store.GetContext("context")
		require.ErrorIs(t, err, cache.ErrNotFound)
	}

	require.NotContains(t, watcher.WatchList(), local)
}

func TestReloadWaitsForKubeconfigPublicationLock(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	config := clientcmdapi.NewConfig()
	config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: "https://localhost"}
	config.AuthInfos["user"] = &clientcmdapi.AuthInfo{}
	config.Contexts["context"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	store := kubeconfig.NewContextStore()
	publishing := make(chan struct{})
	release := make(chan struct{})

	writeDone := make(chan error, 1)
	go func() {
		writeDone <- kubeconfig.ModifyConfigFile(path, func(current *clientcmdapi.Config) error {
			current.Contexts["context"].Extensions = map[string]k8sruntime.Object{
				"headlamp_info": &k8sruntime.Unknown{Raw: []byte(`{"tags":{"env":"new"}}`)},
			}

			return nil
		}, func(*clientcmdapi.Config) error {
			close(publishing)
			<-release

			return nil
		})
	}()

	select {
	case <-publishing:
	case err := <-writeDone:
		t.Fatalf("write failed before publication: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("write did not reach publication")
	}

	t.Cleanup(func() { close(release) })

	done := make(chan error, 1)
	go func() {
		done <- kubeconfig.LoadAndStoreKubeConfigs(store, path, kubeconfig.DynamicCluster, nil)
	}()

	select {
	case err := <-done:
		t.Fatalf("reload bypassed publication lock: %v", err)
	case <-time.After(100 * time.Millisecond):
	}

	release <- struct{}{}

	require.NoError(t, <-writeDone)
	require.NoError(t, <-done)

	current, err := store.GetContext("context")
	require.NoError(t, err)

	extension := current.KubeContext.Extensions["headlamp_info"].(*k8sruntime.Unknown)
	require.JSONEq(t, `{"tags":{"env":"new"}}`, string(extension.Raw))
}

//nolint:funlen // Integration test function covering file watcher events across multiple kubeconfigs.
func TestWatchAndLoadFiles(t *testing.T) {
	if os.Getenv("HEADLAMP_RUN_INTEGRATION_TESTS") != "true" {
		t.Skip("skipping integration test")
	}

	dir := t.TempDir()
	paths := []string{filepath.Join(dir, "kubeconfig1"), filepath.Join(dir, "kubeconfig2")}

	for i, fixture := range []string{"./test_data/kubeconfig1", "./test_data/kubeconfig2"} {
		data, err := os.ReadFile(fixture) //nolint:gosec // Tracked test fixture copied into t.TempDir.
		require.NoError(t, err)
		require.NoError(t, os.WriteFile(paths[i], data, 0o600)) //nolint:gosec // Test-owned temporary copy.
	}

	var path string
	if runtime.GOOS == "windows" {
		path = strings.Join(paths, ";")
	} else {
		path = strings.Join(paths, ":")
	}

	kubeConfigStore := kubeconfig.NewContextStore()

	// Perform initial load as done by the Headlamp server
	err := kubeconfig.LoadAndStoreKubeConfigs(kubeConfigStore, path, kubeconfig.KubeConfig, nil)
	require.NoError(t, err)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel() // Ensure the watcher goroutine is stopped when the test ends

	go kubeconfig.LoadAndWatchFiles(ctx, kubeConfigStore, path, kubeconfig.KubeConfig, nil)

	// Test adding a context
	t.Run("Add context", func(t *testing.T) {
		// Read existing config
		config, err := clientcmd.LoadFromFile(paths[0])
		require.NoError(t, err)

		// Add new context
		config.Contexts["random-cluster-4"] = &clientcmdapi.Context{
			Cluster:  "docker-desktop", // reuse existing cluster
			AuthInfo: "docker-desktop", // reuse existing auth
		}

		// Periodically rewrite file until watcher detects event
		found := false

		for i := 0; i < 30; i++ {
			err = clientcmd.WriteToFile(*config, paths[0])
			require.NoError(t, err)

			context, err := kubeConfigStore.GetContext("random-cluster-4")
			if err == nil && context != nil {
				found = true

				break
			}

			time.Sleep(200 * time.Millisecond)
		}

		require.True(t, found, "Context should have been added")
	})

	// Test removing a context
	t.Run("Remove context", func(t *testing.T) {
		// Verify context exists before removal
		context, err := kubeConfigStore.GetContext("random-cluster-4")
		require.NoError(t, err)
		require.NotNil(t, context)

		// Read existing config
		config, err := clientcmd.LoadFromFile(paths[0])
		require.NoError(t, err)

		// Remove context
		delete(config.Contexts, "random-cluster-4")

		// Write back to file
		err = clientcmd.WriteToFile(*config, paths[0])
		require.NoError(t, err)

		// Wait for context to be removed
		removed := false

		for i := 0; i < 20; i++ {
			_, err = kubeConfigStore.GetContext("random-cluster-4")
			if err != nil {
				removed = true
				break
			}

			time.Sleep(500 * time.Millisecond)
		}

		require.True(t, removed, "Context should have been removed")
	})

	// Cleanup in case test fails
	defer func() {
		config, err := clientcmd.LoadFromFile(paths[0])
		if err == nil {
			delete(config.Contexts, "random-cluster-4")

			err = clientcmd.WriteToFile(*config, paths[0])
			require.NoError(t, err)
		}
	}()
}

// TestWatchFileRemovalRemovesContexts verifies that deleting a watched kubeconfig
// file removes the contexts it provided, while contexts from other sources stay.
// The watcher skips watched files that do not exist, so its sync treats the
// deletion like a file with every context removed.
//
//nolint:funlen // Integration test covering the full watch -> remove -> sync flow.
func TestWatchFileRemovalRemovesContexts(t *testing.T) {
	if os.Getenv("HEADLAMP_RUN_INTEGRATION_TESTS") != "true" {
		t.Skip("skipping integration test")
	}

	src, err := os.ReadFile("./test_data/kubeconfig1")
	require.NoError(t, err)

	kubeConfigPath := filepath.Join(t.TempDir(), "config")
	//nolint:gosec // Test helper writing a fixture copy into t.TempDir().
	require.NoError(t, os.WriteFile(kubeConfigPath, src, 0o600))

	store := kubeconfig.NewContextStore()

	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	for _, name := range []string{"minikube", "docker-desktop"} {
		_, err := store.GetContext(name)
		require.NoError(t, err, "context %q should be loaded from the kubeconfig file", name)
	}

	const dynamicName = "dynamic-cluster"

	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:   dynamicName,
		Source: kubeconfig.DynamicCluster,
	}))

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	go kubeconfig.LoadAndWatchFiles(ctx, store, kubeConfigPath, kubeconfig.KubeConfig, nil)

	// LoadAndWatchFiles gives no readiness signal, so make a write and wait for
	// it to be picked up before removing the file.
	config, err := clientcmd.LoadFromFile(kubeConfigPath)
	require.NoError(t, err)

	const readyName = "watcher-ready"

	config.Contexts[readyName] = &clientcmdapi.Context{
		Cluster:  "docker-desktop",
		AuthInfo: "docker-desktop",
	}

	// Keep writing until the watcher reports the change: a single write can land
	// before the watcher goroutine has added the file, and then no event fires.
	require.Eventually(t, func() bool {
		if _, err := store.GetContext(readyName); err == nil {
			return true
		}

		require.NoError(t, clientcmd.WriteToFile(*config, kubeConfigPath))

		return false
	}, 15*time.Second, 500*time.Millisecond, "watcher should pick up the file write")

	require.NoError(t, os.Remove(kubeConfigPath))

	require.Eventually(t, func() bool {
		for _, name := range []string{"minikube", "docker-desktop", readyName} {
			if _, err := store.GetContext(name); err == nil {
				return false
			}
		}

		return true
	}, 15*time.Second, 200*time.Millisecond, "contexts from the removed kubeconfig should be removed")

	dynamicCtx, err := store.GetContext(dynamicName)
	require.NoError(t, err, "contexts from other sources must survive kubeconfig removal")
	require.Equal(t, kubeconfig.DynamicCluster, dynamicCtx.Source)
}

// TestSyncContextsMissingFile verifies that syncing a kubeconfig file that no
// longer exists removes its contexts instead of failing, and keeps contexts
// from other sources.
func TestSyncContextsMissingFile(t *testing.T) {
	src, err := os.ReadFile("./test_data/kubeconfig1")
	require.NoError(t, err)

	kubeConfigPath := filepath.Join(t.TempDir(), "config")
	//nolint:gosec // Test helper writing a fixture copy into t.TempDir().
	require.NoError(t, os.WriteFile(kubeConfigPath, src, 0o600))

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	const dynamicName = "dynamic-cluster"

	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:   dynamicName,
		Source: kubeconfig.DynamicCluster,
	}))

	require.NoError(t, os.Remove(kubeConfigPath))

	require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	contexts, err := store.GetContexts()
	require.NoError(t, err)
	require.Len(t, contexts, 1)
	require.Equal(t, dynamicName, contexts[0].Name)
}

// removalRecorder records the contexts removed from the store.
type removalRecorder struct {
	kubeconfig.ContextStore
	removed []string
}

func (r *removalRecorder) RemoveContext(name string) error {
	r.removed = append(r.removed, name)

	return r.ContextStore.RemoveContext(name)
}

func (r *removalRecorder) ReplaceContext(name string, old, newContext *kubeconfig.Context) (bool, error) {
	if newContext == nil {
		r.removed = append(r.removed, name)
	}

	return r.ContextStore.ReplaceContext(name, old, newContext)
}

// TestSyncContextsKeepsRenamedContext checks that a reload does not remove a
// context renamed in Headlamp, which is stored under its custom name.
func TestSyncContextsKeepsRenamedContext(t *testing.T) {
	kubeConfigPath := filepath.Join(t.TempDir(), "kubeconfig")
	require.NoError(t, os.WriteFile(kubeConfigPath, []byte(`apiVersion: v1
kind: Config
clusters:
- name: test-cluster
  cluster:
    server: https://127.0.0.1:6443
users:
- name: test-user
  user:
    token: token
contexts:
- name: test-context
  context:
    cluster: test-cluster
    user: test-user
    extensions:
    - name: headlamp_info
      extension:
        customName: renamed-context
`), 0o600))

	store := &removalRecorder{ContextStore: kubeconfig.NewContextStore()}
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	_, err := store.GetContext("renamed-context")
	require.NoError(t, err)

	require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	require.Empty(t, store.removed, "the renamed context should not be removed and added again")

	_, err = store.GetContext("renamed-context")
	require.NoError(t, err)
}

// captureErrorLogs records the messages logged at error level until the test ends.
func captureErrorLogs(t *testing.T) func() []string {
	t.Helper()

	var (
		mu   sync.Mutex
		msgs []string
	)

	originalLogFunc := logger.SetLogFunc(func(level uint, _ map[string]string, _ interface{}, msg string) {
		if level != logger.LevelError {
			return
		}

		mu.Lock()
		defer mu.Unlock()

		msgs = append(msgs, msg)
	})

	t.Cleanup(func() { logger.SetLogFunc(originalLogFunc) })

	return func() []string {
		mu.Lock()
		defer mu.Unlock()

		return append([]string(nil), msgs...)
	}
}

// TestLoadAndWatchFilesEmptyPath verifies that the watcher does not run when no
// kubeconfig is set, as in in-cluster mode with plugin watching enabled.
func TestLoadAndWatchFilesEmptyPath(t *testing.T) {
	errorLogs := captureErrorLogs(t)

	done := make(chan struct{})

	go func() {
		kubeconfig.LoadAndWatchFiles(context.Background(), kubeconfig.NewContextStore(), "", kubeconfig.KubeConfig, nil)
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("LoadAndWatchFiles should return when no kubeconfig path is set")
	}

	require.Empty(t, errorLogs())
}

// TestLoadAndWatchFilesMissingFile verifies that watching a kubeconfig file that
// does not exist yet is not logged as an error.
func TestLoadAndWatchFilesMissingFile(t *testing.T) {
	errorLogs := captureErrorLogs(t)

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})

	go func() {
		kubeconfig.LoadAndWatchFiles(ctx, kubeconfig.NewContextStore(), filepath.Join(t.TempDir(), "config"),
			kubeconfig.KubeConfig, nil)
		close(done)
	}()

	time.Sleep(500 * time.Millisecond)
	cancel()
	<-done

	require.Empty(t, errorLogs())
}

// TestReAddMissingFilesLoadsCreatedFile verifies that a watched kubeconfig file
// that was missing gets watched and loaded once it is created.
func TestReAddMissingFilesLoadsCreatedFile(t *testing.T) {
	src, err := os.ReadFile("./test_data/kubeconfig1")
	require.NoError(t, err)

	kubeConfigPath := filepath.Join(t.TempDir(), "config")

	fsWatcher, err := fsnotify.NewWatcher()
	require.NoError(t, err)

	defer func() { _ = fsWatcher.Close() }()

	watcher := kubeconfig.NewFileWatcher(fsWatcher)

	store := kubeconfig.NewContextStore()

	kubeconfig.ReAddMissingFiles(watcher, store, kubeConfigPath, kubeconfig.KubeConfig, nil)

	contexts, err := store.GetContexts()
	require.NoError(t, err)
	require.Empty(t, contexts, "nothing should load while the file is missing")
	require.Empty(t, watcher.WatchList())

	//nolint:gosec // Test helper writing a fixture copy into t.TempDir().
	require.NoError(t, os.WriteFile(kubeConfigPath, src, 0o600))

	kubeconfig.ReAddMissingFiles(watcher, store, kubeConfigPath, kubeconfig.KubeConfig, nil)

	require.Len(t, watcher.WatchList(), 1)

	for _, name := range []string{"minikube", "docker-desktop"} {
		_, err := store.GetContext(name)
		require.NoError(t, err, "context %q should be loaded once the file exists", name)
	}

	// Once every file is watched, a retry does nothing.
	require.NoError(t, store.RemoveContext("minikube"))

	kubeconfig.ReAddMissingFiles(watcher, store, kubeConfigPath, kubeconfig.KubeConfig, nil)

	_, err = store.GetContext("minikube")
	require.Error(t, err, "a retry should not reload when no file was missing")
}

// TestReAddMissingFilesReloadsRecreatedCredentialFile covers a remove-and-recreate
// credential rotation: once the replaced file's stale watch is dropped, re-adding
// the recreated file must reload the contexts so the new credentials apply.
func TestReAddMissingFilesReloadsRecreatedCredentialFile(t *testing.T) {
	tempDir := t.TempDir()

	tokenPath := filepath.Join(tempDir, "token")
	require.NoError(t, os.WriteFile(tokenPath, []byte("old-token"), 0o600))

	kubeConfigPath := filepath.Join(tempDir, "kubeconfig")
	config := clientcmdapi.NewConfig()
	config.Clusters["test-cluster"] = &clientcmdapi.Cluster{Server: "https://127.0.0.1:6443"}
	config.AuthInfos["test-user"] = &clientcmdapi.AuthInfo{TokenFile: tokenPath}
	config.Contexts["test-context"] = &clientcmdapi.Context{Cluster: "test-cluster", AuthInfo: "test-user"}
	require.NoError(t, clientcmd.WriteToFile(*config, kubeConfigPath))

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	fsWatcher, err := fsnotify.NewWatcher()
	require.NoError(t, err)

	defer func() { _ = fsWatcher.Close() }()

	watcher := kubeconfig.NewFileWatcher(fsWatcher)

	kubeconfig.ReAddMissingFiles(watcher, store, kubeConfigPath, kubeconfig.KubeConfig, nil)
	require.Contains(t, watcher.WatchList(), tokenPath)

	// Rotate the token by removing and recreating it. The watcher drops the
	// removed file's watch when it handles the Remove event; fsnotify may have
	// dropped it already, so the error is ignored as in the watcher.
	require.NoError(t, os.Remove(tokenPath))

	_ = watcher.Remove(tokenPath)
	require.NoError(t, os.WriteFile(tokenPath, []byte("new-token"), 0o600))

	reloads := make(chan struct{}, 10)

	store.AddListener(func() {
		select {
		case reloads <- struct{}{}:
		default:
		}
	})

	kubeconfig.ReAddMissingFiles(watcher, store, kubeConfigPath, kubeconfig.KubeConfig, nil)

	require.Contains(t, watcher.WatchList(), tokenPath, "the recreated file should be watched again")

	select {
	case <-reloads:
	default:
		t.Fatal("re-adding the recreated credential file should reload the contexts")
	}
}

// TestWatchAndLoadReferencedCredentialFiles checks the whole flow: the watcher
// sees the token file change, reloads the contexts, and the proxy then sends
// the new token.
func TestWatchAndLoadReferencedCredentialFiles(t *testing.T) {
	if os.Getenv("HEADLAMP_RUN_INTEGRATION_TESTS") != "true" {
		t.Skip("skipping integration test")
	}

	seen := make(chan string, 10)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.Header.Get("Authorization")
	}))
	t.Cleanup(server.Close)

	tokenPath := filepath.Join(t.TempDir(), "token")
	require.NoError(t, os.WriteFile(tokenPath, []byte("initial-token"), 0o600))

	kubeConfigPath := writeKubeConfigForServer(t, server, &clientcmdapi.AuthInfo{TokenFile: tokenPath})

	kubeConfigStore := kubeconfig.NewContextStore()

	// Perform initial load as done by the Headlamp server
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(kubeConfigStore, kubeConfigPath, kubeconfig.KubeConfig, nil))

	proxyThroughContext(t, kubeConfigStore)
	require.Equal(t, "Bearer initial-token", <-seen)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	reloadChan := make(chan struct{}, 10)

	kubeConfigStore.AddListener(func() {
		select {
		case reloadChan <- struct{}{}:
		default:
		}
	})

	go kubeconfig.LoadAndWatchFiles(ctx, kubeConfigStore, kubeConfigPath, kubeconfig.KubeConfig, nil)

	// The watcher reloads once its files are watched, so after that reload a
	// write to the token file must cause another one.
	select {
	case <-reloadChan:
	case <-time.After(5 * time.Second):
		require.FailNow(t, "Timeout waiting for the watcher's startup reload")
	}

	require.NoError(t, os.WriteFile(tokenPath, []byte("updated-token"), 0o600))

	select {
	case <-reloadChan:
	case <-time.After(5 * time.Second):
		require.FailNow(t, "Timeout waiting for watcher to trigger reload on credential file change")
	}

	proxyThroughContext(t, kubeConfigStore)
	require.Equal(t, "Bearer updated-token", <-seen)
}

func TestRemoveContextWithSharedCluster(t *testing.T) {
	if os.Getenv("HEADLAMP_RUN_INTEGRATION_TESTS") != "true" {
		t.Skip("skipping integration test")
	}

	tempDir := t.TempDir()
	kubeconfigPath := filepath.Join(tempDir, "kubeconfig")
	config := clientcmdapi.NewConfig()
	config.Clusters["shared-cluster"] = &clientcmdapi.Cluster{Server: "https://127.0.0.1:6443"}
	config.AuthInfos["user-1"] = &clientcmdapi.AuthInfo{Token: "token-1"}
	config.AuthInfos["user-2"] = &clientcmdapi.AuthInfo{Token: "token-2"}
	config.Contexts["ctx-1"] = &clientcmdapi.Context{Cluster: "shared-cluster", AuthInfo: "user-1"}
	config.Contexts["ctx-2"] = &clientcmdapi.Context{Cluster: "shared-cluster", AuthInfo: "user-2"}

	require.NoError(t, clientcmd.WriteToFile(*config, kubeconfigPath))

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(kubeConfigStore, kubeconfigPath, kubeconfig.KubeConfig, nil))

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	go kubeconfig.LoadAndWatchFiles(ctx, kubeConfigStore, kubeconfigPath, kubeconfig.KubeConfig, nil)

	_, err1 := kubeConfigStore.GetContext("ctx-1")
	_, err2 := kubeConfigStore.GetContext("ctx-2")

	require.NoError(t, err1)
	require.NoError(t, err2)

	delete(config.Contexts, "ctx-1")

	removed := false

	for i := 0; i < 30; i++ {
		require.NoError(t, clientcmd.WriteToFile(*config, kubeconfigPath))

		if _, err := kubeConfigStore.GetContext("ctx-1"); err != nil {
			removed = true

			break
		}

		time.Sleep(200 * time.Millisecond)
	}

	require.True(t, removed, "ctx-1 should have been removed by watcher")

	_, err := kubeConfigStore.GetContext("ctx-2")
	require.NoError(t, err, "ctx-2 should still exist in store")
}

// TestReAddMissingFilesFollowsRetargetedCredentialSymlink covers a credential
// rotated by atomically retargeting a symlink while the old target stays on
// disk. The watch is attached to the old target, so no event fires; the
// periodic reconciliation must notice the new target, watch it and reload.
//
//nolint:funlen // Covers the full retarget -> reconcile -> watch flow.
func TestReAddMissingFilesFollowsRetargetedCredentialSymlink(t *testing.T) {
	tempDir := t.TempDir()

	oldTarget := filepath.Join(tempDir, "token-1")
	newTarget := filepath.Join(tempDir, "token-2")

	require.NoError(t, os.WriteFile(oldTarget, []byte("token-1"), 0o600))
	require.NoError(t, os.WriteFile(newTarget, []byte("token-2"), 0o600))

	tokenPath := filepath.Join(tempDir, "token")
	if err := os.Symlink(oldTarget, tokenPath); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	kubeConfigPath := filepath.Join(tempDir, "kubeconfig")
	config := clientcmdapi.NewConfig()
	config.Clusters["test-cluster"] = &clientcmdapi.Cluster{Server: "https://127.0.0.1:6443"}
	config.AuthInfos["test-user"] = &clientcmdapi.AuthInfo{TokenFile: tokenPath}
	config.Contexts["test-context"] = &clientcmdapi.Context{Cluster: "test-cluster", AuthInfo: "test-user"}
	require.NoError(t, clientcmd.WriteToFile(*config, kubeConfigPath))

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	fsWatcher, err := fsnotify.NewWatcher()
	require.NoError(t, err)

	defer func() { _ = fsWatcher.Close() }()

	watcher := kubeconfig.NewFileWatcher(fsWatcher)

	kubeconfig.ReAddMissingFiles(watcher, store, kubeConfigPath, kubeconfig.KubeConfig, nil)
	require.Contains(t, watcher.WatchList(), tokenPath)

	// Retarget the symlink atomically, keeping the old target.
	tmpLink := filepath.Join(tempDir, "token.tmp")
	require.NoError(t, os.Symlink(newTarget, tmpLink))
	require.NoError(t, os.Rename(tmpLink, tokenPath))

	reloads := make(chan struct{}, 10)

	store.AddListener(func() {
		select {
		case reloads <- struct{}{}:
		default:
		}
	})

	kubeconfig.ReAddMissingFiles(watcher, store, kubeConfigPath, kubeconfig.KubeConfig, nil)
	require.Contains(t, watcher.WatchList(), tokenPath)

	select {
	case <-reloads:
	default:
		t.Fatal("retargeting the credential symlink should reload the contexts")
	}

	// The watch must now follow the new target, so later writes are seen.
	require.NoError(t, os.WriteFile(newTarget, []byte("token-3"), 0o600))

	t.Run("event delivery", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("fsnotify on Windows does not consistently report writes through a retargeted symlink")
		}

		timeout := time.After(5 * time.Second)

		for {
			select {
			case event := <-watcher.Events:
				if (event.Name == tokenPath || event.Name == newTarget) && event.Has(fsnotify.Write) {
					return
				}
			case err := <-watcher.Errors:
				t.Fatalf("watcher error: %v", err)
			case <-timeout:
				t.Fatal("a write to the new symlink target should be watched")
			}
		}
	})
}

// TestReAddMissingFilesRemovesContextsAfterKubeConfigSymlinkRetarget covers a
// kubeconfig rotated by atomically retargeting a symlink while the old target
// stays on disk. No event fires, so the periodic reconciliation is the only
// reload, and it must also drop the contexts the new kubeconfig no longer has.
func TestReAddMissingFilesRemovesContextsAfterKubeConfigSymlinkRetarget(t *testing.T) {
	tempDir := t.TempDir()

	writeKubeConfig := func(path string, contextNames ...string) {
		config := clientcmdapi.NewConfig()
		config.Clusters["test-cluster"] = &clientcmdapi.Cluster{Server: "https://127.0.0.1:6443"}
		config.AuthInfos["test-user"] = &clientcmdapi.AuthInfo{Token: "token"}

		for _, name := range contextNames {
			config.Contexts[name] = &clientcmdapi.Context{Cluster: "test-cluster", AuthInfo: "test-user"}
		}

		require.NoError(t, clientcmd.WriteToFile(*config, path))
	}

	oldTarget := filepath.Join(tempDir, "kubeconfig-1")
	newTarget := filepath.Join(tempDir, "kubeconfig-2")

	writeKubeConfig(oldTarget, "kept-context", "dropped-context")
	writeKubeConfig(newTarget, "kept-context")

	kubeConfigPath := filepath.Join(tempDir, "kubeconfig")
	if err := os.Symlink(oldTarget, kubeConfigPath); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	fsWatcher, err := fsnotify.NewWatcher()
	require.NoError(t, err)

	defer func() { _ = fsWatcher.Close() }()

	watcher := kubeconfig.NewFileWatcher(fsWatcher)

	kubeconfig.ReAddMissingFiles(watcher, store, kubeConfigPath, kubeconfig.KubeConfig, nil)

	_, err = store.GetContext("dropped-context")
	require.NoError(t, err)

	// Retarget the symlink atomically, keeping the old target.
	tmpLink := filepath.Join(tempDir, "kubeconfig.tmp")
	require.NoError(t, os.Symlink(newTarget, tmpLink))
	require.NoError(t, os.Rename(tmpLink, kubeConfigPath))

	kubeconfig.ReAddMissingFiles(watcher, store, kubeConfigPath, kubeconfig.KubeConfig, nil)

	_, err = store.GetContext("kept-context")
	require.NoError(t, err)

	_, err = store.GetContext("dropped-context")
	require.Error(t, err, "a context missing from the new kubeconfig should be removed")
}

// TestReAddMissingFilesRemovesContextsAfterKubeConfigSymlinkDeleted covers a
// kubeconfig symlink deleted while its target stays on disk. No event fires,
// so the periodic reconciliation must notice the path is gone and remove the
// kubeconfig's contexts.
func TestReAddMissingFilesRemovesContextsAfterKubeConfigSymlinkDeleted(t *testing.T) {
	tempDir := t.TempDir()

	config := clientcmdapi.NewConfig()
	config.Clusters["test-cluster"] = &clientcmdapi.Cluster{Server: "https://127.0.0.1:6443"}
	config.AuthInfos["test-user"] = &clientcmdapi.AuthInfo{Token: "token"}
	config.Contexts["test-context"] = &clientcmdapi.Context{Cluster: "test-cluster", AuthInfo: "test-user"}

	target := filepath.Join(tempDir, "kubeconfig-1")
	require.NoError(t, clientcmd.WriteToFile(*config, target))

	kubeConfigPath := filepath.Join(tempDir, "kubeconfig")
	if err := os.Symlink(target, kubeConfigPath); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	fsWatcher, err := fsnotify.NewWatcher()
	require.NoError(t, err)

	defer func() { _ = fsWatcher.Close() }()

	watcher := kubeconfig.NewFileWatcher(fsWatcher)

	kubeconfig.ReAddMissingFiles(watcher, store, kubeConfigPath, kubeconfig.KubeConfig, nil)

	_, err = store.GetContext("test-context")
	require.NoError(t, err)

	require.NoError(t, os.Remove(kubeConfigPath))

	kubeconfig.ReAddMissingFiles(watcher, store, kubeConfigPath, kubeconfig.KubeConfig, nil)

	_, err = store.GetContext("test-context")
	require.Error(t, err, "the deleted kubeconfig's context should be removed")
}

// TestLoadAndWatchFilesReloadsFilesChangedBeforeWatching checks that a token
// file rotated between the initial load and the watcher starting is reloaded,
// although no event fires for it.
func TestLoadAndWatchFilesReloadsFilesChangedBeforeWatching(t *testing.T) {
	seen := make(chan string, 100)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.Header.Get("Authorization")
	}))
	t.Cleanup(server.Close)

	tokenPath := filepath.Join(t.TempDir(), "token")
	require.NoError(t, os.WriteFile(tokenPath, []byte("token-1"), 0o600))

	kubeConfigPath := writeKubeConfigForServer(t, server, &clientcmdapi.AuthInfo{TokenFile: tokenPath})

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	proxyThroughContext(t, store)
	require.Equal(t, "Bearer token-1", <-seen)

	require.NoError(t, os.WriteFile(tokenPath, []byte("token-2"), 0o600))

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	go kubeconfig.LoadAndWatchFiles(ctx, store, kubeConfigPath, kubeconfig.KubeConfig, nil)

	require.Eventually(t, func() bool {
		proxyThroughContext(t, store)

		return <-seen == "Bearer token-2"
	}, 3*time.Second, 50*time.Millisecond)
}

// TestLoadAndWatchFilesRemovesContextsOfKubeConfigDeletedBeforeWatching checks
// that the contexts of a kubeconfig deleted between the initial load and the
// watcher starting are removed, although there is no file left to watch.
func TestLoadAndWatchFilesRemovesContextsOfKubeConfigDeletedBeforeWatching(t *testing.T) {
	config := clientcmdapi.NewConfig()
	config.Clusters["test-cluster"] = &clientcmdapi.Cluster{Server: "https://127.0.0.1:6443"}
	config.AuthInfos["test-user"] = &clientcmdapi.AuthInfo{Token: "token"}
	config.Contexts["test-context"] = &clientcmdapi.Context{Cluster: "test-cluster", AuthInfo: "test-user"}

	kubeConfigPath := filepath.Join(t.TempDir(), "kubeconfig")
	require.NoError(t, clientcmd.WriteToFile(*config, kubeConfigPath))

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	require.NoError(t, os.Remove(kubeConfigPath))

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	go kubeconfig.LoadAndWatchFiles(ctx, store, kubeConfigPath, kubeconfig.KubeConfig, nil)

	require.Eventually(t, func() bool {
		_, err := store.GetContext("test-context")

		return err != nil
	}, 3*time.Second, 50*time.Millisecond, "the deleted kubeconfig's context should be removed")
}

// TestRESTConfigKeepsClientCertificateFiles checks that RESTConfig leaves the
// client certificate and key as files. Long-lived clients built from it, such
// as the cache informers, rely on client-go reloading the files when they are
// rotated.
func TestRESTConfigKeepsClientCertificateFiles(t *testing.T) {
	tempDir := t.TempDir()
	certPath := filepath.Join(tempDir, "client.crt")
	keyPath := filepath.Join(tempDir, "client.key")
	writeClientCertificate(t, certPath, keyPath, "user-1")

	config := clientcmdapi.NewConfig()
	config.Clusters["test-cluster"] = &clientcmdapi.Cluster{Server: "https://127.0.0.1:6443"}
	config.AuthInfos["test-user"] = &clientcmdapi.AuthInfo{ClientCertificate: certPath, ClientKey: keyPath}
	config.Contexts["test-context"] = &clientcmdapi.Context{Cluster: "test-cluster", AuthInfo: "test-user"}

	kubeConfigPath := filepath.Join(tempDir, "kubeconfig")
	require.NoError(t, clientcmd.WriteToFile(*config, kubeConfigPath))

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	kContext, err := store.GetContext("test-context")
	require.NoError(t, err)

	restConf, err := kContext.RESTConfig()
	require.NoError(t, err)
	require.Equal(t, certPath, restConf.CertFile)
	require.Equal(t, keyPath, restConf.KeyFile)
	require.Empty(t, restConf.CertData)
	require.Empty(t, restConf.KeyData)
}

// writeKubeConfigForServer writes a kubeconfig with one context, test-context,
// for the given TLS server and user.
func writeKubeConfigForServer(t *testing.T, server *httptest.Server, user *clientcmdapi.AuthInfo) string {
	t.Helper()

	config := clientcmdapi.NewConfig()
	config.Clusters["test-cluster"] = &clientcmdapi.Cluster{
		Server:                   server.URL,
		CertificateAuthorityData: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}),
	}
	config.AuthInfos["test-user"] = user
	config.Contexts["test-context"] = &clientcmdapi.Context{Cluster: "test-cluster", AuthInfo: "test-user"}

	path := filepath.Join(t.TempDir(), "kubeconfig")
	require.NoError(t, clientcmd.WriteToFile(*config, path))

	return path
}

// proxyThroughContext sends one request through test-context's proxy.
func proxyThroughContext(t *testing.T, store kubeconfig.ContextStore) {
	t.Helper()

	kContext, err := store.GetContext("test-context")
	require.NoError(t, err)

	rr := httptest.NewRecorder()
	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/v1/namespaces", nil)
	require.NoError(t, kContext.ProxyRequest(rr, req))
	require.Equal(t, http.StatusOK, rr.Code, rr.Body.String())
}

// writeClientCertificate writes a self-signed client certificate for
// commonName and its key.
func writeClientCertificate(t *testing.T, certPath, keyPath, commonName string) {
	t.Helper()

	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)

	template := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano()),
		Subject:      pkix.Name{CommonName: commonName},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
	}

	certDER, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	require.NoError(t, err)

	keyDER, err := x509.MarshalECPrivateKey(key)
	require.NoError(t, err)

	require.NoError(t, os.WriteFile(certPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: certDER}), 0o600))
	require.NoError(t, os.WriteFile(keyPath, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}), 0o600))
}

// testCertificateAuthority is a CA that signs server certificates for
// 127.0.0.1.
type testCertificateAuthority struct {
	cert *x509.Certificate
	key  *ecdsa.PrivateKey
	pem  []byte
}

func newTestCertificateAuthority(t *testing.T, commonName string) *testCertificateAuthority {
	t.Helper()

	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)

	template := &x509.Certificate{
		SerialNumber:          big.NewInt(time.Now().UnixNano()),
		Subject:               pkix.Name{CommonName: commonName},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign,
	}

	certDER, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	require.NoError(t, err)

	cert, err := x509.ParseCertificate(certDER)
	require.NoError(t, err)

	return &testCertificateAuthority{
		cert: cert,
		key:  key,
		pem:  pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: certDER}),
	}
}

// serverCertificate returns a server certificate for 127.0.0.1 signed by ca.
func (ca *testCertificateAuthority) serverCertificate(t *testing.T) *tls.Certificate {
	t.Helper()

	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)

	template := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano()),
		Subject:      pkix.Name{CommonName: "server"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}

	certDER, err := x509.CreateCertificate(rand.Reader, template, ca.cert, &key.PublicKey, ca.key)
	require.NoError(t, err)

	return &tls.Certificate{Certificate: [][]byte{certDER}, PrivateKey: key}
}

// startCARotationServer starts a TLS server with a certificate signed by a CA,
// and writes a kubeconfig whose cluster trusts the server through a CA file.
// The returned function makes the server present a certificate signed by a
// new CA and writes that CA to the file.
func startCARotationServer(t *testing.T) (kubeConfigPath string, rotate func()) {
	t.Helper()

	return startCARotationServerWithUser(t, true)
}

// startCARotationServerWithUser is startCARotationServer for a context that
// has a user or, without one, none.
func startCARotationServerWithUser(t *testing.T, withUser bool) (kubeConfigPath string, rotate func()) {
	t.Helper()

	firstCA := newTestCertificateAuthority(t, "ca-1")

	var current atomic.Pointer[tls.Certificate]
	current.Store(firstCA.serverCertificate(t))

	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	server.TLS = &tls.Config{
		MinVersion: tls.VersionTLS12,
		GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) {
			return current.Load(), nil
		},
	}
	server.StartTLS()
	// Without Certificates the server uses GetCertificate, also for clients
	// that send no server name, as those that connect to 127.0.0.1.
	server.TLS.Certificates = nil
	t.Cleanup(server.Close)

	dir := t.TempDir()
	caPath := filepath.Join(dir, "ca.crt")
	require.NoError(t, os.WriteFile(caPath, firstCA.pem, 0o600))

	config := clientcmdapi.NewConfig()
	config.Clusters["test-cluster"] = &clientcmdapi.Cluster{Server: server.URL, CertificateAuthority: caPath}
	config.Contexts["test-context"] = &clientcmdapi.Context{Cluster: "test-cluster"}

	if withUser {
		config.AuthInfos["test-user"] = &clientcmdapi.AuthInfo{Token: "token"}
		config.Contexts["test-context"].AuthInfo = "test-user"
	}

	kubeConfigPath = filepath.Join(dir, "kubeconfig")
	require.NoError(t, clientcmd.WriteToFile(*config, kubeConfigPath))

	return kubeConfigPath, func() {
		secondCA := newTestCertificateAuthority(t, "ca-2")
		current.Store(secondCA.serverCertificate(t))
		// New requests then need a new TLS handshake.
		server.CloseClientConnections()
		require.NoError(t, os.WriteFile(caPath, secondCA.pem, 0o600))
	}
}

// proxyStatusThroughContext sends one request through test-context's proxy and
// returns the response status.
func proxyStatusThroughContext(t *testing.T, store kubeconfig.ContextStore) int {
	t.Helper()

	kContext, err := store.GetContext("test-context")
	require.NoError(t, err)

	rr := httptest.NewRecorder()
	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/v1/namespaces", nil)
	require.NoError(t, kContext.ProxyRequest(rr, req))

	return rr.Code
}

// TestCredentialReloadTrustsRotatedCertificateAuthority checks that once the
// watcher reloads the contexts after the CA file changes, the proxy trusts the
// new CA rather than reusing a transport client-go cached with the old one.
func TestCredentialReloadTrustsRotatedCertificateAuthority(t *testing.T) {
	kubeConfigPath, rotate := startCARotationServer(t)

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))
	require.Equal(t, http.StatusOK, proxyStatusThroughContext(t, store))

	rotate()

	// The watcher reloads the contexts like this when the CA file changes.
	require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))
	require.Equal(t, http.StatusOK, proxyStatusThroughContext(t, store))
}

// TestWatcherReloadsChangedCertificateAuthorityFile checks that the watcher
// watches the CA file of a cluster, so the proxy trusts a new CA written to it.
func TestWatcherReloadsChangedCertificateAuthorityFile(t *testing.T) {
	kubeConfigPath, rotate := startCARotationServer(t)

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	kubeconfig.LoadAndWatchFiles(ctx, store, kubeConfigPath, kubeconfig.KubeConfig, nil)
	require.Equal(t, http.StatusOK, proxyStatusThroughContext(t, store))

	rotate()

	require.Eventually(t, func() bool {
		return proxyStatusThroughContext(t, store) == http.StatusOK
	}, 5*time.Second, 50*time.Millisecond)
}

// TestCredentialReloadKeepsProxyWhileCertificateAuthorityFileUnusable checks
// that a reload while the CA file is missing, empty or only partly written,
// as in an interrupted rotation, keeps the context and its working proxy
// rather than removing it, and that the next reload uses the new CA.
func TestCredentialReloadKeepsProxyWhileCertificateAuthorityFileUnusable(t *testing.T) {
	tests := []struct {
		name  string
		spoil func(t *testing.T, caPath string)
	}{
		{name: "missing", spoil: func(t *testing.T, caPath string) {
			t.Helper()
			require.NoError(t, os.Remove(caPath))
		}},
		{name: "empty", spoil: func(t *testing.T, caPath string) {
			t.Helper()
			require.NoError(t, os.WriteFile(caPath, nil, 0o600))
		}},
		{name: "partly written", spoil: func(t *testing.T, caPath string) {
			t.Helper()
			require.NoError(t, os.WriteFile(caPath, []byte("-----BEGIN CERTIFICATE-----\nMIIB"), 0o600))
		}},
	}

	for _, tt := range tests {
		for _, withUser := range []bool{true, false} {
			name := tt.name
			if !withUser {
				name += " without user"
			}

			t.Run(name, func(t *testing.T) {
				kubeConfigPath, rotate := startCARotationServerWithUser(t, withUser)
				caPath := filepath.Join(filepath.Dir(kubeConfigPath), "ca.crt")

				store := kubeconfig.NewContextStore()
				require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))
				require.Equal(t, http.StatusOK, proxyStatusThroughContext(t, store))

				tt.spoil(t, caPath)

				// The watcher reloads the contexts like this when the CA file changes.
				// The reload may report that the context can't load from the file now,
				// which the watcher logs.
				_ = kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil)
				require.Equal(t, http.StatusOK, proxyStatusThroughContext(t, store),
					"the context and its proxy must be kept while the CA file can't be used")

				rotate()

				require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))
				require.Equal(t, http.StatusOK, proxyStatusThroughContext(t, store))
			})
		}
	}
}

// TestCredentialReloadSendsRotatedToken checks that once the watcher reloads
// the contexts after a token file changes, the proxy sends the new token.
func TestCredentialReloadSendsRotatedToken(t *testing.T) {
	seen := make(chan string, 10)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.Header.Get("Authorization")
	}))
	t.Cleanup(server.Close)

	tokenPath := filepath.Join(t.TempDir(), "token")
	require.NoError(t, os.WriteFile(tokenPath, []byte("token-1"), 0o600))

	kubeConfigPath := writeKubeConfigForServer(t, server, &clientcmdapi.AuthInfo{TokenFile: tokenPath})

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	proxyThroughContext(t, store)
	require.Equal(t, "Bearer token-1", <-seen)

	require.NoError(t, os.WriteFile(tokenPath, []byte("token-2"), 0o600))

	// The watcher reloads the contexts like this when the token file changes.
	require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	proxyThroughContext(t, store)
	require.Equal(t, "Bearer token-2", <-seen)
}

// TestCredentialReloadPresentsRotatedClientCertificate checks that once the
// watcher reloads the contexts after the client certificate and key change,
// the proxy presents the new certificate.
func TestCredentialReloadPresentsRotatedClientCertificate(t *testing.T) {
	testCredentialReloadPresentsRotatedClientCertificate(t, kubeconfig.KubeConfig)
}

func TestPersistedDynamicCredentialReloadPresentsRotatedClientCertificate(t *testing.T) {
	testCredentialReloadPresentsRotatedClientCertificate(t, kubeconfig.DynamicCluster)
}

// testCredentialReloadPresentsRotatedClientCertificate checks that a context
// of the given source presents the new client certificate after the watcher
// reloads a rotated certificate and key.
func testCredentialReloadPresentsRotatedClientCertificate(t *testing.T, source int) {
	t.Helper()

	seen := make(chan string, 10)
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.TLS.PeerCertificates[0].Subject.CommonName
	}))
	server.TLS = &tls.Config{ClientAuth: tls.RequireAnyClientCert}
	server.StartTLS()
	t.Cleanup(server.Close)

	certPath := filepath.Join(t.TempDir(), "client.crt")
	keyPath := filepath.Join(t.TempDir(), "client.key")
	writeClientCertificate(t, certPath, keyPath, "user-1")

	kubeConfigPath := writeKubeConfigForServer(t, server,
		&clientcmdapi.AuthInfo{ClientCertificate: certPath, ClientKey: keyPath})

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, source, nil))

	proxyThroughContext(t, store)
	require.Equal(t, "user-1", <-seen)

	writeClientCertificate(t, certPath, keyPath, "user-2")

	// The watcher reloads the contexts like this when the files change.
	require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, source, nil))

	proxyThroughContext(t, store)
	require.Equal(t, "user-2", <-seen)
}

// TestCredentialReloadClientSetPresentsRotatedClientCertificate checks that a
// clientset kept per context, created again once the watcher reloads the
// context after its client certificate and key change, presents the new
// certificate rather than reusing the old clientset's connections.
func TestCredentialReloadClientSetPresentsRotatedClientCertificate(t *testing.T) {
	seen := make(chan string, 10)
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.TLS.PeerCertificates[0].Subject.CommonName
	}))
	server.TLS = &tls.Config{ClientAuth: tls.RequireAnyClientCert}
	server.StartTLS()
	t.Cleanup(server.Close)

	certPath := filepath.Join(t.TempDir(), "client.crt")
	keyPath := filepath.Join(t.TempDir(), "client.key")
	writeClientCertificate(t, certPath, keyPath, "user-1")

	kubeConfigPath := writeKubeConfigForServer(t, server,
		&clientcmdapi.AuthInfo{ClientCertificate: certPath, ClientKey: keyPath})

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	request := func() string {
		kContext, err := store.GetContext("test-context")
		require.NoError(t, err)

		clientset, err := kContext.ClientSetWithOwnTransport("")
		require.NoError(t, err)

		_, err = clientset.Discovery().RESTClient().Get().AbsPath("/version").DoRaw(context.Background())
		require.NoError(t, err)

		return <-seen
	}

	require.Equal(t, "user-1", request())

	writeClientCertificate(t, certPath, keyPath, "user-2")
	require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	require.Equal(t, "user-2", request())
}

// TestCredentialReloadKeepsProxyWhenCertificateRotatesBeforeKey checks that a
// reload between writing a rotated certificate and its key still leaves a
// working proxy, which presents the new certificate once the key is written.
func TestCredentialReloadKeepsProxyWhenCertificateRotatesBeforeKey(t *testing.T) {
	testCredentialReloadKeepsProxyWhenCertificateRotatesBeforeKey(t, kubeconfig.KubeConfig)
}

func TestPersistedDynamicCredentialReloadKeepsProxyWhenCertificateRotatesBeforeKey(t *testing.T) {
	testCredentialReloadKeepsProxyWhenCertificateRotatesBeforeKey(t, kubeconfig.DynamicCluster)
}

// testCredentialReloadKeepsProxyWhenCertificateRotatesBeforeKey checks that a
// context of the given source keeps a working proxy while its certificate has
// rotated but its key has not.
func testCredentialReloadKeepsProxyWhenCertificateRotatesBeforeKey(t *testing.T, source int) {
	t.Helper()

	seen := make(chan string, 100)
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.TLS.PeerCertificates[0].Subject.CommonName
	}))
	server.TLS = &tls.Config{ClientAuth: tls.RequireAnyClientCert}
	server.StartTLS()
	t.Cleanup(server.Close)

	certPath := filepath.Join(t.TempDir(), "client.crt")
	keyPath := filepath.Join(t.TempDir(), "client.key")
	writeClientCertificate(t, certPath, keyPath, "user-1")

	newCertPath := filepath.Join(t.TempDir(), "client.crt")
	newKeyPath := filepath.Join(t.TempDir(), "client.key")
	writeClientCertificate(t, newCertPath, newKeyPath, "user-2")

	kubeConfigPath := writeKubeConfigForServer(t, server,
		&clientcmdapi.AuthInfo{ClientCertificate: certPath, ClientKey: keyPath})

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, source, nil))

	proxyThroughContext(t, store)
	require.Equal(t, "user-1", <-seen)

	// The watcher reloads on the certificate write, before the key is written.
	require.NoError(t, os.Rename(newCertPath, certPath))
	require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, source, nil))

	// Meanwhile, requests still go through the proxy of the old key pair.
	proxyThroughContext(t, store)
	require.Equal(t, "user-1", <-seen)

	// Wait for client-go's file-reload cycle to observe the mismatched files,
	// then force a new handshake. The existing connections must not mask the
	// loss of the last usable pair.
	time.Sleep(1500 * time.Millisecond)
	server.CloseClientConnections()
	proxyThroughContext(t, store)
	require.Equal(t, "user-1", <-seen)

	require.NoError(t, os.Rename(newKeyPath, keyPath))
	require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, source, nil))

	kContext, err := store.GetContext("test-context")
	require.NoError(t, err)

	require.Eventually(t, func() bool {
		rr := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/v1/namespaces", nil)
		require.NoError(t, kContext.ProxyRequest(rr, req))

		return rr.Code == http.StatusOK && <-seen == "user-2"
	}, 10*time.Second, 200*time.Millisecond)
}

func TestCredentialReloadKeepsProxyPairWhenRotatedBeforeFirstRequest(t *testing.T) {
	seen := make(chan string, 10)
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.TLS.PeerCertificates[0].Subject.CommonName
	}))
	server.TLS = &tls.Config{ClientAuth: tls.RequireAnyClientCert}
	server.StartTLS()
	t.Cleanup(server.Close)

	tempDir := t.TempDir()
	certPath := filepath.Join(tempDir, "client.crt")
	keyPath := filepath.Join(tempDir, "client.key")
	writeClientCertificate(t, certPath, keyPath, "user-1")

	newCertPath := filepath.Join(t.TempDir(), "client.crt")
	newKeyPath := filepath.Join(t.TempDir(), "client.key")
	writeClientCertificate(t, newCertPath, newKeyPath, "user-2")

	kubeConfigPath := writeKubeConfigForServer(t, server,
		&clientcmdapi.AuthInfo{ClientCertificate: certPath, ClientKey: keyPath})

	// Loading sets up the proxy and seeds its current client pair, but makes
	// no request. Rotate the certificate alone before the first handshake.
	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))
	require.NoError(t, os.Rename(newCertPath, certPath))
	require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	time.Sleep(1500 * time.Millisecond)
	server.CloseClientConnections()
	proxyThroughContext(t, store)
	require.Equal(t, "user-1", <-seen)

	require.NoError(t, os.Rename(newKeyPath, keyPath))
	require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	kContext, err := store.GetContext("test-context")
	require.NoError(t, err)

	require.Eventually(t, func() bool {
		rr := httptest.NewRecorder()
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/v1/namespaces", nil)
		require.NoError(t, kContext.ProxyRequest(rr, req))

		return rr.Code == http.StatusOK && <-seen == "user-2"
	}, 10*time.Second, 200*time.Millisecond)
}

// TestMain shortens how often client-go reloads client certificate files, so
// TestProxyPresentsRotatedClientCertificateWithoutReload sees a rotation
// quickly. client-go reads it from the goroutines of each transport that
// reloads the files, which keep running after the test that created them, so
// it is set once before any test runs rather than by that test. A second keeps
// those goroutines from flooding the test output.
func TestMain(m *testing.M) {
	transport.CertCallbackRefreshDuration = time.Second

	os.Exit(m.Run())
}

// TestProxyPresentsRotatedClientCertificateWithoutReload checks that a proxy
// keeps client-go's reloading of rotated client certificate files when its
// kubeconfig context is not reloaded, for example because the watcher failed
// to start. Shared stateless dynamic contexts cannot use server-local
// credential files, but persisted desktop dynamic contexts can.
func TestProxyPresentsRotatedClientCertificateWithoutReload(t *testing.T) {
	for name, source := range map[string]int{
		"kubeconfig": kubeconfig.KubeConfig,
		"dynamic":    kubeconfig.DynamicCluster,
	} {
		t.Run(name, func(t *testing.T) {
			seen := make(chan string, 100)
			server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				seen <- r.TLS.PeerCertificates[0].Subject.CommonName
			}))
			server.TLS = &tls.Config{ClientAuth: tls.RequireAnyClientCert}
			server.StartTLS()
			t.Cleanup(server.Close)

			certPath := filepath.Join(t.TempDir(), "client.crt")
			keyPath := filepath.Join(t.TempDir(), "client.key")
			writeClientCertificate(t, certPath, keyPath, "user-1")

			kubeConfigPath := writeKubeConfigForServer(t, server,
				&clientcmdapi.AuthInfo{ClientCertificate: certPath, ClientKey: keyPath})

			store := kubeconfig.NewContextStore()
			require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, source, nil))

			proxyThroughContext(t, store)
			require.Equal(t, "user-1", <-seen)

			writeClientCertificate(t, certPath, keyPath, "user-2")

			require.Eventually(t, func() bool {
				proxyThroughContext(t, store)

				return <-seen == "user-2"
			}, 10*time.Second, 200*time.Millisecond)
		})
	}
}

// reloadCounter counts the contexts the store stores, so a test can check
// whether a call reloaded them.
func reloadCounter(store kubeconfig.ContextStore) func() int {
	var (
		mu    sync.Mutex
		count int
	)

	store.AddListener(func() {
		mu.Lock()
		count++
		mu.Unlock()
	})

	return func() int {
		mu.Lock()
		defer mu.Unlock()

		return count
	}
}

// TestLoadAndWatchFilesReloadsBeforeReturning checks that the startup reload
// is done when LoadAndWatchFiles returns. Headlamp loads the dynamic clusters
// after it, and an untrusted dynamic cluster must not replace a kubeconfig
// context that won the startup reload.
func TestLoadAndWatchFilesReloadsBeforeReturning(t *testing.T) {
	config := clientcmdapi.NewConfig()
	config.Clusters["test-cluster"] = &clientcmdapi.Cluster{Server: "https://127.0.0.1:6443"}
	config.AuthInfos["test-user"] = &clientcmdapi.AuthInfo{Token: "token"}
	config.Contexts["shared-name"] = &clientcmdapi.Context{Cluster: "test-cluster", AuthInfo: "test-user"}
	config.Contexts["dropped-context"] = &clientcmdapi.Context{Cluster: "test-cluster", AuthInfo: "test-user"}

	kubeConfigPath := filepath.Join(t.TempDir(), "kubeconfig")
	require.NoError(t, clientcmd.WriteToFile(*config, kubeConfigPath))

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	// Changed after the contexts were loaded, so only the startup reload sees it.
	delete(config.Contexts, "dropped-context")
	require.NoError(t, clientcmd.WriteToFile(*config, kubeConfigPath))

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	returned := make(chan struct{})

	go func() {
		kubeconfig.LoadAndWatchFiles(ctx, store, kubeConfigPath, kubeconfig.KubeConfig, nil)
		close(returned)
	}()

	select {
	case <-returned:
	case <-time.After(10 * time.Second):
		t.Fatal("LoadAndWatchFiles should return once it watches the files")
	}

	_, err := store.GetContext("dropped-context")
	require.Error(t, err, "the startup reload should be done when LoadAndWatchFiles returns")

	require.NoError(t,
		store.AddContext(&kubeconfig.Context{Name: "shared-name", Source: kubeconfig.DynamicCluster}),
	)

	shared, err := store.GetContext("shared-name")
	require.NoError(t, err)
	require.Equal(t, kubeconfig.DynamicCluster, shared.Source)
}

// TestSyncContextsKeepsProxyWhileCredentialFileIsMissing checks that a reload
// while a token file is missing, as in a remove-and-recreate rotation, keeps
// the context and its working proxy, and that the reload once the file is
// back replaces it.
func TestSyncContextsKeepsProxyWhileCredentialFileIsMissing(t *testing.T) {
	seen := make(chan string, 10)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.Header.Get("Authorization")
	}))
	t.Cleanup(server.Close)

	tokenPath := filepath.Join(t.TempDir(), "token")
	require.NoError(t, os.WriteFile(tokenPath, []byte("token-1"), 0o600))

	kubeConfigPath := writeKubeConfigForServer(t, server, &clientcmdapi.AuthInfo{TokenFile: tokenPath})

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	stored, err := store.GetContext("test-context")
	require.NoError(t, err)

	require.NoError(t, os.Remove(tokenPath))
	// The context fails to load, which SyncContexts reports.
	require.Error(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	kept, err := store.GetContext("test-context")
	require.NoError(t, err)
	require.Same(t, stored, kept, "the context should be kept while its token file is missing")

	proxyThroughContext(t, store)
	require.Equal(t, "Bearer token-1", <-seen)

	require.NoError(t, os.WriteFile(tokenPath, []byte("token-2"), 0o600))
	require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	proxyThroughContext(t, store)
	require.Equal(t, "Bearer token-2", <-seen)
}

// writeTokenFileKubeConfig writes a kubeconfig whose context uses tokenPath
// and, if customName is set, is renamed to it in Headlamp.
func writeTokenFileKubeConfig(t *testing.T, kubeConfigPath, tokenPath, customName string) {
	t.Helper()

	extensions := ""
	if customName != "" {
		extensions = `
    extensions:
    - name: headlamp_info
      extension:
        customName: ` + customName
	}

	require.NoError(t, os.WriteFile(kubeConfigPath, []byte(`apiVersion: v1
kind: Config
clusters:
- name: test-cluster
  cluster:
    server: https://127.0.0.1:6443
users:
- name: test-user
  user:
    tokenFile: `+tokenPath+`
contexts:
- name: test-context
  context:
    cluster: test-cluster
    user: test-user`+extensions+"\n"), 0o600))
}

// TestSyncContextsKeepsRenamedContextWhileCredentialFileIsMissing checks that
// a context renamed in Headlamp, which is stored under its custom name, is
// also kept while its token file is missing.
func TestSyncContextsKeepsRenamedContextWhileCredentialFileIsMissing(t *testing.T) {
	tempDir := t.TempDir()
	tokenPath := filepath.Join(tempDir, "token")
	require.NoError(t, os.WriteFile(tokenPath, []byte("token-1"), 0o600))

	kubeConfigPath := filepath.Join(tempDir, "kubeconfig")
	writeTokenFileKubeConfig(t, kubeConfigPath, tokenPath, "renamed-context")

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	stored, err := store.GetContext("renamed-context")
	require.NoError(t, err)

	require.NoError(t, os.Remove(tokenPath))
	// The context fails to load, which SyncContexts reports.
	require.Error(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	kept, err := store.GetContext("renamed-context")
	require.NoError(t, err)
	require.Same(t, stored, kept, "the renamed context should be kept while its token file is missing")
}

// TestSyncContextsKeepsContextOfLastKubeConfigWhileCredentialFileIsMissing
// checks two kubeconfigs with a context of the same name, where the one of
// the last kubeconfig is stored. While its token file is missing, it is kept,
// rather than replaced by the other kubeconfig's context.
func TestSyncContextsKeepsContextOfLastKubeConfigWhileCredentialFileIsMissing(t *testing.T) {
	tempDir := t.TempDir()

	names := []string{"first", "last"}
	kubeConfigPaths := make([]string, 0, len(names))
	tokenPaths := make([]string, 0, len(names))

	for _, name := range names {
		tokenPath := filepath.Join(tempDir, name+"-token")
		require.NoError(t, os.WriteFile(tokenPath, []byte(name), 0o600))

		kubeConfigPath := filepath.Join(tempDir, name+"-kubeconfig")
		writeTokenFileKubeConfig(t, kubeConfigPath, tokenPath, "")

		kubeConfigPaths = append(kubeConfigPaths, kubeConfigPath)
		tokenPaths = append(tokenPaths, tokenPath)
	}

	paths := strings.Join(kubeConfigPaths, string(os.PathListSeparator))

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, paths, kubeconfig.KubeConfig, nil))

	stored, err := store.GetContext("test-context")
	require.NoError(t, err)
	require.Equal(t, tokenPaths[1], stored.AuthInfo.TokenFile)

	require.NoError(t, os.Remove(tokenPaths[1]))
	// The context fails to load, which SyncContexts reports.
	require.Error(t, kubeconfig.SyncContexts(store, paths, kubeconfig.KubeConfig, nil))

	kept, err := store.GetContext("test-context")
	require.NoError(t, err)
	require.Same(t, stored, kept, "the last kubeconfig's context should be kept while its token file is missing")
}

// TestSyncContextsRemovesContextWithNewMissingCredentialFile checks that a
// context changed to use a credential file that does not exist yet, so it
// can't load, is not kept on its old one, and loads once the file exists.
func TestSyncContextsRemovesContextWithNewMissingCredentialFile(t *testing.T) {
	tempDir := t.TempDir()
	oldTokenPath := filepath.Join(tempDir, "old-token")
	require.NoError(t, os.WriteFile(oldTokenPath, []byte("token-1"), 0o600))

	kubeConfigPath := filepath.Join(tempDir, "kubeconfig")
	writeTokenFileKubeConfig(t, kubeConfigPath, oldTokenPath, "")

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	newTokenPath := filepath.Join(tempDir, "new-token")
	writeTokenFileKubeConfig(t, kubeConfigPath, newTokenPath, "")
	require.Error(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	_, err := store.GetContext("test-context")
	require.Error(t, err, "the context should not be kept on its old token file")

	require.NoError(t, os.WriteFile(newTokenPath, []byte("token-2"), 0o600))
	require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	reloaded, err := store.GetContext("test-context")
	require.NoError(t, err)
	require.Equal(t, newTokenPath, reloaded.AuthInfo.TokenFile)
}

// TestSyncContextsKeepsAPIProxyContextWhileCredentialFileIsMissing checks a
// context with an API proxy, whose proxy setup fails while its token file is
// missing, so a reload can't load it. It is kept rather than removed, so its
// files stay watched, and reloaded once they are back.
func TestSyncContextsKeepsAPIProxyContextWhileCredentialFileIsMissing(t *testing.T) {
	tempDir := t.TempDir()
	tokenPath := filepath.Join(tempDir, "token")
	require.NoError(t, os.WriteFile(tokenPath, []byte("token-1"), 0o600))

	config := clientcmdapi.NewConfig()
	config.Clusters["test-cluster"] = &clientcmdapi.Cluster{Server: "https://127.0.0.1:6443"}
	config.AuthInfos["test-user"] = &clientcmdapi.AuthInfo{
		TokenFile: tokenPath,
		AuthProvider: &clientcmdapi.AuthProviderConfig{
			Name: "oidc",
			Config: map[string]string{
				"client-id":      "test-client-id",
				"idp-issuer-url": "https://oidc.example.com",
				"api-proxy":      "https://api-proxy.example.com/kubernetes",
			},
		},
	}
	config.Contexts["test-context"] = &clientcmdapi.Context{Cluster: "test-cluster", AuthInfo: "test-user"}

	kubeConfigPath := filepath.Join(tempDir, "kubeconfig")
	require.NoError(t, clientcmd.WriteToFile(*config, kubeConfigPath))

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	stored, err := store.GetContext("test-context")
	require.NoError(t, err)

	require.NoError(t, os.Remove(tokenPath))

	// The context fails to load, which SyncContexts reports.
	_ = kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil)

	kept, err := store.GetContext("test-context")
	require.NoError(t, err, "the context should be kept while its token file is missing")
	require.Same(t, stored, kept)

	require.NoError(t, os.WriteFile(tokenPath, []byte("token-2"), 0o600))
	require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	reloaded, err := store.GetContext("test-context")
	require.NoError(t, err)
	require.NotSame(t, stored, reloaded, "the context should be reloaded once its token file is back")
}

func TestSyncContextsFailedCustomNameShadowsEarlierDefinition(t *testing.T) {
	tempDir := t.TempDir()
	paths := []string{filepath.Join(tempDir, "first"), filepath.Join(tempDir, "second")}

	writeFirst := func() {
		config := clientcmdapi.NewConfig()
		config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: "https://127.0.0.1:6443"}
		config.AuthInfos["user"] = &clientcmdapi.AuthInfo{Token: "first"}
		config.Contexts["prod"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
		require.NoError(t, clientcmd.WriteToFile(*config, paths[0]))
	}

	writeSecond := func(apiProxy string) {
		config := clientcmdapi.NewConfig()
		config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: "https://127.0.0.2:6443"}
		config.AuthInfos["user"] = &clientcmdapi.AuthInfo{
			Token: "second",
			AuthProvider: &clientcmdapi.AuthProviderConfig{
				Name: "oidc",
				Config: map[string]string{
					"client-id":      "test-client-id",
					"idp-issuer-url": "https://oidc.example.com",
					"api-proxy":      apiProxy,
				},
			},
		}
		config.Contexts["team-context"] = &clientcmdapi.Context{
			Cluster:  "cluster",
			AuthInfo: "user",
			Extensions: map[string]k8sruntime.Object{
				"headlamp_info": &k8sruntime.Unknown{Raw: []byte(`{"customName":"prod"}`)},
			},
		}
		require.NoError(t, clientcmd.WriteToFile(*config, paths[1]))
	}

	writeFirst()
	writeSecond("https://api-proxy.example.com/kubernetes")

	store := kubeconfig.NewContextStore()
	kubeConfigPaths := strings.Join(paths, string(os.PathListSeparator))
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPaths, kubeconfig.KubeConfig, nil))

	_, err := store.GetContext("prod")
	require.NoError(t, err)

	writeSecond("not-a-url")

	_ = kubeconfig.SyncContexts(store, kubeConfigPaths, kubeconfig.KubeConfig, nil)

	_, err = store.GetContext("prod")
	require.Error(t, err, "the failed custom-named definition must still shadow the earlier prod definition")
}

//nolint:funlen // Exercises normalized and custom-name collisions for early validation failures.
func TestSyncContextsEarlyValidationFailurePreservesStoreNames(t *testing.T) {
	for _, test := range []struct {
		name       string
		firstName  string
		secondName string
		customName string
	}{
		{name: "normalized", firstName: "team--prod", secondName: "team/prod"},
		{name: "custom", firstName: "prod", secondName: "team-context", customName: "prod"},
	} {
		t.Run(test.name, func(t *testing.T) {
			tempDir := t.TempDir()
			firstPath := filepath.Join(tempDir, "first")
			secondPath := filepath.Join(tempDir, "second")

			config := clientcmdapi.NewConfig()
			config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: "https://127.0.0.1:6443"}
			config.AuthInfos["user"] = &clientcmdapi.AuthInfo{Token: "first"}
			config.Contexts[test.firstName] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
			require.NoError(t, clientcmd.WriteToFile(*config, firstPath))

			config = clientcmdapi.NewConfig()
			config.Clusters["cluster"] = &clientcmdapi.Cluster{Server: "https://127.0.0.2:6443"}
			config.AuthInfos["user"] = &clientcmdapi.AuthInfo{
				Token:                 "second",
				ClientCertificateData: []byte("invalid-base64"),
			}

			kubeContext := &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
			if test.customName != "" {
				kubeContext.Extensions = map[string]k8sruntime.Object{
					"headlamp_info": &k8sruntime.Unknown{
						Raw: []byte(`{"customName":"` + test.customName + `"}`),
					},
				}
			}

			config.Contexts[test.secondName] = kubeContext
			require.NoError(t, clientcmd.WriteToFile(*config, secondPath))

			//nolint:gosec // The test owns this file under t.TempDir.
			written, err := os.ReadFile(secondPath)
			require.NoError(t, err)

			lines := bytes.Split(written, []byte{'\n'})
			for i, line := range lines {
				if bytes.Contains(line, []byte("client-certificate-data:")) {
					lines[i] = []byte("    client-certificate-data: \"!!!!\"")
				}
			}

			written = bytes.Join(lines, []byte{'\n'})
			//nolint:gosec // The test owns this file under t.TempDir.
			require.NoError(t, os.WriteFile(secondPath, written, 0o600))

			store := kubeconfig.NewContextStore()
			paths := strings.Join([]string{firstPath, secondPath}, string(os.PathListSeparator))
			require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, firstPath, kubeconfig.KubeConfig, nil))

			_ = kubeconfig.SyncContexts(store, paths, kubeconfig.KubeConfig, nil)

			current, err := store.GetContext(test.firstName)
			require.NoError(t, err, "a failed later definition must not displace the first accepted name")
			require.Equal(t, firstPath, current.KubeConfigPath)
		})
	}
}

// TestSyncContextsReloadsAPIProxyTokenDespiteEmptyClientTLSFiles checks that
// empty client certificate and key files don't keep the stored context of a
// context with an API proxy, which doesn't use them, so a new token file still
// reloads it.
func TestSyncContextsReloadsAPIProxyTokenDespiteEmptyClientTLSFiles(t *testing.T) {
	tempDir := t.TempDir()
	certPath := filepath.Join(tempDir, "client.crt")
	keyPath := filepath.Join(tempDir, "client.key")

	require.NoError(t, os.WriteFile(certPath, []byte("unused certificate"), 0o600))
	require.NoError(t, os.WriteFile(keyPath, []byte("unused key"), 0o600))

	tokenPath := filepath.Join(tempDir, "token")
	require.NoError(t, os.WriteFile(tokenPath, []byte("token-1"), 0o600))

	kubeConfigPath := filepath.Join(tempDir, "kubeconfig")
	writeAPIProxyKubeConfig(t, kubeConfigPath, tokenPath)

	config, err := clientcmd.LoadFromFile(kubeConfigPath)
	require.NoError(t, err)

	config.AuthInfos["test-user"].ClientCertificate = certPath
	config.AuthInfos["test-user"].ClientKey = keyPath
	require.NoError(t, clientcmd.WriteToFile(*config, kubeConfigPath))

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	stored, err := store.GetContext("test-context")
	require.NoError(t, err)

	require.NoError(t, os.WriteFile(certPath, nil, 0o600))
	require.NoError(t, os.WriteFile(keyPath, nil, 0o600))
	require.NoError(t, os.WriteFile(tokenPath, []byte("token-2"), 0o600))
	require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	reloaded, err := store.GetContext("test-context")
	require.NoError(t, err)
	require.NotSame(t, stored, reloaded, "the token reload should replace the context despite unused empty TLS files")
}

func TestSyncContextsReloadsAPIProxyTokenDespiteMismatchedUpstreamClientPair(t *testing.T) {
	tempDir := t.TempDir()
	certPath := filepath.Join(tempDir, "client.crt")
	keyPath := filepath.Join(tempDir, "client.key")
	otherCertPath := filepath.Join(t.TempDir(), "client.crt")
	otherKeyPath := filepath.Join(t.TempDir(), "client.key")
	writeClientCertificate(t, certPath, keyPath, "upstream-1")
	writeClientCertificate(t, otherCertPath, otherKeyPath, "upstream-2")

	tokenPath := filepath.Join(tempDir, "token")
	require.NoError(t, os.WriteFile(tokenPath, []byte("token-1"), 0o600))

	config := clientcmdapi.NewConfig()
	config.Clusters["test-cluster"] = &clientcmdapi.Cluster{Server: "https://127.0.0.1:6443"}
	config.AuthInfos["test-user"] = &clientcmdapi.AuthInfo{
		ClientCertificate: certPath,
		ClientKey:         keyPath,
		TokenFile:         tokenPath,
		AuthProvider: &clientcmdapi.AuthProviderConfig{
			Name: "oidc",
			Config: map[string]string{
				"client-id":      "test-client-id",
				"idp-issuer-url": "https://oidc.example.com",
				"api-proxy":      "https://api-proxy.example.com/kubernetes",
			},
		},
	}
	config.Contexts["test-context"] = &clientcmdapi.Context{Cluster: "test-cluster", AuthInfo: "test-user"}

	kubeConfigPath := filepath.Join(tempDir, "kubeconfig")
	require.NoError(t, clientcmd.WriteToFile(*config, kubeConfigPath))

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	stored, err := store.GetContext("test-context")
	require.NoError(t, err)

	require.NoError(t, os.Rename(otherCertPath, certPath))
	require.NoError(t, os.WriteFile(tokenPath, []byte("token-2"), 0o600))
	require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	reloaded, err := store.GetContext("test-context")
	require.NoError(t, err)
	require.NotSame(t, stored, reloaded, "the token reload should replace the context despite unused client TLS files")
}

// TestSyncContextsRemovesChangedAPIProxyContextWhileCredentialFileIsMissing
// checks that a context with an API proxy that a reload can't load is not
// kept when its kubeconfig changed it, here to another server.
func TestSyncContextsRemovesChangedAPIProxyContextWhileCredentialFileIsMissing(t *testing.T) {
	tempDir := t.TempDir()
	tokenPath := filepath.Join(tempDir, "token")
	require.NoError(t, os.WriteFile(tokenPath, []byte("token-1"), 0o600))

	writeConfig := func(path, server string) {
		config := clientcmdapi.NewConfig()
		config.Clusters["test-cluster"] = &clientcmdapi.Cluster{Server: server}
		config.AuthInfos["test-user"] = &clientcmdapi.AuthInfo{
			TokenFile: tokenPath,
			AuthProvider: &clientcmdapi.AuthProviderConfig{
				Name: "oidc",
				Config: map[string]string{
					"client-id":      "test-client-id",
					"idp-issuer-url": "https://oidc.example.com",
					"api-proxy":      "https://api-proxy.example.com/kubernetes",
				},
			},
		}
		config.Contexts["test-context"] = &clientcmdapi.Context{Cluster: "test-cluster", AuthInfo: "test-user"}
		require.NoError(t, clientcmd.WriteToFile(*config, path))
	}

	kubeConfigPath := filepath.Join(tempDir, "kubeconfig")
	writeConfig(kubeConfigPath, "https://127.0.0.1:6443")

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	require.NoError(t, os.Remove(tokenPath))
	writeConfig(kubeConfigPath, "https://127.0.0.2:6443")

	// The context fails to load, which SyncContexts reports.
	_ = kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil)

	_, err := store.GetContext("test-context")
	require.Error(t, err, "a context changed in its kubeconfig should not be kept on its old configuration")
}

// TestSyncContextsKeepsDynamicCluster checks that a dynamic context stored
// during normal desktop operation is retained across reloads.
func TestSyncContextsKeepsDynamicCluster(t *testing.T) {
	tempDir := t.TempDir()
	tokenPath := filepath.Join(tempDir, "token")
	require.NoError(t, os.WriteFile(tokenPath, []byte("token-1"), 0o600))

	kubeConfigPath := filepath.Join(tempDir, "kubeconfig")
	writeTokenFileKubeConfig(t, kubeConfigPath, tokenPath, "")

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))
	require.NoError(t, store.AddContext(
		&kubeconfig.Context{Name: "test-context", Source: kubeconfig.DynamicCluster},
	))

	require.NoError(t, os.WriteFile(tokenPath, []byte("token-2"), 0o600))
	require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	kept, err := store.GetContext("test-context")
	require.NoError(t, err)
	require.Equal(t, kubeconfig.DynamicCluster, kept.Source)
}

// TestSyncContextsKeepsProxyWhileCredentialFileIsEmpty checks that a reload
// between truncating a token file and writing its new contents keeps the
// context and its working proxy.
func TestSyncContextsKeepsProxyWhileCredentialFileIsEmpty(t *testing.T) {
	tempDir := t.TempDir()
	tokenPath := filepath.Join(tempDir, "token")
	require.NoError(t, os.WriteFile(tokenPath, []byte("token-1"), 0o600))

	kubeConfigPath := filepath.Join(tempDir, "kubeconfig")
	writeTokenFileKubeConfig(t, kubeConfigPath, tokenPath, "")

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	stored, err := store.GetContext("test-context")
	require.NoError(t, err)

	require.NoError(t, os.WriteFile(tokenPath, nil, 0o600))
	// The context fails to load, which SyncContexts reports.
	require.Error(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	kept, err := store.GetContext("test-context")
	require.NoError(t, err)
	require.Same(t, stored, kept, "the context should be kept while its token file is empty")

	require.NoError(t, os.WriteFile(tokenPath, []byte("token-2"), 0o600))
	require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	reloaded, err := store.GetContext("test-context")
	require.NoError(t, err)
	require.NotSame(t, stored, reloaded, "the context should be reloaded once the token file is written")
}

// TestSyncContextsRemovesContextChangedWhileCredentialFileIsMissing checks
// that a context whose kubeconfig changed something other than the contents
// of its files is not kept while its token file is missing, and loads with
// the change once the file is back.
func TestSyncContextsRemovesContextChangedWhileCredentialFileIsMissing(t *testing.T) {
	tempDir := t.TempDir()
	tokenPath := filepath.Join(tempDir, "token")
	require.NoError(t, os.WriteFile(tokenPath, []byte("token-1"), 0o600))

	writeConfig := func(path, server string) {
		config := clientcmdapi.NewConfig()
		config.Clusters["test-cluster"] = &clientcmdapi.Cluster{Server: server}
		config.AuthInfos["test-user"] = &clientcmdapi.AuthInfo{TokenFile: tokenPath}
		config.Contexts["test-context"] = &clientcmdapi.Context{Cluster: "test-cluster", AuthInfo: "test-user"}
		require.NoError(t, clientcmd.WriteToFile(*config, path))
	}

	kubeConfigPath := filepath.Join(tempDir, "kubeconfig")
	writeConfig(kubeConfigPath, "https://127.0.0.1:6443")

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	require.NoError(t, os.Remove(tokenPath))
	writeConfig(kubeConfigPath, "https://127.0.0.2:6443")
	require.Error(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	_, err := store.GetContext("test-context")
	require.Error(t, err, "the context should not be kept on its old server")

	require.NoError(t, os.WriteFile(tokenPath, []byte("token-2"), 0o600))
	require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	reloaded, err := store.GetContext("test-context")
	require.NoError(t, err)
	require.Equal(t, "https://127.0.0.2:6443", reloaded.Cluster.Server)
}

// TestSyncContextsReplacesContextWithInlineTokenWhileTokenFileIsMissing checks
// that a context that also has an inline token is reloaded while its token
// file is missing: client-go then uses the inline token, so its proxy works.
func TestSyncContextsReplacesContextWithInlineTokenWhileTokenFileIsMissing(t *testing.T) {
	tempDir := t.TempDir()
	tokenPath := filepath.Join(tempDir, "token")
	require.NoError(t, os.WriteFile(tokenPath, []byte("token-1"), 0o600))

	config := clientcmdapi.NewConfig()
	config.Clusters["test-cluster"] = &clientcmdapi.Cluster{Server: "https://127.0.0.1:6443"}
	config.AuthInfos["test-user"] = &clientcmdapi.AuthInfo{Token: "inline-token", TokenFile: tokenPath}
	config.Contexts["test-context"] = &clientcmdapi.Context{Cluster: "test-cluster", AuthInfo: "test-user"}

	kubeConfigPath := filepath.Join(tempDir, "kubeconfig")
	require.NoError(t, clientcmd.WriteToFile(*config, kubeConfigPath))

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	stored, err := store.GetContext("test-context")
	require.NoError(t, err)

	require.NoError(t, os.Remove(tokenPath))
	require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	reloaded, err := store.GetContext("test-context")
	require.NoError(t, err)
	require.NotSame(t, stored, reloaded)
}

// TestLoadAndWatchFilesWatchesCredentialFilesOfStartupReload checks that a
// credential file the startup reload adds, here because the kubeconfig was
// changed to use another token file before the watcher started, is watched
// right away rather than at the next reconciliation.
func TestLoadAndWatchFilesWatchesCredentialFilesOfStartupReload(t *testing.T) {
	seen := make(chan string, 100)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen <- r.Header.Get("Authorization")
	}))
	t.Cleanup(server.Close)

	tempDir := t.TempDir()
	oldTokenPath := filepath.Join(tempDir, "old-token")
	newTokenPath := filepath.Join(tempDir, "new-token")

	require.NoError(t, os.WriteFile(oldTokenPath, []byte("old-token"), 0o600))
	require.NoError(t, os.WriteFile(newTokenPath, []byte("new-token-1"), 0o600))

	kubeConfigPath := writeKubeConfigForServer(t, server, &clientcmdapi.AuthInfo{TokenFile: oldTokenPath})

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	config, err := clientcmd.LoadFromFile(kubeConfigPath)
	require.NoError(t, err)

	config.AuthInfos["test-user"].TokenFile = newTokenPath
	require.NoError(t, clientcmd.WriteToFile(*config, kubeConfigPath))

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	kubeconfig.LoadAndWatchFiles(ctx, store, kubeConfigPath, kubeconfig.KubeConfig, nil)

	proxyThroughContext(t, store)
	require.Equal(t, "Bearer new-token-1", <-seen)

	require.NoError(t, os.WriteFile(newTokenPath, []byte("new-token-2"), 0o600))

	// Well within the 10 second reconciliation, so only a watch on the file sees it.
	require.Eventually(t, func() bool {
		proxyThroughContext(t, store)

		return <-seen == "Bearer new-token-2"
	}, 3*time.Second, 50*time.Millisecond)
}

// TestLoadAndWatchFilesReloadsWhenCredentialFilePermissionsChange checks that
// changing a credential file's permissions, which fires only a Chmod event,
// reloads the contexts, so a file that becomes readable again is used.
func TestLoadAndWatchFilesReloadsWhenCredentialFilePermissionsChange(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("fsnotify does not report POSIX chmod changes on native Windows")
	}

	tempDir := t.TempDir()
	tokenPath := filepath.Join(tempDir, "token")
	require.NoError(t, os.WriteFile(tokenPath, []byte("token-1"), 0o600))

	kubeConfigPath := filepath.Join(tempDir, "kubeconfig")
	writeTokenFileKubeConfig(t, kubeConfigPath, tokenPath, "")

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	kubeconfig.LoadAndWatchFiles(ctx, store, kubeConfigPath, kubeconfig.KubeConfig, nil)

	reloads := reloadCounter(store)

	require.NoError(t, os.Chmod(tokenPath, 0o400))

	require.Eventually(t, func() bool {
		return reloads() > 0
	}, 3*time.Second, 50*time.Millisecond, "a permission change should reload the contexts")
}

// TestReAddMissingFilesCleansKubeConfigPath checks that a kubeconfig path that
// is absolute but not clean, which fsnotify cleans when watching it, is not
// watched again, and the contexts reloaded, on every reconciliation.
func TestReAddMissingFilesCleansKubeConfigPath(t *testing.T) {
	config := clientcmdapi.NewConfig()
	config.Clusters["test-cluster"] = &clientcmdapi.Cluster{Server: "https://127.0.0.1:6443"}
	config.AuthInfos["test-user"] = &clientcmdapi.AuthInfo{Token: "token"}
	config.Contexts["test-context"] = &clientcmdapi.Context{Cluster: "test-cluster", AuthInfo: "test-user"}

	tempDir := t.TempDir()
	require.NoError(t, clientcmd.WriteToFile(*config, filepath.Join(tempDir, "kubeconfig")))

	kubeConfigPath := tempDir + string(filepath.Separator) + string(filepath.Separator) + "kubeconfig"

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	fsWatcher, err := fsnotify.NewWatcher()
	require.NoError(t, err)

	defer func() { _ = fsWatcher.Close() }()

	watcher := kubeconfig.NewFileWatcher(fsWatcher)

	kubeconfig.ReAddMissingFiles(watcher, store, kubeConfigPath, kubeconfig.KubeConfig, nil)

	reloads := reloadCounter(store)

	kubeconfig.ReAddMissingFiles(watcher, store, kubeConfigPath, kubeconfig.KubeConfig, nil)
	require.Zero(t, reloads(), "an unchanged kubeconfig should not be reloaded")
}

// TestReAddMissingFilesWatchesSymlinksToOneFile checks two credential paths
// that are symlinks to one file. On Linux they share one watch, which fsnotify
// lists under the first path only. That must not make every reconciliation
// watch the second path again and reload, and retargeting either symlink must
// still reload.
func TestReAddMissingFilesWatchesSymlinksToOneFile(t *testing.T) {
	tempDir := t.TempDir()

	target := filepath.Join(tempDir, "token")
	require.NoError(t, os.WriteFile(target, []byte("token"), 0o600))

	links := []string{filepath.Join(tempDir, "token-a"), filepath.Join(tempDir, "token-b")}
	for _, link := range links {
		if err := os.Symlink(target, link); err != nil {
			t.Skipf("symlinks are not supported here: %v", err)
		}
	}

	config := clientcmdapi.NewConfig()
	config.Clusters["test-cluster"] = &clientcmdapi.Cluster{Server: "https://127.0.0.1:6443"}

	for i, link := range links {
		user := "user-" + string(rune('a'+i))
		config.AuthInfos[user] = &clientcmdapi.AuthInfo{TokenFile: link}
		config.Contexts["context-"+string(rune('a'+i))] = &clientcmdapi.Context{Cluster: "test-cluster", AuthInfo: user}
	}

	kubeConfigPath := filepath.Join(tempDir, "kubeconfig")
	require.NoError(t, clientcmd.WriteToFile(*config, kubeConfigPath))

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	fsWatcher, err := fsnotify.NewWatcher()
	require.NoError(t, err)

	defer func() { _ = fsWatcher.Close() }()

	watcher := kubeconfig.NewFileWatcher(fsWatcher)

	kubeconfig.ReAddMissingFiles(watcher, store, kubeConfigPath, kubeconfig.KubeConfig, nil)

	reloads := reloadCounter(store)

	kubeconfig.ReAddMissingFiles(watcher, store, kubeConfigPath, kubeconfig.KubeConfig, nil)
	require.Zero(t, reloads(), "unchanged credential files should not be reloaded")

	for _, link := range links {
		newTarget := link + "-target"
		require.NoError(t, os.WriteFile(newTarget, []byte("new-token"), 0o600))

		// Retarget the symlink atomically, keeping the old target.
		tmpLink := link + ".tmp"
		require.NoError(t, os.Symlink(newTarget, tmpLink))
		require.NoError(t, os.Rename(tmpLink, link))

		before := reloads()

		kubeconfig.ReAddMissingFiles(watcher, store, kubeConfigPath, kubeconfig.KubeConfig, nil)
		require.Greater(t, reloads(), before, "retargeting %s should reload the contexts", link)

		before = reloads()

		kubeconfig.ReAddMissingFiles(watcher, store, kubeConfigPath, kubeconfig.KubeConfig, nil)
		require.Equal(t, before, reloads(), "%s should not be reloaded again after its retarget", link)
	}
}

// writeAPIProxyKubeConfig writes a kubeconfig whose test-context has an API
// proxy, whose setup fails while its token file is missing.
func writeAPIProxyKubeConfig(t *testing.T, path, tokenPath string) {
	t.Helper()

	config := clientcmdapi.NewConfig()
	config.Clusters["test-cluster"] = &clientcmdapi.Cluster{Server: "https://127.0.0.1:6443"}
	config.AuthInfos["test-user"] = &clientcmdapi.AuthInfo{
		TokenFile: tokenPath,
		AuthProvider: &clientcmdapi.AuthProviderConfig{
			Name: "oidc",
			Config: map[string]string{
				"client-id":      "test-client-id",
				"idp-issuer-url": "https://oidc.example.com",
				"api-proxy":      "https://api-proxy.example.com/kubernetes",
			},
		},
	}
	config.Contexts["test-context"] = &clientcmdapi.Context{Cluster: "test-cluster", AuthInfo: "test-user"}
	require.NoError(t, clientcmd.WriteToFile(*config, path))
}

// TestSyncContextsKeepsLastDefinitionWhoseProxySetupFails checks that while
// the last of two contexts of one name can't be loaded, because its API proxy
// needs a missing token file, the earlier one does not replace it.
func TestSyncContextsKeepsLastDefinitionWhoseProxySetupFails(t *testing.T) {
	tempDir := t.TempDir()

	firstTokenPath := filepath.Join(tempDir, "first-token")
	require.NoError(t, os.WriteFile(firstTokenPath, []byte("first"), 0o600))

	firstPath := filepath.Join(tempDir, "first-kubeconfig")
	writeTokenFileKubeConfig(t, firstPath, firstTokenPath, "")

	lastTokenPath := filepath.Join(tempDir, "last-token")
	require.NoError(t, os.WriteFile(lastTokenPath, []byte("last"), 0o600))

	lastPath := filepath.Join(tempDir, "last-kubeconfig")
	writeAPIProxyKubeConfig(t, lastPath, lastTokenPath)

	paths := firstPath + string(os.PathListSeparator) + lastPath

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, paths, kubeconfig.KubeConfig, nil))

	stored, err := store.GetContext("test-context")
	require.NoError(t, err)
	require.Equal(t, lastPath, stored.KubeConfigPath)

	require.NoError(t, os.Remove(lastTokenPath))

	// The last context fails to load, which SyncContexts reports.
	_ = kubeconfig.SyncContexts(store, paths, kubeconfig.KubeConfig, nil)

	kept, err := store.GetContext("test-context")
	require.NoError(t, err)
	require.Same(t, stored, kept, "the earlier context should not replace the last one")

	require.NoError(t, os.WriteFile(lastTokenPath, []byte("last"), 0o600))
	require.NoError(t, kubeconfig.SyncContexts(store, paths, kubeconfig.KubeConfig, nil))

	reloaded, err := store.GetContext("test-context")
	require.NoError(t, err)
	require.NotSame(t, stored, reloaded)
	require.Equal(t, lastPath, reloaded.KubeConfigPath)
}

// TestSyncContextsDoesNotReplaceLastDefinitionThatCantBeProcessed checks that
// when the last context of a name can't even be processed, here because its
// api-proxy URL is invalid, the context of an earlier kubeconfig, for another
// cluster or user, doesn't replace it while it is invalid. Once evicted, the
// first loadable origin wins. The name isn't DNS friendly, so the context is
// stored under another name.
func TestSyncContextsDoesNotReplaceLastDefinitionThatCantBeProcessed(t *testing.T) {
	tempDir := t.TempDir()

	firstTokenPath := filepath.Join(tempDir, "first-token")
	require.NoError(t, os.WriteFile(firstTokenPath, []byte("first"), 0o600))

	firstPath := filepath.Join(tempDir, "first-kubeconfig")
	writeTokenFileKubeConfig(t, firstPath, firstTokenPath, "")
	renameKubeConfigContext(t, firstPath, "team/prod")

	lastTokenPath := filepath.Join(tempDir, "last-token")
	require.NoError(t, os.WriteFile(lastTokenPath, []byte("last"), 0o600))

	lastPath := filepath.Join(tempDir, "last-kubeconfig")
	writeAPIProxyKubeConfig(t, lastPath, lastTokenPath)
	renameKubeConfigContext(t, lastPath, "team/prod")

	paths := firstPath + string(os.PathListSeparator) + lastPath

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, paths, kubeconfig.KubeConfig, nil))

	stored, err := store.GetContext("team--prod")
	require.NoError(t, err)
	require.Equal(t, lastPath, stored.KubeConfigPath)

	config, err := clientcmd.LoadFromFile(lastPath)
	require.NoError(t, err)

	config.AuthInfos["test-user"].AuthProvider.Config["api-proxy"] = "ftp://api-proxy.example.com"
	require.NoError(t, clientcmd.WriteToFile(*config, lastPath))

	// The last context fails to load, which SyncContexts reports.
	_ = kubeconfig.SyncContexts(store, paths, kubeconfig.KubeConfig, nil)

	_, err = store.GetContext("team--prod")
	require.Error(t, err, "the earlier kubeconfig's context should not replace the last one")

	writeAPIProxyKubeConfig(t, lastPath, lastTokenPath)
	renameKubeConfigContext(t, lastPath, "team/prod")
	require.NoError(t, kubeconfig.SyncContexts(store, paths, kubeconfig.KubeConfig, nil))

	reloaded, err := store.GetContext("team--prod")
	require.NoError(t, err)
	require.Equal(t, firstPath, reloaded.KubeConfigPath, "after eviction the first loadable origin wins")
}

// renameKubeConfigContext renames test-context, the context of the kubeconfig
// at path, to name.
func renameKubeConfigContext(t *testing.T, path, name string) {
	t.Helper()

	config, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)

	config.Contexts[name] = config.Contexts["test-context"]
	delete(config.Contexts, "test-context")
	config.CurrentContext = ""
	require.NoError(t, clientcmd.WriteToFile(*config, path))
}

// dynamicClusterDuringSync stores a dynamic cluster immediately before the
// reload's conditional replacement, after it has taken its store snapshot.
type dynamicClusterDuringSync struct {
	kubeconfig.ContextStore
	t    *testing.T
	name string
}

func (s *dynamicClusterDuringSync) ReplaceContext(
	name string, old, newContext *kubeconfig.Context,
) (bool, error) {
	if s.name == name {
		require.NoError(s.t,
			s.AddContext(&kubeconfig.Context{Name: s.name, Source: kubeconfig.DynamicCluster}),
		)
		s.name = ""
	}

	return s.ContextStore.ReplaceContext(name, old, newContext)
}

// TestSyncContextsKeepsDynamicClusterStoredDuringReload checks that a reload
// does not replace or remove a dynamic cluster stored after it read the store.
func TestSyncContextsKeepsDynamicClusterStoredDuringReload(t *testing.T) {
	for _, contextName := range []string{"test-context", "renamed-context"} {
		t.Run(contextName, func(t *testing.T) {
			tempDir := t.TempDir()
			tokenPath := filepath.Join(tempDir, "token")
			require.NoError(t, os.WriteFile(tokenPath, []byte("token-1"), 0o600))

			kubeConfigPath := filepath.Join(tempDir, "kubeconfig")
			writeTokenFileKubeConfig(t, kubeConfigPath, tokenPath, "")

			inner := kubeconfig.NewContextStore()
			require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(inner, kubeConfigPath, kubeconfig.KubeConfig, nil))

			// test-context is reloaded; renaming it removes test-context.
			if contextName == "renamed-context" {
				writeTokenFileKubeConfig(t, kubeConfigPath, tokenPath, contextName)
			}

			store := &dynamicClusterDuringSync{ContextStore: inner, t: t, name: "test-context"}
			require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

			kept, err := inner.GetContext("test-context")
			require.NoError(t, err)
			require.Equal(t, kubeconfig.DynamicCluster, kept.Source)
		})
	}
}

// TestReAddMissingFilesLoadsContextOnceItsCredentialFileExists checks that the
// token file of a context with an API proxy, which can't be loaded until the
// file exists, is watched for, so the context loads once it is created.
func TestReAddMissingFilesLoadsContextOnceItsCredentialFileExists(t *testing.T) {
	tempDir := t.TempDir()
	tokenPath := filepath.Join(tempDir, "token")

	kubeConfigPath := filepath.Join(tempDir, "kubeconfig")
	writeAPIProxyKubeConfig(t, kubeConfigPath, tokenPath)

	fsWatcher, err := fsnotify.NewWatcher()
	require.NoError(t, err)

	defer func() { _ = fsWatcher.Close() }()

	watcher := kubeconfig.NewFileWatcher(fsWatcher)
	store := kubeconfig.NewContextStore()

	kubeconfig.ReAddMissingFiles(watcher, store, kubeConfigPath, kubeconfig.KubeConfig, nil)

	_, err = store.GetContext("test-context")
	require.Error(t, err, "the context can't load while its token file is missing")

	require.NoError(t, os.WriteFile(tokenPath, []byte("token"), 0o600))

	kubeconfig.ReAddMissingFiles(watcher, store, kubeConfigPath, kubeconfig.KubeConfig, nil)

	_, err = store.GetContext("test-context")
	require.NoError(t, err, "the context should load once its token file exists")
}

// kubeConfigRewrittenDuringSync starts rewriting the kubeconfig at path right
// after a reload reads the store, leaving it unparseable, as it is while the
// rewrite is in progress.
type kubeConfigRewrittenDuringSync struct {
	kubeconfig.ContextStore
	t    *testing.T
	path string
}

func (s *kubeConfigRewrittenDuringSync) GetContexts() ([]*kubeconfig.Context, error) {
	require.NoError(s.t, os.WriteFile(s.path, []byte("apiVersion: v1\nkind: Config\nclusters: ["), 0o600))

	return s.ContextStore.GetContexts()
}

// TestSyncContextsKeepsContextsOfKubeConfigRewrittenDuringReload checks that a
// reload uses one read of each kubeconfig, so a rewrite that starts while it
// runs doesn't remove the contexts it loaded.
func TestSyncContextsKeepsContextsOfKubeConfigRewrittenDuringReload(t *testing.T) {
	tempDir := t.TempDir()
	tokenPath := filepath.Join(tempDir, "token")
	require.NoError(t, os.WriteFile(tokenPath, []byte("token"), 0o600))

	kubeConfigPath := filepath.Join(tempDir, "kubeconfig")
	writeTokenFileKubeConfig(t, kubeConfigPath, tokenPath, "")

	inner := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(inner, kubeConfigPath, kubeconfig.KubeConfig, nil))

	store := &kubeConfigRewrittenDuringSync{ContextStore: inner, t: t, path: kubeConfigPath}
	require.NoError(t, kubeconfig.SyncContexts(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	_, err := inner.GetContext("test-context")
	require.NoError(t, err, "the context loaded before the rewrite should be kept")

	require.Error(t, kubeconfig.SyncContexts(inner, kubeConfigPath, kubeconfig.KubeConfig, nil),
		"a reload of the unparseable kubeconfig should fail")

	_, err = inner.GetContext("test-context")
	require.NoError(t, err, "a failed reload should leave the store unchanged")
}
