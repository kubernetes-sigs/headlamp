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

func TestClientGoLockRawSymlinkParentTraversal(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows normalizes parent traversal before symlink resolution")
	}

	root := t.TempDir()
	physical := filepath.Join(root, "physical")
	inside := filepath.Join(physical, "inside")
	require.NoError(t, os.MkdirAll(inside, 0o700))

	link := filepath.Join(root, "link")
	require.NoError(t, os.Symlink(inside, link))
	path := joinPathWithoutCleaning(link, "../config")
	correct := filepath.Join(physical, "config.lock")
	unrelated := filepath.Join(root, "config.lock")
	require.NoError(t, os.WriteFile(unrelated, []byte("unrelated"), 0o600))

	lockPath, key := clientGoKubeconfigLockLocation(path)
	resolvedCorrect, err := resolvedKubeConfigLockPath(correct)
	require.NoError(t, err)
	require.Equal(t, resolvedCorrect, lockPath)
	require.Equal(t, canonicalFilePath(resolvedCorrect), key)

	unlock, err := acquireClientGoKubeconfigLocks(path, false)
	require.NoError(t, err)
	t.Cleanup(unlock)

	_, err = os.Stat(correct)
	require.NoError(t, err)
	data, err := os.ReadFile(unrelated) //nolint:gosec // Test-owned path.
	require.NoError(t, err)
	require.Equal(t, "unrelated", string(data))

	unlock()

	_, err = os.Stat(correct)
	require.ErrorIs(t, err, os.ErrNotExist)
}

func TestClientGoLockAcquisitionOrdersAndOwnership(t *testing.T) {
	for _, names := range [][2]string{{"a-alias", "z-target"}, {"z-alias", "a-target"}} {
		t.Run(names[0], func(t *testing.T) {
			root := t.TempDir()
			alias, target := filepath.Join(root, names[0]), filepath.Join(root, names[1])
			require.NoError(t, clientcmd.WriteToFile(*clientcmdapi.NewConfig(), target))

			if err := os.Symlink(target, alias); err != nil {
				t.Skipf("symlinks unavailable: %v", err)
			}

			paths, err := clientGoKubeconfigLockPaths(alias)
			require.NoError(t, err)

			expected := []string{alias, target}
			if names[0][0] == 'z' {
				expected = []string{target, alias}
			}

			for i := range paths {
				expectedInfo, statErr := os.Stat(expected[i])
				require.NoError(t, statErr)
				actualInfo, statErr := os.Stat(paths[i])
				require.NoError(t, statErr)
				require.True(t, os.SameFile(expectedInfo, actualInfo), "%q != %q", expected[i], paths[i])
			}

			require.NoError(t, os.WriteFile(expected[1]+".lock", []byte("external"), 0o600))

			unlock, err := acquireClientGoKubeconfigLocks(alias, false)
			require.ErrorIs(t, err, os.ErrExist)
			require.Nil(t, unlock)

			_, err = os.Stat(expected[0] + ".lock")
			require.ErrorIs(t, err, os.ErrNotExist)
			data, err := os.ReadFile(expected[1] + ".lock")
			require.NoError(t, err)
			require.Equal(t, "external", string(data))
			require.NoError(t, os.Remove(expected[1]+".lock"))

			unlock, err = acquireClientGoKubeconfigLocks(alias, false)
			require.NoError(t, err)
			require.True(t, ownsClientGoKubeconfigLock(alias))
			require.True(t, ownsClientGoKubeconfigLock(target))
			unlock()
		})
	}
}

type pausedClientGoConfigAccess struct {
	clientcmd.ConfigAccess
	entered chan struct{}
	release chan struct{}
}

func (a pausedClientGoConfigAccess) GetStartingConfig() (*clientcmdapi.Config, error) {
	close(a.entered)
	<-a.release

	return a.ConfigAccess.GetStartingConfig()
}

func clientGoTestAccess(path string) clientcmd.ConfigAccess {
	return &clientcmd.PathOptions{LoadingRules: &clientcmd.ClientConfigLoadingRules{
		ExplicitPath: path, DoNotResolvePaths: true,
	}}
}

func addClientGoTestContext(t *testing.T, access clientcmd.ConfigAccess) *clientcmdapi.Config {
	t.Helper()

	config, err := access.GetStartingConfig()
	require.NoError(t, err)

	config.Contexts["client-go"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}

	return config
}

func assertClientGoInterleavingResult(t *testing.T, alias, target string) {
	t.Helper()

	loaded, err := clientcmd.LoadFromFile(target)
	require.NoError(t, err)
	require.Contains(t, loaded.Contexts, "headlamp")
	require.Contains(t, loaded.Contexts, "client-go")

	link, err := os.Readlink(alias)
	require.NoError(t, err)
	require.Equal(t, target, link)

	for _, path := range []string{alias, target} {
		_, err := os.Stat(path + ".lock")
		require.ErrorIs(t, err, os.ErrNotExist)
	}
}

//nolint:funlen // Both real client-go acquisition orders share the same setup and assertions.
func TestHeadlampSymlinkEditInterleavesWithRealClientGoWriter(t *testing.T) {
	for _, headlampFirst := range []bool{true, false} {
		name := "client-go-first"
		if headlampFirst {
			name = "headlamp-first"
		}

		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			alias, target := filepath.Join(root, "alias"), filepath.Join(root, "target")
			require.NoError(t, clientcmd.WriteToFile(testAtomicConfig("https://example.test", "original"), target))

			if err := os.Symlink(target, alias); err != nil {
				t.Skipf("symlinks unavailable: %v", err)
			}

			access := clientGoTestAccess(target)
			config := addClientGoTestContext(t, access)

			if headlampFirst {
				callback := false
				err := ModifyConfigFile(alias, func(config *clientcmdapi.Config) error {
					for _, path := range []string{alias, target} {
						_, err := os.Stat(path + ".lock")
						require.NoError(t, err)
					}

					callback = true
					config.Contexts["headlamp"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}

					require.ErrorIs(t, clientcmd.ModifyConfig(access, *addClientGoTestContext(t, access), false), os.ErrExist)

					return nil
				})
				require.NoError(t, err)
				require.True(t, callback)
				require.NoError(t, clientcmd.ModifyConfig(access, *addClientGoTestContext(t, access), false))
			} else {
				entered, release := make(chan struct{}), make(chan struct{})
				paused := pausedClientGoConfigAccess{ConfigAccess: access, entered: entered, release: release}

				writer := make(chan error, 1)
				go func() { writer <- clientcmd.ModifyConfig(paused, *config, false) }()

				<-entered

				headlamp := make(chan error, 1)
				go func() {
					headlamp <- ModifyConfigFile(alias, func(config *clientcmdapi.Config) error {
						config.Contexts["headlamp"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
						return nil
					})
				}()

				select {
				case err := <-headlamp:
					t.Fatalf("Headlamp bypassed active client-go writer: %v", err)
				case <-time.After(150 * time.Millisecond):
				}

				close(release)
				require.NoError(t, <-writer)
				require.NoError(t, <-headlamp)
			}

			assertClientGoInterleavingResult(t, alias, target)
		})
	}
}

func TestLegacyEmptyClientGoLockIsPreservedOnUpgrade(t *testing.T) {
	root := t.TempDir()
	path := filepath.Join(root, "config")
	require.NoError(t, clientcmd.WriteToFile(testAtomicConfig("https://example.test", "original"), path))
	lockPath := path + ".lock"
	require.NoError(t, os.WriteFile(lockPath, nil, 0o600))

	old := time.Now().Add(-48 * time.Hour)
	require.NoError(t, os.Chtimes(lockPath, old, old))

	called := false
	err := ModifyConfigFile(path, func(*clientcmdapi.Config) error { called = true; return nil })
	require.ErrorIs(t, err, os.ErrExist)
	require.ErrorContains(t, err, "stale lock")
	require.ErrorContains(t, err, "no Headlamp, kubectl, or other kubeconfig writer is active")
	require.ErrorContains(t, err, "manually remove")
	require.ErrorContains(t, err, "config.lock")
	require.False(t, called)

	info, err := os.Stat(lockPath)
	require.NoError(t, err)
	require.Zero(t, info.Size())
	require.True(t, info.ModTime().Equal(old) || info.ModTime().Sub(old).Abs() < time.Second)

	unlock, err := acquireClientGoKubeconfigLocks(path, false)
	require.ErrorIs(t, err, os.ErrExist)
	require.Nil(t, unlock)
	require.NoError(t, os.Remove(lockPath))
	require.NoError(t, ModifyConfigFile(path, func(config *clientcmdapi.Config) error {
		config.CurrentContext = "original"
		return nil
	}))

	_, err = os.Stat(lockPath)
	require.ErrorIs(t, err, os.ErrNotExist)
}

func TestClientGoLockWaitsForLiveEmptyWriter(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	lockPath := path + ".lock"
	require.NoError(t, os.WriteFile(lockPath, nil, 0o600))

	started := make(chan struct{})
	done := make(chan error, 1)

	go func() {
		close(started)

		done <- withClientGoKubeconfigLock(path, func() error {
			_, err := os.Stat(lockPath)
			return err
		})
	}()

	<-started

	select {
	case err := <-done:
		t.Fatalf("writer removed or bypassed live empty lock: %v", err)
	case <-time.After(150 * time.Millisecond):
	}

	_, err := os.Stat(lockPath)
	require.NoError(t, err)
	require.NoError(t, os.Remove(lockPath))

	select {
	case err := <-done:
		require.NoError(t, err)
	case <-time.After(3 * time.Second):
		t.Fatal("writer did not acquire released live lock")
	}

	_, err = os.Stat(lockPath)
	require.ErrorIs(t, err, os.ErrNotExist)
}

func TestImportHoldsClientGoAliasAndTargetThroughPublication(t *testing.T) {
	root := t.TempDir()
	dir, targetDir := filepath.Join(root, "managed"), filepath.Join(root, "target")
	require.NoError(t, os.Mkdir(dir, 0o700))
	require.NoError(t, os.Mkdir(targetDir, 0o700))
	alias, target := filepath.Join(dir, "config"), filepath.Join(targetDir, "config")
	require.NoError(t, clientcmd.WriteToFile(testAtomicConfig("https://example.test", "original"), target))

	if err := os.Symlink(target, alias); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}

	incoming := clientcmdapi.NewConfig()
	incoming.Contexts["headlamp"] = &clientcmdapi.Context{Cluster: "cluster", AuthInfo: "user"}
	assertLocks := func() error {
		for _, path := range []string{alias, target} {
			if _, err := os.Stat(path + ".lock"); err != nil {
				return err
			}
		}

		return nil
	}
	access := clientGoTestAccess(target)
	validated, published := false, false
	err := WriteToFileAndPublish(*incoming, dir, []func(*clientcmdapi.Config) error{
		func(config *clientcmdapi.Config) error {
			validated = true

			require.NoError(t, assertLocks())
			require.Contains(t, config.Contexts, "original")
			require.ErrorIs(t, clientcmd.ModifyConfig(access, *addClientGoTestContext(t, access), false), os.ErrExist)

			return nil
		},
	}, func(config *clientcmdapi.Config) error {
		published = true

		require.NoError(t, assertLocks())
		require.Contains(t, config.Contexts, "headlamp")

		stored, err := clientcmd.LoadFromFile(target)
		require.NoError(t, err)
		require.Contains(t, stored.Contexts, "headlamp")

		return nil
	})
	require.NoError(t, err)
	require.True(t, validated)
	require.True(t, published)
	require.NoError(t, clientcmd.ModifyConfig(access, *addClientGoTestContext(t, access), false))
	assertClientGoInterleavingResult(t, alias, target)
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
