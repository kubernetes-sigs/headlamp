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
	"errors"
	"github.com/stretchr/testify/require"
	"io"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
	"os"
	"path/filepath"
	goruntime "runtime"
	"testing"
)

func macOSFixturePath(t *testing.T, path string) string {
	t.Helper()

	if goruntime.GOOS == "darwin" {
		resolved, err := filepath.EvalSymlinks(path)
		require.NoError(t, err)

		return resolved
	}

	return path
}

func testAtomicConfig(server, contextName string) clientcmdapi.Config {
	return clientcmdapi.Config{
		Clusters:  map[string]*clientcmdapi.Cluster{"cluster": {Server: server}},
		AuthInfos: map[string]*clientcmdapi.AuthInfo{"user": {Token: "token"}},
		Contexts:  map[string]*clientcmdapi.Context{contextName: {Cluster: "cluster", AuthInfo: "user"}},
	}
}

func assertNoStagedTempFiles(t *testing.T, dir string) {
	t.Helper()

	matches := stagedKubeconfigFiles(t, dir)
	require.Empty(t, matches)

	directories, err := filepath.Glob(filepath.Join(dir, ".headlamp-kubeconfig-staging-*"))
	require.NoError(t, err)
	require.Empty(t, directories)
}

func stagedKubeconfigFiles(t *testing.T, dir string) []string {
	t.Helper()

	patterns := []string{
		filepath.Join(dir, ".headlamp-kubeconfig-*.tmp"),
		filepath.Join(dir, ".headlamp-kubeconfig-staging-*", ".headlamp-kubeconfig-*.tmp"),
	}

	var matches []string

	for _, pattern := range patterns {
		found, err := filepath.Glob(pattern)
		require.NoError(t, err)

		matches = append(matches, found...)
	}

	return matches
}

func faultInjectedOps(fault string) (atomicWriteOps, error) {
	ops := defaultAtomicWriteOps()
	injected := errors.New("injected " + fault)

	switch fault {
	case "create-temp":
		ops.createTemp = func(string, string, fileMetadata) (*os.File, error) { return nil, injected }
	case "secure":
		ops.secureStaging = func(*os.File, string, fileMetadata) error { return injected }
	case "partial-write":
		ops.write = func(file *os.File, data []byte) (int, error) {
			if len(data) > 4 {
				_, _ = file.Write(data[:4])
			}

			return 4, injected
		}
	case "short-write":
		ops.write = func(file *os.File, data []byte) (int, error) {
			n, err := file.Write(data[:1])
			return n, err
		}
		injected = io.ErrShortWrite
	case "sync":
		ops.sync = func(*os.File) error { return injected }
	case "metadata-sync":
		calls := 0
		ops.sync = func(file *os.File) error {
			calls++
			if calls == 2 {
				return injected
			}

			return file.Sync()
		}
	case "close":
		ops.close = func(file *os.File) error {
			_ = file.Close()
			return injected
		}
	case "metadata":
		ops.applyMetadata = func(*os.File, fileMetadata) error { return injected }
	case "rename":
		ops.rename = func(string, string, func() error) error { return injected }
	}

	return ops, injected
}

func TestModifyConfigFileAtomicFaultRecovery(t *testing.T) {
	for _, fault := range []string{
		"create-temp", "secure", "partial-write", "short-write", "sync", "metadata-sync", "close", "metadata", "rename",
	} {
		t.Run(fault, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "config")
			initial := testAtomicConfig("https://original.example.test", "original")
			require.NoError(t, clientcmd.WriteToFile(initial, path))

			before, err := os.ReadFile(path) //nolint:gosec // Test-owned temporary kubeconfig.
			require.NoError(t, err)

			ops, expectedErr := faultInjectedOps(fault)
			published := false
			err = modifyConfigFileWithOps(path, nil, ops, func(cfg *clientcmdapi.Config) error {
				cfg.Clusters["cluster"].Server = "https://mutated.example.test"
				return nil
			}, func(*clientcmdapi.Config) error {
				published = true
				return nil
			})
			require.ErrorIs(t, err, expectedErr)
			require.False(t, published)

			after, err := os.ReadFile(path) //nolint:gosec // Test-owned temporary kubeconfig.
			require.NoError(t, err)
			require.Equal(t, before, after)
			assertNoStagedTempFiles(t, dir)
		})
	}
}

func TestModifyConfigFileFailureStagesDoNotPublish(t *testing.T) {
	t.Run("missing target", func(t *testing.T) {
		published := false
		err := modifyConfigFile(filepath.Join(t.TempDir(), "missing"), nil, func(*clientcmdapi.Config) error {
			return nil
		}, func(*clientcmdapi.Config) error {
			published = true
			return nil
		})
		require.Error(t, err)
		require.False(t, published)
	})

	t.Run("malformed config and modifier failure", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "config")
		require.NoError(t, os.WriteFile(path, []byte("not: [valid"), 0o600))
		require.Error(t, modifyConfigFile(path, nil, func(*clientcmdapi.Config) error { return nil }))

		require.NoError(t, clientcmd.WriteToFile(
			testAtomicConfig("https://original.example.test", "original"), path,
		))

		modifyErr := errors.New("modifier rejected")
		require.ErrorIs(t, modifyConfigFile(path, nil, func(*clientcmdapi.Config) error {
			return modifyErr
		}), modifyErr)
	})

	t.Run("opened identity check failure and path rotation", func(t *testing.T) {
		path := filepath.Join(t.TempDir(), "config")
		require.NoError(t, clientcmd.WriteToFile(
			testAtomicConfig("https://original.example.test", "original"), path,
		))

		checkErr := errors.New("opened file rejected")
		require.ErrorIs(t, modifyConfigFile(path, func(*os.File) error {
			return checkErr
		}, func(*clientcmdapi.Config) error { return nil }), checkErr)

		if goruntime.GOOS == "windows" {
			return
		}

		require.Error(t, modifyConfigFile(path, nil, func(*clientcmdapi.Config) error {
			require.NoError(t, os.Remove(path))
			require.NoError(t, clientcmd.WriteToFile(
				testAtomicConfig("https://replacement.example.test", "replacement"), path,
			))

			return nil
		}))
	})
}

func mustStatFile(t *testing.T, path string) os.FileInfo {
	t.Helper()

	info, err := os.Stat(path)
	require.NoError(t, err)

	return info
}

func TestReplaceFileAtomicallyRejectsDestinationChangeAfterValidation(t *testing.T) {
	dir := t.TempDir()
	destination := filepath.Join(dir, "config")
	staged := filepath.Join(dir, "staged")
	outsider := filepath.Join(dir, "outsider")

	require.NoError(t, os.WriteFile(destination, []byte("original"), 0o600))
	require.NoError(t, os.WriteFile(staged, []byte("replacement"), 0o600))
	require.NoError(t, os.WriteFile(outsider, []byte("outsider"), 0o600))

	err := replaceFileAtomically(staged, destination, func() error {
		require.NoError(t, os.Remove(destination))

		return os.Rename(outsider, destination)
	})
	require.ErrorContains(t, err, "destination changed during replacement")

	data, readErr := os.ReadFile(destination) //nolint:gosec // Test-owned temporary path.
	require.NoError(t, readErr)
	require.Equal(t, "outsider", string(data))
}

func TestReplaceFileAtomicallyRejectsSameInodeDestinationUpdate(t *testing.T) {
	dir := t.TempDir()
	destination := filepath.Join(dir, "config")
	staged := filepath.Join(dir, "staged")

	require.NoError(t, os.WriteFile(destination, []byte("original"), 0o600))
	require.NoError(t, os.WriteFile(staged, []byte("incoming"), 0o600))

	err := replaceFileAtomically(staged, destination, func() error {
		return os.WriteFile(destination, []byte("modified"), 0o600)
	})
	require.ErrorContains(t, err, "destination changed during replacement")

	data, readErr := os.ReadFile(destination) //nolint:gosec // Test-owned temporary path.
	require.NoError(t, readErr)
	require.Equal(t, "modified", string(data))
}

func TestReplaceFileAtomicallyRejectsSameInodeMetadataRestriction(t *testing.T) {
	dir := t.TempDir()
	destination := filepath.Join(dir, "config")
	staged := filepath.Join(dir, "staged")

	require.NoError(t, os.WriteFile(destination, []byte("original"), 0o600))
	require.NoError(t, os.WriteFile(staged, []byte("incoming"), 0o600))

	err := replaceFileAtomically(staged, destination, func() error {
		return os.Chmod(destination, 0o400)
	})
	require.Error(t, err)

	info, statErr := os.Stat(destination)
	require.NoError(t, statErr)
	require.NotEqual(t, os.FileMode(0o600), info.Mode().Perm())
}

func TestModifyConfigFileRollsBackTargetAfterAliasRetarget(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("retargeting a symlink requires replacement privileges on Windows")
	}

	dir := t.TempDir()
	target := filepath.Join(t.TempDir(), "target")
	administrator := filepath.Join(t.TempDir(), "administrator")
	original := testAtomicConfig("https://original.example.test", "original")
	require.NoError(t, clientcmd.WriteToFile(original, target))

	administratorData, err := clientcmd.Write(
		testAtomicConfig("https://administrator.example.test", "administrator"),
	)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(administrator, administratorData, 0o600))

	path := filepath.Join(dir, "config")
	require.NoError(t, os.Symlink(target, path))

	policyErr := errors.New("administrator alias retargeted")
	checkCalls := 0
	err = modifyConfigFileWithOps(
		path,
		func(*os.File) error {
			checkCalls++
			if checkCalls != 4 {
				return nil
			}

			require.NoError(t, os.Remove(path))
			require.NoError(t, os.Symlink(administrator, path))

			return policyErr
		},
		defaultAtomicWriteOps(),
		func(config *clientcmdapi.Config) error {
			config.Clusters["cluster"].Server = "https://updated.example.test"

			return nil
		},
	)
	require.ErrorIs(t, err, ErrKubeconfigCommitted)
	require.ErrorIs(t, err, ErrKubeconfigPublicationFailed)
	require.ErrorIs(t, err, policyErr)

	restored, err := clientcmd.LoadFromFile(target)
	require.NoError(t, err)
	require.Equal(t, original.Clusters["cluster"].Server, restored.Clusters["cluster"].Server)

	unchanged, err := os.ReadFile(administrator) //nolint:gosec // Test-owned path.
	require.NoError(t, err)
	require.Equal(t, administratorData, unchanged)
}

func TestModifyConfigFileRollsBackTargetWhenPublicationRetargetsAlias(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("retargeting a symlink requires replacement privileges on Windows")
	}

	dir := t.TempDir()
	target := filepath.Join(t.TempDir(), "target")
	administrator := filepath.Join(t.TempDir(), "administrator")
	original := testAtomicConfig("https://original.example.test", "original")
	require.NoError(t, clientcmd.WriteToFile(original, target))

	administratorData, err := clientcmd.Write(
		testAtomicConfig("https://administrator.example.test", "administrator"),
	)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(administrator, administratorData, 0o600))

	path := filepath.Join(dir, "config")
	require.NoError(t, os.Symlink(target, path))

	publishErr := errors.New("publish failed")
	err = modifyConfigFileWithOps(
		path,
		nil,
		defaultAtomicWriteOps(),
		func(config *clientcmdapi.Config) error {
			config.Clusters["cluster"].Server = "https://updated.example.test"

			return nil
		},
		func(*clientcmdapi.Config) error {
			require.NoError(t, os.Remove(path))
			require.NoError(t, os.Symlink(administrator, path))

			return publishErr
		},
	)
	require.ErrorIs(t, err, publishErr)

	restored, err := clientcmd.LoadFromFile(target)
	require.NoError(t, err)
	require.Equal(t, original.Clusters["cluster"].Server, restored.Clusters["cluster"].Server)

	unchanged, err := os.ReadFile(administrator) //nolint:gosec // Test-owned path.
	require.NoError(t, err)
	require.Equal(t, administratorData, unchanged)
}

func TestRemoveContextFromFileAndPublishAllowsNilCallback(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	require.NoError(t, clientcmd.WriteToFile(
		testAtomicConfig("https://original.example.test", "original"), path,
	))

	policy := NewFilePolicy(path)
	require.NoError(t, policy.RemoveContextFromFileAndPublish("original", path, DynamicCluster, nil))

	loaded, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.Empty(t, loaded.Contexts)
}

func TestAtomicWriteSyncsConfirmedReplacementAfterCleanupError(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	require.NoError(t, os.WriteFile(path, []byte("original"), 0o600))
	file, err := os.Open(path) //nolint:gosec // Test-owned path.
	require.NoError(t, err)
	info, err := file.Stat()
	require.NoError(t, err)
	metadata, err := captureFileMetadata(file, info)
	require.NoError(t, err)
	require.NoError(t, file.Close())

	ops := defaultAtomicWriteOps()
	cleanup := errors.New("cleanup failed")
	ops.rename = func(oldpath, newpath string, before func() error) error {
		if err := before(); err != nil {
			return err
		}

		staged, err := os.Stat(oldpath)
		require.NoError(t, err)
		probe, err := os.Stat(oldpath)
		require.NoError(t, err)
		require.True(t, os.SameFile(staged, probe))

		if err := os.Remove(newpath); err != nil {
			return err
		}

		if err := os.Rename(oldpath, newpath); err != nil {
			return err
		}

		current, err := os.Stat(newpath)
		require.NoError(t, err)
		require.True(t, os.SameFile(staged, current))

		return errors.Join(ErrKubeconfigCommitted, cleanup)
	}
	syncs := 0
	ops.syncDirectory = func(string) error { syncs++; return nil }
	_, err = writeFileAtomicallyWithIdentity(path, []byte("replacement"), metadata, ops, nil, false)
	require.ErrorIs(t, err, cleanup)
	require.Equal(t, 1, syncs)
}

func TestAtomicWriteRetainsStagingCopyOnCommittedReplacementError(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	require.NoError(t, os.WriteFile(path, []byte("original"), 0o600))

	ops := defaultAtomicWriteOps()
	ops.rename = func(_, _ string, beforeReplace func() error) error {
		require.NoError(t, beforeReplace())

		return errors.Join(ErrKubeconfigCommitted, errors.New("recovery unavailable"))
	}

	_, err := writeFileAtomicallyWithIdentity(
		path, []byte("replacement"), defaultFileMetadata(0o600), ops, nil, false,
	)
	require.ErrorIs(t, err, ErrKubeconfigCommitted)

	matches := stagedKubeconfigFiles(t, dir)
	require.Len(t, matches, 1)
}

func TestAtomicMutationRejectsTimestampPreservingRewrite(t *testing.T) {
	t.Run("modify existing file", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "config")
		original := testAtomicConfig("https://a.example.test", "original")
		competing := testAtomicConfig("https://b.example.test", "original")

		require.NoError(t, clientcmd.WriteToFile(original, path))

		ops := timestampPreservingRewriteOps(t, path, competing)
		published := false
		err := modifyConfigFileWithOps(path, nil, ops, func(config *clientcmdapi.Config) error {
			config.Clusters["cluster"].Server = "https://c.example.test"

			return nil
		}, func(*clientcmdapi.Config) error {
			published = true

			return nil
		})
		require.ErrorContains(t, err, "changed during replacement")
		require.False(t, published)

		actual, err := clientcmd.LoadFromFile(path)
		require.NoError(t, err)
		require.Equal(t, competing.Clusters["cluster"].Server, actual.Clusters["cluster"].Server)
	})

}

func TestModifyConfigFileDoesNotRollbackCompetingPublicationRewrite(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	require.NoError(t, clientcmd.WriteToFile(
		testAtomicConfig("https://a.example.test", "original"), path,
	))

	publishErr := errors.New("publish failed")
	competing := testAtomicConfig("https://b.example.test", "original")
	err := modifyConfigFileWithOps(
		path,
		nil,
		defaultAtomicWriteOps(),
		func(config *clientcmdapi.Config) error {
			config.Clusters["cluster"].Server = "https://c.example.test"

			return nil
		},
		func(*clientcmdapi.Config) error {
			info, statErr := os.Stat(path)
			require.NoError(t, statErr)
			require.NoError(t, clientcmd.WriteToFile(competing, path))
			require.NoError(t, os.Chtimes(path, info.ModTime(), info.ModTime()))

			return publishErr
		},
	)
	require.ErrorIs(t, err, publishErr)
	require.ErrorContains(t, err, "changed during replacement")

	actual, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.Equal(t, competing.Clusters["cluster"].Server, actual.Clusters["cluster"].Server)
	assertNoStagedTempFiles(t, dir)
}

func timestampPreservingRewriteOps(
	t *testing.T, path string, competing clientcmdapi.Config,
) atomicWriteOps {
	t.Helper()

	ops := defaultAtomicWriteOps()
	ops.rename = func(_ string, newpath string, beforeReplace func() error) error {
		info, err := os.Stat(newpath)
		require.NoError(t, err)
		require.NoError(t, clientcmd.WriteToFile(competing, path))
		require.NoError(t, os.Chtimes(path, info.ModTime(), info.ModTime()))

		return beforeReplace()
	}

	return ops
}

func TestCommittedReplacementSnapshotRejectsConcurrentAdoption(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	require.NoError(t, os.WriteFile(path, []byte("installed"), 0o600))
	committedInfo, err := os.Stat(path)
	require.NoError(t, err)

	require.NoError(t, os.Remove(path))
	require.NoError(t, os.WriteFile(path, []byte("competitor"), 0o600))

	_, err = captureCommittedReplacementSnapshot(path, committedInfo, []byte("installed"))
	require.ErrorContains(t, err, "changed before publication")

	classified := committedPublicationError(err)
	require.ErrorIs(t, classified, ErrKubeconfigCommitted)
	require.ErrorIs(t, classified, ErrKubeconfigPublicationFailed)
}

func TestModifyConfigFileRejectsPostRenameReplacement(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	require.NoError(t, clientcmd.WriteToFile(
		testAtomicConfig("https://original.example.test", "original"), path,
	))

	replacement := testAtomicConfig("https://replacement.example.test", "replacement")
	ops := defaultAtomicWriteOps()
	ops.rename = func(oldpath, newpath string, beforeReplace func() error) error {
		if err := beforeReplace(); err != nil {
			return err
		}

		if err := os.Rename(oldpath, newpath); err != nil {
			return err
		}

		require.NoError(t, os.Remove(newpath))

		return clientcmd.WriteToFile(replacement, newpath)
	}

	published := false
	err := modifyConfigFileWithOps(
		path,
		nil,
		ops,
		func(config *clientcmdapi.Config) error {
			config.Clusters["cluster"].Server = "https://updated.example.test"

			return nil
		},
		func(*clientcmdapi.Config) error {
			published = true

			return nil
		},
	)
	require.ErrorContains(t, err, "changed before publication")
	require.False(t, published)

	loaded, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.Equal(t, "https://replacement.example.test", loaded.Clusters["cluster"].Server)
}

func TestModifyConfigFileRollbackFailureAndSymlinkPreservation(t *testing.T) {
	t.Run("rollback failure joins errors", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "config")
		require.NoError(t, clientcmd.WriteToFile(testAtomicConfig("https://original.example.test", "original"), path))

		ops := defaultAtomicWriteOps()
		renameCalls := 0
		rollbackErr := errors.New("rollback rename failed")
		ops.rename = func(oldpath, newpath string, beforeReplace func() error) error {
			renameCalls++
			if renameCalls == 2 {
				return rollbackErr
			}

			if err := beforeReplace(); err != nil {
				return err
			}

			return os.Rename(oldpath, newpath)
		}

		publishErr := errors.New("publish failed")
		err := modifyConfigFileWithOps(path, nil, ops, func(cfg *clientcmdapi.Config) error {
			cfg.CurrentContext = "changed"
			return nil
		}, func(*clientcmdapi.Config) error {
			return publishErr
		})
		require.ErrorIs(t, err, publishErr)
		require.ErrorIs(t, err, rollbackErr)
		assertNoStagedTempFiles(t, dir)
	})

	t.Run("preserves administrator symlink target atomically", func(t *testing.T) {
		targetDir := t.TempDir()
		targetPath := filepath.Join(targetDir, "real-config")
		require.NoError(t, clientcmd.WriteToFile(testAtomicConfig("https://original.example.test", "original"), targetPath))

		linkPath := filepath.Join(t.TempDir(), "config")
		if err := os.Symlink(targetPath, linkPath); err != nil {
			t.Skipf("symlinks are not supported here: %v", err)
		}

		err := ModifyConfigFile(linkPath, func(cfg *clientcmdapi.Config) error {
			cfg.Clusters["cluster"].Server = "https://updated.example.test"
			return nil
		})
		require.NoError(t, err)

		info, err := os.Lstat(linkPath)
		require.NoError(t, err)
		require.NotZero(t, info.Mode()&os.ModeSymlink)

		loaded, err := clientcmd.LoadFromFile(targetPath)
		require.NoError(t, err)
		require.Equal(t, "https://updated.example.test", loaded.Clusters["cluster"].Server)
		assertNoStagedTempFiles(t, targetDir)
	})
}

func TestModifyConfigFileRejectsHardLinkedAliases(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	alias := filepath.Join(dir, "administrator-copy")

	require.NoError(t, clientcmd.WriteToFile(testAtomicConfig("https://original.example.test", "original"), path))
	require.NoError(t, os.Link(path, alias))

	err := ModifyConfigFile(path, func(cfg *clientcmdapi.Config) error {
		cfg.Clusters["cluster"].Server = "https://updated.example.test"
		return nil
	})
	require.ErrorIs(t, err, ErrKubeconfigHardLink)

	for _, linkedPath := range []string{path, alias} {
		loaded, loadErr := clientcmd.LoadFromFile(linkedPath)
		require.NoError(t, loadErr)
		require.Equal(t, "https://original.example.test", loaded.Clusters["cluster"].Server)
	}

	require.NoError(t, os.Remove(alias))
	require.NoError(t, ModifyConfigFile(path, func(cfg *clientcmdapi.Config) error {
		cfg.Clusters["cluster"].Server = "https://updated.example.test"
		return nil
	}))

	loaded, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.Equal(t, "https://updated.example.test", loaded.Clusters["cluster"].Server)
	assertNoStagedTempFiles(t, dir)
}

func TestModifyConfigFilePublishesStoreStateAfterDirectorySyncFailure(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	require.NoError(t, clientcmd.WriteToFile(
		testAtomicConfig("https://original.example.test", "original"), path,
	))

	ops := defaultAtomicWriteOps()
	syncErr := errors.New("directory sync failed")
	ops.syncDirectory = func(string) error { return syncErr }
	published := false

	err := modifyConfigFileWithOps(
		path,
		nil,
		ops,
		func(config *clientcmdapi.Config) error {
			config.Clusters["cluster"].Server = "https://updated.example.test"

			return nil
		},
		func(config *clientcmdapi.Config) error {
			published = true

			require.Equal(t, "https://updated.example.test", config.Clusters["cluster"].Server)

			return nil
		},
	)
	require.ErrorIs(t, err, syncErr)
	require.ErrorIs(t, err, ErrKubeconfigCommitted)

	require.True(t, published)

	loaded, loadErr := clientcmd.LoadFromFile(path)
	require.NoError(t, loadErr)
	require.Equal(t, "https://updated.example.test", loaded.Clusters["cluster"].Server)
}

func TestModifyConfigFileJoinsDurabilityAndPublicationFailures(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	require.NoError(t, clientcmd.WriteToFile(testAtomicConfig("https://original.example.test", "original"), path))

	ops := defaultAtomicWriteOps()
	durabilityErr := errors.New("directory sync failed")
	publishErr := errors.New("publication failed")
	calls := 0
	ops.syncDirectory = func(string) error {
		calls++
		if calls == 1 {
			return durabilityErr
		}

		return nil
	}
	err := modifyConfigFileWithOps(path, nil, ops,
		func(config *clientcmdapi.Config) error {
			config.Clusters["cluster"].Server = "https://updated.example.test"
			return nil
		}, func(*clientcmdapi.Config) error { return publishErr })
	require.ErrorIs(t, err, durabilityErr)
	require.ErrorIs(t, err, publishErr)
	require.ErrorIs(t, err, ErrKubeconfigPublicationFailed)
	require.NotErrorIs(t, err, ErrKubeconfigRollbackFailed)
	stored, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.Equal(t, "https://original.example.test", stored.Clusters["cluster"].Server)
}
