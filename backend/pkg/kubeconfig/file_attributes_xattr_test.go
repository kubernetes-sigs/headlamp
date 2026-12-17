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
	"testing"

	"github.com/stretchr/testify/require"
	"golang.org/x/sys/unix"
)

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
