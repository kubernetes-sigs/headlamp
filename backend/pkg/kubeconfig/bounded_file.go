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
	"io"
)

// ReadBoundedRegularFile opens path without blocking on Unix special files and
// returns its contents only if path is a regular file no larger than maxSize.
// It reads at most maxSize+1 bytes to detect files that grow after Stat. The
// description is included in size/type errors; the caller owns the returned
// byte slice.
func ReadBoundedRegularFile(path string, maxSize int64, description string) ([]byte, error) {
	file, err := openNonBlockingFile(path)
	if err != nil {
		return nil, err
	}

	defer func() {
		_ = file.Close()
	}()

	info, err := file.Stat()
	if err != nil {
		return nil, err
	}

	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", description)
	}

	if info.Size() > maxSize {
		return nil, fmt.Errorf("%s exceeds %d bytes", description, maxSize)
	}

	data, err := io.ReadAll(io.LimitReader(file, maxSize+1))
	if err != nil {
		return nil, err
	}

	if int64(len(data)) > maxSize {
		return nil, fmt.Errorf("%s exceeds %d bytes", description, maxSize)
	}

	return data, nil
}
