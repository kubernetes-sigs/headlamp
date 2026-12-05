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

package terminal //nolint:testpackage // The test needs access to the isolated PTY directory.

import (
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

func TestLocalPTYCloseTerminatesBackgroundJobs(t *testing.T) {
	session, err := NewLocalPTYSession(LocalPTYConfig{
		Shell:       "/bin/sh",
		IdleTimeout: time.Minute,
		MaxDuration: time.Minute,
	})
	require.NoError(t, err)

	local := session.(*localPTYSession)
	pidFile := filepath.Join(local.tempDir, "background.pid")
	_, err = session.Write([]byte("sleep 30 & echo $! > background.pid\n"))
	require.NoError(t, err)

	var pid int

	require.Eventually(t, func() bool {
		data, readErr := os.ReadFile(pidFile) //nolint:gosec // The file is in this test's private temp directory.
		if readErr != nil {
			return false
		}

		parsed, parseErr := strconv.Atoi(strings.TrimSpace(string(data)))
		if parseErr != nil {
			return false
		}

		pid = parsed

		return true
	}, 5*time.Second, 25*time.Millisecond)

	require.NoError(t, session.Close())
	require.Eventually(t, func() bool {
		return errors.Is(syscall.Kill(pid, 0), syscall.ESRCH)
	}, 5*time.Second, 25*time.Millisecond, "background process %d survived session close", pid)
}
