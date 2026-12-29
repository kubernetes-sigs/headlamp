/*
Copyright 2025 The Kubernetes Authors.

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
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"syscall"
	"testing"
	"time"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/stretchr/testify/assert"
)

func TestServerStartExitCode(t *testing.T) {
	tests := []struct {
		name       string
		err        error
		wantCode   int
		shouldExit bool
	}{
		{
			name:       "address in use uses stable application exit code",
			err:        fmt.Errorf("listen failed: %w", syscall.EADDRINUSE),
			wantCode:   serverAddressInUseExitCode,
			shouldExit: true,
		},
		{
			name:       "Windows address in use uses stable application exit code",
			err:        fmt.Errorf("listen failed: %w", windowsAddressInUseErrno),
			wantCode:   serverAddressInUseExitCode,
			shouldExit: true,
		},
		{
			name:       "unrelated error exits with generic failure code",
			err:        errors.New("listen failed"),
			wantCode:   1,
			shouldExit: true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			gotCode := serverStartExitCode(tt.err)
			assert.Equal(t, tt.wantCode, gotCode)
			assert.True(t, tt.shouldExit)
		})
	}
}

func TestRunServerWithInvalidListenAddressChild(_ *testing.T) {
	if os.Getenv("HEADLAMP_SERVER_START_ERROR_CHILD") != "1" {
		return
	}

	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				ListenAddr: "127.0.0.1",
				// A port above 65535 is rejected before any socket is opened, so the
				// bind failure does not depend on the host network configuration.
				Port: 70000,
			},
		},
	}

	runServer(config, func() {}, http.NotFoundHandler())
}

func TestRunServerWithInvalidListenAddressExitsNonzero(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	// The executable path is supplied by the Go test harness.
	//nolint:gosec // This intentionally launches the current test binary.
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestRunServerWithInvalidListenAddressChild$")

	cmd.Env = append(os.Environ(), "HEADLAMP_SERVER_START_ERROR_CHILD=1")

	err := cmd.Run()

	if ctx.Err() != nil {
		t.Fatalf("child did not exit within the timeout: %v", ctx.Err())
	}

	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) {
		t.Fatalf("child should exit with an error, got %v", err)
	}

	assert.Equal(t, 1, exitErr.ExitCode())
}
