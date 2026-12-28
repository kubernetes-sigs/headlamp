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
	"context"
	"net"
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
	"github.com/stretchr/testify/require"
)

type shutdownWatcherStore struct {
	kubeconfig.ContextStore
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func (s *shutdownWatcherStore) ReplaceContext(name string, old, current *kubeconfig.Context) (bool, error) {
	if name == "after" && current != nil {
		s.once.Do(func() {
			close(s.entered)
			<-s.release
		})
	}

	return s.ContextStore.ReplaceContext(name, old, current)
}

func TestStartHeadlampServerJoinsKubeConfigWatchers(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("sending SIGTERM to the test process is not supported on Windows")
	}

	const childEnv = "HEADLAMP_TEST_WATCHER_SHUTDOWN_CHILD"
	if os.Getenv(childEnv) != "1" {
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()

		//nolint:gosec // Re-runs only this test binary, in isolation from other server signal handlers.
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^"+t.Name()+"$")

		cmd.Env = append(os.Environ(), childEnv+"=1")
		out, err := cmd.CombinedOutput()
		require.NoError(t, err, "%s", out)

		return
	}

	runWatcherShutdownChild(t)
}

func runWatcherShutdownChild(t *testing.T) {
	t.Helper()

	dir := t.TempDir()
	administrator := filepath.Join(dir, "administrator")
	collisionConfig(t, administrator, map[string]string{"before": ""})
	port := freeTCPPort(t)
	store := &shutdownWatcherStore{
		ContextStore: kubeconfig.NewContextStore(), entered: make(chan struct{}), release: make(chan struct{}),
	}

	var release sync.Once

	unblock := func() { release.Do(func() { close(store.release) }) }
	t.Cleanup(unblock)

	cfg := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{
			Port: uint(port), ListenAddr: "127.0.0.1", PluginDir: t.TempDir(),
			KubeConfigPath: administrator, KubeConfigDir: t.TempDir(), KubeConfigStore: store,
		},
		Cache: cache.New[interface{}](), TelemetryConfig: GetDefaultTestTelemetryConfig(),
	}}
	returned := make(chan struct{})

	go func() {
		StartHeadlampServer(cfg)
		close(returned)
	}()

	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))

	require.Eventually(t, func() bool {
		conn, err := (&net.Dialer{Timeout: 100 * time.Millisecond}).DialContext(t.Context(), "tcp", addr)
		if err != nil {
			return false
		}

		_ = conn.Close()

		return true
	}, 5*time.Second, 20*time.Millisecond)

	collisionConfig(t, administrator, map[string]string{"after": ""})

	select {
	case <-store.entered:
	case <-time.After(5 * time.Second):
		t.Fatal("production kubeconfig watcher did not reach publication")
	}

	assertWatcherShutdown(t, cfg, returned, unblock)
}

func assertWatcherShutdown(t *testing.T, cfg *HeadlampConfig, returned <-chan struct{}, unblock func()) {
	t.Helper()

	process, err := os.FindProcess(os.Getpid())
	require.NoError(t, err)
	require.NoError(t, process.Signal(syscall.SIGTERM))

	select {
	case <-cfg.ServerCtx.Done():
	case <-time.After(3 * time.Second):
		t.Fatal("production server did not cancel watcher context")
	}

	select {
	case <-returned:
		t.Fatal("production server returned while its kubeconfig watcher was still active")
	case <-time.After(100 * time.Millisecond):
	}

	unblock()

	select {
	case <-returned:
	case <-time.After(3 * time.Second):
		t.Fatal("production server did not return after its watcher was released")
	}

	waitCtx, cancel := context.WithCancel(t.Context())
	cancel()
	require.NoError(t, kubeconfig.WaitForKubeConfigWatchers(waitCtx), "watchers must already be joined on return")
}
