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
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/stretchr/testify/require"
)

func readFile(t *testing.T, path string) string {
	t.Helper()

	data, err := os.ReadFile(filepath.Clean(path))
	require.NoError(t, err)

	return string(data)
}

func TestAtomicWriteFileReplacesContent(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")

	require.NoError(t, os.WriteFile(path, []byte("old"), 0o600))
	require.NoError(t, atomicWriteFile(path, []byte("new")))

	require.Equal(t, "new", readFile(t, path))

	// No temporary file is left behind.
	entries, err := os.ReadDir(dir)
	require.NoError(t, err)
	require.Len(t, entries, 1)
}

func TestAtomicWriteFileCreatesFileAndDirectory(t *testing.T) {
	path := filepath.Join(t.TempDir(), "sub", "config")

	require.NoError(t, atomicWriteFile(path, []byte("new")))
	require.Equal(t, "new", readFile(t, path))

	if runtime.GOOS != "windows" {
		info, err := os.Stat(path)
		require.NoError(t, err)
		require.Equal(t, os.FileMode(0o600), info.Mode().Perm())
	}
}

func TestAtomicWriteFileKeepsExistingMode(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("file modes are not preserved on Windows")
	}

	path := filepath.Join(t.TempDir(), "config")

	require.NoError(t, os.WriteFile(path, []byte("old"), 0o600))
	require.NoError(t, os.Chmod(path, 0o640)) //nolint:gosec // Test of mode preservation; not external input.
	require.NoError(t, atomicWriteFile(path, []byte("new")))

	info, err := os.Stat(path)
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0o640), info.Mode().Perm())
}

func TestAtomicWriteFileFollowsSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("creating symlinks needs privileges on Windows")
	}

	dir := t.TempDir()
	realPath := filepath.Join(dir, "real", "config")
	link := filepath.Join(dir, "link")

	require.NoError(t, os.MkdirAll(filepath.Dir(realPath), 0o750))
	require.NoError(t, os.WriteFile(realPath, []byte("old"), 0o600))
	require.NoError(t, os.Symlink(realPath, link))

	require.NoError(t, atomicWriteFile(link, []byte("new")))

	info, err := os.Lstat(link)
	require.NoError(t, err)
	require.NotZero(t, info.Mode()&os.ModeSymlink, "the symlink must be kept")
	require.Equal(t, "new", readFile(t, realPath))
}

func TestAtomicWriteFileFailureKeepsOriginal(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("needs a non-root user on a platform enforcing directory permissions")
	}

	dir := t.TempDir()
	path := filepath.Join(dir, "config")

	require.NoError(t, os.WriteFile(path, []byte("old"), 0o600))

	// A directory that can't be written to makes creating the temporary file
	// fail, as running out of space would for the write.
	require.NoError(t, os.Chmod(dir, 0o500))       //nolint:gosec // Makes the directory unwritable to force a failure.
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) }) //nolint:gosec // Restores access so the directory can be removed.

	require.Error(t, atomicWriteFile(path, []byte("new")))
	require.Equal(t, "old", readFile(t, path))
}

func TestAtomicWriteFileRefusesReadOnlyFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")

	require.NoError(t, os.WriteFile(path, []byte("old"), 0o600))
	require.NoError(t, os.Chmod(path, 0o400))

	require.ErrorIs(t, atomicWriteFile(path, []byte("new")), os.ErrPermission)
	require.Equal(t, "old", readFile(t, path))
}
