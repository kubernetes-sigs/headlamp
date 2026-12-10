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
	"io"
	"os"
	"path/filepath"
	goruntime "runtime"
	"testing"

	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

func testAtomicConfig(server, contextName string) clientcmdapi.Config {
	return clientcmdapi.Config{
		Clusters:  map[string]*clientcmdapi.Cluster{"cluster": {Server: server}},
		AuthInfos: map[string]*clientcmdapi.AuthInfo{"user": {Token: "token"}},
		Contexts:  map[string]*clientcmdapi.Context{contextName: {Cluster: "cluster", AuthInfo: "user"}},
	}
}

func assertNoStagedTempFiles(t *testing.T, dir string) {
	t.Helper()

	matches, err := filepath.Glob(filepath.Join(dir, ".headlamp-kubeconfig-*.tmp"))
	require.NoError(t, err)
	require.Empty(t, matches)
}

func faultInjectedOps(fault string) (atomicWriteOps, error) {
	ops := defaultAtomicWriteOps()
	injected := errors.New("injected " + fault)

	switch fault {
	case "create-temp":
		ops.createTemp = func(string, string) (*os.File, error) { return nil, injected }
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
		ops.applyMetadata = func(string, fileMetadata) error { return injected }
	case "rename":
		ops.rename = func(string, string) error { return injected }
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

//nolint:funlen // The matrix covers each guard before and after staging.
func TestAtomicPersistenceGuardBranches(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	require.NoError(t, clientcmd.WriteToFile(
		testAtomicConfig("https://original.example.test", "original"), path,
	))

	injected := errors.New("policy rejected")
	policy := NewFilePolicy(path)
	require.ErrorIs(t, policy.ModifyConfigFile(
		path, KubeConfig,
		func(*clientcmdapi.Config, int) error { return injected },
		nil,
	), ErrPersistenceOverlap)

	require.ErrorIs(t, NewFilePolicy(path).ModifyConfigFile(
		path, DynamicCluster,
		func(*clientcmdapi.Config, int) error { return nil },
		func(*clientcmdapi.Config, int) error { return injected },
	), injected)

	require.Error(t, checkPathWithOpenedFile(filepath.Join(dir, "missing"), func(*os.File) error {
		return nil
	}))
	require.NoError(t, checkPathWithOpenedFile(path, func(*os.File) error { return nil }))

	require.Error(t, syncStagedMetadata(filepath.Join(dir, "missing"), defaultAtomicWriteOps()))
	ops := defaultAtomicWriteOps()
	ops.close = func(file *os.File) error {
		_ = file.Close()
		return injected
	}
	require.ErrorIs(t, syncStagedMetadata(path, ops), injected)

	require.Error(t, writeFileAtomically(
		path, []byte("replacement"), defaultFileMetadata(0o600), defaultAtomicWriteOps(),
		func() error { return injected },
	))
	require.Error(t, validateFileIdentity(filepath.Join(dir, "missing"), mustStatFile(t, path)))
	require.Error(t, validateFileIdentity(path, mustStatFile(t, dir)))

	checkErr := errors.New("merge check failed")
	err := writeMergedConfigWithOpsAndMerge(
		testAtomicConfig("https://incoming.example.test", "incoming"), dir, nil, nil,
		func() error { return checkErr }, nil, defaultAtomicWriteOps(),
	)
	require.ErrorIs(t, err, checkErr)

	validatorErr := errors.New("validator failed")
	err = writeMergedConfigWithOpsAndMerge(
		testAtomicConfig("https://incoming.example.test", "incoming"), dir,
		[]func(*clientcmdapi.Config) error{
			func(*clientcmdapi.Config) error { return validatorErr },
		},
		nil, nil, nil, defaultAtomicWriteOps(),
	)
	require.ErrorIs(t, err, validatorErr)

	data, metadata, info, existed, err := loadExistingForMerge(dir)
	require.Error(t, err)
	require.Nil(t, data)
	require.Empty(t, metadata.mode)
	require.Nil(t, info)
	require.False(t, existed)
}

func mustStatFile(t *testing.T, path string) os.FileInfo {
	t.Helper()

	info, err := os.Stat(path)
	require.NoError(t, err)

	return info
}

func TestModifyConfigFileRollbackFailureAndSymlinkPreservation(t *testing.T) {
	t.Run("rollback failure joins errors", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "config")
		require.NoError(t, clientcmd.WriteToFile(testAtomicConfig("https://original.example.test", "original"), path))

		ops := defaultAtomicWriteOps()
		renameCalls := 0
		rollbackErr := errors.New("rollback rename failed")
		ops.rename = func(oldpath, newpath string) error {
			renameCalls++
			if renameCalls == 2 {
				return rollbackErr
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

func TestWriteMergedConfigRejectsHardLinkedAliases(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	alias := filepath.Join(dir, "administrator-copy")

	require.NoError(t, clientcmd.WriteToFile(testAtomicConfig("https://original.example.test", "original"), path))
	require.NoError(t, os.Link(path, alias))

	published := false
	err := WriteToFileAndPublish(
		testAtomicConfig("https://uploaded.example.test", "uploaded"),
		dir,
		nil,
		func(*clientcmdapi.Config) error {
			published = true
			return nil
		},
	)
	require.ErrorIs(t, err, ErrKubeconfigHardLink)
	require.False(t, published)

	aliasData, err := os.ReadFile(alias) //nolint:gosec // Test-owned linked kubeconfig.
	require.NoError(t, err)
	pathData, err := os.ReadFile(path) //nolint:gosec // Test-owned linked kubeconfig.
	require.NoError(t, err)
	require.Equal(t, aliasData, pathData)
	assertNoStagedTempFiles(t, dir)
}

func TestWriteMergedConfigAtomicFaultRecovery(t *testing.T) {
	for _, fault := range []string{
		"create-temp", "secure", "partial-write", "short-write", "sync", "metadata-sync", "close", "metadata", "rename",
	} {
		t.Run(fault, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "config")
			require.NoError(t, clientcmd.WriteToFile(testAtomicConfig("https://original.example.test", "original"), path))

			before, err := os.ReadFile(path) //nolint:gosec // Test-owned temporary kubeconfig.
			require.NoError(t, err)

			ops, expectedErr := faultInjectedOps(fault)
			published := false
			err = writeMergedConfigWithOps(
				testAtomicConfig("https://uploaded.example.test", "uploaded"),
				dir,
				nil,
				func(*clientcmdapi.Config) error {
					published = true
					return nil
				},
				nil,
				ops,
			)
			require.ErrorIs(t, err, expectedErr)
			require.False(t, published)

			after, err := os.ReadFile(path) //nolint:gosec // Test-owned temporary kubeconfig.
			require.NoError(t, err)
			require.Equal(t, before, after)
			assertNoStagedTempFiles(t, dir)
		})
	}
}

//nolint:funlen // Covers restore, removal, rotation, and rollback-error branches.
func TestWriteMergedConfigPublicationRollback(t *testing.T) {
	publishErr := errors.New("publish failed")

	t.Run("restores existing file on publish failure", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "config")
		require.NoError(t, clientcmd.WriteToFile(testAtomicConfig("https://original.example.test", "original"), path))

		before, err := os.ReadFile(path) //nolint:gosec // Test-owned temporary kubeconfig.
		require.NoError(t, err)

		err = WriteToFileAndPublish(
			testAtomicConfig("https://uploaded.example.test", "uploaded"),
			dir,
			nil,
			func(*clientcmdapi.Config) error { return publishErr },
		)
		require.ErrorIs(t, err, publishErr)

		after, err := os.ReadFile(path) //nolint:gosec // Test-owned temporary kubeconfig.
		require.NoError(t, err)
		require.Equal(t, before, after)
		assertNoStagedTempFiles(t, dir)
	})

	t.Run("removes newly created file on publish failure", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "config")

		err := WriteToFileAndPublish(
			testAtomicConfig("https://uploaded.example.test", "uploaded"),
			dir,
			nil,
			func(*clientcmdapi.Config) error { return publishErr },
		)
		require.ErrorIs(t, err, publishErr)

		_, statErr := os.Stat(path)
		require.ErrorIs(t, statErr, os.ErrNotExist)
		assertNoStagedTempFiles(t, dir)
	})

	for _, existing := range []bool{false, true} {
		name := "new file"
		if existing {
			name = "existing file"
		}

		t.Run("does not roll back replacement of "+name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "config")
			original := testAtomicConfig("https://original.example.test", "original")

			if existing {
				require.NoError(t, clientcmd.WriteToFile(original, path))
			}

			replacement := testAtomicConfig("https://replacement.example.test", "replacement")
			err := WriteToFileAndPublish(
				testAtomicConfig("https://uploaded.example.test", "uploaded"),
				dir,
				nil,
				func(*clientcmdapi.Config) error {
					require.NoError(t, os.Remove(path))
					require.NoError(t, clientcmd.WriteToFile(replacement, path))

					return publishErr
				},
			)
			require.ErrorIs(t, err, publishErr)
			require.ErrorContains(t, err, "changed during modification")

			after, err := clientcmd.LoadFromFile(path)
			require.NoError(t, err)
			require.Equal(t, "https://replacement.example.test", after.Clusters["cluster"].Server)
			require.Contains(t, after.Contexts, "replacement")
			require.NotContains(t, after.Contexts, "uploaded")
		})
	}

	t.Run("joins rollback remove error on publish failure", func(t *testing.T) {
		dir := t.TempDir()
		ops := defaultAtomicWriteOps()
		removeErr := errors.New("remove failed")
		ops.remove = func(string) error { return removeErr }

		err := writeMergedConfigWithOps(
			testAtomicConfig("https://uploaded.example.test", "uploaded"),
			dir,
			nil,
			func(*clientcmdapi.Config) error { return publishErr },
			nil,
			ops,
		)
		require.ErrorIs(t, err, publishErr)
		require.ErrorIs(t, err, removeErr)
	})
}
