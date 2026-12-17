//go:build windows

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
	"os"

	"golang.org/x/sys/windows"
)

func init() {
	openManagedIdentityHandle = openWindowsManagedIdentity
}

// openWindowsManagedIdentity opens the entry itself for a handle-based stat
// without requesting read or delete access to the file contents.
func openWindowsManagedIdentity(path string) (*os.File, error) {
	return openWindowsSharedFile(path, 0, windows.FILE_FLAG_OPEN_REPARSE_POINT)
}
