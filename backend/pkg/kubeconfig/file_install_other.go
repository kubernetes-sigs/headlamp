//go:build !linux && !darwin && !windows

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

import "errors"

// installFileWithoutReplacement reports that atomic no-replace installation is unsupported.
// Supported platforms are Linux (renameat2 RENAME_NOREPLACE), macOS (renamex_np RENAME_EXCL),
// and Windows (MoveFileExW without MOVEFILE_REPLACE_EXISTING).
func installFileWithoutReplacement(string, string, func() error) error {
	return errors.New(
		"atomic no-replace kubeconfig installation is unsupported on this platform (requires Linux, macOS, or Windows)",
	)
}
