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

package kubeconfig //nolint:testpackage // Tests the internal metadata snapshot and normalization.

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	"golang.org/x/sys/windows"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

func TestWindowsStagingFileIsRestrictedBeforeWrite(t *testing.T) {
	file, err := createStagingFile(
		t.TempDir(), ".headlamp-kubeconfig-*.tmp", defaultFileMetadata(0o600),
	)
	require.NoError(t, err)
	path := file.Name()
	require.NoError(t, file.Close())

	descriptor := namedSecurityDescriptorForTest(t, path).String()
	require.Contains(t, descriptor, "D:P")
	require.NotContains(t, descriptor, "BU")
	require.NotContains(t, descriptor, "WD")
	require.True(t, strings.HasPrefix(descriptor, "O:"))
}

func TestWindowsMetadataErrorsAndNormalization(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	require.NoError(t, os.WriteFile(path, []byte("config"), 0o600))

	info, err := os.Stat(path)
	require.NoError(t, err)
	metadata, err := captureFileMetadata(mustOpenFile(t, path), info)
	require.NoError(t, err)
	require.NotNil(t, metadata.descriptor)

	metadata.descriptor = nil
	file := mustOpenFile(t, path)
	require.NoError(t, applyFileMetadata(file, metadata))

	require.Error(t, rejectHardLinkedFile(filepath.Join(dir, "missing"), info))
	require.NoError(t, rejectHardLinkedFile(path, info))

	require.Equal(t, "owner", normalizeSecurityDescriptor("owner"))
	require.Equal(t, "D:P", normalizeSecurityDescriptor("D:P"))
	require.Equal(t, "D:PR(A;;GA;;;WD)", normalizeSecurityDescriptor("D:PAIR(A;;GA;;;WD)"))

	_, securityInformation, err := daclSecurityInformation(namedSecurityDescriptorForTest(t, path))
	require.NoError(t, err)
	require.NotZero(t, securityInformation)

	noDACLDescriptor, err := windows.SecurityDescriptorFromString("O:SYG:SY")
	require.NoError(t, err)
	noDACL, noDACLInfo, err := daclSecurityInformation(noDACLDescriptor)
	require.NoError(t, err)
	require.Nil(t, noDACL)
	require.NotZero(t, noDACLInfo)
	closed, err := os.OpenFile(path, os.O_RDWR, 0) //nolint:gosec // Test-owned file.
	require.NoError(t, err)
	require.NoError(t, closed.Close())
	require.Error(t, setWindowsSecurityDescriptor(
		closed, namedSecurityDescriptorForTest(t, path),
	))
}

func mustOpenFile(t *testing.T, path string) *os.File {
	t.Helper()
	file, err := os.OpenFile(path, os.O_RDWR, 0) //nolint:gosec // Test-owned file.
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, file.Close()) })
	return file
}

func TestAtomicKubeconfigWritePreservesSecurityDescriptor(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	require.NoError(t, clientcmd.WriteToFile(testAtomicConfig("https://original.example.test", "original"), path))

	before := namedSecurityDescriptorForTest(t, path)
	require.NoError(t, ModifyConfigFile(path, func(config *clientcmdapi.Config) error {
		config.Clusters["cluster"].Server = "https://updated.example.test"
		return nil
	}))

	after := namedSecurityDescriptorForTest(t, path)
	require.Equal(t, normalizeSecurityDescriptor(before.String()), normalizeSecurityDescriptor(after.String()))
}

func namedSecurityDescriptorForTest(t *testing.T, path string) *windows.SECURITY_DESCRIPTOR {
	t.Helper()

	descriptor, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, copiedSecurityInformation)
	require.NoError(t, err)
	require.NotNil(t, descriptor)

	return descriptor
}

func TestNormalizeSecurityDescriptorPreservesACEResolutionOrder(t *testing.T) {
	allowFirst := "O:S-1-1-0G:S-1-1-0D:(A;;FR;;;WD)(D;;FR;;;WD)"
	denyFirst := "O:S-1-1-0G:S-1-1-0D:(D;;FR;;;WD)(A;;FR;;;WD)"
	withInheritedDuplicate :=
		"O:S-1-1-0G:S-1-1-0D:AI(A;;FA;;;SY)(A;ID;FA;;;SY)"

	require.NotEqual(t, normalizeSecurityDescriptor(allowFirst), normalizeSecurityDescriptor(denyFirst))
	require.Equal(t,
		"O:S-1-1-0G:S-1-1-0D:(A;;FA;;;SY)",
		normalizeSecurityDescriptor(withInheritedDuplicate),
	)
	require.Equal(t,
		"O:S-1-1-0G:S-1-1-0D:(A;;FA;;;SY)(D;;FR;;;BU)",
		filterInheritedSecurityDescriptor(
			"O:S-1-1-0G:S-1-1-0D:(A;;FA;;;SY)(A;ID;FA;;;BU)(D;;FR;;;BU)",
		),
	)
}
