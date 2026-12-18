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

package main

import (
	"bytes"
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"syscall"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// Environment variables used to run StartHeadlampServer in a child process.
const (
	staticFilesCopyChildEnv     = "HEADLAMP_TEST_STATIC_FILES_COPY_CHILD"
	staticFilesCopyChildDirEnv  = "HEADLAMP_TEST_STATIC_FILES_COPY_DIR"
	staticFilesCopyChildPortEnv = "HEADLAMP_TEST_STATIC_FILES_COPY_PORT"
)

// useIsolatedTempDir points os.TempDir at a new empty directory for the
// duration of the test, so the test can see every copy the backend makes.
func useIsolatedTempDir(t *testing.T) string {
	t.Helper()

	dir := t.TempDir()
	t.Setenv("TMPDIR", dir) // Unix
	t.Setenv("TMP", dir)    // Windows
	t.Setenv("TEMP", dir)   // Windows

	require.Equal(t, filepath.Clean(dir), filepath.Clean(os.TempDir()))

	return dir
}

// staticFilesCopies lists the static file copies made by copyStaticFiles in tempDir.
func staticFilesCopies(t *testing.T, tempDir string) []string {
	t.Helper()

	copies, err := filepath.Glob(filepath.Join(tempDir, ".headlamp*"))
	require.NoError(t, err)

	return copies
}

// newStaticFilesSourceDir creates a small frontend build to copy.
func newStaticFilesSourceDir(t *testing.T) string {
	t.Helper()

	dir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(dir, "index.html"), []byte("<html></html>"), 0o600))

	return dir
}

// newStaticFilesServerConfig returns a config that serves staticDir on port.
func newStaticFilesServerConfig(t *testing.T, staticDir string, port int) *HeadlampConfig {
	t.Helper()

	return &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				Port:            uint(port),
				ListenAddr:      "127.0.0.1",
				PluginDir:       t.TempDir(),
				StaticDir:       staticDir,
				KubeConfigStore: kubeconfig.NewContextStore(),
			},
			Cache:           cache.New[interface{}](),
			TelemetryConfig: GetDefaultTestTelemetryConfig(),
		},
	}
}

// freeTCPPort returns a local port that is free right now.
func freeTCPPort(t *testing.T) int {
	t.Helper()

	ln, err := (&net.ListenConfig{}).Listen(context.Background(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)

	port := ln.Addr().(*net.TCPAddr).Port
	require.NoError(t, ln.Close())

	return port
}

func TestCopyStaticFilesRemovesPartialCopyOnError(t *testing.T) {
	tempDir := useIsolatedTempDir(t)

	cfg := newStaticFilesServerConfig(t, filepath.Join(t.TempDir(), "does-not-exist"), 0)

	require.Error(t, copyStaticFiles(cfg))
	assert.Empty(t, staticFilesCopies(t, tempDir), "a failed copy must not leave a temp dir behind")
}

func TestRemoveStaticFilesCopy(t *testing.T) {
	tempDir := useIsolatedTempDir(t)
	srcDir := newStaticFilesSourceDir(t)
	cfg := newStaticFilesServerConfig(t, srcDir, 0)

	require.NoError(t, copyStaticFiles(cfg))
	require.Len(t, staticFilesCopies(t, tempDir), 1)
	require.NotEqual(t, srcDir, cfg.StaticDir)
	require.FileExists(t, filepath.Join(cfg.StaticDir, "index.html"))

	cfg.removeStaticFilesCopy()

	assert.Empty(t, staticFilesCopies(t, tempDir), "the static files copy should be removed")
	assert.FileExists(t, filepath.Join(srcDir, "index.html"), "the original static files must be kept")

	// Removing again is a no-op.
	cfg.removeStaticFilesCopy()

	// Nothing is removed when no copy was made.
	noCopy := newStaticFilesServerConfig(t, srcDir, 0)
	noCopy.removeStaticFilesCopy()
	assert.FileExists(t, filepath.Join(srcDir, "index.html"))
}

func TestWaitForStdinShutdown(t *testing.T) {
	for _, alreadyStopped := range []bool{false, true} {
		serverDone := make(chan struct{})
		if alreadyStopped {
			close(serverDone)
		}

		cancelled := false
		server := &http.Server{ReadHeaderTimeout: time.Second}

		waitForStdinShutdown(server, func() { cancelled = true }, serverDone, bytes.NewReader(nil))
		assert.Equal(t, !alreadyStopped, cancelled, "alreadyStopped=%t", alreadyStopped)
	}
}

// runStaticFilesCopyChild starts the server when this test binary was started
// by startStaticFilesCopyChild, and reports whether it did. The server runs in
// its own process because it registers a handler on http.DefaultServeMux,
// which can only be done once per process, and because it may exit the process.
func runStaticFilesCopyChild(t *testing.T) bool {
	t.Helper()

	if os.Getenv(staticFilesCopyChildEnv) != "1" {
		return false
	}

	port, err := strconv.Atoi(os.Getenv(staticFilesCopyChildPortEnv))
	require.NoError(t, err)

	StartHeadlampServer(newStaticFilesServerConfig(t, os.Getenv(staticFilesCopyChildDirEnv), port))

	return true
}

// startStaticFilesCopyChild re-runs testName from this test binary in a child
// process that serves the frontend build in staticDir on port. The child
// inherits the test's temp dir settings.
func startStaticFilesCopyChild(
	t *testing.T, testName string, staticDir string, port int,
) (*exec.Cmd, *bytes.Buffer) {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	t.Cleanup(cancel)

	//nolint:gosec // re-runs this test binary with a fixed test name
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^"+testName+"$")

	cmd.Env = append(os.Environ(),
		staticFilesCopyChildEnv+"=1",
		staticFilesCopyChildDirEnv+"="+staticDir,
		staticFilesCopyChildPortEnv+"="+strconv.Itoa(port),
	)

	out := &bytes.Buffer{}
	cmd.Stdout = out
	cmd.Stderr = out

	require.NoError(t, cmd.Start())

	return cmd, out
}

func TestStartHeadlampServerRemovesStaticFilesCopyOnShutdown(t *testing.T) {
	if runStaticFilesCopyChild(t) {
		return
	}

	if runtime.GOOS == "windows" {
		t.Skip("SIGTERM cannot be sent to a process on Windows")
	}

	tempDir := useIsolatedTempDir(t)
	port := freeTCPPort(t)
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))

	cmd, out := startStaticFilesCopyChild(t, t.Name(), newStaticFilesSourceDir(t), port)

	require.Eventually(t, func() bool {
		conn, err := (&net.Dialer{Timeout: 100 * time.Millisecond}).DialContext(context.Background(), "tcp", addr)
		if err != nil {
			return false
		}

		_ = conn.Close()

		return true
	}, 20*time.Second, 20*time.Millisecond, "server did not start")

	require.Len(t, staticFilesCopies(t, tempDir), 1, "the static files should be copied on startup")

	// This is how the desktop app stops the backend on Linux and macOS.
	require.NoError(t, cmd.Process.Signal(syscall.SIGTERM))
	require.NoError(t, cmd.Wait(), "server should stop cleanly after SIGTERM\n%s", out)

	assert.Empty(t, staticFilesCopies(t, tempDir), "the static files copy must be removed on shutdown")
}

func TestStartHeadlampServerRemovesStaticFilesCopyWhenPortInUse(t *testing.T) {
	if runStaticFilesCopyChild(t) {
		return
	}

	if runtime.GOOS == "windows" {
		t.Skip("port reuse rules differ on Windows")
	}

	tempDir := useIsolatedTempDir(t)

	ln, err := (&net.ListenConfig{}).Listen(context.Background(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)

	t.Cleanup(func() { _ = ln.Close() })

	// The port is taken, so the server exits the process with the
	// port-in-use code that the desktop app uses to retry on another port.
	cmd, out := startStaticFilesCopyChild(t, t.Name(), newStaticFilesSourceDir(t), ln.Addr().(*net.TCPAddr).Port)
	err = cmd.Wait()

	var exitErr *exec.ExitError

	require.True(t, errors.As(err, &exitErr), "child should exit with an error, got %v\n%s", err, out)
	require.Equal(t, serverAddressInUseExitCode, exitErr.ExitCode(), "unexpected exit code\n%s", out)

	assert.Empty(t, staticFilesCopies(t, tempDir), "the static files copy must be removed when the port is in use")
}

func TestStartHeadlampServerRemovesStaticFilesCopyWhenIndexRewriteFails(t *testing.T) {
	if runStaticFilesCopyChild(t) {
		return
	}

	tempDir := useIsolatedTempDir(t)

	// A build with assets but no index.html copies fine, but the index
	// rewrite then fails and the server exits the process.
	srcDir := t.TempDir()
	require.NoError(t, os.WriteFile(filepath.Join(srcDir, "main.js"), []byte("// js"), 0o600))

	cmd, out := startStaticFilesCopyChild(t, t.Name(), srcDir, freeTCPPort(t))
	err := cmd.Wait()

	var exitErr *exec.ExitError

	require.True(t, errors.As(err, &exitErr), "child should exit with an error, got %v\n%s", err, out)
	require.Equal(t, 1, exitErr.ExitCode(), "unexpected exit code\n%s", out)

	assert.Empty(t, staticFilesCopies(t, tempDir), "the static files copy must be removed when the index rewrite fails")
}
