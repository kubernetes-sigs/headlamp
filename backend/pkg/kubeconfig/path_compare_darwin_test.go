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
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestFilePolicyRejectsCaseVariantManagedPathOnDarwin(t *testing.T) {
	managed := filepath.Join(t.TempDir(), "state", "config")
	caseVariant := strings.ToUpper(managed)
	require.NotEqual(t, managed, caseVariant)

	policy := NewFilePolicy(managed)
	require.ErrorIs(t, policy.CheckPath(caseVariant, KubeConfig), ErrPersistenceOverlap)
}

func TestFilePolicyRejectsCaseVariantMissingAdministratorPathOnDarwin(t *testing.T) {
	managed := filepath.Join(t.TempDir(), "state", "config")
	administrator := strings.ToUpper(managed)
	policy := NewFilePolicy(managed)
	require.NoError(t, policy.SetAdministratorPaths(administrator))

	require.ErrorIs(t, policy.CheckPath(managed, DynamicCluster), ErrPersistenceOverlap)
}

func TestFilePolicyRejectsUnicodeEquivalentPathOnDarwin(t *testing.T) {
	root := t.TempDir()
	composed := filepath.Join(root, "caf\u00e9", "config")
	decomposed := filepath.Join(root, "cafe\u0301", "config")

	policy := NewFilePolicy(composed)
	require.ErrorIs(t, policy.CheckPath(decomposed, KubeConfig), ErrPersistenceOverlap)
	require.True(t, policy.Rejected(composed))
	require.True(t, policy.Rejected(decomposed))
}

func TestRejectedDarwinAliasRemainsBlockedAcrossRotationAndCase(t *testing.T) {
	root := t.TempDir()
	managed := filepath.Join(root, "managed")
	alias := filepath.Join(root, "Alias")
	require.NoError(t, os.WriteFile(managed, []byte("managed"), 0o600))
	require.NoError(t, os.Link(managed, alias))

	policy := NewFilePolicy(managed)
	_, _, err := policy.ReadFile(alias, KubeConfig)
	require.ErrorIs(t, err, ErrPersistenceOverlap)

	require.NoError(t, os.Remove(managed))
	require.NoError(t, os.WriteFile(managed, []byte("replacement"), 0o600))
	require.True(t, policy.Rejected(strings.ToLower(alias)))

	_, _, err = policy.ReadFile(strings.ToLower(alias), KubeConfig)
	require.ErrorIs(t, err, ErrPersistenceOverlap)
}
