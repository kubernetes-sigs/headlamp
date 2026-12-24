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
	"time"

	"golang.org/x/sys/windows"
)

// installFileWithoutReplacement runs beforeInstall and moves oldPath to an absent newPath; errors stop installation.
// Requires Windows MoveFileExW without MOVEFILE_REPLACE_EXISTING within a writable volume/directory.
// Retries transient sharing or lock violations (without retrying already-exists collisions).
func installFileWithoutReplacement(oldPath, newPath string, beforeInstall func() error) error {
	const attempts = 50

	from, err := windows.UTF16PtrFromString(oldPath)
	if err != nil {
		return err
	}

	to, err := windows.UTF16PtrFromString(newPath)
	if err != nil {
		return err
	}

	for range attempts {
		if beforeInstall != nil {
			if callbackErr := beforeInstall(); callbackErr != nil {
				err = callbackErr
				if isTransientWindowsLockError(err) {
					time.Sleep(10 * time.Millisecond)

					continue
				}

				return err
			}
		}

		err = windows.MoveFileEx(from, to, 0)
		if err == nil {
			return nil
		}

		if !errors.Is(err, windows.ERROR_SHARING_VIOLATION) &&
			!errors.Is(err, windows.ERROR_LOCK_VIOLATION) {
			return err
		}

		time.Sleep(10 * time.Millisecond)
	}

	return err
}
