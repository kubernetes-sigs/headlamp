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
	"fmt"
	"io"
	"os"
)

// replacementSnapshot records a replacement source or destination for race validation.
type replacementSnapshot struct {
	// info identifies the file and records its stat data.
	info os.FileInfo
	// data is the complete file content observed with info.
	data []byte
	// metadata records access metadata observed with info and data.
	metadata fileMetadata
}

// retainedKubeconfigPath creates and returns a unique path in directory without leaving a file there.
func retainedKubeconfigPath(directory string) (string, error) {
	file, err := os.CreateTemp(directory, ".headlamp-retained-kubeconfig-*")
	if err != nil {
		return "", fmt.Errorf("creating retained kubeconfig path: %w", err)
	}

	path := file.Name()
	if err := file.Close(); err != nil {
		_ = os.Remove(path)

		return "", fmt.Errorf("closing retained kubeconfig path: %w", err)
	}

	if err := os.Remove(path); err != nil {
		return "", fmt.Errorf("preparing retained kubeconfig path: %w", err)
	}

	return path, nil
}

// captureReplacementSnapshot captures path identity, bytes, and metadata for later validation.
func captureReplacementSnapshot(path string) (replacementSnapshot, error) {
	file, err := os.Open(path) //nolint:gosec // Backend-selected kubeconfig path.
	if err != nil {
		return replacementSnapshot{}, err
	}
	defer func() { _ = file.Close() }()

	info, err := file.Stat()
	if err != nil {
		return replacementSnapshot{}, err
	}

	data, err := io.ReadAll(file)
	if err != nil {
		return replacementSnapshot{}, err
	}

	metadata, err := captureFileMetadata(file, info)
	if err != nil {
		return replacementSnapshot{}, err
	}

	return replacementSnapshot{info: info, data: data, metadata: metadata}, nil
}

// captureCommittedReplacementSnapshot captures path only if it still matches the committed identity and bytes.
func captureCommittedReplacementSnapshot(
	path string, committedInfo os.FileInfo, committedData []byte,
) (replacementSnapshot, error) {
	current, err := captureReplacementSnapshot(path)
	if err != nil {
		return replacementSnapshot{}, err
	}

	if !os.SameFile(current.info, committedInfo) ||
		!bytes.Equal(current.data, committedData) {
		return replacementSnapshot{}, fmt.Errorf(
			"kubeconfig destination changed before publication at %q",
			path,
		)
	}

	return current, nil
}

// validateReplacementSnapshot returns an error unless path still matches expected identity, bytes, and metadata.
func validateReplacementSnapshot(path string, expected replacementSnapshot) error {
	current, err := captureReplacementSnapshot(path)
	if err != nil {
		return err
	}

	if !os.SameFile(current.info, expected.info) ||
		!bytes.Equal(current.data, expected.data) ||
		!equalFileMetadata(current.metadata, expected.metadata) {
		return fmt.Errorf("kubeconfig destination changed during replacement at %q", path)
	}

	return nil
}
