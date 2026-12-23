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
	"bytes"
	"errors"
	"fmt"
	"os"
	"strings"

	"golang.org/x/sys/unix"
)

const maxAttributeCaptureAttempts = 4

// captureFileAttributes returns user and access ACL attributes and any capture error.
func captureFileAttributes(file *os.File) (map[string][]byte, error) {
	names, err := listFileAttributes(file)
	if err != nil {
		return nil, fmt.Errorf("listing kubeconfig access metadata: %w", err)
	}

	attributes := make(map[string][]byte, len(names))

	for _, name := range names {
		if !isPreservedFileAttribute(name) {
			continue
		}

		value, found, err := readFileAttribute(file, name)
		if err != nil {
			return nil, err
		}

		if found {
			attributes[name] = value
		}
	}

	return attributes, nil
}

const posixAccessACLAttribute = "system.posix_acl_access"

// isPreservedFileAttribute excludes kernel-managed metadata that an unprivileged file owner cannot copy.
func isPreservedFileAttribute(name string) bool {
	switch {
	case name == posixAccessACLAttribute, name == "system.nfs4_acl":
		return true
	case strings.HasPrefix(name, "security."), strings.HasPrefix(name, "trusted."),
		strings.HasPrefix(name, "system."), name == "com.apple.provenance":
		return false
	default:
		return true
	}
}

// replaceFileAttributes makes file extended attributes match attributes, removing omitted names.
func replaceFileAttributes(file *os.File, attributes map[string][]byte) error {
	current, err := captureFileAttributes(file)
	if err != nil {
		return err
	}

	for name := range current {
		if _, keep := attributes[name]; keep {
			continue
		}

		if err := unix.Fremovexattr(int(file.Fd()), name); err != nil {
			return fmt.Errorf("removing staged kubeconfig access metadata %q: %w", name, err)
		}
	}

	for name, value := range attributes {
		if !isPreservedFileAttribute(name) {
			continue
		}

		if existing, ok := current[name]; ok && bytes.Equal(existing, value) {
			continue
		}

		if err := unix.Fsetxattr(int(file.Fd()), name, value, 0); err != nil {
			return fmt.Errorf("preserving kubeconfig access metadata %q: %w", name, err)
		}
	}

	return nil
}

// listFileAttributes returns file extended-attribute names, or an empty list when unsupported.
func listFileAttributes(file *os.File) ([]string, error) {
	var buffer []byte

	captured := false

	for range maxAttributeCaptureAttempts {
		size, err := unix.Flistxattr(int(file.Fd()), nil)
		if errors.Is(err, unix.ENOTSUP) || errors.Is(err, unix.EOPNOTSUPP) {
			return nil, nil
		}

		if errors.Is(err, unix.ERANGE) {
			continue
		}

		if err != nil {
			return nil, err
		}

		buffer = make([]byte, size)

		actual, err := unix.Flistxattr(int(file.Fd()), buffer)
		if errors.Is(err, unix.ENOTSUP) || errors.Is(err, unix.EOPNOTSUPP) {
			return nil, nil
		}

		if errors.Is(err, unix.ERANGE) {
			continue
		}

		if err != nil {
			return nil, err
		}

		if actual > len(buffer) {
			continue
		}

		buffer = buffer[:actual]
		captured = true

		break
	}

	if !captured {
		return nil, errors.New("kubeconfig access metadata changed during capture")
	}

	rawNames := bytes.Split(buffer, []byte{0})
	names := make([]string, 0, len(rawNames))

	for _, raw := range rawNames {
		if len(raw) != 0 {
			names = append(names, string(raw))
		}
	}

	return names, nil
}

// readFileAttribute returns the named value, whether it exists, and any read error.
func readFileAttribute(file *os.File, name string) ([]byte, bool, error) {
	for range maxAttributeCaptureAttempts {
		size, err := unix.Fgetxattr(int(file.Fd()), name, nil)
		if isMissingFileAttribute(err) {
			return nil, false, nil
		}

		if errors.Is(err, unix.ERANGE) {
			continue
		}

		if err != nil {
			return nil, false, fmt.Errorf("reading kubeconfig access metadata %q: %w", name, err)
		}

		value := make([]byte, size)

		actual, err := unix.Fgetxattr(int(file.Fd()), name, value)
		if isMissingFileAttribute(err) {
			return nil, false, nil
		}

		if errors.Is(err, unix.ERANGE) {
			continue
		}

		if err != nil {
			return nil, false, fmt.Errorf("reading kubeconfig access metadata %q: %w", name, err)
		}

		if actual <= len(value) {
			return value[:actual], true, nil
		}
	}

	return nil, false, fmt.Errorf("kubeconfig access metadata %q changed during capture", name)
}
