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
	"fmt"
	"io"
	"os"
	"path/filepath"
	goruntime "runtime"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	k8sruntime "k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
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

	metadataFile, err := os.Open(path) //nolint:gosec // Test-owned kubeconfig.
	require.NoError(t, err)

	defer func() { require.NoError(t, metadataFile.Close()) }()

	ops := defaultAtomicWriteOps()
	ops.sync = func(*os.File) error { return injected }
	require.ErrorIs(t, syncStagedMetadata(metadataFile, ops), injected)

	require.Error(t, writeFileAtomically(
		path, []byte("replacement"), defaultFileMetadata(0o600), defaultAtomicWriteOps(),
		func() error { return injected },
	))
	require.Error(t, validateFileIdentity(filepath.Join(dir, "missing"), mustStatFile(t, path)))
	require.Error(t, validateFileIdentity(path, mustStatFile(t, dir)))

	checkErr := errors.New("merge check failed")
	err = writeMergedConfigWithOpsAndMerge(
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

func TestRemoveContextFromFileIfCurrentRejectsStaleIdentity(t *testing.T) {
	changes := []string{"raw name", "custom name", "cluster reference", "auth reference", "server", "missing"}
	for _, change := range changes {
		t.Run(change, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "config")
			initial := testAtomicConfig("https://original.example.test", "original")
			require.NoError(t, clientcmd.WriteToFile(initial, path))
			contexts, loadErrors, err := LoadContextsFromFile(path, KubeConfig)
			require.NoError(t, err)
			require.Empty(t, loadErrors)
			require.Len(t, contexts, 1)
			expected := &contexts[0]

			updated := initial.DeepCopy()
			name := "original"

			switch change {
			case "raw name":
				name = "other"
				updated.Contexts[name] = updated.Contexts["original"]
			case "custom name":
				updated.Contexts[name].Extensions = map[string]k8sruntime.Object{
					"headlamp_info": &CustomObject{CustomName: "changed"},
				}
			case "cluster reference":
				updated.Clusters["other"] = updated.Clusters["cluster"].DeepCopy()
				updated.Contexts[name].Cluster = "other"
			case "auth reference":
				updated.AuthInfos["other"] = updated.AuthInfos["user"].DeepCopy()
				updated.Contexts[name].AuthInfo = "other"
			case "server":
				updated.Clusters["cluster"].Server = "https://changed.example.test"
			case "missing":
				delete(updated.Contexts, name)
			}

			require.NoError(t, clientcmd.WriteToFile(*updated, path))
			before, err := os.ReadFile(path) //nolint:gosec // Test-owned path.
			require.NoError(t, err)

			published := false
			err = NewFilePolicy().RemoveContextFromFileIfCurrentAndPublish(name, path, KubeConfig, expected, func() error {
				published = true
				return nil
			})
			require.ErrorIs(t, err, ErrContextExists)
			require.False(t, published)

			after, err := os.ReadFile(path) //nolint:gosec // Test-owned path.
			require.NoError(t, err)
			require.Equal(t, before, after)
		})
	}
}

func TestRemoveContextFromFileIfCurrentPublishesOnlyAfterCommit(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	require.NoError(t, clientcmd.WriteToFile(testAtomicConfig("https://original.example.test", "original"), path))
	contexts, _, err := LoadContextsFromFile(path, KubeConfig)
	require.NoError(t, err)
	require.Len(t, contexts, 1)

	published := false
	policy := NewFilePolicy()
	err = policy.RemoveContextFromFileIfCurrentAndPublish("original", path, KubeConfig, &contexts[0], func() error {
		loaded, err := clientcmd.LoadFromFile(path)
		require.NoError(t, err)
		require.NotContains(t, loaded.Contexts, "original")

		published = true

		return nil
	})
	require.NoError(t, err)
	require.True(t, published)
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

func TestFirstImportResolvesWorkingDirectoryReferences(t *testing.T) {
	dir := t.TempDir()
	root := t.TempDir()
	origin := filepath.Join(root, "kubeconfig")
	config := testAtomicConfig("https://example.test", "ctx")
	config.Clusters["cluster"].LocationOfOrigin = origin
	config.Clusters["cluster"].CertificateAuthority = "ca.pem"
	config.AuthInfos["user"].LocationOfOrigin = origin
	config.AuthInfos["user"].TokenFile = "token"
	require.NoError(t, writeMergedConfigWithOps(config, dir, nil, defaultAtomicWriteOps()))
	stored, err := clientcmd.LoadFromFile(filepath.Join(dir, "config"))
	require.NoError(t, err)
	resolvedRoot := macOSFixturePath(t, root)
	require.Equal(t, filepath.Join(resolvedRoot, "ca.pem"), stored.Clusters["cluster"].CertificateAuthority)
	require.Equal(t, filepath.Join(resolvedRoot, "token"), stored.AuthInfos["user"].TokenFile)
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

func TestWriteMergedConfigRechecksPolicyBeforePublication(t *testing.T) {
	dir := t.TempDir()
	policyErr := errors.New("ownership changed after installation")
	checkCalls := 0
	published := false

	err := writeMergedConfigWithOpsAndMerge(
		testAtomicConfig("https://incoming.example.test", "incoming"),
		dir,
		nil,
		func(*clientcmdapi.Config) error {
			published = true

			return nil
		},
		func() error {
			checkCalls++
			if checkCalls == 3 {
				return policyErr
			}

			return nil
		},
		nil,
		defaultAtomicWriteOps(),
	)
	require.ErrorIs(t, err, ErrKubeconfigCommitted)
	require.ErrorIs(t, err, ErrKubeconfigPublicationFailed)
	require.ErrorIs(t, err, policyErr)
	require.False(t, published)

	_, statErr := os.Stat(filepath.Join(dir, "config"))
	require.ErrorIs(t, statErr, os.ErrNotExist)
}

func TestWriteMergedConfigRollsBackTargetAfterAliasRetarget(t *testing.T) {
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

	configFile := filepath.Join(dir, "config")
	require.NoError(t, os.Symlink(target, configFile))

	policyErr := errors.New("administrator alias retargeted")
	checkCalls := 0
	err = writeMergedConfigWithOpsAndMerge(
		testAtomicConfig("https://incoming.example.test", "incoming"),
		dir,
		nil,
		nil,
		func() error {
			checkCalls++
			if checkCalls != 3 {
				return nil
			}

			require.NoError(t, os.Remove(configFile))
			require.NoError(t, os.Symlink(administrator, configFile))

			return policyErr
		},
		nil,
		defaultAtomicWriteOps(),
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

func TestWriteMergedConfigRollsBackWhenReplacementRetargetsAlias(t *testing.T) {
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

	configFile := filepath.Join(dir, "config")
	require.NoError(t, os.Symlink(target, configFile))

	ops := defaultAtomicWriteOps()
	rename := ops.rename
	renameCalls := 0
	ops.rename = func(oldpath, newpath string, before func() error) error {
		renameCalls++

		if err := rename(oldpath, newpath, before); err != nil {
			return err
		}

		if renameCalls == 1 {
			require.NoError(t, os.Remove(configFile))
			require.NoError(t, os.Symlink(administrator, configFile))
		}

		return nil
	}

	err = writeMergedConfigWithOps(
		testAtomicConfig("https://incoming.example.test", "incoming"),
		dir,
		nil,
		ops,
	)
	require.ErrorContains(t, err, "changed during")
	require.GreaterOrEqual(t, renameCalls, 2)

	restored, err := clientcmd.LoadFromFile(target)
	require.NoError(t, err)
	require.Equal(t, original.Clusters["cluster"].Server, restored.Clusters["cluster"].Server)

	unchanged, err := os.ReadFile(administrator) //nolint:gosec // Test-owned path.
	require.NoError(t, err)
	require.Equal(t, administratorData, unchanged)
}

func TestWriteMergedConfigFirstImportRollsBackAfterManagedDirectoryRetarget(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("retargeting a directory symlink requires replacement privileges on Windows")
	}

	root := t.TempDir()
	originalDir := filepath.Join(root, "original-dir")
	retargetedDir := filepath.Join(root, "retargeted-dir")

	require.NoError(t, os.MkdirAll(originalDir, 0o700))
	require.NoError(t, os.MkdirAll(retargetedDir, 0o700))

	managedLink := filepath.Join(root, "managed")
	require.NoError(t, os.Symlink(originalDir, managedLink))

	ops := defaultAtomicWriteOps()
	install := ops.install
	retargeted := false
	ops.install = func(oldpath, newpath string, before func() error) error {
		if err := install(oldpath, newpath, before); err != nil {
			return err
		}

		if !retargeted {
			retargeted = true

			require.NoError(t, os.Remove(managedLink))
			require.NoError(t, os.Symlink(retargetedDir, managedLink))
		}

		return nil
	}

	published := false
	err := writeMergedConfigWithOps(
		testAtomicConfig("https://incoming.example.test", "incoming"),
		managedLink,
		func(*clientcmdapi.Config) error {
			published = true

			return nil
		},
		ops,
	)
	require.ErrorIs(t, err, ErrKubeconfigCommitted)
	require.ErrorIs(t, err, ErrKubeconfigPublicationFailed)
	require.False(t, published)

	_, statErr := os.Stat(filepath.Join(originalDir, "config"))
	require.ErrorIs(t, statErr, os.ErrNotExist)
	_, statErr = os.Stat(filepath.Join(retargetedDir, "config"))
	require.ErrorIs(t, statErr, os.ErrNotExist)
}

func TestWriteToFileIfAbsentAndPublishRejectsOverlapBeforeLockCreation(t *testing.T) {
	adminDir := t.TempDir()
	adminConfig := filepath.Join(adminDir, "config")
	require.NoError(t, clientcmd.WriteToFile(
		testAtomicConfig("https://admin.example.test", "admin"), adminConfig,
	))

	policy := NewFilePolicy(filepath.Join(t.TempDir(), "managed", "config"))
	require.NoError(t, policy.SetAdministratorPaths(adminConfig))

	err := policy.WriteToFileIfAbsentAndPublish(
		testAtomicConfig("https://incoming.example.test", "incoming"),
		adminDir,
		DynamicCluster,
		nil,
	)
	require.ErrorIs(t, err, ErrPersistenceOverlap)

	_, lockErr := os.Lstat(adminConfig + kubeConfigLockSuffix)
	require.ErrorIs(t, lockErr, os.ErrNotExist)
	_, lockErr = os.Lstat(adminConfig + ".lock")
	require.ErrorIs(t, lockErr, os.ErrNotExist)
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

	t.Run("merge existing file", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "config")
		original := testAtomicConfig("https://a.example.test", "original")
		competing := testAtomicConfig("https://b.example.test", "original")

		require.NoError(t, clientcmd.WriteToFile(original, path))

		ops := timestampPreservingRewriteOps(t, path, competing)
		published := false
		err := writeMergedConfigWithOps(
			testAtomicConfig("https://c.example.test", "incoming"),
			dir,
			func(*clientcmdapi.Config) error {
				published = true

				return nil
			},
			ops,
		)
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
				func(*clientcmdapi.Config) error {
					published = true
					return nil
				},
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

func TestWriteMergedConfigBindsMetadataToStagedFile(t *testing.T) {
	if goruntime.GOOS == "windows" {
		t.Skip("Unix mode assertion requires POSIX permissions")
	}

	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	require.NoError(t, clientcmd.WriteToFile(
		testAtomicConfig("https://original.example.test", "original"), path,
	))
	require.NoError(t, os.Chmod(path, 0o600))

	administratorPath := filepath.Join(t.TempDir(), "administrator-config")
	require.NoError(t, os.WriteFile(administratorPath, []byte("administrator"), 0o400))

	ops := defaultAtomicWriteOps()
	applyMetadata := ops.applyMetadata
	ops.applyMetadata = func(file *os.File, metadata fileMetadata) error {
		require.NoError(t, os.Remove(file.Name()))

		if err := os.Symlink(administratorPath, file.Name()); err != nil {
			return err
		}

		return applyMetadata(file, metadata)
	}

	err := writeMergedConfigWithOps(
		testAtomicConfig("https://uploaded.example.test", "uploaded"),
		dir,
		nil,
		ops,
	)
	require.ErrorContains(t, err, "became a symlink")

	administratorInfo, err := os.Stat(administratorPath)
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0o400), administratorInfo.Mode().Perm())

	administratorData, err := os.ReadFile(administratorPath) //nolint:gosec // Test-owned file.
	require.NoError(t, err)
	require.Equal(t, []byte("administrator"), administratorData)
	assertNoStagedTempFiles(t, dir)
}

func TestWriteMergedConfigSyncsDirectoryNamespace(t *testing.T) {
	for _, existing := range []bool{false, true} {
		name := "installation"
		if existing {
			name = "replacement"
		}

		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "config")

			if existing {
				require.NoError(t, clientcmd.WriteToFile(
					testAtomicConfig("https://original.example.test", "original"), path,
				))
			}

			ops := defaultAtomicWriteOps()
			directorySyncs := 0
			ops.syncDirectory = func(path string) error {
				require.DirExists(t, path)

				directorySyncs++

				return nil
			}

			require.NoError(t, writeMergedConfigWithOps(
				testAtomicConfig("https://uploaded.example.test", "uploaded"),
				dir,
				nil,
				ops,
			))
			require.Equal(t, 1, directorySyncs)
		})
	}
}

func TestWriteMergedConfigSyncsRollbackNamespaceChanges(t *testing.T) {
	dir := t.TempDir()
	ops := defaultAtomicWriteOps()
	directorySyncs := 0
	ops.syncDirectory = func(path string) error {
		require.DirExists(t, path)

		directorySyncs++

		return nil
	}

	publishErr := errors.New("publish failed")
	err := writeMergedConfigWithOps(
		testAtomicConfig("https://uploaded.example.test", "uploaded"),
		dir,
		func(*clientcmdapi.Config) error { return publishErr },
		ops,
	)
	require.ErrorIs(t, err, publishErr)
	require.Equal(t, 2, directorySyncs)

	_, statErr := os.Stat(filepath.Join(dir, "config"))
	require.ErrorIs(t, statErr, os.ErrNotExist)
}

func TestWriteMergedConfigReportsDirectorySyncFailure(t *testing.T) {
	dir := t.TempDir()
	ops := defaultAtomicWriteOps()
	syncErr := errors.New("directory sync failed")
	ops.syncDirectory = func(string) error { return syncErr }

	published := false
	err := writeMergedConfigWithOps(
		testAtomicConfig("https://uploaded.example.test", "uploaded"),
		dir,
		func(*clientcmdapi.Config) error {
			published = true

			return nil
		},
		ops,
	)
	require.ErrorIs(t, err, syncErr)
	require.ErrorIs(t, err, ErrKubeconfigCommitted)
	require.True(t, published)

	loaded, loadErr := clientcmd.LoadFromFile(filepath.Join(dir, "config"))
	require.NoError(t, loadErr)
	require.Contains(t, loaded.Contexts, "uploaded")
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

func TestWriteMergedConfigRejectsPermissionRevocationDuringStaging(t *testing.T) {
	if goruntime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("Unix write permissions are required")
	}

	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	require.NoError(t, clientcmd.WriteToFile(
		testAtomicConfig("https://original.example.test", "original"), path,
	))

	ops := defaultAtomicWriteOps()
	applyMetadata := ops.applyMetadata
	ops.applyMetadata = func(file *os.File, metadata fileMetadata) error {
		require.NoError(t, os.Chmod(path, 0o400))

		return applyMetadata(file, metadata)
	}

	published := false
	err := writeMergedConfigWithOps(
		testAtomicConfig("https://uploaded.example.test", "uploaded"),
		dir,
		func(*clientcmdapi.Config) error {
			published = true

			return nil
		},
		ops,
	)
	require.ErrorContains(t, err, "changed during replacement")
	require.False(t, published)

	info, err := os.Stat(path)
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0o400), info.Mode().Perm())

	loaded, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.Contains(t, loaded.Contexts, "original")
	require.NotContains(t, loaded.Contexts, "uploaded")
}

func TestWriteMergedConfigRejectsReadOnlyExistingFile(t *testing.T) {
	if goruntime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("Unix write permissions are required")
	}

	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	require.NoError(t, clientcmd.WriteToFile(
		testAtomicConfig("https://original.example.test", "original"), path,
	))
	require.NoError(t, os.Chmod(path, 0o400))

	before, err := os.ReadFile(path) //nolint:gosec // Test-owned kubeconfig.
	require.NoError(t, err)

	err = WriteToFile(
		testAtomicConfig("https://uploaded.example.test", "uploaded"),
		dir,
	)
	require.Error(t, err)

	after, err := os.ReadFile(path) //nolint:gosec // Test-owned kubeconfig.
	require.NoError(t, err)
	require.Equal(t, before, after)
}

func TestPrepareMergedConfigUsesCapturedBytesAfterPathRetarget(t *testing.T) {
	originalPath := filepath.Join(t.TempDir(), "original")
	require.NoError(t, clientcmd.WriteToFile(
		testAtomicConfig("https://original.example.test", "original"), originalPath,
	))
	originalData, err := os.ReadFile(originalPath) //nolint:gosec // Test-owned kubeconfig.
	require.NoError(t, err)

	administratorPath := filepath.Join(t.TempDir(), "administrator")
	require.NoError(t, clientcmd.WriteToFile(
		testAtomicConfig("https://administrator.example.test", "administrator"), administratorPath,
	))

	configPath := filepath.Join(t.TempDir(), "config")

	if err := os.Symlink(administratorPath, configPath); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	merged, targetPath, err := prepareMergedConfig(
		testAtomicConfig("https://incoming.example.test", "incoming"),
		configPath,
		originalData,
	)
	require.NoError(t, err)
	expectedTarget, err := filepath.EvalSymlinks(administratorPath)
	require.NoError(t, err)
	require.Equal(t, expectedTarget, targetPath)
	require.Contains(t, merged.Contexts, "original")
	require.Contains(t, merged.Contexts, "incoming")
	require.NotContains(t, merged.Contexts, "administrator")
	require.NotContains(t, merged.Clusters, "administrator")
	require.NotContains(t, merged.AuthInfos, "administrator")
}

func TestWriteMergedConfigRetainsTimestampOnlyPostcommitSnapshot(t *testing.T) {
	for _, existing := range []bool{false, true} {
		t.Run(fmt.Sprint(existing), func(t *testing.T) {
			dir := t.TempDir()

			path := filepath.Join(dir, "config")
			if existing {
				require.NoError(t, clientcmd.WriteToFile(testAtomicConfig("https://original.example.test", "original"), path))
			}

			ops := defaultAtomicWriteOps()
			syncDirectory := ops.syncDirectory
			changed := false
			ops.syncDirectory = func(dir string) error {
				if !changed {
					changed = true
					stamp := time.Now().Add(2 * time.Hour)
					require.NoError(t, os.Chtimes(path, stamp, stamp))
				}

				return syncDirectory(dir)
			}
			published := false
			err := writeMergedConfigWithOps(testAtomicConfig("https://incoming.example.test", "incoming"), dir,
				func(*clientcmdapi.Config) error { published = true; return nil }, ops)
			require.ErrorContains(t, err, "changed during modification")
			require.ErrorIs(t, err, ErrKubeconfigPublicationFailed)
			require.NotErrorIs(t, err, ErrKubeconfigRollbackFailed)
			require.False(t, published)

			if existing {
				stored, err := clientcmd.LoadFromFile(path)
				require.NoError(t, err)
				require.Contains(t, stored.Contexts, "original")
				require.NotContains(t, stored.Contexts, "incoming")
			} else {
				_, err := os.Stat(path)
				require.ErrorIs(t, err, os.ErrNotExist)
			}

			assertNoStagedTempFiles(t, dir)
		})
	}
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

func TestWriteMergedConfigJoinsDurabilityAndPublicationFailures(t *testing.T) {
	for _, existing := range []bool{false, true} {
		t.Run(fmt.Sprint(existing), func(t *testing.T) {
			dir := t.TempDir()

			path := filepath.Join(dir, "config")
			if existing {
				require.NoError(t, clientcmd.WriteToFile(testAtomicConfig("https://original.example.test", "original"), path))
			}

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
			err := writeMergedConfigWithOps(testAtomicConfig("https://incoming.example.test", "incoming"), dir,
				func(*clientcmdapi.Config) error { return publishErr }, ops)
			require.ErrorIs(t, err, durabilityErr)
			require.ErrorIs(t, err, publishErr)
			require.ErrorIs(t, err, ErrKubeconfigPublicationFailed)
			require.NotErrorIs(t, err, ErrKubeconfigRollbackFailed)

			if existing {
				stored, err := clientcmd.LoadFromFile(path)
				require.NoError(t, err)
				require.Contains(t, stored.Contexts, "original")
			} else {
				_, err := os.Stat(path)
				require.ErrorIs(t, err, os.ErrNotExist)
			}
		})
	}
}

func TestWriteMergedConfigRollbackDoesNotRemoveRetainedCollision(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	ops := defaultAtomicWriteOps()
	install := ops.install
	retained := ""
	ops.install = func(oldpath, newpath string, before func() error) error {
		if filepath.Base(newpath) == "config" {
			return install(oldpath, newpath, before)
		}

		retained = newpath
		require.NoError(t, os.WriteFile(newpath, []byte("competitor"), 0o600))

		return os.ErrExist
	}
	publishErr := errors.New("publication failed")
	err := writeMergedConfigWithOps(testAtomicConfig("https://incoming.example.test", "incoming"), dir,
		func(*clientcmdapi.Config) error { return publishErr }, ops)
	require.ErrorIs(t, err, publishErr)
	require.ErrorIs(t, err, os.ErrExist)
	require.ErrorIs(t, err, ErrKubeconfigRollbackFailed)
	data, err := os.ReadFile(retained)
	require.NoError(t, err)
	require.Equal(t, "competitor", string(data))

	stored, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.Contains(t, stored.Contexts, "incoming")
}

func TestKubeConfigLocksUseResolvedSpellingAndHeadlampSuffix(t *testing.T) {
	root := t.TempDir()
	real := filepath.Join(root, "RealDir")
	require.NoError(t, os.Mkdir(real, 0o700))

	alias := filepath.Join(root, "alias")
	if err := os.Symlink(real, alias); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	path := filepath.Join(alias, "Config")
	resolvedDir, err := filepath.EvalSymlinks(alias)
	require.NoError(t, err)

	resolved := filepath.Join(resolvedDir, "Config")
	key, err := kubeConfigLockPath(path)
	require.NoError(t, err)
	require.Equal(t, canonicalFilePath(resolved), key)

	spelling, err := resolvedKubeConfigLockPath(path)
	require.NoError(t, err)
	require.Equal(t, resolved, spelling)

	if goruntime.GOOS == "windows" {
		require.NotEqual(t, key, spelling)
	}

	kubectlLock := resolved + ".lock"
	require.NoError(t, os.WriteFile(kubectlLock, []byte("kubectl"), 0o600))
	locked, lock, err := lockKubeConfigFile(t.Context(), path)
	require.NoError(t, err)
	require.True(t, locked)

	lockPath := lock.Path()
	require.NoError(t, lock.Unlock())
	require.Equal(t, resolved+".headlamp-lock", lockPath)

	require.NoError(t, withManagedKubeConfigReadLocks(path, DynamicCluster, func() error {
		_, err := os.Stat(resolved + ".headlamp-lock")
		return err
	}))

	data, err := os.ReadFile(kubectlLock) //nolint:gosec // Test-owned path.
	require.NoError(t, err)
	require.Equal(t, "kubectl", string(data))
}

//nolint:funlen // Verifies per-origin references and preservation across merge groups.
func TestWriteMergedConfigResolvesDistinctSymlinkOrigins(t *testing.T) {
	root := t.TempDir()
	existingDir := filepath.Join(root, "existing")

	requestDir := filepath.Join(root, "request")
	for _, dir := range []string{existingDir, requestDir} {
		require.NoError(t, os.MkdirAll(filepath.Join(dir, "nested", "inside"), 0o700))

		if err := os.Symlink(filepath.Join("nested", "inside"), filepath.Join(dir, "link")); err != nil {
			t.Skipf("symlinks are not supported here: %v", err)
		}
	}

	requestAlias := filepath.Join(root, "request-alias")
	if err := os.Symlink(requestDir, requestAlias); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	resolvedExistingDir, err := resolvedKubeconfigParent(existingDir)
	require.NoError(t, err)
	resolvedRequestDir, err := resolvedKubeconfigParent(requestAlias)
	require.NoError(t, err)

	if goruntime.GOOS != "windows" {
		resolvedExistingDir = filepath.Join(resolvedExistingDir, "nested")
		resolvedRequestDir = filepath.Join(resolvedRequestDir, "nested")
	}

	existing := testAtomicConfig("https://existing.example.test", "existing")
	existing.Clusters["cluster"].CertificateAuthority = "link/../existing-ca.pem"
	existing.AuthInfos["user"].ClientCertificate = "link/../existing-cert.pem"
	existing.Clusters["other"] = &clientcmdapi.Cluster{CertificateAuthority: "other-ca.pem"}
	existing.AuthInfos["other"] = &clientcmdapi.AuthInfo{TokenFile: "other-token"}
	existingData, err := clientcmd.Write(existing)
	require.NoError(t, err)

	request := testAtomicConfig("https://request.example.test", "request")
	request.Clusters["cluster"].CertificateAuthority = "link/../request-ca.pem"
	request.AuthInfos["user"].ClientKey = "link/../request-key.pem"
	request.AuthInfos["user"].TokenFile = "link/../request-token"
	requestOrigin := filepath.Join(requestAlias, "kubeconfig")
	request.Clusters["cluster"].LocationOfOrigin = requestOrigin
	request.AuthInfos["user"].LocationOfOrigin = requestOrigin
	request.Contexts["request"].LocationOfOrigin = requestOrigin

	existingOrigin := filepath.Join(existingDir, "config")
	merged, err := mergeWithExisting(request, existingData, existingOrigin)
	require.NoError(t, err)
	existingParent, err := resolvedKubeconfigParent(existingDir)
	require.NoError(t, err)
	require.Equal(t, filepath.Join(existingParent, "other-ca.pem"), merged.Clusters["other"].CertificateAuthority)
	require.Equal(t, filepath.Join(existingParent, "other-token"), merged.AuthInfos["other"].TokenFile)
	require.Equal(t, filepath.Join(resolvedRequestDir, "request-ca.pem"), merged.Clusters["cluster"].CertificateAuthority)
	require.Equal(t, filepath.Join(resolvedRequestDir, "request-key.pem"), merged.AuthInfos["user"].ClientKey)
	require.Equal(t, filepath.Join(resolvedRequestDir, "request-token"), merged.AuthInfos["user"].TokenFile)
	require.Equal(t, requestOrigin, merged.Clusters["cluster"].LocationOfOrigin)
	require.Equal(t, requestOrigin, merged.AuthInfos["user"].LocationOfOrigin)
	require.Equal(t, requestOrigin, merged.Contexts["request"].LocationOfOrigin)
	require.Equal(t, existingOrigin, merged.Clusters["other"].LocationOfOrigin)
	require.Equal(t, existingOrigin, merged.AuthInfos["other"].LocationOfOrigin)

	merged, err = mergeWithExisting(clientcmdapi.Config{}, existingData, existingOrigin)
	require.NoError(t, err)
	require.Equal(t, filepath.Join(resolvedExistingDir, "existing-ca.pem"),
		merged.Clusters["cluster"].CertificateAuthority)
	require.Equal(t, filepath.Join(resolvedExistingDir, "existing-cert.pem"), merged.AuthInfos["user"].ClientCertificate)
	require.Equal(t, filepath.Join(existingParent, "other-ca.pem"), merged.Clusters["other"].CertificateAuthority)
}

func TestWriteMergedConfigPreservesRelativeMergeOrigins(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	original := testAtomicConfig("https://original.example.test", "original")
	original.Clusters["cluster"].CertificateAuthority = "existing-ca.pem"
	original.AuthInfos["user"].ClientCertificate = "existing-cert.pem"
	require.NoError(t, clientcmd.WriteToFile(original, path))

	incoming := testAtomicConfig("https://incoming.example.test", "incoming")
	incoming.Clusters["cluster"].CertificateAuthority = "incoming-ca.pem"
	incoming.AuthInfos["user"].ClientKey = "incoming-key.pem"
	require.NoError(t, WriteToFile(incoming, dir))

	stored, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	resolvedDir := macOSFixturePath(t, dir)
	require.Equal(t, filepath.Join(resolvedDir, "incoming-ca.pem"), stored.Clusters["cluster"].CertificateAuthority)
	require.Equal(t, filepath.Join(resolvedDir, "incoming-key.pem"), stored.AuthInfos["user"].ClientKey)
	require.Empty(t, stored.AuthInfos["user"].ClientCertificate)
	require.Equal(t, "incoming-ca.pem", incoming.Clusters["cluster"].CertificateAuthority)
	require.Equal(t, "incoming-key.pem", incoming.AuthInfos["user"].ClientKey)
}

//nolint:funlen // Covers restore, removal, rotation, and rollback-error branches.
func TestWriteMergedConfigPublicationRollback(t *testing.T) {
	publishErr := errors.New("publish failed")
	kubeconfigPublishCollisionError := fmt.Errorf("%w: collision", ErrKubeconfigEntryExists)

	t.Run("does not clobber a file created during first import staging", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "config")
		replacement := testAtomicConfig("https://replacement.example.test", "replacement")
		ops := defaultAtomicWriteOps()
		ops.write = func(file *os.File, data []byte) (int, error) {
			require.NoError(t, clientcmd.WriteToFile(replacement, path))

			return file.Write(data)
		}

		published := false
		err := writeMergedConfigWithOps(
			testAtomicConfig("https://uploaded.example.test", "uploaded"),
			dir,
			func(*clientcmdapi.Config) error {
				published = true

				return nil
			},
			ops,
		)
		require.ErrorIs(t, err, ErrKubeconfigEntryExists)
		require.False(t, published)

		loaded, err := clientcmd.LoadFromFile(path)
		require.NoError(t, err)
		require.Equal(t, "https://replacement.example.test", loaded.Clusters["cluster"].Server)
		require.Contains(t, loaded.Contexts, "replacement")
		require.NotContains(t, loaded.Contexts, "uploaded")
		assertNoStagedTempFiles(t, dir)
	})

	t.Run("does not adopt a replacement created after no-clobber installation", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "config")
		replacement := testAtomicConfig("https://replacement.example.test", "replacement")
		ops := defaultAtomicWriteOps()
		ops.install = func(oldpath, newpath string, beforeInstall func() error) error {
			if err := beforeInstall(); err != nil {
				return err
			}

			if err := os.Rename(oldpath, newpath); err != nil {
				return err
			}

			require.NoError(t, os.Remove(newpath))

			return clientcmd.WriteToFile(replacement, newpath)
		}

		published := false
		err := writeMergedConfigWithOps(
			testAtomicConfig("https://uploaded.example.test", "uploaded"),
			dir,
			func(*clientcmdapi.Config) error {
				published = true

				return nil
			},
			ops,
		)
		require.ErrorContains(t, err, "changed during")
		require.False(t, published)

		loaded, err := clientcmd.LoadFromFile(path)
		require.NoError(t, err)
		require.Equal(t, "https://replacement.example.test", loaded.Clusters["cluster"].Server)
		require.Contains(t, loaded.Contexts, "replacement")
		require.NotContains(t, loaded.Contexts, "uploaded")
		assertNoStagedTempFiles(t, dir)
	})

	t.Run("rejects a symlink substitution of the staged inode", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "config")
		ops := defaultAtomicWriteOps()
		ops.install = func(oldpath, newpath string, beforeInstall func() error) error {
			alternate := oldpath + ".inode"
			require.NoError(t, os.Link(oldpath, alternate))
			t.Cleanup(func() { _ = os.Remove(alternate) })
			require.NoError(t, os.Remove(oldpath))

			if err := os.Symlink(alternate, oldpath); err != nil {
				t.Skipf("symlinks are not supported here: %v", err)
			}

			return beforeInstall()
		}

		err := writeMergedConfigWithOps(
			testAtomicConfig("https://uploaded.example.test", "uploaded"),
			dir,
			nil,
			ops,
		)
		require.ErrorContains(t, err, "became a symlink")

		_, statErr := os.Stat(path)
		require.ErrorIs(t, statErr, os.ErrNotExist)
	})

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

	t.Run("marks publication failure when rollback sync also fails", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "config")
		require.NoError(t, clientcmd.WriteToFile(
			testAtomicConfig("https://original.example.test", "original"), path,
		))

		ops := defaultAtomicWriteOps()
		directorySyncs := 0
		rollbackSyncErr := errors.New("rollback directory sync failed")
		ops.syncDirectory = func(string) error {
			directorySyncs++

			if directorySyncs == 2 {
				return rollbackSyncErr
			}

			return nil
		}

		err := writeMergedConfigWithOps(
			testAtomicConfig("https://uploaded.example.test", "uploaded"),
			dir,
			func(*clientcmdapi.Config) error { return kubeconfigPublishCollisionError },
			ops,
		)
		require.ErrorIs(t, err, ErrKubeconfigPublicationFailed)
		require.ErrorIs(t, err, kubeconfigPublishCollisionError)
		require.ErrorIs(t, err, ErrKubeconfigCommitted)
		require.ErrorIs(t, err, rollbackSyncErr)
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

	t.Run("preserves a replacement created during rollback retention", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "config")
		replacement := testAtomicConfig("https://replacement.example.test", "replacement")
		ops := defaultAtomicWriteOps()
		install := ops.install
		installCalls := 0
		ops.install = func(oldPath, newPath string, beforeInstall func() error) error {
			installCalls++

			if err := install(oldPath, newPath, beforeInstall); err != nil {
				return err
			}

			if installCalls == 2 {
				require.NoError(t, clientcmd.WriteToFile(replacement, path))
			}

			return nil
		}

		err := writeMergedConfigWithOps(
			testAtomicConfig("https://uploaded.example.test", "uploaded"),
			dir,
			func(*clientcmdapi.Config) error { return publishErr },
			ops,
		)
		require.ErrorIs(t, err, publishErr)

		loaded, loadErr := clientcmd.LoadFromFile(path)
		require.NoError(t, loadErr)
		require.Equal(t, "https://replacement.example.test", loaded.Clusters["cluster"].Server)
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
			require.ErrorContains(t, err, "changed during")

			after, err := clientcmd.LoadFromFile(path)
			require.NoError(t, err)
			require.Equal(t, "https://replacement.example.test", after.Clusters["cluster"].Server)
			require.Contains(t, after.Contexts, "replacement")
			require.NotContains(t, after.Contexts, "uploaded")
		})
	}

	t.Run("does not roll back a replacement created during rollback staging", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "config")
		require.NoError(t, clientcmd.WriteToFile(
			testAtomicConfig("https://original.example.test", "original"), path,
		))

		replacement := testAtomicConfig("https://replacement.example.test", "replacement")
		ops := defaultAtomicWriteOps()
		syncCalls := 0
		ops.sync = func(file *os.File) error {
			syncCalls++

			if err := file.Sync(); err != nil {
				return err
			}

			if syncCalls == 3 {
				require.NoError(t, os.Remove(path))
				require.NoError(t, clientcmd.WriteToFile(replacement, path))
			}

			return nil
		}

		err := writeMergedConfigWithOps(
			testAtomicConfig("https://uploaded.example.test", "uploaded"),
			dir,
			func(*clientcmdapi.Config) error { return publishErr },
			ops,
		)
		require.ErrorIs(t, err, publishErr)
		require.ErrorContains(t, err, "changed during")

		after, err := clientcmd.LoadFromFile(path)
		require.NoError(t, err)
		require.Equal(t, "https://replacement.example.test", after.Clusters["cluster"].Server)
		require.Contains(t, after.Contexts, "replacement")
		require.NotContains(t, after.Contexts, "uploaded")
		assertNoStagedTempFiles(t, dir)
	})

	t.Run("joins rollback remove error on publish failure", func(t *testing.T) {
		dir := t.TempDir()
		ops := defaultAtomicWriteOps()
		removeErr := errors.New("remove failed")
		ops.remove = func(string) error { return removeErr }

		err := writeMergedConfigWithOps(
			testAtomicConfig("https://uploaded.example.test", "uploaded"),
			dir,
			func(*clientcmdapi.Config) error { return publishErr },
			ops,
		)
		require.ErrorIs(t, err, publishErr)
		require.ErrorIs(t, err, removeErr)
	})
}
