//go:build windows

/*
Copyright 2026 The Kubernetes Authors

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

package main

import (
	"errors"
	"fmt"
	"path/filepath"

	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

// windowsPolicyKey is the registry operation subset used by the policy reader.
type windowsPolicyKey interface {
	// GetStringValue returns a named string registry value and its type.
	GetStringValue(name string) (string, uint32, error)
	// Close releases the native registry key handle.
	Close() error
}

var openWindowsPolicyKey = func(
	root registry.Key,
	path string,
	access uint32,
) (windowsPolicyKey, error) {
	return registry.OpenKey(root, path, access)
}

// nativeKnownFolderPath and nativeWindowsDirectory isolate Win32 calls for
// deterministic error-path tests.
var (
	nativeKnownFolderPath  = windows.KnownFolderPath
	nativeWindowsDirectory = windows.GetSystemWindowsDirectory
)

// resolveWindowsProgramData returns the trusted machine data directory.
// It falls back from the known-folder API to the active Windows system
// volume and reports lookup or malformed-path errors.
func resolveWindowsProgramData() (string, error) {
	programData, err := nativeKnownFolderPath(
		windows.FOLDERID_ProgramData,
		windows.KF_FLAG_DEFAULT,
	)
	if err == nil && programData != "" {
		return filepath.Clean(programData), nil
	}

	winDir, err := nativeWindowsDirectory()
	if err != nil {
		return "", fmt.Errorf("resolving Windows directory: %w", err)
	}

	volume := filepath.VolumeName(winDir)
	if volume == "" {
		return "", fmt.Errorf("resolving Windows system volume from %q", winDir)
	}

	return filepath.Join(volume+`\`, "ProgramData"), nil
}

// readWindowsPolicy reads one branded 64-bit HKLM PolicyJSON value.
// productSlug identifies Software\\Policies\\<productSlug>. The return
// value distinguishes absence, a raw string, and an invalid registry type;
// unexpected registry and path failures are returned as errors.
func readWindowsPolicy(productSlug string) (windowsPolicyOutput, error) {
	if !isValidPolicyProductSlug(productSlug) {
		return windowsPolicyOutput{}, fmt.Errorf("invalid policy product slug %q", productSlug)
	}

	programData, err := resolveWindowsProgramData()
	if err != nil {
		return windowsPolicyOutput{}, err
	}

	output := windowsPolicyOutput{
		ProgramData: programData,
	}

	keyPath := `Software\Policies\` + productSlug

	key, err := openWindowsPolicyKey(
		registry.LOCAL_MACHINE,
		keyPath,
		registry.QUERY_VALUE|registry.WOW64_64KEY,
	)
	if err != nil {
		if errors.Is(err, registry.ErrNotExist) {
			return output, nil
		}

		return windowsPolicyOutput{}, fmt.Errorf("opening Windows policy key %q: %w", keyPath, err)
	}

	defer func() {
		_ = key.Close()
	}()

	val, _, err := key.GetStringValue("PolicyJSON")
	if err != nil {
		if errors.Is(err, registry.ErrNotExist) {
			return output, nil
		}

		if errors.Is(err, registry.ErrUnexpectedType) {
			output.Found = true
			output.InvalidType = true

			return output, nil
		}

		return windowsPolicyOutput{}, fmt.Errorf("reading Windows PolicyJSON value: %w", err)
	}

	output.Found = true
	output.RawPolicy = &val

	return output, nil
}
