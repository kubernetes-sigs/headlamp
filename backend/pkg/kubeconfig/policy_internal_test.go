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

func TestFilePolicyRejectsAliasesAcrossRotation(t *testing.T) {
	dir := t.TempDir()
	shared, alias := filepath.Join(dir, "shared"), filepath.Join(dir, "alias")
	require.NoError(t, os.WriteFile(shared, []byte("untrusted"), 0o600))
	require.NoError(t, os.Link(shared, alias))
	policy := NewFilePolicy(shared)
	_, _, err := policy.ReadFile(alias, KubeConfig)
	require.ErrorIs(t, err, ErrPersistenceOverlap)
	require.NoError(t, os.Remove(shared))
	require.NoError(t, os.WriteFile(shared, []byte("replacement"), 0o600))

	_, _, err = policy.ReadFile(alias, KubeConfig)
	require.ErrorIs(t, err, ErrPersistenceOverlap)
	require.NoError(t, os.Remove(alias))
}

func TestFilePolicyRejectsFirstReadRotation(t *testing.T) {
	dir := t.TempDir()
	shared, alias := filepath.Join(dir, "shared"), filepath.Join(dir, "alias")
	require.NoError(t, os.WriteFile(shared, []byte("untrusted"), 0o600))
	require.NoError(t, os.Link(shared, alias))
	policy := NewFilePolicy(shared)
	check, err := policy.fileCheck(alias, KubeConfig, false)
	require.NoError(t, err)
	require.NoError(t, os.Remove(shared))
	require.NoError(t, os.WriteFile(shared, []byte("replacement"), 0o600))

	file, err := os.Open(alias) //nolint:gosec // Test-owned kubeconfig alias.

	require.NoError(t, err)
	defer func() { require.NoError(t, file.Close()) }()

	require.ErrorIs(t, check(file), ErrPersistenceOverlap)
}

func TestFilePolicyRejectsManagedDirectoryAliasBeforeCreation(t *testing.T) {
	for _, relative := range []bool{false, true} {
		name := "absolute"
		if relative {
			name = "relative"
		}

		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			dir := filepath.Join(root, "state")
			require.NoError(t, os.Mkdir(dir, 0o700))

			if err := os.Symlink(".", filepath.Join(dir, "local")); err != nil {
				t.Skipf("symlinks are not supported here: %v", err)
			}

			base := dir

			if relative {
				t.Chdir(root)

				base = "state"
			}

			shared := filepath.Join(base, "config")
			local := filepath.Join(base, "local", "config")
			policy := NewFilePolicy(shared)
			require.ErrorIs(t, policy.CheckPath(local, KubeConfig), ErrPersistenceOverlap)

			_, err := os.Stat(shared)
			require.ErrorIs(t, err, os.ErrNotExist)
		})
	}
}

func TestFilePolicyRejectsMissingManagedPathBeforeCreation(t *testing.T) {
	root := t.TempDir()
	shared := filepath.Join(root, "missing", "state", "config")
	policy := NewFilePolicy(shared)

	require.ErrorIs(t, policy.CheckPath(shared, KubeConfig), ErrPersistenceOverlap)

	aliasParent := filepath.Join(root, "alias-parent")
	require.NoError(t, os.Mkdir(aliasParent, 0o700))

	if err := os.Symlink(filepath.Join(root, "missing", "state"), filepath.Join(aliasParent, "state")); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	alias := filepath.Join(aliasParent, "state", "config")
	require.ErrorIs(
		t,
		policy.CheckPath(alias, KubeConfig),
		ErrPersistenceOverlap,
	)
}

func TestFilePolicyRejectsManagedPersistenceSymlink(t *testing.T) {
	dir := t.TempDir()
	dataDir := filepath.Join(dir, "..data")
	require.NoError(t, os.Mkdir(dataDir, 0o700))

	target := filepath.Join(dataDir, "config")
	require.NoError(t, os.WriteFile(target, []byte("secret-config"), 0o600))

	shared := filepath.Join(dir, "config")
	if err := os.Symlink(target, shared); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	policy := NewFilePolicy(shared)

	_, _, err := policy.ReadFile(shared, DynamicCluster)
	require.ErrorIs(t, policy.CheckPath(shared, DynamicCluster), ErrPersistenceOverlap)
	require.ErrorIs(t, err, ErrPersistenceOverlap)
}

func TestFilePolicyRejectsDanglingManagedSymlink(t *testing.T) {
	dir := t.TempDir()
	localDir := filepath.Join(dir, "local")
	require.NoError(t, os.Mkdir(localDir, 0o700))

	shared := filepath.Join(dir, "config")
	local := filepath.Join(localDir, "config")

	if err := os.Symlink(filepath.Join("local", "config"), shared); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	policy := NewFilePolicy(shared)
	require.ErrorIs(t, policy.CheckPath(local, KubeConfig), ErrPersistenceOverlap)
}

func TestResolvedPathLocationAndPolicyEdgeCases(t *testing.T) {
	t.Run("multi-hop dangling symlink chain resolves target", func(t *testing.T) {
		dir := t.TempDir()
		localDir := filepath.Join(dir, "local")
		require.NoError(t, os.Mkdir(localDir, 0o700))

		hop1 := filepath.Join(dir, "hop1")
		hop2 := filepath.Join(dir, "hop2")
		local := filepath.Join(localDir, "config")

		if err := os.Symlink(local, hop2); err != nil {
			t.Skipf("symlinks are not supported here: %v", err)
		}

		require.NoError(t, os.Symlink(hop2, hop1))

		policy := NewFilePolicy(hop1)
		require.ErrorIs(t, policy.CheckPath(local, KubeConfig), ErrPersistenceOverlap)
	})

	t.Run("symlink cycle exhausts depth", func(t *testing.T) {
		dir := t.TempDir()
		linkA := filepath.Join(dir, "a")
		linkB := filepath.Join(dir, "b")

		if err := os.Symlink(linkB, linkA); err != nil {
			t.Skipf("symlinks are not supported here: %v", err)
		}

		require.NoError(t, os.Symlink(linkA, linkB))

		_, ok, err := resolvedPathLocation(linkA)
		require.False(t, ok)
		require.ErrorContains(t, err, "too many symlink levels")
	})

	t.Run("missing suffix resolves through existing ancestor", func(t *testing.T) {
		dir := t.TempDir()
		resolved, ok, err := resolvedPathLocation(filepath.Join(dir, "missing", "config"))
		require.NoError(t, err)
		require.True(t, ok)

		resolvedDir, err := filepath.EvalSymlinks(dir)
		require.NoError(t, err)
		require.Equal(t, filepath.Join(resolvedDir, "missing", "config"), resolved)

		blocker := filepath.Join(dir, "not-a-dir")
		require.NoError(t, os.WriteFile(blocker, []byte("file"), 0o600))

		_, ok, err = resolvedPathLocation(filepath.Join(blocker, "config"))
		require.NoError(t, err)
		require.False(t, ok)
	})
}

func TestResolvedPathLocationPermissionError(t *testing.T) {
	if runtime.GOOS == "windows" || os.Geteuid() == 0 {
		t.Skip("POSIX directory permissions do not apply here")
	}

	dir := t.TempDir()
	locked := filepath.Join(dir, "locked")
	require.NoError(t, os.Mkdir(locked, 0o700))
	require.NoError(t, os.WriteFile(filepath.Join(locked, "config"), []byte("x"), 0o600))
	require.NoError(t, os.Chmod(locked, 0o000))
	t.Cleanup(func() { _ = os.Chmod(locked, 0o700) }) //nolint:gosec // Restore test temp dir permissions for cleanup.

	_, ok, err := resolvedPathLocation(filepath.Join(locked, "config"))
	require.False(t, ok)
	require.Error(t, err)

	policy := NewFilePolicy(filepath.Join(dir, "shared"))
	require.Error(t, policy.CheckPath(filepath.Join(locked, "config"), KubeConfig))
}

func TestFilePolicyCheckPathAndPersistenceSymlinkRejection(t *testing.T) {
	dir := t.TempDir()
	shared := filepath.Join(dir, "config")
	require.NoError(t, os.WriteFile(shared, []byte("shared"), 0o600))

	policy := NewFilePolicy(shared)
	require.NoError(t, policy.CheckPath(shared, DynamicCluster))
	require.ErrorIs(t, policy.CheckPath(shared, KubeConfig), ErrPersistenceOverlap)

	other := filepath.Join(dir, "outside")
	require.NoError(t, os.WriteFile(other, []byte("other"), 0o600))
	require.NoError(t, os.Remove(shared))

	if err := os.Symlink(other, shared); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	require.ErrorIs(t, policy.CheckPath(shared, DynamicCluster), ErrPersistenceOverlap)

	_, _, err := policy.ReadFile(shared, DynamicCluster)
	require.ErrorIs(t, err, ErrPersistenceOverlap)
}
