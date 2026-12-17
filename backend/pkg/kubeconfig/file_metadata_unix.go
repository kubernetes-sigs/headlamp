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

package kubeconfig

import (
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

// fileMetadata contains Unix access metadata retained across replacement.
type fileMetadata struct {
	// mode contains permission and special-mode bits.
	mode os.FileMode
	// uid identifies the original owner.
	uid int
	// gid identifies the original group.
	gid int
	// attributes contains extended attributes keyed by name.
	attributes map[string][]byte
	// acl contains the serialized Darwin ACL, when applicable.
	acl []byte
	// preserveSystemData reports whether owner, attributes, and ACL must be applied.
	preserveSystemData bool
}

// defaultFileMetadata creates metadata that preserves only mode.
func defaultFileMetadata(mode os.FileMode) fileMetadata {
	return fileMetadata{mode: mode}
}

// createStagingFile creates a uniquely named file in dir with the secure metadata required for staging.
func createStagingFile(dir, pattern string, _ fileMetadata) (*os.File, error) {
	stagingDir, err := os.MkdirTemp(dir, ".headlamp-kubeconfig-staging-*")
	if err != nil {
		return nil, err
	}

	if err := secureStagingDirectory(stagingDir); err != nil {
		_ = os.Remove(stagingDir)

		return nil, err
	}

	file, err := os.CreateTemp(stagingDir, pattern)
	if err != nil {
		_ = os.Remove(stagingDir)

		return nil, err
	}

	return file, nil
}

// secureStagingDirectory removes access ACLs from path and restricts it to its owner.
func secureStagingDirectory(path string) error {
	directory, err := os.Open(path) //nolint:gosec // Backend-created staging directory.
	if err != nil {
		return err
	}

	defer func() { _ = directory.Close() }()

	if err := clearFileAccessACLs(directory, path); err != nil {
		return err
	}

	return os.Chmod(path, 0o700) //nolint:gosec // The staging directory must be owner traversable.
}

// cleanupStagingFile removes path's parent only when it is a managed staging directory.
func cleanupStagingFile(path string) error {
	parent := filepath.Dir(path)
	if !strings.HasPrefix(filepath.Base(parent), ".headlamp-kubeconfig-staging-") {
		return nil
	}

	return os.Remove(parent)
}

// secureStagingFile restricts file according to the platform staging policy and metadata.
func secureStagingFile(file *os.File, path string, _ fileMetadata) error {
	if err := clearFileAccessACLs(file, path); err != nil {
		return err
	}

	return file.Chmod(0o600)
}

// captureFileMetadata captures access metadata for info and file, returning any metadata read error.
func captureFileMetadata(file *os.File, info os.FileInfo) (fileMetadata, error) {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return fileMetadata{}, fmt.Errorf("unexpected kubeconfig stat type %T", info.Sys())
	}

	attributes, err := captureFileAttributes(file)
	if err != nil {
		return fileMetadata{}, err
	}

	acl, err := captureDarwinACLFromFile(file)
	if err != nil {
		return fileMetadata{}, err
	}

	return fileMetadata{
		mode:               info.Mode() & (os.ModePerm | os.ModeSetuid | os.ModeSetgid | os.ModeSticky),
		uid:                int(stat.Uid),
		gid:                int(stat.Gid),
		attributes:         attributes,
		acl:                acl,
		preserveSystemData: true,
	}, nil
}

// applyFileMetadata applies and verifies metadata, returning the first metadata operation error.
func applyFileMetadata(file *os.File, metadata fileMetadata) error {
	return applyFileMetadataWithACLHook(file, metadata, nil)
}

// applyFileMetadataWithACLHook applies metadata and runs afterACL once the ACL is installed, before mode verification.
func applyFileMetadataWithACLHook(
	file *os.File, metadata fileMetadata, afterACL func() error,
) error {
	if metadata.preserveSystemData {
		if err := preserveUnixOwnership(file, metadata); err != nil {
			return err
		}
	}

	if metadata.preserveSystemData {
		if err := replaceFileAttributes(file, metadata.attributes); err != nil {
			return err
		}
	}

	if !metadata.preserveSystemData {
		return file.Chmod(metadata.mode)
	}

	if err := applyDarwinACLFromFile(file, metadata.acl); err != nil {
		return err
	}

	if afterACL != nil {
		if err := afterACL(); err != nil {
			return err
		}
	}

	if err := file.Chmod(metadata.mode); err != nil {
		return fmt.Errorf("preserving kubeconfig mode: %w", err)
	}

	info, err := file.Stat()
	if err != nil {
		return fmt.Errorf("verifying staged kubeconfig metadata: %w", err)
	}

	applied, err := captureFileMetadata(file, info)
	if err != nil {
		return fmt.Errorf("verifying staged kubeconfig metadata: %w", err)
	}

	if !equalFileMetadata(applied, metadata) {
		return fmt.Errorf("staged kubeconfig metadata changed while being preserved")
	}

	return nil
}

// preserveUnixOwnership changes file ownership only when it differs from metadata.
func preserveUnixOwnership(file *os.File, metadata fileMetadata) error {
	info, err := file.Stat()
	if err != nil {
		return err
	}

	return preserveUnixOwnershipWithChown(info, metadata, file.Chown)
}

// preserveUnixOwnershipWithChown keeps a nonmember group only when it cannot grant access.
func preserveUnixOwnershipWithChown(info os.FileInfo, metadata fileMetadata, chown func(int, int) error) error {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return fmt.Errorf("unexpected staged kubeconfig stat type %T", info.Sys())
	}

	uid, gid := -1, -1
	if int(stat.Uid) != metadata.uid {
		uid = metadata.uid
	}

	if int(stat.Gid) != metadata.gid {
		gid = metadata.gid
	}

	if uid == -1 && gid == -1 {
		return nil
	}

	if err := chown(uid, gid); err != nil {
		if uid == -1 && errors.Is(err, syscall.EPERM) && unixGroupHasNoAccess(metadata) {
			return nil
		}

		return fmt.Errorf("preserving kubeconfig owner and group: %w", err)
	}

	return nil
}

// unixGroupHasNoAccess reports whether changing the owning group cannot grant group access.
func unixGroupHasNoAccess(metadata fileMetadata) bool {
	if metadata.mode.Perm()&0o070 != 0 {
		return false
	}

	if acl := metadata.attributes["system.posix_acl_access"]; len(acl) != 0 {
		const (
			groupObject = 0x04
			groupNamed  = 0x08
		)

		if len(acl) < 4 || (len(acl)-4)%8 != 0 || binary.LittleEndian.Uint32(acl) != 2 {
			return false
		}

		for offset := 4; offset < len(acl); offset += 8 {
			tag := binary.LittleEndian.Uint16(acl[offset:])

			permissions := binary.LittleEndian.Uint16(acl[offset+2:])
			if (tag == groupObject || tag == groupNamed) && permissions != 0 {
				return false
			}
		}
	}

	for line := range strings.SplitSeq(string(metadata.acl), "\n") {
		fields := strings.Split(line, ":")
		if len(fields) < 3 || fields[0] != "group" {
			continue
		}

		for i := 1; i < len(fields)-1; i++ {
			if fields[i] == "allow" && fields[i+1] != "" {
				return false
			}
		}
	}

	return true
}

// rejectHardLinkedFile returns ErrKubeconfigHardLink when path's file has multiple links.
func rejectHardLinkedFile(path string, info os.FileInfo) error {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return fmt.Errorf("checking kubeconfig hard links: unexpected stat type %T", info.Sys())
	}

	if stat.Nlink > 1 {
		return fmt.Errorf("%w: %q has %d links", ErrKubeconfigHardLink, path, stat.Nlink)
	}

	return nil
}

// equalFileMetadata compares access metadata, allowing an inaccessible group change.
func equalFileMetadata(left, right fileMetadata) bool {
	if left.mode != right.mode ||
		left.uid != right.uid ||
		len(left.attributes) != len(right.attributes) ||
		string(left.acl) != string(right.acl) {
		return false
	}

	if left.gid != right.gid &&
		(!left.preserveSystemData || !right.preserveSystemData ||
			!unixGroupHasNoAccess(left) || !unixGroupHasNoAccess(right)) {
		return false
	}

	for name, value := range left.attributes {
		other, ok := right.attributes[name]
		if !ok || string(value) != string(other) {
			return false
		}
	}

	return true
}
