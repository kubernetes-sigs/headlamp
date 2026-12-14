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
		original, snapshotErr := captureReplacementSnapshot(newPath)
		if snapshotErr != nil {
			err = snapshotErr

			if errors.Is(snapshotErr, windows.ERROR_ACCESS_DENIED) ||
				errors.Is(snapshotErr, windows.ERROR_SHARING_VIOLATION) ||
				errors.Is(snapshotErr, windows.ERROR_LOCK_VIOLATION) {
				if beforeReplace != nil {
					if err := beforeReplace(); err != nil {
						return err
					}
				}

				time.Sleep(10 * time.Millisecond)

				continue
			}

			return snapshotErr
		}

		if beforeReplace != nil {
			if err := beforeReplace(); err != nil {
				return err
			}
		}

		err = replaceFileWindowsCall(newPath, oldPath, backup)
		if err == nil ||
			(!errors.Is(err, windows.ERROR_ACCESS_DENIED) &&
				!errors.Is(err, windows.ERROR_SHARING_VIOLATION) &&
				!errors.Is(err, windows.ERROR_LOCK_VIOLATION)) {
			if err != nil {
				if errors.Is(err, windows.ERROR_UNABLE_TO_MOVE_REPLACEMENT_2) {
					return recoverWindowsReplacementError(
						newPath,
						backup,
						original,
						err,
					)
				}

				return err
			}

			return validateWindowsReplacement(original, installed, backup, newPath)
		}

		time.Sleep(10 * time.Millisecond)
	}

	return err
}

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

func securityDescriptorString(metadata fileMetadata) string {
	if metadata.descriptor == nil {
		return ""
	}

	return metadata.descriptor.String()
}

func rollbackWindowsReplacement(
	targetPath, backupPath string, installed replacementSnapshot, cause error,
) error {
	if err := validateReplacementSnapshot(targetPath, installed); err != nil {
		return errors.Join(
			ErrKubeconfigCommitted,
			cause,
			err,
			fmt.Errorf("preserved displaced kubeconfig at %q", backupPath),
		)
	}

	retainedPath, err := retainedKubeconfigPath(filepath.Dir(targetPath))
	if err != nil {
		return errors.Join(ErrKubeconfigCommitted, cause, err)
	}

	if err := replaceFileWindowsCall(targetPath, backupPath, retainedPath); err != nil {
		err = recoverWindowsReplacementError(targetPath, retainedPath, installed, err)
		if !errors.Is(err, ErrKubeconfigCommitted) {
			_ = os.Remove(retainedPath)
		}

		return errors.Join(
			ErrKubeconfigCommitted,
			cause,
			fmt.Errorf("restoring kubeconfig after replacement validation failure: %w", err),
		)
	}

	if err := validateReplacementSnapshot(retainedPath, installed); err != nil {
		return errors.Join(
			ErrKubeconfigCommitted,
			cause,
			err,
			fmt.Errorf("preserved competing kubeconfig at %q", retainedPath),
		)
	}

	if err := os.Remove(retainedPath); err != nil {
		return errors.Join(
			ErrKubeconfigCommitted,
			cause,
			fmt.Errorf("removing retained kubeconfig %q: %w", retainedPath, err),
		)
	}

	return cause
}

var (
	replaceFileWindowsCall          = replaceFileWindows
	installRecoveredFileWindowsCall = installFileWithoutReplacement
)

var replaceFileW = windows.NewLazySystemDLL("kernel32.dll").NewProc("ReplaceFileW")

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
