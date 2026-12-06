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

package config

import (
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

//nolint:funlen // Table covers all terminal startup dependency and trust validations.
func TestValidateClusterTerminal(t *testing.T) {
	keyFile := filepath.Join(t.TempDir(), "issuer.key")
	require.NoError(t, os.WriteFile(keyFile, []byte(strings.Repeat("k", 32)), 0o600))
	shortKeyFile := filepath.Join(t.TempDir(), "short-issuer.key")
	require.NoError(t, os.WriteFile(shortKeyFile, []byte("short"), 0o600))

	tests := []struct {
		name    string
		config  Config
		wantErr string
	}{
		{
			name: "local terminal needs no backend URL",
			config: Config{
				EnableClusterTerminal: true,
			},
		},
		{
			name: "in cluster terminal requires HTTPS endpoint",
			config: Config{
				EnableClusterTerminal: true,
				InCluster:             true,
			},
			wantErr: "cluster-terminal-backend-url",
		},
		{
			name: "valid in cluster configuration",
			config: Config{
				EnableClusterTerminal:               true,
				InCluster:                           true,
				ClusterTerminalBackendURL:           "https://headlamp.default.svc:4466",
				ClusterTerminalTrustedIssuerURLs:    "https://headlamp-0.default.svc:4466",
				ClusterTerminalIssuerSigningKeyFile: keyFile,
				ClusterTerminalCACertFile:           "test_data/valid_ca.pem",
			},
		},
		{
			name: "terminal options require feature",
			config: Config{
				ClusterTerminalBackendURL: "https://headlamp.example",
			},
			wantErr: "require --enable-cluster-terminal",
		},
		{
			name: "backend URL rejects credentials",
			config: Config{ //nolint:gosec,nolintlint // Rejection fixture contains fake URL credentials.
				EnableClusterTerminal:     true,
				ClusterTerminalBackendURL: "https://user:secret@headlamp.example",
			},
			wantErr: "absolute https URL",
		},
		{
			name: "trusted issuers reject HTTP",
			config: Config{
				EnableClusterTerminal:               true,
				ClusterTerminalTrustedIssuerURLs:    "http://headlamp.example",
				ClusterTerminalIssuerSigningKeyFile: keyFile,
			},
			wantErr: "absolute https URLs",
		},
		{
			name: "short issuer key",
			config: Config{
				EnableClusterTerminal:               true,
				ClusterTerminalIssuerSigningKeyFile: shortKeyFile,
			},
			wantErr: "at least 32 bytes",
		},
		{
			name: "trusted issuers require shared key",
			config: Config{
				EnableClusterTerminal:            true,
				ClusterTerminalTrustedIssuerURLs: "https://headlamp.example",
			},
			wantErr: "requires --cluster-terminal-issuer-signing-key-file",
		},
		{
			name: "invalid CA file",
			config: Config{
				EnableClusterTerminal:     true,
				ClusterTerminalCACertFile: "test_data/invalid_ca.pem",
			},
			wantErr: "cluster-terminal-ca-file",
		},
	}

	for _, testCase := range tests {
		t.Run(testCase.name, func(t *testing.T) {
			err := testCase.config.validateClusterTerminal()
			if testCase.wantErr == "" {
				require.NoError(t, err)
				return
			}

			require.ErrorContains(t, err, testCase.wantErr)
		})
	}
}

func TestConfigParseAndDirHelpers(t *testing.T) {
	t.Run("parseFlags returns error on unknown flag", func(t *testing.T) {
		fs := flag.NewFlagSet("test", flag.ContinueOnError)
		require.Error(t, parseFlags(fs, []string{"--nonexistent-flag"}))
	})

	t.Run("defaultPluginDir, defaultUserPluginDir, and GetDefaultKubeConfigPath", func(t *testing.T) {
		home := t.TempDir()
		t.Setenv("HOME", home)
		t.Setenv("USERPROFILE", home)
		t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, ".config"))
		t.Setenv("APPDATA", filepath.Join(home, "AppData", "Roaming"))

		assert.NotEmpty(t, defaultPluginDir())
		assert.NotEmpty(t, defaultUserPluginDir())

		kcPath, err := GetDefaultKubeConfigPath()
		require.NoError(t, err)
		assert.Contains(t, kcPath, ".kube")
	})

	t.Run("MakeKubeConfigsDir errors when parent is a file", func(t *testing.T) {
		tmpFile := filepath.Join(t.TempDir(), "not-a-dir")
		require.NoError(t, os.WriteFile(tmpFile, []byte("x"), 0o600))

		_, err := MakeKubeConfigsDir(filepath.Join(tmpFile, "kubeconfigs"))
		require.Error(t, err)
	})

	t.Run("setKubeConfigPath sets default when empty and not in-cluster", func(t *testing.T) {
		t.Setenv("HOME", t.TempDir())

		cfg := &Config{InCluster: false, KubeConfigPath: ""}
		require.NoError(t, setKubeConfigPath(cfg))
		assert.NotEmpty(t, cfg.KubeConfigPath)
	})
}
