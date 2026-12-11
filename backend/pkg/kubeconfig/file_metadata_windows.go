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
	"strings"

	"golang.org/x/sys/windows"
)

const copiedSecurityInformation = windows.OWNER_SECURITY_INFORMATION |
	windows.GROUP_SECURITY_INFORMATION |
	windows.DACL_SECURITY_INFORMATION

type fileMetadata struct {
	mode       os.FileMode
	descriptor *windows.SECURITY_DESCRIPTOR
}

func defaultFileMetadata(mode os.FileMode) fileMetadata {
	return fileMetadata{mode: mode}
}

func secureStagingFile(_ *os.File, path string, metadata fileMetadata) error {
	if metadata.descriptor != nil {
		return setWindowsSecurityDescriptor(path, metadata.descriptor)
	}

	token, err := windows.OpenCurrentProcessToken()
	if err != nil {
		return fmt.Errorf("opening staging-file token: %w", err)
	}
	defer func() { _ = token.Close() }()

	user, err := token.GetTokenUser()
	if err != nil {
		return fmt.Errorf("reading staging-file token owner: %w", err)
	}

	sid := user.User.Sid.String()
	descriptor, err := windows.SecurityDescriptorFromString(
		"O:" + sid + "G:" + sid + "D:P(A;;FA;;;" + sid + ")",
	)
	if err != nil {
		return fmt.Errorf("creating staging-file security descriptor: %w", err)
	}

	return setWindowsSecurityDescriptor(path, descriptor)
}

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

func applyFileMetadata(path string, metadata fileMetadata) error {
	if err := os.Chmod(path, metadata.mode); err != nil {
		return fmt.Errorf("preserving kubeconfig attributes: %w", err)
	}

	if metadata.descriptor == nil {
		return nil
	}

	return setWindowsSecurityDescriptor(path, metadata.descriptor)
}

func setWindowsSecurityDescriptor(path string, descriptor *windows.SECURITY_DESCRIPTOR) error {
	owner, _, err := descriptor.Owner()
	if err != nil {
		return fmt.Errorf("reading kubeconfig owner: %w", err)
	}

	group, _, err := descriptor.Group()
	if err != nil {
		return fmt.Errorf("reading kubeconfig group: %w", err)
	}

	dacl, securityInformation, err := daclSecurityInformation(descriptor)
	if err != nil {
		return err
	}

	if err := windows.SetNamedSecurityInfo(
		path,
		windows.SE_FILE_OBJECT,
		securityInformation,
		owner,
		group,
		dacl,
		nil,
	); err != nil {
		return fmt.Errorf("preserving kubeconfig security descriptor: %w", err)
	}

	applied, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, copiedSecurityInformation)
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

	securityInformation := windows.SECURITY_INFORMATION(copiedSecurityInformation)

	control, _, err := descriptor.Control()
	if err != nil {
		return nil, 0, fmt.Errorf("reading kubeconfig access control flags: %w", err)
	}

	if control&windows.SE_DACL_PROTECTED != 0 {
		securityInformation |= windows.PROTECTED_DACL_SECURITY_INFORMATION
	} else {
		securityInformation |= windows.UNPROTECTED_DACL_SECURITY_INFORMATION
	}

	return dacl, securityInformation, nil
}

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

	return value[:flagsStart] + flags + value[flagsEnd:]
}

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
