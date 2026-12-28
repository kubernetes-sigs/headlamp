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

package kubeconfig //nolint:testpackage // Exercises extended-attribute restoration through the internal helper.

import (
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/stretchr/testify/require"
	"golang.org/x/sys/unix"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

func TestAtomicKubeconfigWritePreservesAccessAttributes(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	require.NoError(t, clientcmd.WriteToFile(testAtomicConfig("https://original.example.test", "original"), path))

	const attribute = "user.headlamp-test-access"

	value := []byte("restricted")
	file, err := os.OpenFile(path, os.O_RDWR, 0) //nolint:gosec // Test-owned kubeconfig.
	require.NoError(t, err)
	err = unix.Fsetxattr(int(file.Fd()), attribute, value, 0)
	require.NoError(t, file.Close())

	if errors.Is(err, unix.ENOTSUP) || errors.Is(err, unix.EOPNOTSUPP) {
		t.Skip("test filesystem does not support extended attributes")
	}

	require.NoError(t, err)
	require.NoError(t, ModifyConfigFile(path, func(config *clientcmdapi.Config) error {
		config.Clusters["cluster"].Server = "https://updated.example.test"
		return nil
	}))

	attributes, err := captureFileAttributes(mustOpenForTest(t, path))
	require.NoError(t, err)
	require.Equal(t, value, attributes[attribute])
}

func TestCaptureFileAttributesOmitsVanishedAttribute(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	require.NoError(t, os.WriteFile(path, []byte("config"), 0o600))

	file, err := os.OpenFile(path, os.O_RDWR, 0) //nolint:gosec // Test-owned kubeconfig.
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, file.Close()) })

	const attribute = "user.headlamp-vanished"

	err = unix.Fsetxattr(int(file.Fd()), attribute, []byte("value"), 0)
	if errors.Is(err, unix.ENOTSUP) || errors.Is(err, unix.EOPNOTSUPP) {
		t.Skip("test filesystem does not support extended attributes")
	}

	require.NoError(t, err)
	require.NoError(t, unix.Fremovexattr(int(file.Fd()), attribute))

	value, found, err := readFileAttribute(file, attribute)
	require.NoError(t, err)
	require.False(t, found)
	require.Nil(t, value)

	attributes, err := captureFileAttributes(file)
	require.NoError(t, err)
	require.NotContains(t, attributes, attribute)
}

func TestKernelManagedFileAttributesAreNotCopiedOrRemoved(t *testing.T) {
	for _, name := range []string{
		"security.selinux", "security.ima", "security.evm", "com.apple.provenance",
		"trusted.headlamp", "system.posix_acl_default",
	} {
		require.False(t, isPreservedFileAttribute(name), name)
	}

	for _, name := range []string{
		"user.headlamp-test", "system.posix_acl_access", "system.nfs4_acl",
		"com.apple.quarantine", "com.apple.metadata:_kMDItemUserTags",
	} {
		require.True(t, isPreservedFileAttribute(name), name)
	}

	path := filepath.Join(t.TempDir(), "config")
	require.NoError(t, os.WriteFile(path, []byte("config"), 0o600))
	file := mustOpenForTest(t, path)
	attributes := map[string][]byte{
		"security.selinux": []byte("not writable"), "com.apple.provenance": []byte("not writable"),
	}
	require.NoError(t, replaceFileAttributes(file, attributes))
	actual, err := captureFileAttributes(file)
	require.NoError(t, err)
	require.NotContains(t, actual, "security.selinux")
	require.NotContains(t, actual, "com.apple.provenance")
}

func TestReplaceFileAttributesRemovesStaleAndUpdatesAttributes(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	require.NoError(t, os.WriteFile(path, []byte("config"), 0o600))

	file, err := os.OpenFile(path, os.O_RDWR, 0) //nolint:gosec // Test-owned kubeconfig.
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, file.Close()) })

	const (
		stale     = "user.headlamp-stale"
		updated   = "user.headlamp-updated"
		unchanged = "user.headlamp-unchanged"
		added     = "user.headlamp-added"
	)

	for name, value := range map[string][]byte{
		stale: []byte("stale"), updated: []byte("old"), unchanged: []byte("keep"),
	} {
		err = unix.Fsetxattr(int(file.Fd()), name, value, 0)
		if errors.Is(err, unix.ENOTSUP) || errors.Is(err, unix.EOPNOTSUPP) {
			t.Skip("test filesystem does not support extended attributes")
		}

		require.NoError(t, err)
	}

	attributes, err := captureFileAttributes(file)
	require.NoError(t, err)
	delete(attributes, stale)
	attributes[updated] = []byte("new")
	attributes[added] = []byte("added")

	for range 2 {
		require.NoError(t, replaceFileAttributes(file, attributes))

		actual, err := captureFileAttributes(file)
		require.NoError(t, err)
		require.NotContains(t, actual, stale)
		require.Equal(t, attributes, actual)
	}
}

func TestStagedKubeconfigClearsInheritedLinuxACLBeforeWrite(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("POSIX default ACL inheritance is Linux-specific")
	}

	dir := t.TempDir()
	directory, err := os.Open(dir) //nolint:gosec // Test-owned temporary directory.
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, directory.Close()) })

	err = unix.Fsetxattr(
		int(directory.Fd()), "system.posix_acl_default", linuxDefaultACLForTest(), 0,
	)
	if errors.Is(err, unix.ENOTSUP) || errors.Is(err, unix.EOPNOTSUPP) {
		t.Skip("test filesystem does not support POSIX ACLs")
	}

	require.NoError(t, err)

	ops := defaultAtomicWriteOps()
	ops.write = func(file *os.File, data []byte) (int, error) {
		stagingInfo, statErr := os.Stat(filepath.Dir(file.Name()))
		require.NoError(t, statErr)
		require.Zero(t, stagingInfo.Mode().Perm()&0o077)

		_, attrErr := unix.Fgetxattr(int(file.Fd()), posixAccessACLAttribute, nil)
		require.ErrorIs(t, attrErr, unix.ENODATA, "staging must not inherit a readable ACL before credentials are written")

		return file.Write(data)
	}

	require.NoError(t, writeMergedConfigWithOps(
		testAtomicConfig("https://uploaded.example.test", "uploaded"),
		dir,
		nil,
		ops,
	))

	stagingDirs, err := filepath.Glob(filepath.Join(dir, ".headlamp-kubeconfig-staging-*"))
	require.NoError(t, err)
	require.Empty(t, stagingDirs)
}

func TestAtomicKubeconfigWritePreservesLinuxAccessACL(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("POSIX ACL inheritance is Linux-specific")
	}

	dir := t.TempDir()
	directory, err := os.Open(dir) //nolint:gosec // Test-owned temporary directory.
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, directory.Close()) })

	err = unix.Fsetxattr(
		int(directory.Fd()), "system.posix_acl_default", linuxDefaultACLForTest(), 0,
	)
	if errors.Is(err, unix.ENOTSUP) || errors.Is(err, unix.EOPNOTSUPP) {
		t.Skip("test filesystem does not support POSIX ACLs")
	}

	require.NoError(t, err)

	path := filepath.Join(dir, "config")
	require.NoError(t, clientcmd.WriteToFile(
		testAtomicConfig("https://original.example.test", "original"), path,
	))

	file, err := os.OpenFile(path, os.O_RDWR, 0) //nolint:gosec // Test-owned kubeconfig.
	require.NoError(t, err)
	accessACLSize, err := unix.Fgetxattr(int(file.Fd()), posixAccessACLAttribute, nil)
	require.NoError(t, err)
	require.NoError(t, file.Close())
	require.Positive(t, accessACLSize)

	before, err := captureFileAttributes(mustOpenForTest(t, path))
	require.NoError(t, err)
	require.NotEmpty(t, before[posixAccessACLAttribute])

	require.NoError(t, ModifyConfigFile(path, func(config *clientcmdapi.Config) error {
		config.Clusters["cluster"].Server = "https://updated.example.test"

		return nil
	}))

	after, err := captureFileAttributes(mustOpenForTest(t, path))
	require.NoError(t, err)
	require.Equal(t, before[posixAccessACLAttribute], after[posixAccessACLAttribute])
}

func linuxDefaultACLForTest() []byte {
	defaultACL := make([]byte, 4+4*8)
	binary.LittleEndian.PutUint32(defaultACL, 2)

	entries := []struct {
		tag  uint16
		perm uint16
		id   uint32
	}{
		{1, 7, ^uint32(0)},
		{4, 7, ^uint32(0)},
		{16, 4, ^uint32(0)},
		{32, 0, ^uint32(0)},
	}

	for i, entry := range entries {
		offset := 4 + i*8
		binary.LittleEndian.PutUint16(defaultACL[offset:], entry.tag)
		binary.LittleEndian.PutUint16(defaultACL[offset+2:], entry.perm)
		binary.LittleEndian.PutUint32(defaultACL[offset+4:], entry.id)
	}

	return defaultACL
}

func mustOpenForTest(t *testing.T, path string) *os.File {
	t.Helper()

	file, err := os.Open(path) //nolint:gosec // Test-owned kubeconfig.
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, file.Close()) })

	return file
}
