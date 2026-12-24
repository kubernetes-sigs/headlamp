//go:build !linux && !darwin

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

// captureFileAttributes reports that extended-attribute capture is unsupported.
func captureFileAttributes(*os.File) (map[string][]byte, error) {
	return nil, fmt.Errorf("checking kubeconfig access metadata is unsupported on this platform")
}

// replaceFileAttributes reports that extended-attribute preservation is unsupported.
func replaceFileAttributes(*os.File, map[string][]byte) error {
	return fmt.Errorf("preserving kubeconfig access metadata is unsupported on this platform")
}

// clearFileAccessACLs is a no-op where access ACL preservation is unsupported.
func clearFileAccessACLs(*os.File, string) error { return nil }
