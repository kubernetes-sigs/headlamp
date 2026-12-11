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
	"time"

	"golang.org/x/sys/windows"
)

func replaceFileAtomically(oldPath, newPath string) error {
	const attempts = 50

	var err error
	for range attempts {
		err = os.Rename(oldPath, newPath)
		if err == nil ||
			(!errors.Is(err, windows.ERROR_ACCESS_DENIED) &&
				!errors.Is(err, windows.ERROR_SHARING_VIOLATION) &&
				!errors.Is(err, windows.ERROR_LOCK_VIOLATION)) {
			return err
		}

		time.Sleep(10 * time.Millisecond)
	}

	return err
}
