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
	"encoding/json"
	"fmt"
	"io"
	"os"
	"regexp"
)

var policyProductSlugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,127}$`)

// windowsPolicyOutput is the versioned JSON contract consumed by the desktop app.
type windowsPolicyOutput struct {
	// ProgramData is the trusted machine-wide data directory.
	ProgramData string `json:"programData"`
	// Found reports whether a PolicyJSON registry value exists.
	Found bool `json:"found"`
	// RawPolicy contains the configured JSON text when the value is a string.
	RawPolicy *string `json:"rawPolicy,omitempty"`
	// InvalidType reports that PolicyJSON exists but is not a string value.
	InvalidType bool `json:"invalidType,omitempty"`
}

// windowsPolicyReader reads the branded policy identified by productSlug.
// It returns the output contract or the native policy access error.
type windowsPolicyReader func(productSlug string) (windowsPolicyOutput, error)

// isValidPolicyProductSlug reports whether productSlug is safe for a registry path.
// productSlug is the branded package-safe product identifier.
func isValidPolicyProductSlug(slug string) bool {
	return policyProductSlugPattern.MatchString(slug)
}

// writeWindowsPolicyOutput writes one newline-terminated JSON object to w.
// It returns serialization or writer failures to the command boundary.
func writeWindowsPolicyOutput(w io.Writer, output windowsPolicyOutput) error {
	encoded, err := json.Marshal(output)
	if err != nil {
		return fmt.Errorf("marshaling windows policy output: %w", err)
	}

	_, err = fmt.Fprintln(w, string(encoded))

	return err
}

// readWindowsPolicyCommand validates, reads, and writes a policy response.
// productSlug selects the branded registry path, w receives JSON, and
// read supplies the platform implementation. It returns any validation,
// access, serialization, or write error without terminating the process.
func readWindowsPolicyCommand(
	productSlug string,
	w io.Writer,
	read windowsPolicyReader,
) error {
	if !isValidPolicyProductSlug(productSlug) {
		return fmt.Errorf("invalid policy product slug %q", productSlug)
	}

	output, err := read(productSlug)
	if err != nil {
		return err
	}

	return writeWindowsPolicyOutput(w, output)
}

// runReadWindowsPolicy executes the native command and exits on command failure.
// productSlug is the branded registry identifier supplied by the desktop app.
func runReadWindowsPolicy(productSlug string) {
	if err := readWindowsPolicyCommand(productSlug, os.Stdout, readWindowsPolicy); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
