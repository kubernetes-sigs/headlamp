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

package terminal

import (
	"bufio"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/creack/pty"
)

// LocalPTYConfig configures a local PTY shell session.
type LocalPTYConfig struct {
	// Context cancels the local shell when its WebSocket request ends.
	Context context.Context
	// KubeConfigYAML is written to an isolated temporary file.
	KubeConfigYAML []byte
	// ContextName identifies the kubeconfig context selected by the user.
	ContextName string
	// Shell optionally selects an allow-listed absolute shell path.
	Shell string
	// IdleTimeout closes an inactive terminal.
	IdleTimeout time.Duration
	// MaxDuration bounds the local process lifetime.
	MaxDuration time.Duration
}

type localPTYSession struct {
	ptmx        *os.File
	cmd         *exec.Cmd
	tempDir     string
	done        chan struct{}
	closeOnce   sync.Once
	idleResetCh chan struct{}
}

var allowedEnvKeys = []string{"LANG", "LC_ALL"}

func sanitizedTerminalPath() string {
	paths := make([]string, 0)
	seen := make(map[string]struct{})
	addPath := func(path string) {
		path = filepath.Clean(path)
		if !filepath.IsAbs(path) {
			return
		}

		info, err := os.Stat(path)
		if err != nil || !info.IsDir() {
			return
		}

		if _, ok := seen[path]; !ok {
			seen[path] = struct{}{}
			paths = append(paths, path)
		}
	}

	for _, path := range filepath.SplitList(os.Getenv("PATH")) {
		addPath(path)
	}

	for _, path := range []string{"/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"} {
		addPath(path)
	}

	if len(paths) == 0 {
		return "/usr/bin:/bin"
	}

	return strings.Join(paths, string(os.PathListSeparator))
}

func buildSanitizedEnv(homeDir, tempDir, kubeconfigPath, contextName string) []string {
	env := make([]string, 0, len(allowedEnvKeys)+7)

	for _, k := range allowedEnvKeys {
		if v, ok := os.LookupEnv(k); ok && v != "" {
			env = append(env, k+"="+v)
		}
	}

	env = append(env,
		"TERM=xterm-256color",
		"PATH="+sanitizedTerminalPath(),
		"HOME="+homeDir,
		"TMPDIR="+tempDir,
	)

	if kubeconfigPath != "" {
		env = append(env, "KUBECONFIG="+kubeconfigPath)
	}

	if contextName != "" {
		env = append(env, "KUBECTL_CONTEXT="+contextName)
	}

	return env
}

func resolveShell(requested string) string {
	allowedNames := map[string]bool{
		"sh":   true,
		"bash": true,
		"zsh":  true,
		"fish": true,
	}

	candidates := []string{requested, os.Getenv("SHELL"), "/bin/zsh", "/bin/bash", "/bin/sh"}
	for _, c := range candidates {
		if c == "" || !filepath.IsAbs(c) || !allowedNames[filepath.Base(c)] {
			continue
		}

		cleaned := filepath.Clean(c)
		if info, err := os.Stat(cleaned); err == nil && !info.IsDir() {
			return cleaned
		}
	}

	return "/bin/sh"
}

//nolint:wsl_v5 // Process enumeration and fallback form one lifecycle guard.
func processGroupsInSession(sessionID int) []int {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	cmd := exec.CommandContext(ctx, "/bin/ps", "-eo", "pgid=,sid=")
	output, err := cmd.Output()
	if err != nil {
		return []int{sessionID}
	}

	groups := make([]int, 0)
	seen := make(map[int]struct{})
	scanner := bufio.NewScanner(strings.NewReader(string(output)))

	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) != 2 {
			continue
		}

		pgid, pgidErr := strconv.Atoi(fields[0])
		sid, sidErr := strconv.Atoi(fields[1])

		if pgidErr != nil || sidErr != nil || sid != sessionID || pgid <= 0 {
			continue
		}

		if _, ok := seen[pgid]; !ok {
			seen[pgid] = struct{}{}
			groups = append(groups, pgid)
		}
	}

	if len(groups) == 0 {
		return []int{sessionID}
	}

	return groups
}

func killProcessSession(sessionID int) {
	for _, pgid := range processGroupsInSession(sessionID) {
		_ = syscall.Kill(-pgid, syscall.SIGKILL)
	}
}

// NewLocalPTYSession spawns a shell in a new PTY process group with an allow-listed
// environment, isolated temporary kubeconfig, idle timeout, and max duration.
func NewLocalPTYSession(cfg LocalPTYConfig) (Session, error) {
	idleTimeout := cfg.IdleTimeout
	if idleTimeout <= 0 {
		idleTimeout = DefaultIdleTimeout
	}

	maxDuration := cfg.MaxDuration
	if maxDuration <= 0 {
		maxDuration = DefaultMaxDuration
	}

	tempDir, err := os.MkdirTemp("", "headlamp-terminal-*")
	if err != nil {
		return nil, err
	}

	kubeconfigPath := ""
	if len(cfg.KubeConfigYAML) > 0 {
		kubeconfigPath = filepath.Join(tempDir, "kubeconfig")
		if err := os.WriteFile(kubeconfigPath, cfg.KubeConfigYAML, 0o600); err != nil {
			_ = os.RemoveAll(tempDir)
			return nil, err
		}
	}

	shellPath := resolveShell(cfg.Shell)

	sessionContext := cfg.Context
	if sessionContext == nil {
		sessionContext = context.Background()
	}

	homeDir := tempDir
	if userHome, err := os.UserHomeDir(); err == nil && userHome != "" {
		homeDir = userHome
	}

	cmd := exec.CommandContext(sessionContext, shellPath) //nolint:gosec // Shell path is resolved from allowlist.
	cmd.Env = buildSanitizedEnv(homeDir, tempDir, kubeconfigPath, cfg.ContextName)
	cmd.Dir = tempDir

	ptmx, err := pty.Start(cmd)
	if err != nil {
		_ = os.RemoveAll(tempDir)
		return nil, err
	}

	s := &localPTYSession{
		ptmx:        ptmx,
		cmd:         cmd,
		tempDir:     tempDir,
		done:        make(chan struct{}),
		idleResetCh: make(chan struct{}, 1),
	}

	go s.watchLifecycle(idleTimeout, maxDuration)

	return s, nil
}

func (s *localPTYSession) watchLifecycle(idleTimeout, maxDuration time.Duration) {
	waitCh := make(chan error, 1)
	go func() {
		waitCh <- s.cmd.Wait()
	}()

	idleTimer := time.NewTimer(idleTimeout)
	defer idleTimer.Stop()

	maxTimer := time.NewTimer(maxDuration)
	defer maxTimer.Stop()

	for {
		select {
		case <-waitCh:
			_ = s.Close()
			return
		case <-s.idleResetCh:
			if !idleTimer.Stop() {
				select {
				case <-idleTimer.C:
				default:
				}
			}

			idleTimer.Reset(idleTimeout)
		case <-idleTimer.C:
			_ = s.Close()
			return
		case <-maxTimer.C:
			_ = s.Close()
			return
		case <-s.done:
			return
		}
	}
}

func (s *localPTYSession) touchActivity() {
	select {
	case s.idleResetCh <- struct{}{}:
	default:
	}
}

func (s *localPTYSession) Read(p []byte) (int, error) {
	n, err := s.ptmx.Read(p)
	if n > 0 {
		s.touchActivity()
	}

	return n, err
}

func (s *localPTYSession) Write(p []byte) (int, error) {
	s.touchActivity()
	return s.ptmx.Write(p)
}

func (s *localPTYSession) Resize(cols, rows uint16) error {
	if cols == 0 || rows == 0 {
		return errors.New("invalid terminal dimensions")
	}

	return pty.Setsize(s.ptmx, &pty.Winsize{
		Cols: cols,
		Rows: rows,
	})
}

func (s *localPTYSession) Done() <-chan struct{} {
	return s.done
}

func (s *localPTYSession) Close() error {
	var closeErr error

	s.closeOnce.Do(func() {
		close(s.done)

		if s.cmd != nil && s.cmd.Process != nil {
			killProcessSession(s.cmd.Process.Pid)
			_ = s.cmd.Process.Kill()
		}

		if s.ptmx != nil {
			closeErr = s.ptmx.Close()
		}

		if s.tempDir != "" {
			_ = os.RemoveAll(s.tempDir)
		}
	})

	return closeErr
}
