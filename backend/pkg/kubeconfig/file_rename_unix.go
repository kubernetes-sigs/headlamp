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
)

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

	if err := exchangeFileAtomically(oldPath, newPath); err != nil {
		return err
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

func rollbackReplacement(
	oldPath, newPath string, installed replacementSnapshot, cause error,
) error {
	if err := validateReplacementSnapshot(newPath, installed); err != nil {
		return errors.Join(cause, err)
	}

	displaced, err := captureReplacementSnapshot(oldPath)
	if err != nil {
		return errors.Join(cause, fmt.Errorf("capturing displaced kubeconfig: %w", err))
	}

	if err := exchangeFileAtomically(oldPath, newPath); err != nil {
		return preserveCompetingReplacement(
			oldPath,
			cause,
			fmt.Errorf("restoring kubeconfig after replacement validation failure: %w", err),
		)
	}

	return validateRolledBackReplacement(oldPath, newPath, displaced, installed, cause)
}

func validateRolledBackReplacement(
	oldPath, newPath string, displaced, installed replacementSnapshot, cause error,
) error {
	if err := validateReplacementSnapshot(newPath, displaced); err != nil {
		return preserveCompetingReplacement(newPath, cause, err)
	}

	if err := validateReplacementSnapshot(oldPath, installed); err != nil {
		return preserveCompetingReplacement(oldPath, cause, err)
	}

	return cause
}

func preserveCompetingReplacement(path string, cause, restorationErr error) error {
	preserved, err := os.CreateTemp(filepath.Dir(path), ".headlamp-displaced-kubeconfig-*")
	if err != nil {
		return errors.Join(ErrKubeconfigCommitted, cause, restorationErr, err)
	}

	preservedPath := preserved.Name()
	if err := preserved.Close(); err != nil {
		_ = os.Remove(preservedPath)

		return errors.Join(ErrKubeconfigCommitted, cause, restorationErr, err)
	}

	if err := os.Remove(preservedPath); err != nil {
		return errors.Join(ErrKubeconfigCommitted, cause, restorationErr, err)
	}

	if err := os.Link(path, preservedPath); err != nil {
		return errors.Join(ErrKubeconfigCommitted, cause, restorationErr, err)
	}

	return errors.Join(
		ErrKubeconfigCommitted,
		cause,
		restorationErr,
		fmt.Errorf("preserved displaced kubeconfig at %q", preservedPath),
	)
}

func finalizeFileReplacement(string, os.FileInfo, fileMetadata, atomicWriteOps) error {
	return nil
}
