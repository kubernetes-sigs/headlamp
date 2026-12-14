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
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestFilePolicyRejectsCaseVariantManagedPathOnWindows(t *testing.T) {
	managed := filepath.Join(t.TempDir(), "state", "config")
	caseVariant := strings.ToUpper(managed)
	require.NotEqual(t, managed, caseVariant)

	policy := NewFilePolicy(managed)
	require.ErrorIs(t, policy.CheckPath(caseVariant, KubeConfig), ErrPersistenceOverlap)
	require.True(t, policy.Rejected(strings.ToLower(managed)))
}

func TestWindowsPathCanonicalization(t *testing.T) {
	base := `C:\state\config`
	for _, alias := range []string{
		`\\?\C:\state\config`,
		`C:\state\config.`,
		`C:\state\config::$DATA`,
		`c:\state\config   `,
	} {
		require.True(t, sameFilePath(base, alias), alias)
	}

	require.False(t, sameFilePath(base, `C:\state\config:other`))
	require.False(t, sameFilePath(
		`C:\state\admin\config`,
		`C:\state\admin`+"\u042f"+`config`,
	))
}

func TestRootRelativeWindowsSymlinkTargetUsesDrive(t *testing.T) {
	require.Equal(
		t,
		`C:\managed\config`,
		symlinkTargetPath(`C:\administrator`, `\managed\config`),
	)
}
