//go:build windows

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
	"context"
	"errors"
	"os"
	"os/exec"
	"strconv"
	"syscall"
	"time"
)

func GetSysProcAttr() *syscall.SysProcAttr {
	// This prevents the console window from appearing when running the command,
	// since we do not want it flashing when the exec plugin is running.
	return &syscall.SysProcAttr{
		HideWindow: true,
	}
}

func configureCommandCancellation(cmd *exec.Cmd, _ bool) {
	cmd.Cancel = func() error {
		killTreeCmd := exec.CommandContext(
			context.Background(),
			"taskkill.exe",
			"/PID", strconv.Itoa(cmd.Process.Pid),
			"/T",
			"/F",
		)
		killTreeCmd.SysProcAttr = GetSysProcAttr()

		killTree := killTreeCmd.Run()
		if killTree == nil {
			return nil
		}

		killProcess := cmd.Process.Kill()
		if errors.Is(killProcess, os.ErrProcessDone) {
			return os.ErrProcessDone
		}

		return errors.Join(killTree, killProcess)
	}

	// WaitDelay ensures pipe handles from a cancelled cmd.exe child do not keep
	// the caller blocked after the command process has exited.
	cmd.WaitDelay = time.Second
}
