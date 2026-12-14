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

func canonicalFilePath(path string) string {
	path = strings.ReplaceAll(path, "/", `\`)
	if strings.HasPrefix(strings.ToLower(path), `\\?\unc\`) {
		path = `\\` + path[len(`\\?\UNC\`):]
	} else if strings.HasPrefix(strings.ToLower(path), `\\?\`) {
		path = path[len(`\\?\`):]
	}

	volume := filepath.VolumeName(path)
	rest := strings.TrimPrefix(path, volume)
	rooted := ""
	if len(rest) > 0 && os.IsPathSeparator(rest[0]) {
		rooted = `\`
	}

	components := strings.FieldsFunc(rest, func(r rune) bool {
		return r == '/' || r == '\\'
	})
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

func sameFilePath(left, right string) bool {
	return canonicalFilePath(left) == canonicalFilePath(right)
}

func symlinkTargetPath(parent, target string) string {
	volume := filepath.VolumeName(parent)
	if len(target) > 0 && os.IsPathSeparator(target[0]) && volume != "" {
		return volume + target
	}

	return joinPathWithoutCleaning(parent, target)
}
