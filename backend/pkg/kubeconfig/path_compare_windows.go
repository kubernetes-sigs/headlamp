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
	"path/filepath"
	"strings"
)

// canonicalFilePath returns path in the platform's canonical form for path-only comparisons.
func canonicalFilePath(path string) string {
	path = strings.ReplaceAll(path, "/", `\`)
	path = stripWindowsDevicePrefix(path)

	volume := filepath.VolumeName(path)
	rest := strings.TrimPrefix(path, volume)
	rooted := ""
	if len(rest) > 0 && os.IsPathSeparator(rest[0]) {
		rooted = `\`
	}

	components := strings.FieldsFunc(rest, isPathSeparatorRune)
	for i := range components {
		component := components[i]
		trimmed := strings.TrimRight(component, " .")
		if trimmed != "" || strings.Trim(component, ". ") != "" {
			component = trimmed
		}

		if strings.HasSuffix(strings.ToLower(component), "::$data") {
			component = component[:len(component)-len("::$data")]
		}

		components[i] = component
	}

	return strings.ToLower(volume + rooted + strings.Join(components, `\`))
}

// stripWindowsDevicePrefix strips verbatim, local-device, and NT namespace prefixes for drive and UNC paths.
func stripWindowsDevicePrefix(path string) string {
	lower := strings.ToLower(path)

	for _, uncPrefix := range []string{`\\?\unc\`, `\\.\unc\`, `\??\unc\`} {
		if strings.HasPrefix(lower, uncPrefix) {
			return `\\` + path[len(uncPrefix):]
		}
	}

	if strings.HasPrefix(lower, `\\?\`) {
		return path[len(`\\?\`):]
	}

	for _, devicePrefix := range []string{`\\.\`, `\??\`} {
		if strings.HasPrefix(lower, devicePrefix) {
			rest := path[len(devicePrefix):]
			if isWindowsDrivePrefixed(rest) {
				return rest
			}
		}
	}

	return path
}

// isWindowsDrivePrefixed reports whether path begins with an ASCII drive letter and colon.
func isWindowsDrivePrefixed(path string) bool {
	if len(path) < 2 || path[1] != ':' {
		return false
	}

	drive := path[0]

	return (drive >= 'a' && drive <= 'z') || (drive >= 'A' && drive <= 'Z')
}

// resolveRelativePathWithoutCleaning resolves a non-absolute Windows path
// without collapsing symlink-sensitive ".." components, including drive-relative paths.
func resolveRelativePathWithoutCleaning(path string) (string, error) {
	volume := filepath.VolumeName(path)
	if isWindowsDrivePrefixed(volume) && len(volume) == 2 {
		driveDir, err := filepath.Abs(volume + ".")
		if err != nil {
			return "", err
		}

		suffix := path[len(volume):]
		if suffix == "" {
			return driveDir, nil
		}

		return joinPathWithoutCleaning(driveDir, suffix), nil
	}

	workingDirectory, err := os.Getwd()
	if err != nil {
		return "", err
	}

	return symlinkTargetPath(workingDirectory, path), nil
}

// normalizePathBeforeSymlinkResolution applies Win32 lexical ".." normalization
// for non-verbatim paths so alias checks match Win32 file open semantics.
func normalizePathBeforeSymlinkResolution(path string) string {
	if strings.HasPrefix(path, `\\?\`) {
		return path
	}

	if absolute, err := absolutePathWithoutCleaning(path); err == nil {
		path = absolute
	}

	return filepath.Clean(path)
}

// sameFilePath reports whether left and right refer to the same canonical path text.
func sameFilePath(left, right string) bool {
	return canonicalFilePath(left) == canonicalFilePath(right)
}

// symlinkTargetPath resolves target relative to parent without lexical path cleaning.
func symlinkTargetPath(parent, target string) string {
	volume := filepath.VolumeName(parent)
	if len(target) > 0 && os.IsPathSeparator(target[0]) && volume != "" {
		return volume + target
	}

	return joinPathWithoutCleaning(parent, target)
}
