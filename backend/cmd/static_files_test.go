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
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"sync"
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
	staticFilesCopyChildEnv      = "HEADLAMP_TEST_STATIC_FILES_COPY_CHILD"
	staticFilesCopyChildDirEnv   = "HEADLAMP_TEST_STATIC_FILES_COPY_DIR"
	staticFilesCopyChildPortEnv  = "HEADLAMP_TEST_STATIC_FILES_COPY_PORT"
	staticFilesCopyChildStdinEnv = "HEADLAMP_TEST_STATIC_FILES_COPY_STDIN"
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

func waitForServerPort(t *testing.T, addr string) {
	t.Helper()

	require.Eventually(t, func() bool {
		conn, err := (&net.Dialer{Timeout: 100 * time.Millisecond}).DialContext(t.Context(), "tcp", addr)
		if err != nil {
			return false
		}

		_ = conn.Close()

		return true
	}, 20*time.Second, 20*time.Millisecond, "server did not start")
}

func TestRunServerDrainsRequestsOnStdinClose(t *testing.T) {
	cfg := newStaticFilesServerConfig(t, "", freeTCPPort(t))
	addr := net.JoinHostPort("127.0.0.1", strconv.FormatUint(uint64(cfg.Port), 10))

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	stdin, parent := io.Pipe()
	defer func() { _ = parent.Close() }()

	requestStarted := make(chan struct{})
	requestRelease := make(chan struct{})

	release := sync.OnceFunc(func() { close(requestRelease) })
	defer release()

	handler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		close(requestStarted)
		<-requestRelease
		w.WriteHeader(http.StatusNoContent)
	})
	stopped := make(chan struct{})

	go func() {
		runServer(cfg, cancel, handler, stdin)
		close(stopped)
	}()

	waitForServerPort(t, addr)
	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, "http://"+addr, nil)
	require.NoError(t, err)

	status := make(chan int, 1)

	go func() {
		resp, requestErr := http.DefaultClient.Do(req)
		if requestErr != nil {
			status <- 0
			return
		}

		_ = resp.Body.Close()
		status <- resp.StatusCode
	}()

	require.Eventually(t, func() bool { return channelClosed(requestStarted) }, time.Second, time.Millisecond)
	require.NoError(t, parent.Close())
	require.Eventually(t, func() bool { return ctx.Err() != nil }, time.Second, time.Millisecond)
	require.Never(t, func() bool { return channelClosed(stopped) }, 100*time.Millisecond, time.Millisecond)

	release()
	require.Eventually(t, func() bool { return channelClosed(stopped) }, time.Second, time.Millisecond)

	select {
	case code := <-status:
		assert.Equal(t, http.StatusNoContent, code)
	case <-time.After(time.Second):
		t.Fatal("the active request did not complete")
	}
}

//nolint:funlen // Keep the server, request, and cleanup sequence together.
func TestRunServerWaitsForStaticFileAfterShutdownTimeout(t *testing.T) {
	tempDir := useIsolatedTempDir(t)
	cfg := newStaticFilesServerConfig(t, newStaticFilesSourceDir(t), freeTCPPort(t))
	require.NoError(t, copyStaticFiles(cfg))

	t.Cleanup(cfg.removeStaticFilesCopy)
	copyDir := cfg.StaticDir
	addr := net.JoinHostPort("127.0.0.1", strconv.FormatUint(uint64(cfg.Port), 10))

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	stdin, parent := io.Pipe()
	requestOpened := make(chan error, 1)
	requestRelease := make(chan struct{})
	release := sync.OnceFunc(func() { close(requestRelease) })
	cleanupStarted := make(chan struct{})
	stopped := make(chan struct{})

	handler := cfg.guardStaticFilesCopy(http.HandlerFunc(func(_ http.ResponseWriter, _ *http.Request) {
		file, err := os.OpenInRoot(copyDir, "index.html")
		requestOpened <- err

		if err != nil {
			return
		}

		<-requestRelease
		assert.NoError(t, file.Close())
	}))

	go func() {
		defer close(stopped)
		defer cfg.removeStaticFilesCopy()

		runServer(cfg, cancel, handler, stdin)
		close(cleanupStarted)
	}()

	defer func() {
		release()

		_ = parent.Close()

		<-stopped
	}()

	waitForServerPort(t, addr)

	conn, err := (&net.Dialer{}).DialContext(t.Context(), "tcp", addr)
	require.NoError(t, err)

	defer func() { _ = conn.Close() }()

	_, err = io.WriteString(conn, "GET /index.html HTTP/1.1\r\nHost: "+addr+"\r\n\r\n")
	require.NoError(t, err)

	select {
	case err := <-requestOpened:
		require.NoError(t, err, "the guarded handler must hold the copied file open")
	case <-time.After(10 * time.Second):
		t.Fatal("the guarded handler did not open the copied file")
	}

	require.NoError(t, parent.Close())
	require.Eventually(t, func() bool { return ctx.Err() != nil }, time.Second, time.Millisecond)
	require.Never(t, func() bool { return channelClosed(cleanupStarted) }, 100*time.Millisecond, time.Millisecond,
		"cleanup must wait for the graceful drain before it starts")

	// Read the socket directly so a client timeout or retry cannot hide the
	// forced connection close while the handler is still blocked.
	require.NoError(t, conn.SetReadDeadline(time.Now().Add(10*time.Second)))

	var response [1]byte

	_, err = conn.Read(response[:])
	require.ErrorIs(t, err, io.EOF, "the drain timeout must close the active connection")

	require.Eventually(t, func() bool { return channelClosed(cleanupStarted) }, time.Second, time.Millisecond)
	require.Never(t, func() bool { return channelClosed(stopped) }, 100*time.Millisecond, time.Millisecond,
		"cleanup must wait while the handler still holds the file open")
	require.FileExists(t, filepath.Join(copyDir, "index.html"))

	release()

	require.Eventually(t, func() bool { return channelClosed(stopped) }, time.Second, time.Millisecond)
	require.Empty(t, staticFilesCopies(t, tempDir))
}

func channelClosed(ch <-chan struct{}) bool {
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

// runStaticFilesCopyChild starts the server when this test binary was started
// by staticFilesCopyChildCommand, and reports whether it did. The server runs in
// its own process because it registers a handler on http.DefaultServeMux,
// which can only be done once per process, and because it may exit the process.
func runStaticFilesCopyChild(t *testing.T) bool {
	t.Helper()

	if os.Getenv(staticFilesCopyChildEnv) != "1" {
		return false
	}

	port, err := strconv.Atoi(os.Getenv(staticFilesCopyChildPortEnv))
	require.NoError(t, err)

	cfg := newStaticFilesServerConfig(t, os.Getenv(staticFilesCopyChildDirEnv), port)
	cfg.ShutdownOnStdinClose = os.Getenv(staticFilesCopyChildStdinEnv) == "1"
	StartHeadlampServer(cfg)

	return true
}

// staticFilesCopyChildCommand prepares the subprocess that serves staticDir on port.
func staticFilesCopyChildCommand(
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

	t.Cleanup(func() {
		if cmd.Process != nil && cmd.ProcessState == nil {
			_ = cmd.Process.Kill()
			_ = cmd.Wait()
		}
	})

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

	cmd, out := staticFilesCopyChildCommand(t, t.Name(), newStaticFilesSourceDir(t), port)
	require.NoError(t, cmd.Start())
	waitForServerPort(t, addr)

	require.Len(t, staticFilesCopies(t, tempDir), 1, "the static files should be copied on startup")

	// This is how the desktop app stops the backend on Linux and macOS.
	require.NoError(t, cmd.Process.Signal(syscall.SIGTERM))
	require.NoError(t, cmd.Wait(), "server should stop cleanly after SIGTERM\n%s", out)

	assert.Empty(t, staticFilesCopies(t, tempDir), "the static files copy must be removed on shutdown")
}

func TestStartHeadlampServerRemovesStaticFilesCopyOnStdinClose(t *testing.T) {
	if runStaticFilesCopyChild(t) {
		return
	}

	tempDir := useIsolatedTempDir(t)
	srcDir := newStaticFilesSourceDir(t)
	port := freeTCPPort(t)
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
	cmd, out := staticFilesCopyChildCommand(t, t.Name(), srcDir, port)
	cmd.Env = append(cmd.Env, staticFilesCopyChildStdinEnv+"=1")
	stdin, err := cmd.StdinPipe()
	require.NoError(t, err)
	require.NoError(t, cmd.Start())
	waitForServerPort(t, addr)
	require.Len(t, staticFilesCopies(t, tempDir), 1, "the static files should be copied on startup")

	// This is how the desktop app stops the backend on Windows.
	require.NoError(t, stdin.Close())
	require.NoError(t, cmd.Wait(), "server should stop cleanly after stdin closes\n%s", out)

	assert.Empty(t, staticFilesCopies(t, tempDir), "the static files copy must be removed on shutdown")
	assert.FileExists(t, filepath.Join(srcDir, "index.html"), "the original static files must be kept")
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
	cmd, out := staticFilesCopyChildCommand(t, t.Name(), newStaticFilesSourceDir(t), ln.Addr().(*net.TCPAddr).Port)
	require.NoError(t, cmd.Start())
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

	cmd, out := staticFilesCopyChildCommand(t, t.Name(), srcDir, freeTCPPort(t))
	require.NoError(t, cmd.Start())
	err := cmd.Wait()

	var exitErr *exec.ExitError

	require.True(t, errors.As(err, &exitErr), "child should exit with an error, got %v\n%s", err, out)
	require.Equal(t, 1, exitErr.ExitCode(), "unexpected exit code\n%s", out)

	assert.Empty(t, staticFilesCopies(t, tempDir), "the static files copy must be removed when the index rewrite fails")
}
