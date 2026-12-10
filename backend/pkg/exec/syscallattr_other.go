//go:build !windows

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

package exec

import (
	"errors"
	"os"
	"os/exec"
	"syscall"
	"time"
)

func GetSysProcAttr() *syscall.SysProcAttr {
	// Nothing here since it's not needed. It's just for keeping the
	// multi-platform code working.
	return nil
}

func configureCommandCancellation(cmd *exec.Cmd, killProcessGroup bool) {
	if !killProcessGroup {
		cancel := cmd.Cancel
		cmd.Cancel = func() error {
			cmd.WaitDelay = time.Second
			return cancel()
		}

		return
	}

	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error {
		cmd.WaitDelay = time.Second

		err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		if errors.Is(err, syscall.ESRCH) {
			return os.ErrProcessDone
		}

		return err
	}
}
