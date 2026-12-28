//go:build !windows && !linux && !darwin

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
	"os"
)

// replaceFileAtomically reports that atomic replacement is unsupported on this platform.
// Supported platforms are Linux (renameat2 RENAME_EXCHANGE), macOS (renamex_np RENAME_SWAP),
// and Windows (ReplaceFileW).
func replaceFileAtomically(string, string, func() error) error {
	return errors.New(
		"atomic kubeconfig replacement is unsupported on this platform (requires Linux, macOS, or Windows)",
	)
}

// finalizeFileReplacement is a no-op where no post-commit finalization is required.
func finalizeFileReplacement(string, os.FileInfo, fileMetadata, atomicWriteOps) error {
	return nil
}
