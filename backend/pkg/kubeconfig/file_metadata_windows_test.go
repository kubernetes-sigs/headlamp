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
	require.Equal(t, "D:(A;;GA;;;WD)", normalizeSecurityDescriptor("D:AIAR(A;;GA;;;WD)"))
	require.Equal(t, "D:P(A;;GA;;;WD)", normalizeSecurityDescriptor("D:PAIAR(A;;GA;;;WD)"))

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
	withInheritedDuplicate := "O:S-1-1-0G:S-1-1-0D:AI(A;;FA;;;SY)(A;ID;FA;;;SY)"
	withDifferentInherited := "O:S-1-1-0G:S-1-1-0D:AI(A;;FA;;;SY)(A;ID;FR;;;BU)"
	protected := "O:S-1-1-0G:S-1-1-0D:P(A;;FA;;;SY)(A;ID;FA;;;SY)"

	require.NotEqual(t, normalizeSecurityDescriptor(allowFirst), normalizeSecurityDescriptor(denyFirst))
	require.Equal(t,
		"O:S-1-1-0G:S-1-1-0D:",
		normalizeSecurityDescriptor(withInheritedDuplicate),
	)
	require.Equal(t, "O:S-1-1-0G:S-1-1-0D:(A;;FA;;;SY)",
		normalizeSecurityDescriptor("O:S-1-1-0G:S-1-1-0D:(A;;FA;;;SY)"))
	require.True(t, equalWindowsSecurityDescriptors(withInheritedDuplicate, withDifferentInherited))
	require.NotEqual(t, normalizeSecurityDescriptor("O:S-1-1-0G:S-1-1-0D:(A;;FA;;;SY)"),
		normalizeSecurityDescriptor("O:S-1-1-0G:S-1-1-0D:AI(A;ID;FA;;;SY)"))
	require.Equal(t, protected, normalizeSecurityDescriptor(protected))
	require.NotEqual(t, normalizeSecurityDescriptor(protected),
		normalizeSecurityDescriptor("O:S-1-1-0G:S-1-1-0D:P(A;;FA;;;SY)(A;ID;FR;;;SY)"))
	require.NotEqual(t, normalizeSecurityDescriptor(withInheritedDuplicate),
		normalizeSecurityDescriptor(protected))
	require.Equal(t,
		"O:S-1-1-0G:S-1-1-0D:(A;;FA;;;SY)(D;;FR;;;BU)",
		filterInheritedSecurityDescriptor(
			"O:S-1-1-0G:S-1-1-0D:(A;;FA;;;SY)(A;ID;FA;;;BU)(D;;FR;;;BU)",
		),
	)
	require.Equal(t, protected, filterInheritedSecurityDescriptor(protected))
	require.True(t, equalWindowsSecurityDescriptors(
		"O:S-1-1-0G:S-1-1-0D:(A;ID;FA;;;SY)",
		"O:S-1-1-0G:S-1-1-0D:AI(A;;FA;;;SY)(A;ID;FA;;;SY)",
	))
	require.False(t, equalWindowsSecurityDescriptors(
		"O:S-1-1-0G:S-1-1-0D:(A;;FA;;;SY)",
		"O:S-1-1-0G:S-1-1-0D:AI(A;ID;FA;;;SY)",
	))
	require.False(t, equalWindowsSecurityDescriptors(
		"O:S-1-1-0G:S-1-1-0D:(A;ID;FA;;;SY)",
		"O:S-1-2-0G:S-1-1-0D:(A;ID;FA;;;SY)",
	))
}

func TestWindowsMovedKubeconfigRecalculatesOnlyUnprotectedInheritedACEs(t *testing.T) {
	root := t.TempDir()
	source, target := filepath.Join(root, "source"), filepath.Join(root, "target")
	require.NoError(t, os.Mkdir(source, 0o700))
	require.NoError(t, os.Mkdir(target, 0o700))

	owner, err := windowsDescriptorOwner(namedSecurityDescriptorForTest(t, root))
	require.NoError(t, err)
	setWindowsTestParentDACL(t, source, owner.String(), "BU")
	setWindowsTestParentDACL(t, target, owner.String(), "AU")

	operations := []struct {
		name string
		run  func(string) error
	}{
		{"tag", func(path string) error {
			return ModifyConfigFile(path, func(config *clientcmdapi.Config) error {
				config.CurrentContext = "original"
				return nil
			})
		}},
		{"rename", func(path string) error {
			return ModifyConfigFile(path, func(config *clientcmdapi.Config) error {
				config.Contexts["renamed"] = config.Contexts["original"]
				delete(config.Contexts, "original")

				return nil
			})
		}},
		{"merge", func(path string) error {
			return WriteToFile(testAtomicConfig("https://merged.example.test", "merged"), filepath.Dir(path))
		}},
		{"delete", func(path string) error { return RemoveContextFromFile("original", path) }},
	}

	for _, operation := range operations {
		t.Run(operation.name, func(t *testing.T) {
			testWindowsMovedKubeconfigOperation(t, source, target, operation.name, operation.run)
		})
	}
}

func testWindowsMovedKubeconfigOperation(t *testing.T, source, target, name string, operation func(string) error) {
	t.Helper()

	sourceDir, targetDir := filepath.Join(source, name), filepath.Join(target, name)
	require.NoError(t, os.Mkdir(sourceDir, 0o700))
	require.NoError(t, os.Mkdir(targetDir, 0o700))

	sourcePath := filepath.Join(sourceDir, "config")
	path := filepath.Join(targetDir, "config")

	require.NoError(t, clientcmd.WriteToFile(
		testAtomicConfig("https://original.example.test", "original"), sourcePath,
	))
	original := namedSecurityDescriptorForTest(t, sourcePath)

	originalString := original.String()
	aceStart, _ := windowsDACLBounds(originalString, strings.Index(originalString, "D:")+2)
	// Use a canonical SDDL trustee and rights distinct from either inherited ACE.
	const explicit = "(A;;FR;;;SY)"

	originalString = originalString[:aceStart] + explicit + originalString[aceStart:]
	withExplicit, err := windows.SecurityDescriptorFromString(originalString)
	require.NoError(t, err)
	setWindowsTestDACL(t, sourcePath, withExplicit, windows.UNPROTECTED_DACL_SECURITY_INFORMATION)

	before := namedSecurityDescriptorForTest(t, sourcePath)
	require.Contains(t, before.String(), "ID;")
	require.Contains(t, before.String(), "ID;FR;;;BU")
	require.Contains(t, before.String(), explicit)
	require.NoError(t, os.Rename(sourcePath, path))
	moved := namedSecurityDescriptorForTest(t, path)
	require.Equal(t, before.String(), moved.String())

	require.NoError(t, operation(path))
	after := namedSecurityDescriptorForTest(t, path)
	require.Contains(t, after.String(), "ID;FR;;;AU")
	require.NotContains(t, after.String(), "ID;FR;;;BU")
	require.Contains(t, after.String(), explicit)
	require.Equal(t, normalizeSecurityDescriptor(moved.String()), normalizeSecurityDescriptor(after.String()))

	assertWindowsMovedKubeconfigOperation(t, path, name)
}

func assertWindowsMovedKubeconfigOperation(t *testing.T, path, name string) {
	t.Helper()

	loaded, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)

	switch name {
	case "tag":
		require.Equal(t, "original", loaded.CurrentContext)
	case "rename":
		require.Contains(t, loaded.Contexts, "renamed")
		require.NotContains(t, loaded.Contexts, "original")
	case "merge":
		require.Contains(t, loaded.Contexts, "merged")
	case "delete":
		require.NotContains(t, loaded.Contexts, "original")
	}
}

func setWindowsTestParentDACL(t *testing.T, path, owner, extra string) {
	t.Helper()

	descriptor, err := windows.SecurityDescriptorFromString(
		"D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;" + owner + ")(A;OICI;FR;;;" + extra + ")",
	)
	require.NoError(t, err)
	setWindowsTestDACL(t, path, descriptor, windows.PROTECTED_DACL_SECURITY_INFORMATION)
}

func setWindowsTestDACL(
	t *testing.T, path string, descriptor *windows.SECURITY_DESCRIPTOR, flags windows.SECURITY_INFORMATION,
) {
	t.Helper()

	encoded, err := windows.UTF16PtrFromString(path)
	require.NoError(t, err)
	handle, err := windows.CreateFile(encoded, windows.READ_CONTROL|windows.WRITE_DAC,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE, nil, windows.OPEN_EXISTING,
		windows.FILE_FLAG_BACKUP_SEMANTICS, 0)
	require.NoError(t, err)

	defer func() { require.NoError(t, windows.CloseHandle(handle)) }()

	dacl, _, err := descriptor.DACL()
	require.NoError(t, err)
	require.NoError(t, windows.SetSecurityInfo(handle, windows.SE_FILE_OBJECT,
		windows.DACL_SECURITY_INFORMATION|flags, nil, nil, dacl, nil))
}
