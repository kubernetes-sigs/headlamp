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

package config

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestValidateCAFileBounds(t *testing.T) {
	dir := t.TempDir()
	oversized := filepath.Join(dir, "oversized-ca.pem")

	require.NoError(t, os.WriteFile(oversized, make([]byte, MaxOIDCCAFileBytes+1), 0o600))

	err := validateCAFile(oversized, "oidc-ca-file")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "exceeds")

	err = validateCAFile(dir, "oidc-ca-file")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "regular")
}

func TestReadSecretFromFileBounds(t *testing.T) {
	dir := t.TempDir()
	valid := filepath.Join(dir, "secret.txt")

	require.NoError(t, os.WriteFile(valid, []byte("  my-secret \n"), 0o600))

	got, err := readSecretFromFile(valid, "OIDC client secret")
	require.NoError(t, err)
	assert.Equal(t, "my-secret", got)

	oversized := filepath.Join(dir, "oversized-secret.txt")
	require.NoError(t, os.WriteFile(oversized, make([]byte, maxOIDCSecretFileBytes+1), 0o600))

	_, err = readSecretFromFile(oversized, "OIDC client ID")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "OIDC client ID exceeds")

	_, err = readSecretFromFile(dir, "OIDC client secret")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "regular")
}
