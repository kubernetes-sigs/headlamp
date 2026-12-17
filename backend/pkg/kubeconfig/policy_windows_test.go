//go:build windows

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
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestWindowsQuotedKubeConfigPathListParsing(t *testing.T) {
	dir := t.TempDir()
	first := filepath.Join(dir, "first;config")
	second := filepath.Join(dir, "second config;entry")
	missing := filepath.Join(dir, "missing;config")
	quoted := func(path string) string { return `"` + path + `"` }
	list := strings.Join([]string{quoted(first), quoted(missing), quoted(second)}, ";")
	require.NoError(t, os.WriteFile(first, []byte("config"), 0o600))
	require.NoError(t, os.WriteFile(second, []byte("config"), 0o600))
	require.Equal(t, []string{first, missing, second}, splitKubeConfigPath(list))
	require.Equal(t, []string{`C:\one;file`, `C:\two`, `C:\three`}, splitKubeConfigPath(`"C:\one;file";C:\two;"C:\three"`))
	policy := NewFilePolicy(filepath.Join(dir, "managed"))
	require.NoError(t, policy.SetAdministratorPaths(list))
	require.Equal(t, []string{first, missing, second}, policy.administratorPaths)
	require.NoError(t, policy.CheckPaths(list, KubeConfig))
}

func TestFilePolicyRejectsCaseVariantManagedPathOnWindows(t *testing.T) {
	managed := filepath.Join(t.TempDir(), "state", "config")
	caseVariant := strings.ToUpper(managed)
	require.NotEqual(t, managed, caseVariant)

	policy := NewFilePolicy(managed)
	require.ErrorIs(t, policy.CheckPath(caseVariant, KubeConfig), ErrPersistenceOverlap)
	require.True(t, policy.Rejected(strings.ToLower(managed)))
}

func TestWindowsPathCanonicalization(t *testing.T) {
	base := `C:\state\config`
	for _, alias := range []string{
		`\\?\C:\state\config`,
		`\\.\C:\state\config`,
		`//./C:/state/config`,
		`\??\C:\state\config`,
		`C:\state\config.`,
		`C:\state\config::$DATA`,
		`c:\state\config   `,
	} {
		require.True(t, sameFilePath(base, alias), alias)
	}

	uncBase := `\\server\share\state\config`
	for _, alias := range []string{
		`\\?\UNC\server\share\state\config`,
		`\\.\UNC\server\share\state\config`,
		`//./UNC/server/share/state/config`,
		`\??\UNC\server\share\state\config`,
	} {
		require.True(t, sameFilePath(uncBase, alias), alias)
	}

	require.False(t, sameFilePath(`\\.\pipe\headlamp`, `pipe\headlamp`))
	require.False(t, sameFilePath(base, `C:\state\config:other`))
	require.False(t, sameFilePath(
		`C:\state\admin\config`,
		`C:\state\admin`+"\u042f"+`config`,
	))
}

func TestRootRelativeWindowsSymlinkTargetUsesDrive(t *testing.T) {
	require.Equal(
		t,
		`C:\managed\config`,
		symlinkTargetPath(`C:\administrator`, `\managed\config`),
	)
}

func TestWindowsDriveRelativePathResolution(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)

	volume := filepath.VolumeName(dir)
	if len(volume) != 2 || volume[1] != ':' {
		t.Skipf("temporary directory %q has no drive-letter volume", dir)
	}

	driveRelative := volume + "config"
	resolved, err := absolutePathWithoutCleaning(driveRelative)
	require.NoError(t, err)
	require.Equal(t, filepath.Join(dir, "config"), resolved)

	withParent := volume + `nested\..\config`
	resolvedParent, err := absolutePathWithoutCleaning(withParent)
	require.NoError(t, err)
	require.Equal(t, joinPathWithoutCleaning(dir, `nested\..\config`), resolvedParent)

	managed := filepath.Join(dir, "config")
	policy := NewFilePolicy(managed)
	require.ErrorIs(t, policy.CheckPath(driveRelative, KubeConfig), ErrPersistenceOverlap)
}

func TestWindowsForwardSlashAbsolutePathComponents(t *testing.T) {
	root, components, err := absolutePathComponents(`C:/work/link/../config`)
	require.NoError(t, err)
	require.Equal(t, `C:\`, root)
	require.Equal(t, []string{"work", "link", "..", "config"}, components)
}

func TestWindowsNonVerbatimParentTraversalCollapsesLexically(t *testing.T) {
	root := t.TempDir()
	managedDir := filepath.Join(root, "managed")
	otherSub := filepath.Join(root, "other", "sub")
	require.NoError(t, os.MkdirAll(managedDir, 0o700))
	require.NoError(t, os.MkdirAll(otherSub, 0o700))

	link := filepath.Join(managedDir, "link")
	if err := os.Symlink(otherSub, link); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	managed := filepath.Join(managedDir, "config")
	traversal := link + `\..\config`
	policy := NewFilePolicy(managed)
	require.ErrorIs(t, policy.CheckPath(traversal, KubeConfig), ErrPersistenceOverlap)
}
