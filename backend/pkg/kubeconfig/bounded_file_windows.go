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
	"errors"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

// openNonBlockingFile preflights Windows path metadata so the bounded reader
// fails on non-regular paths instead of attempting a special-file read.
func openNonBlockingFile(path string) (*os.File, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}

	if !info.Mode().IsRegular() {
		return nil, errors.New("file is not regular")
	}

	return openWindowsSharedFile(path, windows.GENERIC_READ, 0)
}

// openWindowsSharedFile permits renaming an open file. MoveFileEx still
// requires all handles to a destination to close before overwriting it.
func openWindowsSharedFile(path string, access, flags uint32) (*os.File, error) {
	name, err := windows.UTF16PtrFromString(windowsSharedFilePath(path))
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}

	handle, err := windows.CreateFile(
		name, access,
		windows.FILE_SHARE_READ|windows.FILE_SHARE_WRITE|windows.FILE_SHARE_DELETE,
		nil, windows.OPEN_EXISTING,
		windows.FILE_ATTRIBUTE_NORMAL|windows.FILE_FLAG_BACKUP_SEMANTICS|flags, 0,
	)
	if err != nil {
		return nil, &os.PathError{Op: "open", Path: path, Err: err}
	}

	return os.NewFile(uintptr(handle), path), nil
}

// windowsSharedFilePath adds the extended path prefix only when needed, as
// os.Open does, without changing short raw paths or already verbatim paths.
func windowsSharedFilePath(path string) string {
	if len(path) < 248 || strings.HasPrefix(path, `\\?\`) || strings.HasPrefix(path, `\??\`) ||
		strings.HasPrefix(path, `\\.\`) {
		return path
	}

	absolute, err := filepath.Abs(path)
	if err != nil {
		return path
	}

	if strings.HasPrefix(absolute, `\\`) {
		return `\\?\UNC\` + absolute[2:]
	}

	return `\\?\` + absolute
}
