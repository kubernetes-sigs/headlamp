//go:build !windows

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
	"context"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestFilePolicyRejectsNamedPipeWithoutBlocking(t *testing.T) {
	dir := t.TempDir()
	pipe := filepath.Join(dir, "config.fifo")
	link := filepath.Join(dir, "config-link")

	require.NoError(t, syscall.Mkfifo(pipe, 0o600))
	require.NoError(t, os.Symlink(pipe, link))

	for _, path := range []string{pipe, link} {
		for _, operation := range []string{"check", "read"} {
			t.Run(filepath.Base(path)+"/"+operation, func(t *testing.T) {
				type outcome struct {
					data   []byte
					source int
					err    error
				}

				result := make(chan outcome, 1)

				go func() {
					policy := NewFilePolicy()
					if operation == "check" {
						result <- outcome{err: policy.CheckPath(path, KubeConfig)}
						return
					}

					data, source, err := policy.ReadFile(path, KubeConfig)
					result <- outcome{data: data, source: source, err: err}
				}()

				select {
				case got := <-result:
					require.ErrorContains(t, got.err, "not a regular file")

					if operation == "read" {
						require.Nil(t, got.data)
						require.Equal(t, KubeConfig, got.source)
					}
				case <-time.After(time.Second):
					// Release an old blocking os.Open so a failed regression does not leak a goroutine.
					fd, err := syscall.Open(pipe, syscall.O_WRONLY|syscall.O_NONBLOCK, 0)
					if err == nil {
						_ = syscall.Close(fd)
					}

					t.Fatal("policy opened a named pipe without a writer")
				}
			})
		}
	}
}

func TestFilePolicyManagedIdentityRejectsNamedPipeRotationWithoutBlocking(t *testing.T) {
	for _, kind := range []string{"regular", "directory"} {
		t.Run(kind, func(t *testing.T) {
			managed := filepath.Join(t.TempDir(), "managed")
			if kind == "directory" {
				require.NoError(t, os.Mkdir(managed, 0o700))
			} else {
				require.NoError(t, os.WriteFile(managed, []byte("initial"), 0o600))
			}

			policy := NewFilePolicy(managed)
			snapshot, err := snapshotManagedFile(managed)
			require.NoError(t, err)
			require.NoError(t, os.Remove(managed))
			require.NoError(t, syscall.Mkfifo(managed, 0o600))

			result := make(chan error, 1)

			go func() {
				_, err := policy.rememberManagedSnapshot(managed, snapshot)
				result <- err
			}()

			select {
			case err := <-result:
				require.ErrorIs(t, err, errManagedPathChanged)
			case <-time.After(time.Second):
				fd, err := syscall.Open(managed, syscall.O_WRONLY|syscall.O_NONBLOCK, 0)
				if err == nil {
					_ = syscall.Close(fd)
				}

				t.Fatal("managed identity opened a replacement named pipe without a writer")
			}

			value, ok := policy.managedHistory.Load(rejectedPathKey(managed))
			require.True(t, ok)

			history := value.(*managedSnapshotHistory)
			history.mu.Lock()
			require.Empty(t, history.snapshot)
			history.mu.Unlock()

			result = make(chan error, 1)
			go func() { result <- policy.CheckPath(managed, DynamicCluster) }()

			requireManagedPipeRejected(t, managed, result)

			history.mu.Lock()
			for _, seen := range history.snapshot {
				if seen.reference != nil {
					_ = seen.reference.Close()
				}
			}
			history.mu.Unlock()
		})
	}
}

func requireManagedPipeRejected(t *testing.T, managed string, result <-chan error) {
	t.Helper()

	select {
	case err := <-result:
		require.ErrorContains(t, err, "not a regular file")
	case <-time.After(time.Second):
		fd, err := syscall.Open(managed, syscall.O_WRONLY|syscall.O_NONBLOCK, 0)
		if err == nil {
			_ = syscall.Close(fd)
		}

		t.Fatal("managed path check opened a named pipe without a writer")
	}
}

func TestWatcherStartupDoesNotBlockOnNamedPipeAfterCancellation(t *testing.T) {
	pipe := filepath.Join(t.TempDir(), "config.fifo")
	require.NoError(t, syscall.Mkfifo(pipe, 0o600))

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	started := make(chan struct{})

	go func() {
		NewFilePolicy().LoadAndWatchFile(ctx, NewContextStore(), pipe, KubeConfig, nil)
		close(started)
	}()

	require.Eventually(t, func() bool {
		kubeConfigWatchers.Lock()
		defer kubeConfigWatchers.Unlock()

		return kubeConfigWatchers.active > 0
	}, time.Second, time.Millisecond)
	cancel()

	select {
	case <-started:
	case <-time.After(time.Second):
		fd, err := syscall.Open(pipe, syscall.O_WRONLY|syscall.O_NONBLOCK, 0)
		if err == nil {
			_ = syscall.Close(fd)
		}

		t.Fatal("watcher startup blocked on a named pipe despite cancellation")
	}

	waitCtx, stop := context.WithTimeout(t.Context(), time.Second)
	defer stop()

	require.NoError(t, WaitForKubeConfigWatchers(waitCtx))
}
