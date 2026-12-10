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
	"fmt"
	"os"
	"syscall"
)

type fileMetadata struct {
	mode               os.FileMode
	uid                int
	gid                int
	attributes         map[string][]byte
	acl                []byte
	preserveSystemData bool
}

func defaultFileMetadata(mode os.FileMode) fileMetadata {
	return fileMetadata{mode: mode}
}

func secureStagingFile(file *os.File, path string, _ fileMetadata) error {
	if err := clearFileAccessACLs(file, path); err != nil {
		return err
	}

	return file.Chmod(0o600)
}

func captureFileMetadata(file *os.File, info os.FileInfo) (fileMetadata, error) {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return fileMetadata{}, fmt.Errorf("unexpected kubeconfig stat type %T", info.Sys())
	}

	attributes, err := captureFileAttributes(file)
	if err != nil {
		return fileMetadata{}, err
	}

	acl, err := captureDarwinACL(file.Name())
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

func applyFileMetadata(path string, metadata fileMetadata) error {
	file, err := os.OpenFile(path, os.O_RDWR, 0) //nolint:gosec // Path is a backend-created staging file.
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()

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

	if err := file.Chmod(metadata.mode); err != nil {
		return fmt.Errorf("preserving kubeconfig mode: %w", err)
	}

	if !metadata.preserveSystemData {
		return nil
	}

	if err := applyDarwinACL(path, metadata.acl); err != nil {
		return err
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

func preserveUnixOwnership(file *os.File, metadata fileMetadata) error {
	info, err := file.Stat()
	if err != nil {
		return err
	}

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

	if err := file.Chown(uid, gid); err != nil {
		return fmt.Errorf("preserving kubeconfig owner and group: %w", err)
	}

	return nil
}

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

func equalFileMetadata(left, right fileMetadata) bool {
	if left.mode != right.mode ||
		left.uid != right.uid ||
		left.gid != right.gid ||
		len(left.attributes) != len(right.attributes) ||
		string(left.acl) != string(right.acl) {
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
