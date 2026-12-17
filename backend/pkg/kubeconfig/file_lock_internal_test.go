/*
Copyright 2026 The Kubernetes Authors.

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
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

func TestManagedReaderWaitsForOtherProcess(t *testing.T) {
	if path := os.Getenv("HEADLAMP_TEST_READER_LOCK"); path != "" {
		require.NoError(t, withManagedKubeConfigReadLocks(path, DynamicCluster, func() error { return nil }))

		return
	}

	path := filepath.Join(t.TempDir(), "config")
	locked, lock, err := lockKubeConfigFile(context.Background(), path)
	require.NoError(t, err)
	require.True(t, locked)
	t.Cleanup(func() { _ = lock.Unlock() })

	//nolint:gosec // Re-executes this test binary, not user input.
	command := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestManagedReaderWaitsForOtherProcess$")

	command.Env = append(os.Environ(), "HEADLAMP_TEST_READER_LOCK="+path)
	require.NoError(t, command.Start())

	done := make(chan error, 1)
	go func() { done <- command.Wait() }()

	select {
	case err := <-done:
		t.Fatalf("reader completed while writer held lock: %v", err)
	case <-time.After(150 * time.Millisecond):
	}

	require.NoError(t, lock.Unlock())

	select {
	case err := <-done:
		require.NoError(t, err)
	case <-time.After(10 * time.Second):
		t.Fatal("reader did not acquire released lock")
	}
}

func TestSingleKubeConfigLockKeepsSemicolon(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("semicolon is a list delimiter on Windows")
	}

	path := filepath.Join(t.TempDir(), "one;two")
	key, err := kubeConfigLockPath(path)
	require.NoError(t, err)
	require.NoError(t, withKubeConfigPaths([]string{path}, func() error {
		_, ok := kubeConfigOperationLocks.Load(key)
		require.True(t, ok)
		_, ok = kubeConfigOperationLocks.Load(filepath.Dir(path) + string(os.PathSeparator) + "one")
		require.False(t, ok)

		return nil
	}))

	_, ok := kubeConfigOperationLocks.Load(key)
	require.False(t, ok)
}

func TestKubeConfigOperationLockCancellationAndCleanup(t *testing.T) {
	root := t.TempDir()
	first, second := filepath.Join(root, "first"), filepath.Join(root, "second")
	entered, release := make(chan struct{}), make(chan struct{})

	owner := make(chan error, 1)
	go func() {
		owner <- withKubeConfigPaths([]string{first, second}, func() error { close(entered); <-release; return nil })
	}()

	<-entered

	key, err := kubeConfigLockPath(first)
	require.NoError(t, err)

	ctx, cancel := context.WithCancel(t.Context())

	done := make(chan error, 1)
	go func() {
		done <- withKubeConfigPathsContext(ctx, []string{second, first}, func() error { return nil })
	}()

	select {
	case err := <-done:
		t.Fatalf("waiter bypassed held operation lock: %v", err)
	case <-time.After(50 * time.Millisecond):
	}

	cancel()

	select {
	case err := <-done:
		require.ErrorIs(t, err, context.Canceled)
	case <-time.After(3 * time.Second):
		t.Fatal("canceled waiter did not exit")
	}

	close(release)
	require.NoError(t, <-owner)

	_, ok := kubeConfigOperationLocks.Load(key)
	require.False(t, ok)
}

func TestClientGoLockOwnsAliasAndResolvedRollbackEntries(t *testing.T) {
	root := t.TempDir()
	target, alias := filepath.Join(root, "target"), filepath.Join(root, "alias")
	require.NoError(t, clientcmd.WriteToFile(*clientcmdapi.NewConfig(), target))

	if err := os.Symlink(target, alias); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	held := make([]string, 0, 2)
	for _, path := range []string{alias, target} {
		held = append(held, path+".lock")
	}

	require.NoError(t, withClientGoKubeconfigLock(alias, func() error {
		for _, path := range held {
			_, err := os.Stat(path)
			require.NoError(t, err)
		}

		require.True(t, ownsClientGoKubeconfigLock(alias))
		require.True(t, ownsClientGoKubeconfigLock(target))
		unlock, err := lockRollbackKubeconfig(target)
		require.NoError(t, err)
		unlock()

		_, err = os.Stat(target + ".lock")
		require.NoError(t, err)

		return nil
	}))

	for _, path := range held {
		_, err := os.Stat(path)
		require.ErrorIs(t, err, os.ErrNotExist)
	}

	require.NoError(t, os.WriteFile(target+".lock", []byte("external"), 0o600))

	unlock, err := lockRollbackKubeconfig(alias)
	require.Error(t, err)
	require.Nil(t, unlock)

	_, err = os.Stat(alias + ".lock")
	require.ErrorIs(t, err, os.ErrNotExist)
	data, err := os.ReadFile(target + ".lock") //nolint:gosec // Test-owned path.
	require.NoError(t, err)
	require.Equal(t, "external", string(data))
	require.False(t, ownsClientGoKubeconfigLock(target))

	// An ownership entry for one spelling cannot claim a distinct physical lock.
	key := clientGoKubeconfigLockKey(alias)
	require.NotEqual(t, key, clientGoKubeconfigLockKey(target))
	require.True(t, strings.HasSuffix(key, ".lock"))
}

func TestClientGoLockCleanupPinsRetargetedDirectory(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink privilege varies on Windows")
	}

	root := t.TempDir()

	oldDir, newDir := filepath.Join(root, "old"), filepath.Join(root, "new")
	for _, dir := range []string{oldDir, newDir} {
		require.NoError(t, os.Mkdir(dir, 0o700))
		require.NoError(t, os.WriteFile(filepath.Join(dir, "config"), []byte("config"), 0o600))
	}

	alias := filepath.Join(root, "alias")
	require.NoError(t, os.Symlink(oldDir, alias))
	path := filepath.Join(alias, "config")
	oldKey := clientGoKubeconfigLockKey(path)
	unlock, err := acquireClientGoKubeconfigLocks(path, false)
	require.NoError(t, err)
	t.Cleanup(unlock)

	require.NoError(t, os.Remove(alias))
	require.NoError(t, os.Symlink(newDir, alias))
	newLock := filepath.Join(newDir, "config.lock")
	require.NoError(t, os.WriteFile(newLock, []byte("external"), 0o600))
	require.NotEqual(t, oldKey, clientGoKubeconfigLockKey(path))
	require.False(t, ownsClientGoKubeconfigLock(path))

	unlock()

	_, err = os.Stat(filepath.Join(oldDir, "config.lock"))
	require.ErrorIs(t, err, os.ErrNotExist)

	_, owned := clientGoOwnedLocks.Load(oldKey)
	require.False(t, owned)

	data, err := os.ReadFile(newLock) //nolint:gosec // Test-owned path.
	require.NoError(t, err)
	require.Equal(t, "external", string(data))
}

func TestKubeConfigLockIdentityUnifiesDirectoryAlias(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink privilege varies on Windows")
	}

	root := t.TempDir()
	real := filepath.Join(root, "real")
	require.NoError(t, os.Mkdir(real, 0o700))

	alias := filepath.Join(root, "alias")
	require.NoError(t, os.Symlink(real, alias))

	left, err := kubeConfigLockPath(filepath.Join(real, "config"))
	require.NoError(t, err)
	right, err := kubeConfigLockPath(filepath.Join(alias, "config"))
	require.NoError(t, err)
	require.Equal(t, left, right)
}
