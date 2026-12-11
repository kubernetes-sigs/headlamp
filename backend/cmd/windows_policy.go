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

type windowsPolicyOutput struct {
	ProgramData string  `json:"programData"`
	Found       bool    `json:"found"`
	RawPolicy   *string `json:"rawPolicy,omitempty"`
	InvalidType bool    `json:"invalidType,omitempty"`
}

func isValidPolicyProductSlug(slug string) bool {
	return policyProductSlugPattern.MatchString(slug)
}

func writeWindowsPolicyOutput(w io.Writer, output windowsPolicyOutput) error {
	encoded, err := json.Marshal(output)
	if err != nil {
		return fmt.Errorf("marshaling windows policy output: %w", err)
	}

	_, err = fmt.Fprintln(w, string(encoded))

	return err
}

func runReadWindowsPolicy(productSlug string) {
	if !isValidPolicyProductSlug(productSlug) {
		fmt.Fprintf(os.Stderr, "invalid policy product slug %q\n", productSlug)
		os.Exit(1)
	}

	output, err := readWindowsPolicy(productSlug)
	if err != nil {
		fmt.Fprintf(os.Stderr, "%v\n", err)
		os.Exit(1)
	}

	if err := writeWindowsPolicyOutput(os.Stdout, output); err != nil {
		fmt.Fprintf(os.Stderr, "%v\n", err)
		os.Exit(1)
	}
}
