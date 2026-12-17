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
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestFilePolicyBoundsIdentityHandlesAndFailsClosed(t *testing.T) {
	root := t.TempDir()
	managed, alias := filepath.Join(root, "managed"), filepath.Join(root, "alias")
	administrator := filepath.Join(root, "administrator")

	require.NoError(t, os.WriteFile(managed, []byte("initial"), 0o600))
	require.NoError(t, os.Link(managed, alias))
	policy := NewFilePolicy(managed)
	require.NoError(t, policy.CheckPath(managed, DynamicCluster))

	for i := range maxManagedSnapshotHistory + 2 {
		require.NoError(t, os.Remove(managed))
		require.NoError(t, os.WriteFile(managed, []byte{byte(i)}, 0o600))
		require.NoError(t, policy.CheckPath(managed, DynamicCluster))
	}

	value, ok := policy.managedHistory.Load(rejectedPathKey(managed))
	require.True(t, ok)

	history := value.(*managedSnapshotHistory)

	t.Cleanup(func() { closeManagedHistory(history) })
	require.Len(t, history.snapshot, maxManagedSnapshotHistory)
	require.True(t, history.saturated)
	assertManagedHistoryHandles(t, history.snapshot)

	require.NoError(t, policy.CheckPath(managed, DynamicCluster))
	_, _, err := policy.ReadFile(alias, KubeConfig)
	require.ErrorIs(t, err, ErrPersistenceOverlap)
	require.NoError(t, os.WriteFile(administrator, []byte("unrecognized"), 0o600))
	_, _, err = policy.ReadFile(administrator, KubeConfig)
	require.ErrorIs(t, err, ErrPersistenceHistoryLimit)
}

func TestFilePolicyBoundsIdentityHandlesAcrossNormalEditsAndRotations(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	require.NoError(t, os.WriteFile(managed, []byte("initial"), 0o600))
	policy := NewFilePolicy(managed)
	require.NoError(t, policy.CheckPath(managed, DynamicCluster))

	value, ok := policy.managedHistory.Load(rejectedPathKey(managed))
	require.True(t, ok)

	history := value.(*managedSnapshotHistory)

	t.Cleanup(func() { closeManagedHistory(history) })

	repeatManagedRead(t, policy, managed)

	require.Len(t, history.snapshot, 1)
	first := history.snapshot[0]

	for i := range maxManagedSnapshotHistory + 8 {
		staged := filepath.Join(dir, "staged")
		require.NoError(t, os.WriteFile(staged, []byte{byte(i)}, 0o600))
		require.NoError(t, os.Rename(staged, managed))

		data, _, err := policy.ReadFile(managed, DynamicCluster)
		require.NoError(t, err)
		require.Equal(t, []byte{byte(i)}, data)
	}

	require.Len(t, history.snapshot, maxManagedSnapshotHistory)
	require.True(t, history.saturated)
	require.True(t, os.SameFile(first.info, history.snapshot[0].info))
	require.Same(t, first.reference, history.snapshot[0].reference)
	assertManagedHistoryHandles(t, history.snapshot)
}

func closeManagedHistory(history *managedSnapshotHistory) {
	for _, snapshot := range history.snapshot {
		if snapshot.reference != nil {
			_ = snapshot.reference.Close()
		}
	}
}

func assertManagedHistoryHandles(t *testing.T, snapshots []managedFileSnapshot) {
	t.Helper()

	opened := make(map[*os.File]struct{})

	for _, snapshot := range snapshots {
		require.NotNil(t, snapshot.info)

		if runtime.GOOS == "windows" {
			require.Nil(t, snapshot.reference)
			require.True(t, os.SameFile(snapshot.info, snapshot.info))

			continue
		}

		require.NotNil(t, snapshot.reference)
		_, duplicate := opened[snapshot.reference]
		require.False(t, duplicate)

		opened[snapshot.reference] = struct{}{}
		info, err := snapshot.reference.Stat()
		require.NoError(t, err)
		require.True(t, os.SameFile(snapshot.info, info))
	}

	if runtime.GOOS != "windows" {
		require.Len(t, opened, len(snapshots))
	}
}

func repeatManagedRead(t *testing.T, policy *FilePolicy, managed string) {
	t.Helper()

	for range 20 {
		require.NoError(t, os.WriteFile(managed, []byte("normal in-place edit"), 0o600))
		data, _, err := policy.ReadFile(managed, DynamicCluster)
		require.NoError(t, err)
		require.Equal(t, []byte("normal in-place edit"), data)
	}
}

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

func TestFilePolicyRetainsManagedIdentityAcrossUnlinkedRotations(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	administrator := filepath.Join(dir, "administrator")

	require.NoError(t, os.WriteFile(managed, []byte("managed"), 0o600))

	policy := NewFilePolicy(managed)
	require.NoError(t, policy.CheckPath(managed, DynamicCluster))
	initial, err := os.Stat(managed)
	require.NoError(t, err)
	require.True(t, os.SameFile(initial, initial))

	value, ok := policy.managedHistory.Load(rejectedPathKey(managed))
	require.True(t, ok)

	history := value.(*managedSnapshotHistory)

	t.Cleanup(func() { closeManagedHistory(history) })

	for range 8 {
		require.NoError(t, os.Remove(managed))
		require.NoError(t, os.WriteFile(administrator, []byte("administrator"), 0o600))
		data, _, err := policy.ReadFile(administrator, KubeConfig)
		require.NoError(t, err)
		require.Equal(t, []byte("administrator"), data)
		require.NoError(t, os.Remove(administrator))
		require.NoError(t, os.WriteFile(managed, []byte("replacement"), 0o600))
		require.NoError(t, policy.CheckPath(managed, DynamicCluster))
	}

	require.True(t, os.SameFile(initial, history.snapshot[0].info))
	// The intervening missing-path snapshots have no file to retain.
	assertManagedHistoryHandles(t, history.snapshot[:1])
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

func TestFilePolicyRejectsIntermediateManagedDescriptorAfterRotation(t *testing.T) {
	dir := t.TempDir()
	managed, middle, alias := filepath.Join(dir, "managed"), filepath.Join(dir, "middle"), filepath.Join(dir, "alias")
	require.NoError(t, os.WriteFile(managed, []byte("initial"), 0o600))
	require.NoError(t, os.WriteFile(middle, []byte("middle"), 0o600))
	require.NoError(t, os.Link(middle, alias))

	policy := NewFilePolicy(managed)
	check, err := policy.fileCheck(alias, KubeConfig, false)
	require.NoError(t, err)

	require.NoError(t, os.Remove(managed))
	require.NoError(t, os.Rename(middle, managed))
	// Another check observes B while it is managed; B must not become trusted
	// just because C replaces it before the open descriptor is checked.
	observer, err := policy.fileCheck(filepath.Join(dir, "other"), KubeConfig, false)
	require.NoError(t, err)
	other, err := os.Create(filepath.Join(dir, "other")) //nolint:gosec // Test-owned path.

	require.NoError(t, err)
	defer func() { require.NoError(t, other.Close()) }()

	require.NoError(t, observer(other))

	file, err := os.Open(alias) //nolint:gosec // Test-owned alias.

	require.NoError(t, err)
	defer func() { require.NoError(t, file.Close()) }()

	require.NoError(t, os.Remove(managed))
	require.NoError(t, os.WriteFile(managed, []byte("final"), 0o600))
	require.ErrorIs(t, check(file), ErrPersistenceOverlap)
	require.True(t, policy.Rejected(alias))
}

func TestFilePolicyRejectsConsecutiveManagedRotations(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	original := filepath.Join(dir, "original")
	alias := filepath.Join(dir, "alias")

	require.NoError(t, os.WriteFile(managed, []byte("original"), 0o600))
	require.NoError(t, os.WriteFile(alias, []byte("administrator"), 0o600))

	policy := NewFilePolicy(managed)
	check, err := policy.fileCheck(alias, KubeConfig, false)
	require.NoError(t, err)
	file, err := os.Open(alias) //nolint:gosec // Test-owned administrator file.

	require.NoError(t, err)
	defer func() { require.NoError(t, file.Close()) }()

	require.NoError(t, os.Rename(managed, original))
	require.NoError(t, os.WriteFile(managed, []byte("replacement"), 0o600))
	require.NoError(t, check(file))
	require.False(t, policy.Rejected(alias))

	require.NoError(t, os.Remove(managed))
	require.NoError(t, os.Rename(original, managed))
	require.NoError(t, check(file))

	fresh, err := policy.fileCheck(alias, KubeConfig, false)
	require.NoError(t, err)
	require.NoError(t, fresh(file))
}

func TestFilePolicyRechecksResolvedOriginAfterOpen(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	other := filepath.Join(dir, "other")
	alias := filepath.Join(dir, "alias")

	require.NoError(t, os.WriteFile(managed, []byte("managed"), 0o600))
	require.NoError(t, os.WriteFile(other, []byte("other"), 0o600))

	if err := os.Symlink(other, alias); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	policy := NewFilePolicy(managed)
	check, err := policy.fileCheck(alias, KubeConfig, false)
	require.NoError(t, err)
	file, err := os.Open(alias) //nolint:gosec // Test-owned administrator alias.

	require.NoError(t, err)
	defer func() { require.NoError(t, file.Close()) }()

	require.NoError(t, os.Remove(alias))
	require.NoError(t, os.Symlink(managed, alias))
	require.ErrorIs(t, check(file), ErrPersistenceOverlap)
	require.True(t, policy.Rejected(alias))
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

func TestFilePolicyRejectsManagedDirectoryRetarget(t *testing.T) {
	initialDir := t.TempDir()
	trustedDir := t.TempDir()
	trustedPath := filepath.Join(trustedDir, "config")
	require.NoError(t, os.WriteFile(trustedPath, []byte("administrator"), 0o600))

	managedDir := filepath.Join(t.TempDir(), "state")
	if err := os.Symlink(initialDir, managedDir); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	managedPath := filepath.Join(managedDir, "config")
	policy := NewFilePolicy(managedPath)
	require.NoError(t, policy.SetAdministratorPaths(trustedPath))
	require.NoError(t, policy.CheckPath(managedPath, DynamicCluster))

	require.NoError(t, os.Remove(managedDir))
	require.NoError(t, os.Symlink(trustedDir, managedDir))

	require.ErrorIs(t, policy.CheckPath(managedPath, DynamicCluster), ErrPersistenceOverlap)

	_, _, err := policy.ReadFile(managedPath, DynamicCluster)
	require.ErrorIs(t, err, ErrPersistenceOverlap)
}

func TestFilePolicyAllowsBenignAdministratorParentTraversal(t *testing.T) {
	root := t.TempDir()
	trustedDir := filepath.Join(root, "trusted")
	nestedDir := filepath.Join(trustedDir, "nested")
	require.NoError(t, os.MkdirAll(nestedDir, 0o700))

	link := filepath.Join(root, "link")
	if err := os.Symlink(nestedDir, link); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	traversalPath := link + string(os.PathSeparator) + ".." + string(os.PathSeparator) + "config"
	policy := NewFilePolicy(filepath.Join(root, "managed", "config"))
	require.NoError(t, policy.SetAdministratorPaths(traversalPath))
	require.NoError(t, policy.CheckPath(filepath.Join(root, "managed", "config"), DynamicCluster))
}

func TestFilePolicyAllowsRelativeAdministratorPathWithParentTraversal(t *testing.T) {
	root := t.TempDir()
	require.NoError(t, os.Mkdir(filepath.Join(root, "nested"), 0o700))
	administrator := filepath.Join(root, "config")
	require.NoError(t, os.WriteFile(administrator, []byte("trusted"), 0o600))
	t.Chdir(root)

	policy := NewFilePolicy(filepath.Join(root, "managed", "config"))
	require.NoError(t, policy.SetAdministratorPaths(
		"nested"+string(os.PathSeparator)+".."+string(os.PathSeparator)+"config",
	))

	data, _, err := policy.ReadFile(
		"nested"+string(os.PathSeparator)+".."+string(os.PathSeparator)+"config",
		KubeConfig,
	)
	require.NoError(t, err)
	require.Equal(t, []byte("trusted"), data)
}

func TestFilePolicyRejectsManagedAliasThroughRelativeSymlinkTarget(t *testing.T) {
	root := t.TempDir()
	trustedDir := filepath.Join(root, "trusted")
	nestedDir := filepath.Join(trustedDir, "nested")
	require.NoError(t, os.MkdirAll(nestedDir, 0o700))

	link := filepath.Join(root, "link")
	if err := os.Symlink(nestedDir, link); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	administrator := filepath.Join(root, "administrator")
	target := "link" + string(os.PathSeparator) + ".." + string(os.PathSeparator) + "config"

	if err := os.Symlink(target, administrator); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	storedTarget, err := os.Readlink(administrator)
	require.NoError(t, err)

	if !hasParentPathComponent(storedTarget) {
		t.Skip("the platform normalized the parent component from the symlink target")
	}

	managed := filepath.Join(trustedDir, "config")
	policy := NewFilePolicy(managed)
	require.NoError(t, policy.SetAdministratorPaths(administrator))

	require.ErrorIs(t, policy.CheckPath(managed, DynamicCluster), ErrPersistenceOverlap)
	_, statErr := os.Stat(managed)
	require.ErrorIs(t, statErr, os.ErrNotExist)
}

func TestResolveExistingAncestorStripsTrailingPathSeparators(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "target")
	require.NoError(t, os.Mkdir(target, 0o700))

	link := filepath.Join(root, "link")
	if err := os.Symlink(target, link); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	path := link + string(os.PathSeparator) + string(os.PathSeparator) +
		"missing" + strings.Repeat(string(os.PathSeparator), 2)

	resolved, err := resolveExistingAncestor(path)
	require.NoError(t, err)
	canonicalTarget, err := filepath.EvalSymlinks(target)
	require.NoError(t, err)
	require.Equal(t, filepath.Join(canonicalTarget, "missing"), resolved)
}

func TestFilePolicyAllowsBenignRelativeAdministratorSymlink(t *testing.T) {
	root := t.TempDir()
	administratorDir := filepath.Join(root, ".kube")
	dataDir := filepath.Join(root, "configs")

	require.NoError(t, os.MkdirAll(administratorDir, 0o700))
	require.NoError(t, os.MkdirAll(dataDir, 0o700))

	administratorTarget := filepath.Join(dataDir, "kubeconfig")
	require.NoError(t, os.WriteFile(administratorTarget, []byte("trusted-config"), 0o600))

	administrator := filepath.Join(administratorDir, "config")
	if err := os.Symlink(
		filepath.Join("..", "configs", "kubeconfig"),
		administrator,
	); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	managed := filepath.Join(root, "managed", "config")
	policy := NewFilePolicy(managed)
	require.NoError(t, policy.SetAdministratorPaths(administrator))

	data, _, err := policy.ReadFile(administrator, KubeConfig)
	require.NoError(t, err)
	require.Equal(t, []byte("trusted-config"), data)
	require.NoError(t, policy.CheckPath(managed, DynamicCluster))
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

func TestFilePolicyCheckPathsContinuesAfterDanglingPath(t *testing.T) {
	root := t.TempDir()
	managed := filepath.Join(root, "managed")
	alias := filepath.Join(root, "alias")
	dangling := filepath.Join(root, "dangling")

	require.NoError(t, os.WriteFile(managed, []byte("managed"), 0o600))

	if err := os.Symlink(filepath.Join(root, "missing"), dangling); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	require.NoError(t, os.Symlink(managed, alias))

	policy := NewFilePolicy(managed)
	err := policy.CheckPaths(
		strings.Join([]string{dangling, alias}, string(os.PathListSeparator)),
		KubeConfig,
	)
	require.ErrorIs(t, err, ErrPersistenceOverlap)
	require.True(t, policy.Rejected(alias))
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

func TestFilePolicyPreservesUnixBackslashFilenameCharacter(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("backslash is a path separator on Windows")
	}

	root := t.TempDir()
	nestedDir := filepath.Join(root, "nested")
	require.NoError(t, os.MkdirAll(nestedDir, 0o700))

	link := filepath.Join(root, "link")
	require.NoError(t, os.Symlink(nestedDir, link))

	administrator := filepath.Join(root, "administrator")
	require.NoError(t, os.Symlink(`link/../state\tenant/config`, administrator))

	managed := filepath.Join(root, `state\tenant`, "config")
	policy := NewFilePolicy(managed)
	require.NoError(t, policy.SetAdministratorPaths(administrator))

	require.ErrorIs(t, policy.CheckPath(managed, DynamicCluster), ErrPersistenceOverlap)
	require.NoError(t, policy.CheckPath(filepath.Join(root, "state", "tenant", "config"), DynamicCluster))
}
