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
	"regexp"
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

	before, err := captureDarwinACLFromFile(mustOpenForTest(t, path))
	require.NoError(t, err)
	require.NotEmpty(t, before)

	require.NoError(t, ModifyConfigFile(path, func(config *clientcmdapi.Config) error {
		config.Clusters["cluster"].Server = "https://updated.example.test"
		return nil
	}))

	after, err := captureDarwinACLFromFile(mustOpenForTest(t, path))
	require.NoError(t, err)
	require.Equal(t, before, after)
}

func TestDarwinACLRestoredBeforeModeBroadening(t *testing.T) {
	source := filepath.Join(t.TempDir(), "source")
	require.NoError(t, os.WriteFile(source, []byte("config"), 0o644))
	require.NoError(t, os.Chmod(source, 0o644))

	sourceFile, err := os.Open(source) //nolint:gosec // Test-owned kubeconfig.
	require.NoError(t, err)
	defer func() { require.NoError(t, sourceFile.Close()) }()

	if output, err := exec.Command("/bin/chmod", "+a", "everyone deny read", source).CombinedOutput(); err != nil {
		t.Skipf("Darwin deny-read ACL fixture is unavailable: %v: %s", err, output)
	}

	sourceInfo, err := sourceFile.Stat()
	require.NoError(t, err)
	metadata, err := captureFileMetadata(sourceFile, sourceInfo)
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0o644), metadata.mode.Perm())
	require.Regexp(t, `\bdeny\b[^\n]*\bread(?:[_-]data)?\b`, string(metadata.acl))

	staged := filepath.Join(t.TempDir(), "staged")
	stagedFile, err := os.OpenFile(staged, os.O_CREATE|os.O_RDWR, 0o600)
	require.NoError(t, err)
	defer func() { require.NoError(t, stagedFile.Close()) }()

	restoredBeforeMode := false
	require.NoError(t, applyFileMetadataWithACLHook(stagedFile, metadata, func() error {
		acl, err := captureDarwinACLFromFile(stagedFile)
		require.NoError(t, err)
		restoredBeforeMode = regexp.MustCompile(`\bdeny\b[^\n]*\bread(?:[_-]data)?\b`).Match(acl)

		return nil
	}))
	require.True(t, restoredBeforeMode)

	after, err := captureDarwinACLFromFile(stagedFile)
	require.NoError(t, err)
	require.Equal(t, metadata.acl, after)

	stagedInfo, err := stagedFile.Stat()
	require.NoError(t, err)
	require.Equal(t, os.FileMode(0o644), stagedInfo.Mode().Perm())
}

func TestStagedKubeconfigClearsInheritedDarwinACLBeforeWrite(t *testing.T) {
	dir := t.TempDir()
	entry := "everyone allow read,readattr,file_inherit"
	if err := exec.Command("/bin/chmod", "+a", entry, dir).Run(); err != nil {
		t.Skipf("Darwin inheritable ACL fixture is unavailable: %v", err)
	}

	ops := defaultAtomicWriteOps()
	ops.write = func(file *os.File, data []byte) (int, error) {
		stagingDirectory, err := os.Open(filepath.Dir(file.Name())) //nolint:gosec // Backend-owned staging dir.
		require.NoError(t, err)
		defer func() { require.NoError(t, stagingDirectory.Close()) }()

		acl, err := captureDarwinACLFromFile(stagingDirectory)
		require.NoError(t, err)
		requireNoDarwinACL(t, acl, "staging directory must not inherit a readable ACL")

		acl, err = captureDarwinACLFromFile(file)
		require.NoError(t, err)
		requireNoDarwinACL(t, acl, "staging must not inherit a readable ACL before credentials are written")

		return file.Write(data)
	}

	require.NoError(t, writeMergedConfigWithOps(
		testAtomicConfig("https://uploaded.example.test", "uploaded"),
		dir,
		nil,
		ops,
	))
}

func requireNoDarwinACL(t *testing.T, acl []byte, message string) {
	t.Helper()

	if len(acl) != 0 {
		require.Regexp(t, `^!#acl\s+0\s*$`, string(acl), message)
	}
}
