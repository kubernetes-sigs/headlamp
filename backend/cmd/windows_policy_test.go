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
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestIsValidPolicyProductSlug(t *testing.T) {
	for _, valid := range []string{"headlamp", "example-desktop", "a", "app-2"} {
		assert.True(t, isValidPolicyProductSlug(valid), valid)
	}

	for _, invalid := range []string{"", "-headlamp", "Headlamp", "a\\b", "../other", "a b", "headlamp/sub"} {
		assert.False(t, isValidPolicyProductSlug(invalid), invalid)
	}
}

func TestWriteWindowsPolicyOutput(t *testing.T) {
	var buf bytes.Buffer

	rawPolicy := `{"defaults":{"plugins":{"example":{"label":"こんにちは 🌐"}}}}`
	want := windowsPolicyOutput{
		ProgramData: `D:\ProgramData`,
		Found:       true,
		RawPolicy:   &rawPolicy,
	}

	require.NoError(t, writeWindowsPolicyOutput(&buf, want))

	var got windowsPolicyOutput

	require.NoError(t, json.Unmarshal(buf.Bytes(), &got))
	assert.Equal(t, want, got)

	var emptyBuf bytes.Buffer

	emptyPolicy := ""
	emptyWant := windowsPolicyOutput{
		ProgramData: `D:\ProgramData`,
		Found:       true,
		RawPolicy:   &emptyPolicy,
	}

	require.NoError(t, writeWindowsPolicyOutput(&emptyBuf, emptyWant))
	assert.Contains(t, emptyBuf.String(), `"rawPolicy":""`)

	var emptyGot windowsPolicyOutput

	require.NoError(t, json.Unmarshal(emptyBuf.Bytes(), &emptyGot))
	assert.Equal(t, emptyWant, emptyGot)
}

type failingWriter struct {
	err error
}

func (w failingWriter) Write(_ []byte) (int, error) {
	return 0, w.err
}

func TestReadWindowsPolicyCommandErrors(t *testing.T) {
	readErr := errors.New("registry denied")
	writeErr := errors.New("stdout closed")
	readerCalls := 0
	reader := func(string) (windowsPolicyOutput, error) {
		readerCalls++
		return windowsPolicyOutput{}, readErr
	}

	err := readWindowsPolicyCommand("../invalid", io.Discard, reader)
	require.ErrorContains(t, err, "invalid policy product slug")
	assert.Equal(t, 0, readerCalls)

	err = readWindowsPolicyCommand("headlamp", io.Discard, reader)
	require.ErrorIs(t, err, readErr)
	assert.Equal(t, 1, readerCalls)

	err = readWindowsPolicyCommand("headlamp", failingWriter{err: writeErr},
		func(string) (windowsPolicyOutput, error) {
			return windowsPolicyOutput{ProgramData: `C:\ProgramData`}, nil
		})
	require.ErrorIs(t, err, writeErr)
}
