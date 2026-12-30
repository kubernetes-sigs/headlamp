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
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const listPluginsChildEnv = "HEADLAMP_TEST_LIST_PLUGINS_CHILD"

// runListPluginsChild runs the list-plugins command when this test binary was
// started by runListPluginsProcess, and reports whether it did. The command
// runs in its own process so that its exit code can be observed.
func runListPluginsChild() bool {
	if os.Getenv(listPluginsChildEnv) != "1" {
		return false
	}

	os.Args = []string{"headlamp-server", "list-plugins"}

	runListPlugins()

	return true
}

func TestMain(m *testing.M) {
	if runListPluginsChild() {
		return
	}

	os.Exit(m.Run())
}

// listPluginsEnv returns the environment for a list-plugins child process with
// the plugin directories set to the given paths and an isolated home.
func listPluginsEnv(t *testing.T, pluginsDir, userPluginsDir, staticPluginsDir string) []string {
	t.Helper()

	home := t.TempDir()

	var env []string

	for _, kv := range os.Environ() {
		key, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(key, "HEADLAMP_CONFIG_") || key == "HEADLAMP_STATIC_PLUGINS_DIR" {
			continue
		}

		env = append(env, kv)
	}

	return append(env,
		listPluginsChildEnv+"=1",
		"HOME="+home,
		"USERPROFILE="+home,
		"XDG_CONFIG_HOME="+filepath.Join(home, ".config"),
		"APPDATA="+filepath.Join(home, "AppData", "Roaming"),
		"HEADLAMP_CONFIG_PLUGINS_DIR="+pluginsDir,
		"HEADLAMP_CONFIG_USER_PLUGINS_DIR="+userPluginsDir,
		"HEADLAMP_STATIC_PLUGINS_DIR="+staticPluginsDir,
	)
}

// runListPluginsProcess runs list-plugins in a child process and returns its
// exit code and combined output.
func runListPluginsProcess(t *testing.T, pluginsDir, userPluginsDir, staticPluginsDir string) (int, string) {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	//nolint:gosec // Re-runs this test binary as a child process.
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^$")
	cmd.Env = listPluginsEnv(t, pluginsDir, userPluginsDir, staticPluginsDir)

	out, err := cmd.CombinedOutput()
	if err == nil {
		return 0, string(out)
	}

	var exitErr *exec.ExitError
	require.ErrorAs(t, err, &exitErr, "running list-plugins child: %s", out)

	return exitErr.ExitCode(), string(out)
}

func writeListPluginsFixture(t *testing.T, dir, name string) {
	t.Helper()

	require.NoError(t, os.MkdirAll(filepath.Join(dir, name), 0o750))
	require.NoError(t, os.WriteFile(filepath.Join(dir, name, "main.js"), []byte("plugin"), 0o600))
	require.NoError(t, os.WriteFile(filepath.Join(dir, name, "package.json"), []byte(`{"name":"`+name+`"}`), 0o600))
}

type listPluginsExitCodeCase struct {
	name         string
	pluginsDir   string
	userDir      string
	staticDir    string
	wantExitCode int
	wantOutput   string
}

// listPluginsExitCodeCases creates the plugin directories used by
// TestListPluginsExitCode and returns the cases to run against them.
func listPluginsExitCodeCases(t *testing.T) []listPluginsExitCodeCase {
	t.Helper()

	root := t.TempDir()

	regularFile := filepath.Join(root, "not-a-directory")
	require.NoError(t, os.WriteFile(regularFile, []byte("file"), 0o600))

	emptyDir := filepath.Join(root, "empty")
	require.NoError(t, os.Mkdir(emptyDir, 0o750))

	populatedDir := filepath.Join(root, "populated")
	writeListPluginsFixture(t, populatedDir, "example-plugin")

	missingDir := filepath.Join(root, "missing")

	return []listPluginsExitCodeCase{
		{
			name:         "plugin directory is a regular file",
			pluginsDir:   regularFile,
			userDir:      emptyDir,
			wantExitCode: 1,
			wantOutput:   "is not a directory",
		},
		{
			name:         "user plugin directory is a regular file",
			pluginsDir:   emptyDir,
			userDir:      regularFile,
			wantExitCode: 1,
			wantOutput:   "is not a directory",
		},
		{
			name:         "static plugin directory is a regular file",
			pluginsDir:   emptyDir,
			userDir:      emptyDir,
			staticDir:    regularFile,
			wantExitCode: 1,
			wantOutput:   "is not a directory",
		},
		{
			name:       "empty plugin directory",
			pluginsDir: emptyDir,
			userDir:    emptyDir,
		},
		{
			name:       "populated plugin directory",
			pluginsDir: populatedDir,
			userDir:    emptyDir,
			wantOutput: "example-plugin",
		},
		{
			name:       "missing plugin directory",
			pluginsDir: missingDir,
			userDir:    missingDir,
		},
	}
}

func TestListPluginsExitCode(t *testing.T) {
	for _, tc := range listPluginsExitCodeCases(t) {
		t.Run(tc.name, func(t *testing.T) {
			code, out := runListPluginsProcess(t, tc.pluginsDir, tc.userDir, tc.staticDir)

			assert.Equal(t, tc.wantExitCode, code, "output: %s", out)

			if tc.wantOutput != "" {
				assert.Contains(t, out, tc.wantOutput)
			}
		})
	}
}
