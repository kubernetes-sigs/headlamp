//go:build linux || darwin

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
	"syscall"
)

// replaceFileAtomically swaps oldPath and newPath after beforeReplace, returning rollback or commit errors.
func replaceFileAtomically(oldPath, newPath string, beforeReplace func() error) error {
	original, err := captureReplacementSnapshot(newPath)
	if err != nil {
		return err
	}

	installed, err := captureReplacementSnapshot(oldPath)
	if err != nil {
		return err
	}

	if beforeReplace != nil {
		if err := beforeReplace(); err != nil {
			return err
		}
	}

	if err := exchangeFileAtomicallyCall(oldPath, newPath); err != nil {
		return wrapAtomicExchangeError(err, newPath)
	}

	if err := validateReplacementSnapshot(oldPath, original); err != nil {
		return rollbackReplacement(
			oldPath,
			newPath,
			installed,
			err,
		)
	}

	if err := os.Remove(oldPath); err != nil {
		return errors.Join(
			ErrKubeconfigCommitted,
			fmt.Errorf("removing displaced kubeconfig %q: %w", oldPath, err),
		)
	}

	return nil
}

// wrapAtomicExchangeError adds actionable filesystem and writable-directory
// guidance when atomic exchange fails on bind mounts or unsupported filesystems.
func wrapAtomicExchangeError(err error, targetPath string) error {
	switch {
	case errors.Is(err, syscall.EBUSY), errors.Is(err, syscall.EXDEV):
		return fmt.Errorf(
			"atomic kubeconfig exchange at %q requires a writable directory "+
				"rather than a single-file or cross-filesystem mount: %w",
			targetPath,
			err,
		)
	case errors.Is(err, syscall.ENOSYS),
		errors.Is(err, syscall.EINVAL),
		errors.Is(err, syscall.EOPNOTSUPP),
		errors.Is(err, syscall.ENOTSUP):
		return fmt.Errorf(
			"filesystem at %q does not support atomic kubeconfig exchange "+
				"(Linux renameat2 RENAME_EXCHANGE or macOS renamex_np RENAME_SWAP); "+
				"store managed kubeconfigs in a writable local directory on a supported filesystem: %w",
			targetPath,
			err,
		)
	default:
		return err
	}
}

// wrapAtomicInstallError adds actionable filesystem guidance when atomic
// no-replace installation fails on unsupported kernels or filesystems.
func wrapAtomicInstallError(err error, targetPath string) error {
	switch {
	case errors.Is(err, syscall.ENOSYS),
		errors.Is(err, syscall.EINVAL),
		errors.Is(err, syscall.EOPNOTSUPP),
		errors.Is(err, syscall.ENOTSUP):
		return fmt.Errorf(
			"filesystem at %q does not support atomic no-replace kubeconfig installation "+
				"(Linux renameat2 RENAME_NOREPLACE or macOS renamex_np RENAME_EXCL); "+
				"store managed kubeconfigs in a writable local directory on a supported filesystem: %w",
			targetPath,
			err,
		)
	default:
		return err
	}
}

var exchangeFileAtomicallyCall = exchangeFileAtomically

// rollbackReplacement restores the prior entries and returns cause after a successful rollback.
func rollbackReplacement(
	oldPath, newPath string, installed replacementSnapshot, cause error,
) error {
	unlock, err := lockRollbackKubeconfig(newPath)
	if err != nil {
		return preserveCompetingReplacement(oldPath, cause, err)
	}
	defer unlock()

	if err := validateReplacementSnapshot(newPath, installed); err != nil {
		return preserveCompetingReplacement(oldPath, cause, err)
	}

	displaced, err := captureReplacementSnapshot(oldPath)
	if err != nil {
		return preserveCompetingReplacement(
			oldPath,
			cause,
			fmt.Errorf("capturing displaced kubeconfig: %w", err),
		)
	}

	if err := exchangeFileAtomicallyCall(oldPath, newPath); err != nil {
		return preserveCompetingReplacement(
			oldPath,
			cause,
			fmt.Errorf(
				"restoring kubeconfig after replacement validation failure: %w",
				wrapAtomicExchangeError(err, newPath),
			),
		)
	}

	if err := validateReplacementSnapshot(oldPath, installed); err != nil {
		return restoreCompetingUnixReplacement(oldPath, newPath, displaced, cause, err)
	}

	return validateRolledBackReplacement(oldPath, newPath, displaced, installed, cause)
}

// restoreCompetingUnixReplacement puts a concurrent entry displaced by swap-back
// back at the live path, retaining the prior snapshot without hard-linking either entry.
func restoreCompetingUnixReplacement(
	oldPath, newPath string, expectedLive replacementSnapshot, cause, validationErr error,
) error {
	for range 3 {
		competing, err := captureReplacementSnapshot(oldPath)
		if err != nil {
			return preserveCompetingReplacement(oldPath, cause, errors.Join(validationErr, err))
		}

		if err := validateReplacementSnapshot(newPath, expectedLive); err != nil {
			return preserveCompetingReplacement(oldPath, cause, errors.Join(validationErr, err))
		}

		if err := exchangeFileAtomicallyCall(oldPath, newPath); err != nil {
			return preserveCompetingReplacement(oldPath, cause, errors.Join(validationErr,
				fmt.Errorf("restoring competing kubeconfig: %w", wrapAtomicExchangeError(err, newPath))))
		}

		if err := validateReplacementSnapshot(newPath, competing); err != nil {
			return preserveCompetingReplacement(oldPath, cause, errors.Join(validationErr, err))
		}

		if err := validateReplacementSnapshot(oldPath, expectedLive); err == nil {
			return preserveCompetingReplacement(oldPath, cause, validationErr)
		}

		expectedLive = competing
	}

	return preserveCompetingReplacement(oldPath, cause, validationErr)
}

// validateRolledBackReplacement verifies both rollback destinations. Any
// competing entry swapped into oldPath is preserved, while newPath is never
// hard-linked so future mutations do not fail with ErrKubeconfigHardLink.
func validateRolledBackReplacement(
	oldPath, newPath string, displaced, installed replacementSnapshot, cause error,
) error {
	newErr := validateReplacementSnapshot(newPath, displaced)

	oldErr := validateReplacementSnapshot(oldPath, installed)
	if oldErr != nil {
		return preserveCompetingReplacement(oldPath, cause, errors.Join(newErr, oldErr))
	}

	if newErr != nil {
		_ = os.Remove(oldPath)

		return errors.Join(
			ErrKubeconfigCommitted,
			ErrKubeconfigPublicationFailed,
			cause,
			newErr,
		)
	}

	return cause
}

// preserveCompetingReplacement atomically moves path to a displaced retention
// name (preserving even unreadable mode-000 entries without creating hard links)
// and returns a committed publication failure so callers stop publishing.
func preserveCompetingReplacement(path string, cause, restorationErr error) error {
	failure := func(extra error) error {
		return errors.Join(
			ErrKubeconfigCommitted,
			ErrKubeconfigPublicationFailed,
			cause,
			restorationErr,
			extra,
		)
	}

	preserved, err := os.CreateTemp(filepath.Dir(path), ".headlamp-displaced-kubeconfig-*")
	if err != nil {
		return failure(err)
	}

	preservedPath := preserved.Name()
	if err := preserved.Close(); err != nil {
		_ = os.Remove(preservedPath)

		return failure(err)
	}

	if err := os.Remove(preservedPath); err != nil {
		return failure(err)
	}

	if err := installFileWithoutReplacement(path, preservedPath, nil); err != nil {
		return failure(err)
	}

	return failure(fmt.Errorf("preserved displaced kubeconfig at %q", preservedPath))
}

// finalizeFileReplacement is a no-op because Unix replacement finalizes during the atomic swap.
func finalizeFileReplacement(string, os.FileInfo, fileMetadata, atomicWriteOps) error {
	return nil
}
