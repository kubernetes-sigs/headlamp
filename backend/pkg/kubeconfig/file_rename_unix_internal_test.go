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
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestRollbackReplacementPreservesUpdateBeforeSwapBack(t *testing.T) {
	dir := t.TempDir()
	staged := filepath.Join(dir, "staged")
	destination := filepath.Join(dir, "config")

	require.NoError(t, os.WriteFile(staged, []byte("installed"), 0o600))
	require.NoError(t, os.WriteFile(destination, []byte("original"), 0o600))

	installed, err := captureReplacementSnapshot(staged)
	require.NoError(t, err)
	require.NoError(t, exchangeFileAtomically(staged, destination))
	require.NoError(t, os.Remove(destination))
	require.NoError(t, os.WriteFile(destination, []byte("competitor"), 0o600))

	err = rollbackReplacement(staged, destination, installed, errors.New("validation failed"))
	require.Error(t, err)
	require.NotErrorIs(t, err, ErrKubeconfigCommitted)

	data, err := os.ReadFile(destination) //nolint:gosec // Test-owned temporary path.
	require.NoError(t, err)
	require.Equal(t, "competitor", string(data))

	preserved, err := filepath.Glob(filepath.Join(dir, ".headlamp-displaced-kubeconfig-*"))
	require.NoError(t, err)
	require.Empty(t, preserved)
}

func TestRollbackReplacementPreservesPermissionRestrictedInstall(t *testing.T) {
	dir := t.TempDir()
	staged := filepath.Join(dir, "staged")
	destination := filepath.Join(dir, "config")

	require.NoError(t, os.WriteFile(staged, []byte("installed"), 0o600))
	require.NoError(t, os.Chmod(staged, 0o644)) //nolint:gosec // Intentional pre-restriction mode.
	require.NoError(t, os.WriteFile(destination, []byte("original"), 0o600))
	require.NoError(t, os.Chmod(destination, 0o644)) //nolint:gosec // Intentional pre-restriction mode.

	installed, err := captureReplacementSnapshot(staged)
	require.NoError(t, err)
	require.NoError(t, exchangeFileAtomically(staged, destination))
	require.NoError(t, os.Chmod(destination, 0o600))

	err = rollbackReplacement(staged, destination, installed, errors.New("validation failed"))
	require.Error(t, err)
	require.NotErrorIs(t, err, ErrKubeconfigCommitted)

	info, err := os.Stat(destination)
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0o600), info.Mode().Perm())

	preserved, err := filepath.Glob(filepath.Join(dir, ".headlamp-displaced-kubeconfig-*"))
	require.NoError(t, err)
	require.Empty(t, preserved)
}

func TestRollbackReplacementRestoresConcurrentDisplacedUpdate(t *testing.T) {
	dir := t.TempDir()
	staged := filepath.Join(dir, "staged")
	destination := filepath.Join(dir, "config")

	require.NoError(t, os.WriteFile(staged, []byte("installed"), 0o600))
	require.NoError(t, os.WriteFile(destination, []byte("original"), 0o600))

	installed, err := captureReplacementSnapshot(staged)
	require.NoError(t, err)
	require.NoError(t, exchangeFileAtomically(staged, destination))
	require.NoError(t, os.Remove(staged))
	require.NoError(t, os.WriteFile(staged, []byte("competitor"), 0o600))

	err = rollbackReplacement(staged, destination, installed, errors.New("validation failed"))
	require.ErrorContains(t, err, "validation failed")
	require.NotErrorIs(t, err, ErrKubeconfigCommitted)

	data, err := os.ReadFile(destination) //nolint:gosec // Test-owned temporary path.
	require.NoError(t, err)
	require.Equal(t, "competitor", string(data))

	preserved, err := filepath.Glob(filepath.Join(dir, ".headlamp-displaced-kubeconfig-*"))
	require.NoError(t, err)
	require.Empty(t, preserved)
}

func TestRollbackReplacementRetainsEntryDisplacedAfterValidation(t *testing.T) {
	dir := t.TempDir()
	staged := filepath.Join(dir, "staged")
	destination := filepath.Join(dir, "config")

	require.NoError(t, os.WriteFile(staged, []byte("installed"), 0o600))
	require.NoError(t, os.WriteFile(destination, []byte("original"), 0o600))

	original, err := captureReplacementSnapshot(destination)
	require.NoError(t, err)
	installed, err := captureReplacementSnapshot(staged)
	require.NoError(t, err)
	require.NoError(t, exchangeFileAtomically(staged, destination))
	require.NoError(t, exchangeFileAtomically(staged, destination))
	require.NoError(t, os.Remove(staged))
	require.NoError(t, os.WriteFile(staged, []byte("competitor"), 0o600))

	err = validateRolledBackReplacement(
		staged, destination, original, installed, errors.New("validation failed"),
	)
	require.ErrorIs(t, err, ErrKubeconfigCommitted)

	data, err := os.ReadFile(destination) //nolint:gosec // Test-owned temporary path.
	require.NoError(t, err)
	require.Equal(t, "original", string(data))

	preserved, err := filepath.Glob(filepath.Join(dir, ".headlamp-displaced-kubeconfig-*"))
	require.NoError(t, err)
	require.Len(t, preserved, 1)
	data, err = os.ReadFile(preserved[0])
	require.NoError(t, err)
	require.Equal(t, "competitor", string(data))
}
