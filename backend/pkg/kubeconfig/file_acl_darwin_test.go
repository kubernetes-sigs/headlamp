//go:build darwin && cgo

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
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

func TestAtomicKubeconfigWritePreservesDarwinACL(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config")
	require.NoError(t, clientcmd.WriteToFile(
		testAtomicConfig("https://original.example.test", "original"), path,
	))

	if err := exec.Command("/bin/chmod", "+a", "everyone deny execute", path).Run(); err != nil {
		t.Skipf("Darwin ACL fixture is unavailable: %v", err)
	}

	before, err := captureDarwinACL(path)
	require.NoError(t, err)
	require.NotEmpty(t, before)

	require.NoError(t, ModifyConfigFile(path, func(config *clientcmdapi.Config) error {
		config.Clusters["cluster"].Server = "https://updated.example.test"
		return nil
	}))

	after, err := captureDarwinACL(path)
	require.NoError(t, err)
	require.Equal(t, before, after)
}

func TestStagedKubeconfigClearsInheritedDarwinACLBeforeWrite(t *testing.T) {
	dir := t.TempDir()
	entry := "everyone allow read,readattr,file_inherit"
	if err := exec.Command("/bin/chmod", "+a", entry, dir).Run(); err != nil {
		t.Skipf("Darwin inheritable ACL fixture is unavailable: %v", err)
	}

	ops := defaultAtomicWriteOps()
	ops.write = func(file *os.File, data []byte) (int, error) {
		acl, err := captureDarwinACL(file.Name())
		require.NoError(t, err)
		require.Empty(t, acl, "staging must not inherit a readable ACL before credentials are written")

		return file.Write(data)
	}

	require.NoError(t, writeMergedConfigWithOps(
		testAtomicConfig("https://uploaded.example.test", "uploaded"),
		dir,
		nil,
		nil,
		nil,
		ops,
	))
}
