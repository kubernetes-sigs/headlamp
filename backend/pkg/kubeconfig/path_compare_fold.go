//go:build darwin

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
	"strings"

	"golang.org/x/text/unicode/norm"
)

// canonicalFilePath returns path in the platform's canonical form for path-only comparisons.
func canonicalFilePath(path string) string {
	return strings.ToLower(norm.NFC.String(path))
}

// sameFilePath reports whether left and right refer to the same canonical path text.
func sameFilePath(left, right string) bool {
	return canonicalFilePath(left) == canonicalFilePath(right)
}

// symlinkTargetPath resolves target relative to parent without lexical path cleaning.
func symlinkTargetPath(parent, target string) string {
	return joinPathWithoutCleaning(parent, target)
}

// resolveRelativePathWithoutCleaning joins path onto the working directory without cleaning.
func resolveRelativePathWithoutCleaning(path string) (string, error) {
	workingDirectory, err := os.Getwd()
	if err != nil {
		return "", err
	}

	return symlinkTargetPath(workingDirectory, path), nil
}

// normalizePathBeforeSymlinkResolution preserves POSIX symlink-first path semantics.
func normalizePathBeforeSymlinkResolution(path string) string {
	return path
}
