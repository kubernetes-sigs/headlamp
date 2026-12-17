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
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
	"golang.org/x/sys/windows"
	"k8s.io/client-go/tools/clientcmd"
)

func TestInstallFileWithoutReplacementReportsCallbackRetryExhaustion(t *testing.T) {
	dir := t.TempDir()
	staged := filepath.Join(dir, "staged")
	destination := filepath.Join(dir, "config")
	require.NoError(t, os.WriteFile(staged, []byte("staged"), 0o600))

	callbacks := 0
	err := installFileWithoutReplacement(staged, destination, func() error {
		callbacks++

		return windows.ERROR_SHARING_VIOLATION
	})
	require.ErrorIs(t, err, windows.ERROR_SHARING_VIOLATION)
	require.Equal(t, 50, callbacks)

	data, err := os.ReadFile(staged) //nolint:gosec // Test-owned path.
	require.NoError(t, err)
	require.Equal(t, []byte("staged"), data)
	_, err = os.Stat(destination)
	require.ErrorIs(t, err, os.ErrNotExist)
}

func TestReplaceFileAtomicallyRevalidatesBeforeWindowsRetry(t *testing.T) {
	dir := t.TempDir()
	staged := filepath.Join(dir, "staged")
	destination := filepath.Join(dir, "config")
	require.NoError(t, os.WriteFile(staged, []byte("staged"), 0o600))
	require.NoError(t, clientcmd.WriteToFile(
		testAtomicConfig("https://original.example.test", "original"), destination,
	))

	original, err := os.Stat(destination)
	require.NoError(t, err)

	path, err := windows.UTF16PtrFromString(destination)
	require.NoError(t, err)
	handle, err := windows.CreateFile(
		path,
		windows.GENERIC_WRITE,
		0,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_ATTRIBUTE_NORMAL,
		0,
	)
	require.NoError(t, err)
	locked := true
	t.Cleanup(func() {
		if locked {
			_ = windows.CloseHandle(handle)
		}
	})

	callbacks := 0
	err = replaceFileAtomically(staged, destination, func() error {
		callbacks++
		if callbacks == 1 {
			return validateFileIdentity(destination, original)
		}

		require.True(t, locked)
		require.NoError(t, windows.CloseHandle(handle))
		locked = false
		require.NoError(t, os.Remove(destination))
		require.NoError(t, clientcmd.WriteToFile(
			testAtomicConfig("https://replacement.example.test", "replacement"), destination,
		))

		return validateFileIdentity(destination, original)
	})
	require.ErrorContains(t, err, "changed during modification")
	require.GreaterOrEqual(t, callbacks, 2)

	loaded, err := clientcmd.LoadFromFile(destination)
	require.NoError(t, err)
	require.Equal(t, "https://replacement.example.test", loaded.Clusters["cluster"].Server)
}

func TestReplaceFileAtomicallyReportsExhaustedSnapshotRetries(t *testing.T) {
	dir := t.TempDir()
	staged := filepath.Join(dir, "staged")
	destination := filepath.Join(dir, "config")
	require.NoError(t, os.WriteFile(staged, []byte("staged"), 0o600))
	require.NoError(t, os.WriteFile(destination, []byte("original"), 0o600))

	path, err := windows.UTF16PtrFromString(destination)
	require.NoError(t, err)
	handle, err := windows.CreateFile(
		path,
		windows.GENERIC_READ,
		0,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_ATTRIBUTE_NORMAL,
		0,
	)
	require.NoError(t, err)
	t.Cleanup(func() { _ = windows.CloseHandle(handle) })

	err = replaceFileAtomically(staged, destination, nil)
	require.Error(t, err)
	require.NoError(t, windows.CloseHandle(handle))

	data, readErr := os.ReadFile(destination) //nolint:gosec // Test-owned temporary path.
	require.NoError(t, readErr)
	require.Equal(t, "original", string(data))
}

func TestReplaceFileAtomicallyRecoversWindowsError1177(t *testing.T) {
	dir := t.TempDir()
	staged := filepath.Join(dir, "staged")
	destination := filepath.Join(dir, "config")
	require.NoError(t, os.WriteFile(staged, []byte("installed"), 0o600))
	require.NoError(t, os.WriteFile(destination, []byte("original"), 0o600))

	originalCall := replaceFileWindowsCall
	replaceFileWindowsCall = func(target, _, backup string) error {
		require.NoError(t, os.Rename(target, backup))

		return windows.ERROR_UNABLE_TO_MOVE_REPLACEMENT_2
	}
	t.Cleanup(func() { replaceFileWindowsCall = originalCall })

	err := replaceFileAtomically(staged, destination, nil)
	require.ErrorIs(t, err, windows.ERROR_UNABLE_TO_MOVE_REPLACEMENT_2)
	require.FileExists(t, staged)

	data, readErr := os.ReadFile(destination) //nolint:gosec // Test-owned temporary path.
	require.NoError(t, readErr)
	require.Equal(t, "original", string(data))
}

func TestRollbackReplacementPreservesLaterWindowsUpdate(t *testing.T) {
	dir := t.TempDir()
	staged := filepath.Join(dir, "staged")
	destination := filepath.Join(dir, "config")
	backup, err := replacementBackupPath(dir)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(staged, []byte("installed"), 0o600))
	require.NoError(t, os.WriteFile(destination, []byte("original"), 0o600))

	installed, err := captureReplacementSnapshot(staged)
	require.NoError(t, err)
	require.NoError(t, replaceFileWindows(destination, staged, backup))
	require.NoError(t, os.Remove(destination))
	require.NoError(t, os.WriteFile(destination, []byte("competitor"), 0o600))

	err = rollbackWindowsReplacement(destination, backup, installed, errors.New("validation failed"))
	require.ErrorIs(t, err, ErrKubeconfigCommitted)

	data, err := os.ReadFile(destination) //nolint:gosec // Test-owned temporary path.
	require.NoError(t, err)
	require.Equal(t, "competitor", string(data))
	data, err = os.ReadFile(backup) //nolint:gosec // Test-owned temporary path.
	require.NoError(t, err)
	require.Equal(t, "original", string(data))
}

func TestRollbackWindowsReplacementRestoresLiveTargetReplacedBeforeSwapBack(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "config")
	backup := filepath.Join(dir, "original")
	require.NoError(t, os.WriteFile(target, []byte("installed"), 0o600))
	require.NoError(t, os.WriteFile(backup, []byte("original"), 0o600))
	installed, err := captureReplacementSnapshot(target)
	require.NoError(t, err)

	originalCall := replaceFileWindowsCall
	calls := 0
	replaceFileWindowsCall = func(targetPath, replacementPath, retainedPath string) error {
		calls++
		if calls == 1 {
			_, err := os.Stat(targetPath + ".lock")
			require.NoError(t, err)
			require.NoError(t, os.Remove(targetPath))
			require.NoError(t, os.WriteFile(targetPath, []byte("competitor"), 0o600))
		}

		return originalCall(targetPath, replacementPath, retainedPath)
	}
	t.Cleanup(func() { replaceFileWindowsCall = originalCall })

	err = rollbackWindowsReplacement(target, backup, installed, errors.New("validation failed"))
	require.ErrorIs(t, err, ErrKubeconfigCommitted)
	require.ErrorIs(t, err, ErrKubeconfigPublicationFailed)
	require.Equal(t, 2, calls)

	data, err := os.ReadFile(target) //nolint:gosec // Test-owned temporary path.
	require.NoError(t, err)
	require.Equal(t, "competitor", string(data))
	_, err = os.Stat(target + ".lock")
	require.ErrorIs(t, err, os.ErrNotExist)

	preserved, err := filepath.Glob(filepath.Join(dir, ".headlamp-retained-kubeconfig-*"))
	require.NoError(t, err)
	require.Len(t, preserved, 1)
	data, err = os.ReadFile(preserved[0])
	require.NoError(t, err)
	require.Equal(t, "original", string(data))
}

func TestRollbackWindowsReplacementRespectsClientGoLock(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "config")
	backup := filepath.Join(dir, "original")
	require.NoError(t, os.WriteFile(target, []byte("installed"), 0o600))
	require.NoError(t, os.WriteFile(backup, []byte("original"), 0o600))
	installed, err := captureReplacementSnapshot(target)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(target+".lock", []byte("client-go"), 0o600))

	err = rollbackWindowsReplacement(target, backup, installed, errors.New("validation failed"))
	require.ErrorIs(t, err, ErrKubeconfigCommitted)
	require.ErrorIs(t, err, os.ErrExist)
	data, err := os.ReadFile(target + ".lock") //nolint:gosec // Test-owned temporary path.
	require.NoError(t, err)
	require.Equal(t, "client-go", string(data))
	data, err = os.ReadFile(target) //nolint:gosec // Test-owned temporary path.
	require.NoError(t, err)
	require.Equal(t, "installed", string(data))
	data, err = os.ReadFile(backup) //nolint:gosec // Test-owned temporary path.
	require.NoError(t, err)
	require.Equal(t, "original", string(data))
}

func TestRollbackWindowsReplacementRecoversError1177(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "config")
	backup := filepath.Join(dir, "original")
	require.NoError(t, os.WriteFile(target, []byte("installed"), 0o600))
	require.NoError(t, os.WriteFile(backup, []byte("original"), 0o600))

	installed, err := captureReplacementSnapshot(target)
	require.NoError(t, err)

	originalCall := replaceFileWindowsCall
	replaceFileWindowsCall = func(targetPath, _, retainedPath string) error {
		require.NoError(t, os.Rename(targetPath, retainedPath))

		return windows.ERROR_UNABLE_TO_MOVE_REPLACEMENT_2
	}
	t.Cleanup(func() { replaceFileWindowsCall = originalCall })

	err = rollbackWindowsReplacement(target, backup, installed, errors.New("validation failed"))
	require.ErrorIs(t, err, ErrKubeconfigCommitted)

	data, readErr := os.ReadFile(target) //nolint:gosec // Test-owned temporary path.
	require.NoError(t, readErr)
	require.Equal(t, "installed", string(data))
	data, readErr = os.ReadFile(backup) //nolint:gosec // Test-owned temporary path.
	require.NoError(t, readErr)
	require.Equal(t, "original", string(data))
}

func TestRollbackWindowsReplacementPreservesError1177Competitor(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "config")
	backup := filepath.Join(dir, "original")
	require.NoError(t, os.WriteFile(target, []byte("installed"), 0o600))
	require.NoError(t, os.WriteFile(backup, []byte("original"), 0o600))

	installed, err := captureReplacementSnapshot(target)
	require.NoError(t, err)

	originalCall := replaceFileWindowsCall
	var retainedPath string
	replaceFileWindowsCall = func(targetPath, _, retained string) error {
		require.NoError(t, os.Remove(targetPath))
		require.NoError(t, os.WriteFile(targetPath, []byte("competitor"), 0o600))
		require.NoError(t, os.Rename(targetPath, retained))
		retainedPath = retained

		return windows.ERROR_UNABLE_TO_MOVE_REPLACEMENT_2
	}
	t.Cleanup(func() { replaceFileWindowsCall = originalCall })

	err = rollbackWindowsReplacement(target, backup, installed, errors.New("validation failed"))
	require.ErrorIs(t, err, ErrKubeconfigCommitted)
	require.FileExists(t, retainedPath)

	data, readErr := os.ReadFile(retainedPath) //nolint:gosec // Test-owned temporary path.
	require.NoError(t, readErr)
	require.Equal(t, "competitor", string(data))
}

func TestRecoverWindowsReplacementErrorDoesNotReplaceConcurrentDestination(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "config")
	backup := filepath.Join(dir, "backup")
	require.NoError(t, os.WriteFile(target, []byte("original"), 0o600))
	require.NoError(t, os.Remove(target))
	require.NoError(t, os.WriteFile(backup, []byte("original"), 0o600))

	targetSnapshot, err := captureReplacementSnapshot(backup)
	require.NoError(t, err)

	originalInstall := installRecoveredFileWindowsCall
	installRecoveredFileWindowsCall = func(oldPath, newPath string, beforeInstall func() error) error {
		require.NoError(t, os.WriteFile(newPath, []byte("competitor"), 0o600))

		return originalInstall(oldPath, newPath, beforeInstall)
	}
	t.Cleanup(func() { installRecoveredFileWindowsCall = originalInstall })

	err = recoverWindowsReplacementError(
		target, backup, targetSnapshot, windows.ERROR_UNABLE_TO_MOVE_REPLACEMENT_2,
	)
	require.ErrorIs(t, err, ErrKubeconfigCommitted)

	data, readErr := os.ReadFile(target) //nolint:gosec // Test-owned temporary path.
	require.NoError(t, readErr)
	require.Equal(t, "competitor", string(data))
	require.FileExists(t, backup)
}

func TestFinalizeWindowsReplacementValidatesOpenedIdentity(t *testing.T) {
	dir := t.TempDir()
	staged := filepath.Join(dir, "staged")
	destination := filepath.Join(dir, "config")
	require.NoError(t, os.WriteFile(staged, []byte("installed"), 0o600))
	identity, err := os.Stat(staged)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(destination, []byte("competitor"), 0o600))

	ops := defaultAtomicWriteOps()
	applied := false
	ops.applyMetadata = func(*os.File, fileMetadata) error {
		applied = true

		return nil
	}

	err = finalizeFileReplacement(destination, identity, fileMetadata{}, ops)
	require.ErrorContains(t, err, "changed before metadata application")
	require.False(t, applied)
}

func TestFinalizeWindowsReplacementPreservesConcurrentDACLRestriction(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	require.NoError(t, os.WriteFile(path, []byte("installed"), 0o600))

	file := mustOpenFile(t, path)
	identity, err := file.Stat()
	require.NoError(t, err)
	metadata, err := captureFileMetadata(file, identity)
	require.NoError(t, err)
	original := namedSecurityDescriptorForTest(t, path)

	handle, err := openWindowsSecurityHandle(file)
	require.NoError(t, err)
	dacl, _, err := original.DACL()
	require.NoError(t, err)
	require.NotNil(t, dacl)
	require.NoError(t, windows.SetSecurityInfo(
		handle,
		windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
		nil,
		nil,
		dacl,
		nil,
	))
	require.NoError(t, windows.CloseHandle(handle))

	restricted := namedSecurityDescriptorForTest(t, path)
	require.NotEqual(t, normalizeSecurityDescriptor(original.String()),
		normalizeSecurityDescriptor(restricted.String()))

	err = finalizeFileReplacement(path, identity, metadata, defaultAtomicWriteOps())
	require.ErrorContains(t, err, "access metadata changed after publication")

	after := namedSecurityDescriptorForTest(t, path)
	require.Equal(t, normalizeSecurityDescriptor(restricted.String()),
		normalizeSecurityDescriptor(after.String()))
}

func TestReplaceFileAtomicallyRejectsWindowsDACLChange(t *testing.T) {
	dir := t.TempDir()
	staged := filepath.Join(dir, "staged")
	destination := filepath.Join(dir, "config")
	require.NoError(t, os.WriteFile(staged, []byte("installed"), 0o600))
	require.NoError(t, os.WriteFile(destination, []byte("original"), 0o600))

	original := namedSecurityDescriptorForTest(t, destination)
	err := replaceFileAtomically(staged, destination, func() error {
		file := mustOpenFile(t, destination)
		handle, err := openWindowsSecurityHandle(file)
		require.NoError(t, err)
		defer func() { _ = windows.CloseHandle(handle) }()

		dacl, _, err := original.DACL()
		require.NoError(t, err)
		require.NotNil(t, dacl)
		require.NoError(t, windows.SetSecurityInfo(
			handle,
			windows.SE_FILE_OBJECT,
			windows.DACL_SECURITY_INFORMATION|windows.PROTECTED_DACL_SECURITY_INFORMATION,
			nil,
			nil,
			dacl,
			nil,
		))
		return nil
	})
	require.Error(t, err)

	after := namedSecurityDescriptorForTest(t, destination)
	require.NotEqual(t, normalizeSecurityDescriptor(original.String()), normalizeSecurityDescriptor(after.String()))
}

func TestReplaceFileAtomicallyRetriesWhenBeforeReplaceHitsTransientLock(t *testing.T) {
	dir := t.TempDir()
	staged := filepath.Join(dir, "staged")
	destination := filepath.Join(dir, "config")
	require.NoError(t, clientcmd.WriteToFile(
		testAtomicConfig("https://updated.example.test", "updated"), staged,
	))
	require.NoError(t, clientcmd.WriteToFile(
		testAtomicConfig("https://original.example.test", "original"), destination,
	))

	originalSnapshot, err := captureReplacementSnapshot(destination)
	require.NoError(t, err)

	path, err := windows.UTF16PtrFromString(destination)
	require.NoError(t, err)
	handle, err := windows.CreateFile(
		path,
		windows.GENERIC_WRITE,
		0,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_ATTRIBUTE_NORMAL,
		0,
	)
	require.NoError(t, err)
	locked := true
	t.Cleanup(func() {
		if locked {
			_ = windows.CloseHandle(handle)
		}
	})

	attempts := 0
	err = replaceFileAtomically(staged, destination, func() error {
		attempts++
		if attempts == 2 && locked {
			require.NoError(t, windows.CloseHandle(handle))
			locked = false
		}

		return validateReplacementSnapshot(destination, originalSnapshot)
	})
	require.NoError(t, err)
	require.GreaterOrEqual(t, attempts, 2)

	loaded, err := clientcmd.LoadFromFile(destination)
	require.NoError(t, err)
	require.Equal(t, "https://updated.example.test", loaded.Clusters["cluster"].Server)
}
