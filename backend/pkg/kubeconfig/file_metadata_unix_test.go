//go:build unix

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

package kubeconfig //nolint:testpackage // Verifies internal ownership metadata snapshots.

import (
	"encoding/binary"
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"

	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

func TestAtomicKubeconfigWritePreservesOwnershipAndMode(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	require.NoError(t, clientcmd.WriteToFile(testAtomicConfig("https://original.example.test", "original"), path))
	require.NoError(t, os.Chmod(path, 0o640)) //nolint:gosec // Test-owned mode.

	before, err := os.Stat(path)
	require.NoError(t, err)

	beforeStat := before.Sys().(*syscall.Stat_t)

	require.NoError(t, ModifyConfigFile(path, func(config *clientcmdapi.Config) error {
		config.Clusters["cluster"].Server = "https://updated.example.test"
		return nil
	}))

	after, err := os.Stat(path)
	require.NoError(t, err)

	afterStat := after.Sys().(*syscall.Stat_t)
	require.Equal(t, before.Mode().Perm(), after.Mode().Perm())
	require.Equal(t, beforeStat.Uid, afterStat.Uid)
	require.Equal(t, beforeStat.Gid, afterStat.Gid)
}

//nolint:funlen // The permission and ACL boundary cases share one ownership fixture.
func TestUnixOwnershipAllowsEPERMOnlyWhenGroupCannotGrantAccess(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	require.NoError(t, os.WriteFile(path, []byte("config"), 0o600))
	info, err := os.Stat(path)
	require.NoError(t, err)

	stat := info.Sys().(*syscall.Stat_t)
	metadata := fileMetadata{
		mode: 0o600, uid: int(stat.Uid), gid: int(stat.Gid) + 1, preserveSystemData: true,
	}
	current := fileMetadata{
		mode: metadata.mode, uid: metadata.uid, gid: int(stat.Gid), preserveSystemData: true,
	}

	calls := 0
	denied := func(uid, gid int) error {
		calls++

		require.Equal(t, -1, uid)
		require.Equal(t, metadata.gid, gid)

		return syscall.EPERM
	}
	require.NoError(t, preserveUnixOwnershipWithChown(info, metadata, denied))
	require.Equal(t, 1, calls)
	require.True(t, equalFileMetadata(current, metadata))
	require.True(t, equalFileMetadata(metadata, current))

	metadata.mode = 0o640
	require.ErrorIs(t, preserveUnixOwnershipWithChown(info, metadata, denied), syscall.EPERM)
	require.False(t, equalFileMetadata(current, metadata))
	metadata.mode = 0o600

	metadata.attributes = map[string][]byte{"system.posix_acl_access": unixGroupACLForTest(0x08, 4)}
	require.ErrorIs(t, preserveUnixOwnershipWithChown(info, metadata, denied), syscall.EPERM)
	require.False(t, equalFileMetadata(current, metadata))
	metadata.attributes = map[string][]byte{"system.posix_acl_access": unixGroupACLForTest(0x04, 4)}
	require.ErrorIs(t, preserveUnixOwnershipWithChown(info, metadata, denied), syscall.EPERM)
	metadata.attributes = map[string][]byte{"system.posix_acl_access": unixGroupACLForTest(0x08, 0)}
	current.attributes = metadata.attributes
	require.NoError(t, preserveUnixOwnershipWithChown(info, metadata, denied))
	require.True(t, equalFileMetadata(current, metadata))

	metadata.attributes = nil
	current.attributes = nil
	metadata.acl = []byte("!#acl 1\ngroup:ABCDEFAB-CDEF-ABCD-EFAB-CDEF0000000C:admin:80:allow:readattr\n")
	require.ErrorIs(t, preserveUnixOwnershipWithChown(info, metadata, denied), syscall.EPERM)
	metadata.acl = []byte("!#acl 1\ngroup::allow:read\n")
	require.ErrorIs(t, preserveUnixOwnershipWithChown(info, metadata, denied), syscall.EPERM)
	metadata.acl = []byte("!#acl 1\ngroup::deny:read\nuser::allow:read\n")
	current.acl = metadata.acl
	require.NoError(t, preserveUnixOwnershipWithChown(info, metadata, denied))
	require.True(t, equalFileMetadata(current, metadata))

	metadata.acl = nil
	metadata.uid++
	require.ErrorIs(t, preserveUnixOwnershipWithChown(info, metadata, func(uid, gid int) error {
		require.Equal(t, metadata.uid, uid)
		require.Equal(t, metadata.gid, gid)

		return syscall.EPERM
	}), syscall.EPERM)
	metadata.uid--
	other := errors.New("chown failed")
	require.ErrorIs(t, preserveUnixOwnershipWithChown(info, metadata, func(int, int) error { return other }), other)
	metadata.gid = int(stat.Gid)
	require.NoError(t, preserveUnixOwnershipWithChown(info, metadata, func(int, int) error {
		t.Fatal("matching ownership should not invoke chown")
		return nil
	}))
}

func TestUnixApplyMetadataToleratesNonmemberGroupWithoutAccess(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root can change the file group")
	}

	groups, err := os.Getgroups()
	require.NoError(t, err)

	if os.Getegid() == 0 {
		t.Skip("the process is already a member of group zero")
	}

	for _, group := range groups {
		if group == 0 {
			t.Skip("the process is already a member of group zero")
		}
	}

	path := filepath.Join(t.TempDir(), "config")
	require.NoError(t, os.WriteFile(path, []byte("config"), 0o600))
	file, err := os.OpenFile(path, os.O_RDWR, 0) //nolint:gosec // Test-owned file.
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, file.Close()) })

	info, err := file.Stat()
	require.NoError(t, err)
	metadata, err := captureFileMetadata(file, info)
	require.NoError(t, err)

	metadata.gid = 0
	require.NoError(t, applyFileMetadata(file, metadata))
}

func unixGroupACLForTest(tag, permission uint16) []byte {
	acl := make([]byte, 12)
	binary.LittleEndian.PutUint32(acl, 2)
	binary.LittleEndian.PutUint16(acl[4:], tag)
	binary.LittleEndian.PutUint16(acl[6:], permission)
	binary.LittleEndian.PutUint32(acl[8:], ^uint32(0))

	return acl
}
