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
	"bufio"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"golang.org/x/sys/windows"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

func quotedPathTestConfig(server, name string) clientcmdapi.Config {
	return clientcmdapi.Config{
		Clusters:  map[string]*clientcmdapi.Cluster{"cluster": {Server: server}},
		AuthInfos: map[string]*clientcmdapi.AuthInfo{"user": {Token: "token"}},
		Contexts:  map[string]*clientcmdapi.Context{name: {Cluster: "cluster", AuthInfo: "user"}},
	}
}

func TestWindowsQuotedKubeConfigPathList(t *testing.T) {
	dir := t.TempDir()
	first := filepath.Join(dir, "first;config")
	second := filepath.Join(dir, "second config;entry")
	missing := filepath.Join(dir, "missing;config")
	managed := filepath.Join(dir, "managed")
	quoted := func(path string) string { return `"` + path + `"` }
	list := strings.Join([]string{quoted(first), quoted(missing), quoted(second)}, ";")
	require.NoError(t, clientcmd.WriteToFile(quotedPathTestConfig("https://first.example.test", "first"), first))
	require.NoError(t, clientcmd.WriteToFile(quotedPathTestConfig("https://second.example.test", "second"), second))

	require.Equal(t, []string{first, missing, second}, splitKubeConfigPath(list))
	require.Equal(t, []string{`C:\one;file`, `C:\two`, `C:\three`},
		splitKubeConfigPath(`"C:\one;file";C:\two;"C:\three"`))
	require.Equal(t, strings.Join([]string{quoted(first), quoted(second)}, ";"), ExistingKubeConfigPaths(list))

	policy := NewFilePolicy(managed)
	require.NoError(t, policy.SetAdministratorPaths(list))
	require.Equal(t, []string{first, missing, second}, policy.administratorPaths)
	require.ErrorIs(t, policy.CheckPath(second, DynamicCluster), ErrPersistenceOverlap)
	require.NoError(t, policy.CheckPaths(list, KubeConfig))

	contexts, contextErrors, err := policy.LoadContextsFromMultipleFiles(ExistingKubeConfigPaths(list), KubeConfig)
	require.NoError(t, err)
	require.Empty(t, contextErrors)
	require.Len(t, contexts, 2)
	require.Equal(t, first, contexts[0].KubeConfigPath)
	require.Equal(t, second, contexts[1].KubeConfigPath)

	store := NewContextStore()
	watched := watchedPathEntries(store, kubeConfigPathEntries(list), KubeConfig, policy)
	require.Contains(t, watched, first)
	require.Contains(t, watched, missing)
	require.Contains(t, watched, second)
	require.NoError(t, policy.syncContexts(store, list, KubeConfig, nil))
	stored, err := store.GetContexts()
	require.NoError(t, err)
	require.Len(t, stored, 2)
}

func TestWindowsManagedLoadAllowsExternalAtomicReplacement(t *testing.T) {
	const readerEnv = "HEADLAMP_POLICY_READER"

	if managed := os.Getenv(readerEnv); managed != "" {
		policy := NewFilePolicy(managed)
		contexts, contextErrors, err := policy.LoadContextsFromFile(managed, DynamicCluster)
		require.NoError(t, err)
		require.Empty(t, contextErrors)
		require.Len(t, contexts, 1)
		require.Equal(t, "original", contexts[0].Name)
		initial, err := os.Stat(managed)
		require.NoError(t, err)
		require.True(t, os.SameFile(initial, initial))
		fmt.Fprintln(os.Stdout, "ready")

		input := bufio.NewScanner(os.Stdin)
		require.True(t, input.Scan())
		require.Equal(t, "reload", input.Text())
		contexts, contextErrors, err = policy.LoadContextsFromFile(managed, DynamicCluster)
		require.NoError(t, err)
		require.Empty(t, contextErrors)
		require.Len(t, contexts, 1)
		require.Equal(t, "replacement", contexts[0].Name)
		current, err := os.Stat(managed)
		require.NoError(t, err)
		require.False(t, os.SameFile(initial, current))
		fmt.Fprintln(os.Stdout, "reloaded")

		require.True(t, input.Scan())
		require.Equal(t, "stop", input.Text())
		require.NoError(t, input.Err())

		return
	}

	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	staged := filepath.Join(dir, "staged")
	require.NoError(t, clientcmd.WriteToFile(quotedPathTestConfig("https://original.example.test", "original"), managed))
	require.NoError(t, clientcmd.WriteToFile(quotedPathTestConfig("https://replacement.example.test", "replacement"), staged))

	executable, err := os.Executable()
	require.NoError(t, err)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	cmd := exec.CommandContext(ctx, executable, "-test.run=^TestWindowsManagedLoadAllowsExternalAtomicReplacement$")
	cmd.Env = append(os.Environ(), readerEnv+"="+managed)
	cmd.Stderr = os.Stderr
	input, err := cmd.StdinPipe()
	require.NoError(t, err)
	output, err := cmd.StdoutPipe()
	require.NoError(t, err)
	require.NoError(t, cmd.Start())

	waited := false
	t.Cleanup(func() {
		cancel()
		_ = input.Close()
		if !waited {
			_ = cmd.Wait()
		}
	})

	reader := bufio.NewReader(output)
	line, err := reader.ReadString('\n')
	require.NoError(t, err)
	require.Equal(t, "ready\n", line)
	require.FileExists(t, managed)
	require.NoError(t, os.Rename(staged, managed))
	config, err := clientcmd.LoadFromFile(managed)
	require.NoError(t, err)
	require.Contains(t, config.Contexts, "replacement")
	_, err = fmt.Fprintln(input, "reload")
	require.NoError(t, err)
	line, err = reader.ReadString('\n')
	require.NoError(t, err)
	require.Equal(t, "reloaded\n", line)

	require.NoError(t, clientcmd.WriteToFile(quotedPathTestConfig("https://next.example.test", "next"), staged))
	require.NoError(t, replaceWindowsTestFile(staged, managed))
	config, err = clientcmd.LoadFromFile(managed)
	require.NoError(t, err)
	require.Contains(t, config.Contexts, "next")

	_, err = fmt.Fprintln(input, "stop")
	require.NoError(t, err)
	err = cmd.Wait()
	waited = true
	require.NoError(t, err)
}

func TestWindowsPolicyDataHandleAllowsReplaceFileWithBackup(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	staged := filepath.Join(dir, "staged")
	require.NoError(t, os.WriteFile(managed, []byte("initial"), 0o600))
	require.NoError(t, os.WriteFile(staged, []byte("replacement"), 0o600))
	file, err := openPolicyFile(managed)
	require.NoError(t, err)
	defer func() { require.NoError(t, file.Close()) }()

	// Unlike MoveFileEx, ReplaceFile can move an open destination to a backup.
	require.NoError(t, replaceFileWindows(managed, staged, filepath.Join(dir, "backup")))
	original := make([]byte, len("initial"))
	_, err = file.ReadAt(original, 0)
	require.NoError(t, err)
	require.Equal(t, "initial", string(original))

	data, err := os.ReadFile(managed) //nolint:gosec // Test-owned path.
	require.NoError(t, err)
	require.Equal(t, []byte("replacement"), data)
}

func replaceWindowsTestFile(staged, managed string) error {
	from, err := windows.UTF16PtrFromString(staged)
	if err != nil {
		return err
	}

	to, err := windows.UTF16PtrFromString(managed)
	if err != nil {
		return err
	}

	return windows.MoveFileEx(from, to, windows.MOVEFILE_REPLACE_EXISTING|windows.MOVEFILE_WRITE_THROUGH)
}

func TestWindowsManagedSnapshotPinsIdentityBeforeReplacement(t *testing.T) {
	dir := t.TempDir()
	managed := filepath.Join(dir, "managed")
	administrator := filepath.Join(dir, "administrator")
	require.NoError(t, os.WriteFile(managed, []byte("initial"), 0o600))

	policy := NewFilePolicy(managed)
	require.NoError(t, policy.CheckPath(managed, DynamicCluster))
	snapshot, err := snapshotManagedFile(managed)
	require.NoError(t, err)
	require.NotNil(t, snapshot.info)

	require.NoError(t, os.Remove(managed))
	require.NoError(t, os.WriteFile(managed, []byte("replacement"), 0o600))
	require.NoError(t, os.WriteFile(administrator, []byte("administrator"), 0o600))

	current, err := snapshotManagedFile(managed)
	require.NoError(t, err)
	require.False(t, os.SameFile(snapshot.info, current.info))
	data, _, err := policy.ReadFile(administrator, KubeConfig)
	require.NoError(t, err)
	require.Equal(t, []byte("administrator"), data)
}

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
		`\\.\C:\state\config`,
		`//./C:/state/config`,
		`\??\C:\state\config`,
		`C:\state\config.`,
		`C:\state\config::$DATA`,
		`c:\state\config   `,
	} {
		require.True(t, sameFilePath(base, alias), alias)
	}

	uncBase := `\\server\share\state\config`
	for _, alias := range []string{
		`\\?\UNC\server\share\state\config`,
		`\\.\UNC\server\share\state\config`,
		`//./UNC/server/share/state/config`,
		`\??\UNC\server\share\state\config`,
	} {
		require.True(t, sameFilePath(uncBase, alias), alias)
	}

	require.False(t, sameFilePath(`\\.\pipe\headlamp`, `pipe\headlamp`))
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

func TestWindowsDriveRelativePathResolution(t *testing.T) {
	dir := t.TempDir()
	t.Chdir(dir)

	volume := filepath.VolumeName(dir)
	if len(volume) != 2 || volume[1] != ':' {
		t.Skipf("temporary directory %q has no drive-letter volume", dir)
	}

	driveRelative := volume + "config"
	resolved, err := absolutePathWithoutCleaning(driveRelative)
	require.NoError(t, err)
	require.Equal(t, filepath.Join(dir, "config"), resolved)

	withParent := volume + `nested\..\config`
	resolvedParent, err := absolutePathWithoutCleaning(withParent)
	require.NoError(t, err)
	require.Equal(t, joinPathWithoutCleaning(dir, `nested\..\config`), resolvedParent)

	managed := filepath.Join(dir, "config")
	policy := NewFilePolicy(managed)
	require.ErrorIs(t, policy.CheckPath(driveRelative, KubeConfig), ErrPersistenceOverlap)
}

func TestWindowsForwardSlashAbsolutePathComponents(t *testing.T) {
	root, components, err := absolutePathComponents(`C:/work/link/../config`)
	require.NoError(t, err)
	require.Equal(t, `C:\`, root)
	require.Equal(t, []string{"work", "link", "..", "config"}, components)
}

func TestWindowsNonVerbatimParentTraversalCollapsesLexically(t *testing.T) {
	root := t.TempDir()
	managedDir := filepath.Join(root, "managed")
	otherSub := filepath.Join(root, "other", "sub")
	require.NoError(t, os.MkdirAll(managedDir, 0o700))
	require.NoError(t, os.MkdirAll(otherSub, 0o700))

	link := filepath.Join(managedDir, "link")
	if err := os.Symlink(otherSub, link); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	managed := filepath.Join(managedDir, "config")
	traversal := link + `\..\config`
	policy := NewFilePolicy(managed)
	require.ErrorIs(t, policy.CheckPath(traversal, KubeConfig), ErrPersistenceOverlap)
}
