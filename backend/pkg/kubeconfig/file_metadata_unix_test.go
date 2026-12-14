//go:build unix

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

package kubeconfig //nolint:testpackage // Verifies internal ownership metadata snapshots.

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"

	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

func TestAtomicKubeconfigWritePreservesOwnershipAndMode(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	require.NoError(t, clientcmd.WriteToFile(testAtomicConfig("https://original.example.test", "original"), path))
	require.NoError(t, os.Chmod(path, 0o640)) //nolint:gosec // Test-owned mode.

	before, err := os.Stat(path)
	require.NoError(t, err)

	beforeStat := before.Sys().(*syscall.Stat_t)

	require.NoError(t, ModifyConfigFile(path, func(config *clientcmdapi.Config) error {
		config.Clusters["cluster"].Server = "https://updated.example.test"
		return nil
	}))

	after, err := os.Stat(path)
	require.NoError(t, err)

	afterStat := after.Sys().(*syscall.Stat_t)
	require.Equal(t, before.Mode().Perm(), after.Mode().Perm())
	require.Equal(t, beforeStat.Uid, afterStat.Uid)
	require.Equal(t, beforeStat.Gid, afterStat.Gid)
}
