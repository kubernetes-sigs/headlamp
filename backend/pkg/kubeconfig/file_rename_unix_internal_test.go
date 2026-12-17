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
	"syscall"
	"testing"

	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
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
	require.ErrorIs(t, err, ErrKubeconfigCommitted)
	require.ErrorIs(t, err, ErrKubeconfigPublicationFailed)

	data, err := os.ReadFile(destination) //nolint:gosec // Test-owned temporary path.
	require.NoError(t, err)
	require.Equal(t, "competitor", string(data))

	preserved, err := filepath.Glob(filepath.Join(dir, ".headlamp-displaced-kubeconfig-*"))
	require.NoError(t, err)
	require.Len(t, preserved, 1)
	data, err = os.ReadFile(preserved[0])
	require.NoError(t, err)
	require.Equal(t, "original", string(data))
}

func TestRollbackReplacementRestoresLiveTargetReplacedBeforeSwapBack(t *testing.T) {
	dir := t.TempDir()
	staged := filepath.Join(dir, "staged")
	destination := filepath.Join(dir, "config")

	require.NoError(t, os.WriteFile(staged, []byte("installed"), 0o600))
	require.NoError(t, os.WriteFile(destination, []byte("original"), 0o600))

	installed, err := captureReplacementSnapshot(staged)
	require.NoError(t, err)
	require.NoError(t, exchangeFileAtomically(staged, destination))

	originalExchange := exchangeFileAtomicallyCall
	exchanges := 0
	exchangeFileAtomicallyCall = func(oldPath, newPath string) error {
		exchanges++
		if exchanges == 1 {
			_, err := os.Stat(newPath + ".lock")
			require.NoError(t, err)
			require.NoError(t, os.Remove(newPath))
			require.NoError(t, os.WriteFile(newPath, []byte("competitor"), 0o600))
		}

		return originalExchange(oldPath, newPath)
	}

	t.Cleanup(func() { exchangeFileAtomicallyCall = originalExchange })

	err = rollbackReplacement(staged, destination, installed, errors.New("validation failed"))
	require.ErrorIs(t, err, ErrKubeconfigCommitted)
	require.ErrorIs(t, err, ErrKubeconfigPublicationFailed)
	require.Equal(t, 2, exchanges)

	data, err := os.ReadFile(destination) //nolint:gosec // Test-owned temporary path.
	require.NoError(t, err)
	require.Equal(t, "competitor", string(data))

	_, err = os.Stat(destination + ".lock")
	require.ErrorIs(t, err, os.ErrNotExist)

	preserved, err := filepath.Glob(filepath.Join(dir, ".headlamp-displaced-kubeconfig-*"))
	require.NoError(t, err)
	require.Len(t, preserved, 1)
	data, err = os.ReadFile(preserved[0])
	require.NoError(t, err)
	require.Equal(t, "original", string(data))
}

func TestRollbackReplacementRespectsClientGoLock(t *testing.T) {
	dir := t.TempDir()
	staged := filepath.Join(dir, "staged")
	destination := filepath.Join(dir, "config")

	require.NoError(t, os.WriteFile(staged, []byte("installed"), 0o600))
	require.NoError(t, os.WriteFile(destination, []byte("original"), 0o600))

	installed, err := captureReplacementSnapshot(staged)
	require.NoError(t, err)
	require.NoError(t, exchangeFileAtomically(staged, destination))
	require.NoError(t, os.WriteFile(destination+".lock", []byte("client-go"), 0o600))

	err = rollbackReplacement(staged, destination, installed, errors.New("validation failed"))
	require.ErrorIs(t, err, ErrKubeconfigCommitted)
	require.ErrorIs(t, err, os.ErrExist)
	data, err := os.ReadFile(destination + ".lock") //nolint:gosec // Test-owned temporary path.
	require.NoError(t, err)
	require.Equal(t, "client-go", string(data))
	data, err = os.ReadFile(destination) //nolint:gosec // Test-owned temporary path.
	require.NoError(t, err)
	require.Equal(t, "installed", string(data))

	preserved, err := filepath.Glob(filepath.Join(dir, ".headlamp-displaced-kubeconfig-*"))
	require.NoError(t, err)
	require.Len(t, preserved, 1)
	data, err = os.ReadFile(preserved[0])
	require.NoError(t, err)
	require.Equal(t, "original", string(data))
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
	require.ErrorIs(t, err, ErrKubeconfigCommitted)
	require.ErrorIs(t, err, ErrKubeconfigPublicationFailed)

	info, err := os.Stat(destination)
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0o600), info.Mode().Perm())

	preserved, err := filepath.Glob(filepath.Join(dir, ".headlamp-displaced-kubeconfig-*"))
	require.NoError(t, err)
	require.Len(t, preserved, 1)
	data, err := os.ReadFile(preserved[0])
	require.NoError(t, err)
	require.Equal(t, "original", string(data))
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
	require.ErrorIs(t, err, ErrKubeconfigPublicationFailed)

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

func TestValidateRolledBackReplacementDoesNotHardLinkLiveDestination(t *testing.T) {
	dir := t.TempDir()
	staged := filepath.Join(dir, "staged")
	destination := filepath.Join(dir, "config")

	require.NoError(t, clientcmd.WriteToFile(
		testAtomicConfig("https://installed.example.test", "installed"), staged,
	))
	require.NoError(t, clientcmd.WriteToFile(
		testAtomicConfig("https://original.example.test", "original"), destination,
	))

	original, err := captureReplacementSnapshot(destination)
	require.NoError(t, err)
	installed, err := captureReplacementSnapshot(staged)
	require.NoError(t, err)

	// Simulate destination replaced right after swap-back while staged holds installed.
	require.NoError(t, os.Remove(destination))
	require.NoError(t, clientcmd.WriteToFile(
		testAtomicConfig("https://competitor.example.test", "competitor"), destination,
	))

	err = validateRolledBackReplacement(
		staged, destination, original, installed, errors.New("validation failed"),
	)
	require.ErrorIs(t, err, ErrKubeconfigCommitted)
	require.ErrorIs(t, err, ErrKubeconfigPublicationFailed)

	// Must not leave a hard link to destination so subsequent mutations remain allowed.
	info, err := os.Stat(destination)
	require.NoError(t, err)
	require.NoError(t, rejectHardLinkedFile(destination, info))

	preserved, err := filepath.Glob(filepath.Join(dir, ".headlamp-displaced-kubeconfig-*"))
	require.NoError(t, err)
	require.Empty(t, preserved)

	require.NoError(t, ModifyConfigFile(destination, func(config *clientcmdapi.Config) error {
		config.Clusters["cluster"].Server = "https://updated.example.test"

		return nil
	}))
}

func TestRollbackReplacementPreservesMode000DisplacedOriginal(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root bypasses mode 000 read restrictions")
	}

	dir := t.TempDir()
	destination := filepath.Join(dir, "config")
	require.NoError(t, clientcmd.WriteToFile(
		testAtomicConfig("https://original.example.test", "original"), destination,
	))

	ops := defaultAtomicWriteOps()
	rename := ops.rename
	ops.rename = func(oldpath, newpath string, before func() error) error {
		return rename(oldpath, newpath, func() error {
			if before != nil {
				if err := before(); err != nil {
					return err
				}
			}

			// Simulate permission revocation on destination right before the swap.
			return os.Chmod(newpath, 0o000)
		})
	}

	published := false
	err := modifyConfigFileWithOps(
		destination,
		nil,
		ops,
		func(config *clientcmdapi.Config) error {
			config.Clusters["cluster"].Server = "https://updated.example.test"

			return nil
		},
		func(*clientcmdapi.Config) error {
			published = true

			return nil
		},
	)
	require.ErrorIs(t, err, ErrKubeconfigCommitted)
	require.ErrorIs(t, err, ErrKubeconfigPublicationFailed)
	require.False(t, published)

	preserved, err := filepath.Glob(
		filepath.Join(dir, ".headlamp-kubeconfig-staging-*", ".headlamp-displaced-kubeconfig-*"),
	)
	require.NoError(t, err)
	require.Len(t, preserved, 1)
	require.NoError(t, os.Chmod(preserved[0], 0o600))

	restored, err := clientcmd.LoadFromFile(preserved[0])
	require.NoError(t, err)
	require.Equal(t, "https://original.example.test", restored.Clusters["cluster"].Server)
}

func TestWrapAtomicExchangeAndInstallErrors(t *testing.T) {
	ebusy := wrapAtomicExchangeError(syscall.EBUSY, "/mnt/config")
	require.ErrorIs(t, ebusy, syscall.EBUSY)
	require.ErrorContains(t, ebusy, "writable directory")

	enosys := wrapAtomicExchangeError(syscall.ENOSYS, "/mnt/config")
	require.ErrorIs(t, enosys, syscall.ENOSYS)
	require.ErrorContains(t, enosys, "atomic kubeconfig exchange")

	installErr := wrapAtomicInstallError(syscall.EOPNOTSUPP, "/mnt/config")
	require.ErrorIs(t, installErr, syscall.EOPNOTSUPP)
	require.ErrorContains(t, installErr, "atomic no-replace kubeconfig installation")

	require.ErrorIs(t, wrapAtomicInstallError(os.ErrExist, "/mnt/config"), os.ErrExist)
}
