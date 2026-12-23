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
)

// syncKubeconfigDirectory flushes the directory at path and returns any open or sync error.
func syncKubeconfigDirectory(path string) error {
	directory, err := os.Open(path) //nolint:gosec // Backend-selected persistence directory.
	if err != nil {
		return fmt.Errorf("opening kubeconfig directory for sync: %w", err)
	}
	defer func() { _ = directory.Close() }()

	if err := directory.Sync(); err != nil {
		return fmt.Errorf("syncing kubeconfig directory: %w", err)
	}

	return nil
}
