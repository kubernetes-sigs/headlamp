//go:build linux || darwin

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

package kubeconfig //nolint:testpackage // Exercises extended-attribute restoration through the internal helper.

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
	"golang.org/x/sys/unix"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

func TestAtomicKubeconfigWritePreservesAccessAttributes(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "config")
	require.NoError(t, clientcmd.WriteToFile(testAtomicConfig("https://original.example.test", "original"), path))

	const attribute = "user.headlamp-test-access"

	value := []byte("restricted")
	file, err := os.OpenFile(path, os.O_RDWR, 0) //nolint:gosec // Test-owned kubeconfig.
	require.NoError(t, err)
	err = unix.Fsetxattr(int(file.Fd()), attribute, value, 0)
	require.NoError(t, file.Close())

	if errors.Is(err, unix.ENOTSUP) || errors.Is(err, unix.EOPNOTSUPP) {
		t.Skip("test filesystem does not support extended attributes")
	}

	require.NoError(t, err)
	require.NoError(t, ModifyConfigFile(path, func(config *clientcmdapi.Config) error {
		config.Clusters["cluster"].Server = "https://updated.example.test"
		return nil
	}))

	attributes, err := captureFileAttributes(mustOpenForTest(t, path))
	require.NoError(t, err)
	require.Equal(t, value, attributes[attribute])
}

func mustOpenForTest(t *testing.T, path string) *os.File {
	t.Helper()

	file, err := os.Open(path) //nolint:gosec // Test-owned kubeconfig.
	require.NoError(t, err)
	t.Cleanup(func() { require.NoError(t, file.Close()) })

	return file
}
