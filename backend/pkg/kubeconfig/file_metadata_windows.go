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
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

const copiedSecurityInformation = windows.OWNER_SECURITY_INFORMATION |
	windows.GROUP_SECURITY_INFORMATION |
	windows.DACL_SECURITY_INFORMATION

// fileMetadata contains Windows access metadata retained across replacement.
type fileMetadata struct {
	// mode contains the Windows attributes exposed through os.FileMode.
	mode os.FileMode
	// descriptor contains the copied owner, group, and DACL.
	descriptor *windows.SECURITY_DESCRIPTOR
}

// defaultFileMetadata creates metadata that preserves only mode.
func defaultFileMetadata(mode os.FileMode) fileMetadata {
	return fileMetadata{mode: mode}
}

// createStagingFile creates a uniquely named file in dir with the secure metadata required for staging.
func createStagingFile(dir, pattern string, metadata fileMetadata) (*os.File, error) {
	descriptor, err := stagingSecurityDescriptor(metadata)
	if err != nil {
		return nil, err
	}

	for range 10 {
		probe, err := os.CreateTemp(dir, pattern)
		if err != nil {
			return nil, err
		}

		path := probe.Name()
		if err := probe.Close(); err != nil {
			_ = os.Remove(path)

			return nil, err
		}

		if err := os.Remove(path); err != nil {
			return nil, err
		}

		encoded, err := windows.UTF16PtrFromString(path)
		if err != nil {
			return nil, err
		}

		securityAttributes := windows.SecurityAttributes{
			Length:             uint32(unsafe.Sizeof(windows.SecurityAttributes{})),
			SecurityDescriptor: descriptor,
		}
		handle, err := windows.CreateFile(
			encoded,
			windows.GENERIC_READ|windows.GENERIC_WRITE|
				windows.READ_CONTROL|windows.WRITE_DAC,
			0,
			&securityAttributes,
			windows.CREATE_NEW,
			windows.FILE_ATTRIBUTE_NORMAL,
			0,
		)
		if errors.Is(err, windows.ERROR_FILE_EXISTS) {
			continue
		}

		if err != nil {
			return nil, err
		}

		return os.NewFile(uintptr(handle), filepath.Clean(path)), nil
	}

	return nil, fmt.Errorf("allocating a unique staged kubeconfig in %q", dir)
}

// cleanupStagingFile is a no-op because Windows staging files live directly in the target directory.
func cleanupStagingFile(string) error {
	return nil
}

// secureStagingFile restricts file according to the platform staging policy and metadata.
func secureStagingFile(file *os.File, _ string, metadata fileMetadata) error {
	descriptor, err := stagingSecurityDescriptor(metadata)
	if err != nil {
		return err
	}

	return setWindowsSecurityDescriptor(file, descriptor)
}

// stagingSecurityDescriptor returns metadata's descriptor or creates an owner-only descriptor.
func stagingSecurityDescriptor(metadata fileMetadata) (*windows.SECURITY_DESCRIPTOR, error) {
	if metadata.descriptor != nil {
		return metadata.descriptor, nil
	}

	token, err := windows.OpenCurrentProcessToken()
	if err != nil {
		return nil, fmt.Errorf("opening staging-file token: %w", err)
	}
	defer func() { _ = token.Close() }()

	user, err := token.GetTokenUser()
	if err != nil {
		return nil, fmt.Errorf("reading staging-file token owner: %w", err)
	}

	sid := user.User.Sid.String()
	descriptor, err := windows.SecurityDescriptorFromString(
		"O:" + sid + "G:" + sid + "D:P(A;;FA;;;" + sid + ")",
	)
	if err != nil {
		return nil, fmt.Errorf("creating staging-file security descriptor: %w", err)
	}

	return descriptor, nil
}

// captureFileMetadata captures access metadata for info and file, returning any metadata read error.
func captureFileMetadata(file *os.File, info os.FileInfo) (fileMetadata, error) {
	descriptor, err := windows.GetSecurityInfo(
		windows.Handle(file.Fd()),
		windows.SE_FILE_OBJECT,
		copiedSecurityInformation,
	)
	if err != nil {
		return fileMetadata{}, err
	}

	if descriptor == nil {
		return fileMetadata{}, fmt.Errorf("kubeconfig has no Windows security descriptor")
	}

	return fileMetadata{mode: info.Mode(), descriptor: descriptor}, nil
}

// applyFileMetadata applies metadata to file and verifies protected metadata where supported.
func applyFileMetadata(file *os.File, metadata fileMetadata) error {
	if err := file.Chmod(metadata.mode); err != nil {
		return fmt.Errorf("preserving kubeconfig attributes: %w", err)
	}

	if metadata.descriptor == nil {
		return nil
	}

	return setWindowsSecurityDescriptor(file, metadata.descriptor)
}

// equalFileMetadata reports whether left and right describe the same access metadata.
func equalFileMetadata(left, right fileMetadata) bool {
	if left.mode != right.mode {
		return false
	}

	if left.descriptor == nil || right.descriptor == nil {
		return left.descriptor == nil && right.descriptor == nil
	}

	return normalizeSecurityDescriptor(left.descriptor.String()) ==
		normalizeSecurityDescriptor(right.descriptor.String())
}

// setWindowsSecurityDescriptor applies descriptor to file and verifies the result.
func setWindowsSecurityDescriptor(file *os.File, descriptor *windows.SECURITY_DESCRIPTOR) error {
	current, err := windows.GetSecurityInfo(
		windows.Handle(file.Fd()), windows.SE_FILE_OBJECT, copiedSecurityInformation,
	)
	if err != nil {
		return fmt.Errorf("reading kubeconfig security descriptor: %w", err)
	}

	owner, err := windowsDescriptorOwner(descriptor)
	if err != nil {
		return err
	}

	currentOwner, err := windowsDescriptorOwner(current)
	if err != nil {
		return err
	}

	group, err := windowsDescriptorGroup(descriptor)
	if err != nil {
		return err
	}

	currentGroup, err := windowsDescriptorGroup(current)
	if err != nil {
		return err
	}

	dacl, securityInformation, err := daclSecurityInformation(descriptor)
	if err != nil {
		return err
	}

	if owner.String() != currentOwner.String() {
		securityInformation |= windows.OWNER_SECURITY_INFORMATION
	}

	if group.String() != currentGroup.String() {
		securityInformation |= windows.GROUP_SECURITY_INFORMATION
	}

	if normalizeSecurityDescriptor(current.String()) ==
		normalizeSecurityDescriptor(descriptor.String()) {
		return nil
	}

	apply := func(handle windows.Handle) error {
		return windows.SetSecurityInfo(
			handle,
			windows.SE_FILE_OBJECT,
			securityInformation,
			owner,
			group,
			dacl,
			nil,
		)
	}

	securityHandle := windows.Handle(file.Fd())
	closeHandle := false
	err = apply(securityHandle)
	if errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		securityHandle, err = openWindowsSecurityHandleFor(
			file, windowsSecurityAccess(securityInformation),
		)
		if err != nil {
			return err
		}

		closeHandle = true
		err = apply(securityHandle)
	}

	if closeHandle {
		defer func() { _ = windows.CloseHandle(securityHandle) }()
	}

	if err != nil {
		return fmt.Errorf("preserving kubeconfig security descriptor: %w", err)
	}

	applied, err := windows.GetSecurityInfo(
		securityHandle,
		windows.SE_FILE_OBJECT,
		copiedSecurityInformation,
	)
	if err != nil {
		return fmt.Errorf("verifying kubeconfig security descriptor: %w", err)
	}

	if applied == nil {
		return fmt.Errorf("staged kubeconfig security descriptor is missing")
	}

	if normalizeSecurityDescriptor(applied.String()) != normalizeSecurityDescriptor(descriptor.String()) {
		return fmt.Errorf(
			"staged kubeconfig security descriptor changed while being preserved: got %q, want %q",
			applied.String(),
			descriptor.String(),
		)
	}

	return nil
}

// openWindowsSecurityHandle opens file with the access needed to replace all copied security fields.
func openWindowsSecurityHandle(file *os.File) (windows.Handle, error) {
	return openWindowsSecurityHandleFor(
		file, windows.READ_CONTROL|windows.WRITE_DAC|windows.WRITE_OWNER,
	)
}

// openWindowsSecurityHandleFor opens file with access and verifies it still names the original file.
func openWindowsSecurityHandleFor(file *os.File, access uint32) (windows.Handle, error) {
	path, err := windows.UTF16PtrFromString(file.Name())
	if err != nil {
		return 0, fmt.Errorf("encoding kubeconfig security path: %w", err)
	}

	handle, err := windows.CreateFile(
		path,
		access,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil,
		windows.OPEN_EXISTING,
		windows.FILE_ATTRIBUTE_NORMAL,
		0,
	)
	if err != nil {
		return 0, fmt.Errorf("opening kubeconfig security handle: %w", err)
	}

	original, err := windowsFileIdentity(windows.Handle(file.Fd()))
	if err != nil {
		_ = windows.CloseHandle(handle)

		return 0, err
	}

	opened, err := windowsFileIdentity(handle)
	if err != nil {
		_ = windows.CloseHandle(handle)

		return 0, err
	}

	if original != opened {
		_ = windows.CloseHandle(handle)

		return 0, fmt.Errorf("kubeconfig security path changed while opening its descriptor")
	}

	return handle, nil
}

// windowsSecurityAccess returns the handle permissions needed to set information.
func windowsSecurityAccess(information windows.SECURITY_INFORMATION) uint32 {
	access := uint32(windows.READ_CONTROL)
	if information&(windows.OWNER_SECURITY_INFORMATION|windows.GROUP_SECURITY_INFORMATION) != 0 {
		access |= windows.WRITE_OWNER
	}

	if information&windows.DACL_SECURITY_INFORMATION != 0 {
		access |= windows.WRITE_DAC
	}

	return access
}

// windowsFileID identifies a file by its volume and file index.
type windowsFileID struct {
	// volumeSerial identifies the volume containing the file.
	volumeSerial uint32
	// fileIndex is the volume-specific file identifier.
	fileIndex uint64
}

// windowsFileIdentity returns the volume and file index identifying handle.
func windowsFileIdentity(handle windows.Handle) (windowsFileID, error) {
	var info windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(handle, &info); err != nil {
		return windowsFileID{}, fmt.Errorf("reading kubeconfig file identity: %w", err)
	}

	return windowsFileID{
		volumeSerial: info.VolumeSerialNumber,
		fileIndex:    uint64(info.FileIndexHigh)<<32 | uint64(info.FileIndexLow),
	}, nil
}

// daclSecurityInformation extracts the DACL and flags indicating how descriptor should be applied.
func daclSecurityInformation(
	descriptor *windows.SECURITY_DESCRIPTOR,
) (*windows.ACL, windows.SECURITY_INFORMATION, error) {
	dacl, _, err := descriptor.DACL()
	if errors.Is(err, windows.ERROR_OBJECT_NOT_FOUND) {
		dacl, err = nil, nil
	}

	if err != nil {
		return nil, 0, fmt.Errorf("reading kubeconfig access control list: %w", err)
	}

	securityInformation := windows.SECURITY_INFORMATION(windows.DACL_SECURITY_INFORMATION)

	control, _, err := descriptor.Control()
	if err != nil {
		return nil, 0, fmt.Errorf("reading kubeconfig access control flags: %w", err)
	}

	if control&windows.SE_DACL_PROTECTED != 0 {
		return dacl, securityInformation | windows.PROTECTED_DACL_SECURITY_INFORMATION, nil
	}

	securityInformation |= windows.UNPROTECTED_DACL_SECURITY_INFORMATION
	if dacl == nil {
		return nil, securityInformation, nil
	}

	filtered, filterErr := windows.SecurityDescriptorFromString(
		filterInheritedSecurityDescriptor(descriptor.String()),
	)
	if filterErr != nil {
		return nil, 0, fmt.Errorf("filtering inherited kubeconfig access entries: %w", filterErr)
	}

	dacl, _, err = filtered.DACL()
	if errors.Is(err, windows.ERROR_OBJECT_NOT_FOUND) {
		dacl, err = nil, nil
	}

	if err != nil {
		return nil, 0, fmt.Errorf("reading filtered kubeconfig access control list: %w", err)
	}

	return dacl, securityInformation, nil
}

// windowsDescriptorOwner returns descriptor's owner or an error reading it.
func windowsDescriptorOwner(descriptor *windows.SECURITY_DESCRIPTOR) (*windows.SID, error) {
	owner, _, err := descriptor.Owner()
	if err != nil {
		return nil, fmt.Errorf("reading kubeconfig owner: %w", err)
	}

	return owner, nil
}

// windowsDescriptorGroup returns descriptor's group or an error reading it.
func windowsDescriptorGroup(descriptor *windows.SECURITY_DESCRIPTOR) (*windows.SID, error) {
	group, _, err := descriptor.Group()
	if err != nil {
		return nil, fmt.Errorf("reading kubeconfig group: %w", err)
	}

	return group, nil
}

// filterInheritedSecurityDescriptor removes inherited ACEs from the DACL in value.
func filterInheritedSecurityDescriptor(value string) string {
	start := strings.Index(value, "D:")
	if start == -1 {
		return value
	}

	acesStart := strings.IndexByte(value[start+2:], '(')
	if acesStart == -1 {
		return value
	}

	acesStart += start + 2
	aces := strings.Split(value[acesStart:], ")(")
	filtered := aces[:0]

	for _, ace := range aces {
		trimmed := strings.TrimPrefix(ace, "(")
		trimmed = strings.TrimSuffix(trimmed, ")")
		fields := strings.Split(trimmed, ";")
		if len(fields) == 6 && strings.Contains(fields[1], "ID") {
			continue
		}

		filtered = append(filtered, "("+trimmed+")")
	}

	return value[:acesStart] + strings.Join(filtered, "")
}

// normalizeSecurityDescriptor removes inherited and duplicate details for descriptor comparison.
func normalizeSecurityDescriptor(value string) string {
	const daclPrefix = "D:"

	start := strings.Index(value, daclPrefix)
	if start == -1 {
		return value
	}

	flagsStart := start + len(daclPrefix)
	flagsEnd := strings.IndexByte(value[flagsStart:], '(')

	if flagsEnd == -1 {
		return value
	}

	flagsEnd += flagsStart
	flags := value[flagsStart:flagsEnd]
	flags = strings.ReplaceAll(flags, "AI", "")
	flags = strings.ReplaceAll(flags, "AR", "")

	aces := strings.Split(value[flagsEnd:], ")(")
	for i := range aces {
		ace := strings.TrimPrefix(aces[i], "(")
		ace = strings.TrimSuffix(ace, ")")
		fields := strings.Split(ace, ";")
		if len(fields) != 6 {
			return value
		}

		fields[1] = strings.ReplaceAll(fields[1], "ID", "")
		aces[i] = "(" + strings.Join(fields, ";") + ")"
	}

	unique := aces[:0]
	seen := make(map[string]struct{}, len(aces))
	for _, ace := range aces {
		if _, found := seen[ace]; found {
			continue
		}

		seen[ace] = struct{}{}
		unique = append(unique, ace)
	}

	return value[:flagsStart] + flags + strings.Join(unique, "")
}

// rejectHardLinkedFile reopens path and returns ErrKubeconfigHardLink when it has multiple links.
func rejectHardLinkedFile(path string, info os.FileInfo) error {
	file, err := os.Open(path) //nolint:gosec // Backend-selected kubeconfig path.
	if err != nil {
		return fmt.Errorf("checking kubeconfig hard links: %w", err)
	}
	defer func() { _ = file.Close() }()

	var data windows.ByHandleFileInformation
	if err := windows.GetFileInformationByHandle(windows.Handle(file.Fd()), &data); err != nil {
		return fmt.Errorf("checking kubeconfig hard links: %w", err)
	}

	if data.NumberOfLinks > 1 {
		return fmt.Errorf("%w: %q has %d links", ErrKubeconfigHardLink, path, data.NumberOfLinks)
	}

	_ = info

	return nil
}
