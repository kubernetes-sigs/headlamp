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
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
	"os"
	"path/filepath"
	"testing"
)

func testAtomicConfig(server, contextName string) clientcmdapi.Config {
	return clientcmdapi.Config{
		Clusters:  map[string]*clientcmdapi.Cluster{"cluster": {Server: server}},
		AuthInfos: map[string]*clientcmdapi.AuthInfo{"user": {Token: "token"}},
		Contexts:  map[string]*clientcmdapi.Context{contextName: {Cluster: "cluster", AuthInfo: "user"}},
	}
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
