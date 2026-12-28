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

import (
	"errors"
	"fmt"
	"os"

	"golang.org/x/sys/unix"
)

// clearFileAccessACLs removes staged-file access ACL entries and returns any platform operation error.
func clearFileAccessACLs(file *os.File, _ string) error {
	err := unix.Fremovexattr(int(file.Fd()), posixAccessACLAttribute)
	if err != nil &&
		!errors.Is(err, unix.ENODATA) &&
		!errors.Is(err, unix.ENOTSUP) &&
		!errors.Is(err, unix.EOPNOTSUPP) {
		return fmt.Errorf("clearing staged kubeconfig access ACL: %w", err)
	}

	return nil
}
