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
	"fmt"
	"os"
	"path/filepath"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// isTransientWindowsLockError reports transient Windows file-lock errors that warrant retry.
func isTransientWindowsLockError(err error) bool {
	return errors.Is(err, windows.ERROR_ACCESS_DENIED) ||
		errors.Is(err, windows.ERROR_SHARING_VIOLATION) ||
		errors.Is(err, windows.ERROR_LOCK_VIOLATION)
}

// replaceFileAtomically installs oldPath at newPath, retrying transient Windows locks after beforeReplace.
func replaceFileAtomically(oldPath, newPath string, beforeReplace func() error) error {
	const attempts = 50

	backup, err := replacementBackupPath(filepath.Dir(newPath))
	if err != nil {
		return err
	}

	installed, err := captureReplacementSnapshot(oldPath)
	if err != nil {
		return err
	}

	for range attempts {
		done, attemptErr := attemptWindowsReplacement(oldPath, newPath, backup, installed, beforeReplace)
		if done {
			return attemptErr
		}

		err = attemptErr

		time.Sleep(10 * time.Millisecond)
	}

	return err
}

// attemptWindowsReplacement performs one snapshot, revalidation, and ReplaceFileW attempt.
// It returns done=false when a transient Windows lock error warrants retrying.
func attemptWindowsReplacement(
	oldPath, newPath, backup string,
	installed replacementSnapshot,
	beforeReplace func() error,
) (bool, error) {
	original, snapshotErr := captureReplacementSnapshot(newPath)
	if snapshotErr != nil {
		if !isTransientWindowsLockError(snapshotErr) {
			return true, snapshotErr
		}

		if beforeReplace != nil {
			if beforeErr := beforeReplace(); beforeErr != nil && !isTransientWindowsLockError(beforeErr) {
				return true, beforeErr
			}
		}

		return false, snapshotErr
	}

	if beforeReplace != nil {
		if beforeErr := beforeReplace(); beforeErr != nil {
			return !isTransientWindowsLockError(beforeErr), beforeErr
		}
	}

	err := replaceFileWindowsCall(newPath, oldPath, backup)
	if err != nil {
		if isTransientWindowsLockError(err) {
			return false, err
		}

		if errors.Is(err, windows.ERROR_UNABLE_TO_MOVE_REPLACEMENT_2) {
			return true, recoverWindowsReplacementError(newPath, backup, original, err)
		}

		return true, err
	}

	return true, validateWindowsReplacement(original, installed, backup, newPath)
}

// replacementBackupPath returns a unique, currently absent backup path in directory.
func replacementBackupPath(directory string) (string, error) {
	backup, err := os.CreateTemp(directory, ".headlamp-kubeconfig-*.bak")
	if err != nil {
		return "", fmt.Errorf("creating replacement backup path: %w", err)
	}

	path := backup.Name()
	if err := backup.Close(); err != nil {
		_ = os.Remove(path)

		return "", fmt.Errorf("closing replacement backup path: %w", err)
	}

	if err := os.Remove(path); err != nil {
		return "", fmt.Errorf("preparing replacement backup path: %w", err)
	}

	return path, nil
}

// validateWindowsReplacement verifies and removes the backup, rolling back if validation fails.
func validateWindowsReplacement(
	original, installed replacementSnapshot, backupPath, targetPath string,
) error {
	if err := validateReplacementSnapshot(backupPath, original); err != nil {
		return rollbackWindowsReplacement(
			targetPath,
			backupPath,
			installed,
			err,
		)
	}

	if err := os.Remove(backupPath); err != nil {
		return errors.Join(
			ErrKubeconfigCommitted,
			fmt.Errorf("removing displaced kubeconfig %q: %w", backupPath, err),
		)
	}

	return nil
}

// finalizeFileReplacement verifies the published file identity and metadata, then flushes it.
func finalizeFileReplacement(
	path string, identity os.FileInfo, metadata fileMetadata, _ atomicWriteOps,
) error {
	file, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return fmt.Errorf("opening replaced kubeconfig metadata: %w", err)
	}

	current, err := file.Stat()
	if err != nil {
		_ = file.Close()

		return fmt.Errorf("checking replaced kubeconfig identity: %w", err)
	}

	if !os.SameFile(current, identity) {
		_ = file.Close()

		return fmt.Errorf("replaced kubeconfig %q changed before metadata application", path)
	}

	currentMetadata, metadataErr := captureFileMetadata(file, current)
	if metadataErr != nil {
		_ = file.Close()

		return fmt.Errorf("capturing replaced kubeconfig metadata: %w", metadataErr)
	}

	if !equalFileMetadata(currentMetadata, metadata) {
		_ = file.Close()

		return fmt.Errorf(
			"replaced kubeconfig %q access metadata changed after publication: got mode %s descriptor %q, want mode %s descriptor %q",
			path,
			currentMetadata.mode,
			securityDescriptorString(currentMetadata),
			metadata.mode,
			securityDescriptorString(metadata),
		)
	}

	syncErr := file.Sync()
	closeErr := file.Close()
	if err := errors.Join(syncErr, closeErr); err != nil {
		return fmt.Errorf("syncing replaced kubeconfig metadata: %w", err)
	}

	return nil
}

// securityDescriptorString returns metadata's serialized security descriptor, or an empty string.
func securityDescriptorString(metadata fileMetadata) string {
	if metadata.descriptor == nil {
		return ""
	}

	return metadata.descriptor.String()
}

// rollbackWindowsReplacement restores targetPath and retains competing content if restoration cannot be completed safely.
func rollbackWindowsReplacement(
	targetPath, backupPath string, installed replacementSnapshot, cause error,
) error {
	failure := func(err error) error {
		return errors.Join(ErrKubeconfigCommitted, ErrKubeconfigPublicationFailed, cause, err,
			fmt.Errorf("preserved displaced kubeconfig at %q", backupPath))
	}

	unlock, err := lockRollbackKubeconfig(targetPath)
	if err != nil {
		return failure(err)
	}
	defer unlock()

	if err := validateReplacementSnapshot(targetPath, installed); err != nil {
		return failure(err)
	}

	displaced, err := captureReplacementSnapshot(backupPath)
	if err != nil {
		return failure(fmt.Errorf("capturing displaced kubeconfig: %w", err))
	}

	retainedPath, err := retainedKubeconfigPath(filepath.Dir(targetPath))
	if err != nil {
		return failure(err)
	}

	if err := replaceFileWindowsCall(targetPath, backupPath, retainedPath); err != nil {
		err = recoverWindowsReplacementError(targetPath, retainedPath, installed, err)
		if !errors.Is(err, ErrKubeconfigCommitted) {
			_ = os.Remove(retainedPath)
		}

		return errors.Join(
			ErrKubeconfigCommitted,
			ErrKubeconfigPublicationFailed,
			cause,
			fmt.Errorf("restoring kubeconfig after replacement validation failure: %w", err),
		)
	}

	if err := validateReplacementSnapshot(retainedPath, installed); err != nil {
		return restoreCompetingWindowsReplacement(targetPath, retainedPath, displaced, cause, err)
	}

	if err := os.Remove(retainedPath); err != nil {
		return errors.Join(
			ErrKubeconfigCommitted,
			ErrKubeconfigPublicationFailed,
			cause,
			fmt.Errorf("removing retained kubeconfig %q: %w", retainedPath, err),
		)
	}

	return cause
}

// restoreCompetingWindowsReplacement restores a concurrent entry that ReplaceFileW
// displaced, preserving the prior live snapshot at a separate retention path.
func restoreCompetingWindowsReplacement(
	targetPath, retainedPath string, expectedLive replacementSnapshot, cause, validationErr error,
) error {
	failure := func(path string, err error) error {
		return errors.Join(ErrKubeconfigCommitted, ErrKubeconfigPublicationFailed, cause, err,
			fmt.Errorf("preserved displaced kubeconfig at %q", path))
	}

	for range 3 {
		competing, err := captureReplacementSnapshot(retainedPath)
		if err != nil {
			return failure(retainedPath, errors.Join(validationErr, err))
		}

		if err := validateReplacementSnapshot(targetPath, expectedLive); err != nil {
			return failure(retainedPath, errors.Join(validationErr, err))
		}

		backup, err := retainedKubeconfigPath(filepath.Dir(targetPath))
		if err != nil {
			return failure(retainedPath, errors.Join(validationErr, err))
		}

		if err := replaceFileWindowsCall(targetPath, retainedPath, backup); err != nil {
			return failure(retainedPath, errors.Join(validationErr,
				fmt.Errorf("restoring competing kubeconfig: %w", err)))
		}

		if err := validateReplacementSnapshot(targetPath, competing); err != nil {
			return failure(backup, errors.Join(validationErr, err))
		}

		if err := validateReplacementSnapshot(backup, expectedLive); err == nil {
			return failure(backup, validationErr)
		}

		retainedPath, expectedLive = backup, competing
	}

	return failure(retainedPath, validationErr)
}

var (
	replaceFileWindowsCall          = replaceFileWindows
	installRecoveredFileWindowsCall = installFileWithoutReplacement
)

var replaceFileW = windows.NewLazySystemDLL("kernel32.dll").NewProc("ReplaceFileW")

// recoverWindowsReplacementError completes a partial ReplaceFile operation when only the backup matches.
func recoverWindowsReplacementError(
	targetPath, backupPath string, targetSnapshot replacementSnapshot, replacementErr error,
) error {
	if !errors.Is(replacementErr, windows.ERROR_UNABLE_TO_MOVE_REPLACEMENT_2) {
		return replacementErr
	}

	targetErr := validateReplacementSnapshot(targetPath, targetSnapshot)
	if targetErr == nil {
		return replacementErr
	}

	if !errors.Is(targetErr, os.ErrNotExist) {
		return errors.Join(
			ErrKubeconfigCommitted,
			replacementErr,
			fmt.Errorf("preserved replacement backup at %q: %w", backupPath, targetErr),
		)
	}

	backupErr := validateReplacementSnapshot(backupPath, targetSnapshot)
	if backupErr != nil {
		return errors.Join(
			ErrKubeconfigCommitted,
			replacementErr,
			fmt.Errorf("validating replacement backup at %q: %w", backupPath, backupErr),
		)
	}

	if err := installRecoveredFileWindowsCall(backupPath, targetPath, nil); err != nil {
		return errors.Join(
			ErrKubeconfigCommitted,
			replacementErr,
			fmt.Errorf("restoring replacement destination %q: %w", targetPath, err),
		)
	}

	if err := syncKubeconfigDirectory(filepath.Dir(targetPath)); err != nil {
		return errors.Join(
			ErrKubeconfigCommitted,
			replacementErr,
			fmt.Errorf("syncing recovered kubeconfig destination %q: %w", targetPath, err),
		)
	}

	return replacementErr
}

// replaceFileWindows atomically replaces targetPath with replacementPath and retains backupPath.
func replaceFileWindows(targetPath, replacementPath, backupPath string) error {
	target, err := windows.UTF16PtrFromString(targetPath)
	if err != nil {
		return err
	}

	replacement, err := windows.UTF16PtrFromString(replacementPath)
	if err != nil {
		return err
	}

	var backup *uint16
	if backupPath != "" {
		backup, err = windows.UTF16PtrFromString(backupPath)
		if err != nil {
			return err
		}
	}

	result, _, callErr := replaceFileW.Call(
		uintptr(unsafe.Pointer(target)),
		uintptr(unsafe.Pointer(replacement)),
		uintptr(unsafe.Pointer(backup)),
		0,
		0,
		0,
	)
	if result == 0 {
		return callErr
	}

	return nil
}
