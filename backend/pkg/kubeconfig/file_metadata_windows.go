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

	var token windows.Token
	if err := windows.OpenProcessToken(windows.CurrentProcess(), windows.TOKEN_QUERY, &token); err != nil {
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

	return equalWindowsSecurityDescriptors(left.descriptor.String(), right.descriptor.String())
}

// setWindowsSecurityDescriptor applies descriptor to file and verifies the result.
func setWindowsSecurityDescriptor(file *os.File, descriptor *windows.SECURITY_DESCRIPTOR) error {
	if _, err := file.Stat(); err != nil {
		return fmt.Errorf("checking kubeconfig security handle: %w", err)
	}

	current, err := windows.GetSecurityInfo(
		windows.Handle(file.Fd()), windows.SE_FILE_OBJECT, copiedSecurityInformation,
	)
	if err != nil {
		return fmt.Errorf("reading kubeconfig security descriptor: %w", err)
	}

	owner, group, err := windowsDescriptorIdentity(descriptor)
	if err != nil {
		return err
	}

	currentOwner, currentGroup, err := windowsDescriptorIdentity(current)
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

	if equalWindowsSecurityDescriptors(current.String(), descriptor.String()) {
		return nil
	}

	securityHandle, closeHandle, err := applyWindowsSecurityDescriptor(file, securityInformation, owner, group, dacl)
	if err != nil {
		return err
	}

	if closeHandle {
		defer func() { _ = windows.CloseHandle(securityHandle) }()
	}

	return verifyWindowsSecurityDescriptor(securityHandle, descriptor)
}

// applyWindowsSecurityDescriptor retries with a security-only handle when needed.
func applyWindowsSecurityDescriptor(
	file *os.File, information windows.SECURITY_INFORMATION, owner, group *windows.SID, dacl *windows.ACL,
) (windows.Handle, bool, error) {
	apply := func(handle windows.Handle) error {
		return windows.SetSecurityInfo(
			handle,
			windows.SE_FILE_OBJECT,
			information,
			owner,
			group,
			dacl,
			nil,
		)
	}

	handle := windows.Handle(file.Fd())

	err := apply(handle)
	if errors.Is(err, windows.ERROR_ACCESS_DENIED) {
		handle, err = openWindowsSecurityHandleFor(
			file, windowsSecurityAccess(information),
		)
		if err != nil {
			return 0, false, err
		}

		if err = apply(handle); err != nil {
			_ = windows.CloseHandle(handle)

			return 0, false, fmt.Errorf("preserving kubeconfig security descriptor: %w", err)
		}

		return handle, true, nil
	}

	if err != nil {
		return 0, false, fmt.Errorf("preserving kubeconfig security descriptor: %w", err)
	}

	return handle, false, nil
}

// verifyWindowsSecurityDescriptor checks that the applied owner, group, and DACL match descriptor.
func verifyWindowsSecurityDescriptor(handle windows.Handle, descriptor *windows.SECURITY_DESCRIPTOR) error {
	applied, err := windows.GetSecurityInfo(
		handle,
		windows.SE_FILE_OBJECT,
		copiedSecurityInformation,
	)
	if err != nil {
		return fmt.Errorf("verifying kubeconfig security descriptor: %w", err)
	}

	if applied == nil {
		return fmt.Errorf("staged kubeconfig security descriptor is missing")
	}

	if !equalWindowsSecurityDescriptors(applied.String(), descriptor.String()) {
		return fmt.Errorf(
			"staged kubeconfig security descriptor changed while being preserved: got %q, want %q",
			applied.String(),
			descriptor.String(),
		)
	}

	return nil
}

// windowsDescriptorIdentity returns descriptor's owner and group or an error reading either.
func windowsDescriptorIdentity(descriptor *windows.SECURITY_DESCRIPTOR) (*windows.SID, *windows.SID, error) {
	owner, err := windowsDescriptorOwner(descriptor)
	if err != nil {
		return nil, nil, err
	}

	group, err := windowsDescriptorGroup(descriptor)
	if err != nil {
		return nil, nil, err
	}

	return owner, group, nil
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

// filterInheritedSecurityDescriptor removes inherited ACEs from an unprotected DACL in value.
func filterInheritedSecurityDescriptor(value string) string {
	start := strings.Index(value, "D:")
	if start == -1 {
		return value
	}

	acesStart, end := windowsDACLBounds(value, start+2)

	flags := value[start+2 : acesStart]
	if strings.Contains(flags, "P") {
		return value
	}

	var filtered strings.Builder

	for _, ace := range windowsDACLACEs(value[acesStart:end]) {
		fields := strings.SplitN(ace[1:len(ace)-1], ";", 3)
		if len(fields) >= 2 && strings.Contains(fields[1], "ID") {
			continue
		}

		filtered.WriteString(ace)
	}

	return value[:acesStart] + filtered.String() + value[end:]
}

// normalizeSecurityDescriptor ignores parent-derived ACEs in unprotected DACLs and auto-inheritance bookkeeping.
func normalizeSecurityDescriptor(value string) string {
	return normalizeWindowsExplicitSecurityDescriptor(filterWindowsDuplicateInheritedACEs(value))
}

// normalizeWindowsExplicitSecurityDescriptor keeps explicit entries, including copies of inherited entries.
func normalizeWindowsExplicitSecurityDescriptor(value string) string {
	const daclPrefix = "D:"

	start := strings.Index(value, daclPrefix)
	if start == -1 {
		return value
	}

	flagsStart := start + len(daclPrefix)
	flagsEnd, _ := windowsDACLBounds(value, flagsStart)
	flags := value[flagsStart:flagsEnd]
	flags = strings.ReplaceAll(flags, "AI", "")
	flags = strings.ReplaceAll(flags, "AR", "")

	value = value[:flagsStart] + flags + value[flagsEnd:]

	if strings.Contains(flags, "P") {
		return value
	}

	return filterInheritedSecurityDescriptor(value)
}

// equalWindowsSecurityDescriptors tolerates explicit copies of an inherited ACE that ReplaceFileW can add.
func equalWindowsSecurityDescriptors(left, right string) bool {
	normalizedLeft, normalizedRight := normalizeSecurityDescriptor(left), normalizeSecurityDescriptor(right)
	if normalizedLeft == normalizedRight ||
		normalizeWindowsExplicitSecurityDescriptor(left) == normalizeWindowsExplicitSecurityDescriptor(right) {
		return true
	}

	start := strings.Index(normalizedLeft, "D:")

	rightStart := strings.Index(normalizedRight, "D:")
	if start == -1 || rightStart == -1 {
		return false
	}

	leftFlags, _ := windowsDACLBounds(normalizedLeft, start+2)

	rightFlags, _ := windowsDACLBounds(normalizedRight, rightStart+2)
	if strings.Contains(normalizedLeft[start+2:leftFlags], "P") ||
		strings.Contains(normalizedRight[rightStart+2:rightFlags], "P") {
		return false
	}

	// A duplicate explicit ACE is indistinguishable from ReplaceFileW's copy
	// when it matches an inherited ACE in that same descriptor.
	// Keep explicit-only ACEs (including changes to their order) significant.
	leftWithoutCopies := normalizeSecurityDescriptor(filterWindowsDuplicateInheritedACEs(left))
	rightWithoutCopies := normalizeSecurityDescriptor(filterWindowsDuplicateInheritedACEs(right))

	return leftWithoutCopies == normalizedRight || normalizedLeft == rightWithoutCopies ||
		leftWithoutCopies == rightWithoutCopies
}

// filterWindowsDuplicateInheritedACEs removes explicit ACEs duplicated by an inherited ACE.
func filterWindowsDuplicateInheritedACEs(value string) string {
	start := strings.Index(value, "D:")
	if start == -1 {
		return value
	}

	acesStart, end := windowsDACLBounds(value, start+2)
	if strings.Contains(value[start+2:acesStart], "P") {
		return value
	}

	aces := windowsDACLACEs(value[acesStart:end])
	inherited := make(map[string]bool, len(aces))

	for _, ace := range aces {
		fields := strings.SplitN(ace[1:len(ace)-1], ";", 3)
		if len(fields) >= 2 && strings.Contains(fields[1], "ID") {
			fields[1] = strings.ReplaceAll(fields[1], "ID", "")
			inherited["("+strings.Join(fields, ";")+")"] = true
		}
	}

	var filtered strings.Builder

	for _, ace := range aces {
		fields := strings.SplitN(ace[1:len(ace)-1], ";", 3)
		if len(fields) >= 2 && !strings.Contains(fields[1], "ID") && inherited[ace] {
			continue
		}

		filtered.WriteString(ace)
	}

	return value[:acesStart] + filtered.String() + value[end:]
}

// windowsDACLBounds locates the ACEs and the end of the DACL, excluding any SACL.
func windowsDACLBounds(value string, start int) (int, int) {
	end := len(value)
	if sacl := strings.Index(value[start:], "S:"); sacl != -1 {
		end = start + sacl
	}

	if ace := strings.IndexByte(value[start:end], '('); ace != -1 {
		return start + ace, end
	}

	return end, end
}

// windowsDACLACEs splits ACEs without dropping their order or nested condition parentheses.
func windowsDACLACEs(value string) []string {
	var aces []string

	depth, start := 0, 0

	for i, char := range value {
		switch char {
		case '(':
			if depth == 0 {
				start = i
			}

			depth++
		case ')':
			if depth > 0 {
				depth--
				if depth == 0 {
					aces = append(aces, value[start:i+1])
				}
			}
		}
	}

	return aces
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
