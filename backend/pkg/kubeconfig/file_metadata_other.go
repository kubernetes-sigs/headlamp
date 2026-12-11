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

type fileMetadata struct {
	mode os.FileMode
}

func defaultFileMetadata(mode os.FileMode) fileMetadata {
	return fileMetadata{mode: mode}
}

func secureStagingFile(_ *os.File, _ string, metadata fileMetadata) error {
	return fmt.Errorf("securing kubeconfig access metadata is unsupported for mode %v", metadata.mode)
}

func captureFileMetadata(*os.File, os.FileInfo) (fileMetadata, error) {
	return fileMetadata{}, fmt.Errorf("capturing kubeconfig access metadata is unsupported on this platform")
}

func applyFileMetadata(path string, metadata fileMetadata) error {
	return os.Chmod(path, metadata.mode)
}

func rejectHardLinkedFile(path string, _ os.FileInfo) error {
	return fmt.Errorf("checking kubeconfig hard links at %q is unsupported on this platform", path)
}
