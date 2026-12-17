//go:build !unix && !windows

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
)

// fileMetadata contains the access metadata retained across replacement.
type fileMetadata struct {
	// mode is the permission and file-mode bits restored after writing.
	mode os.FileMode
}

// defaultFileMetadata creates metadata that preserves only mode.
func defaultFileMetadata(mode os.FileMode) fileMetadata {
	return fileMetadata{mode: mode}
}

// createStagingFile reports that secure kubeconfig staging is unsupported.
func createStagingFile(string, string, fileMetadata) (*os.File, error) {
	return nil, fmt.Errorf("secure kubeconfig staging is unsupported")
}

// cleanupStagingFile is a no-op because this platform does not create managed staging files.
func cleanupStagingFile(string) error {
	return nil
}

// secureStagingFile reports that secure staging is unsupported on this platform.
func secureStagingFile(_ *os.File, _ string, metadata fileMetadata) error {
	return fmt.Errorf("securing kubeconfig access metadata is unsupported for mode %v", metadata.mode)
}

// captureFileMetadata reports that access metadata capture is unsupported.
func captureFileMetadata(*os.File, os.FileInfo) (fileMetadata, error) {
	return fileMetadata{}, fmt.Errorf("capturing kubeconfig access metadata is unsupported on this platform")
}

// applyFileMetadata restores metadata.mode on file and returns any chmod error.
func applyFileMetadata(file *os.File, metadata fileMetadata) error {
	return file.Chmod(metadata.mode)
}

// equalFileMetadata reports whether left and right describe the same access metadata.
func equalFileMetadata(left, right fileMetadata) bool {
	return left.mode == right.mode
}

// rejectHardLinkedFile reports that hard-link validation is unsupported on this platform.
func rejectHardLinkedFile(path string, _ os.FileInfo) error {
	return fmt.Errorf("checking kubeconfig hard links at %q is unsupported on this platform", path)
}
