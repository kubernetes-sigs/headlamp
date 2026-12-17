//go:build linux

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

import "golang.org/x/sys/unix"

// exchangeFileAtomically swaps the directory entries oldPath and newPath atomically.
// Requires Linux kernel >= 3.15 and a filesystem supporting renameat2(RENAME_EXCHANGE)
// within a single writable directory (not a single-file bind mount).
func exchangeFileAtomically(oldPath, newPath string) error {
	return unix.Renameat2(
		unix.AT_FDCWD,
		oldPath,
		unix.AT_FDCWD,
		newPath,
		unix.RENAME_EXCHANGE,
	)
}
