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
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/plugins"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestPluginDeleteErrorResponse(t *testing.T) {
	tests := []struct {
		name       string
		err        error
		wantStatus int
		wantMsg    string
	}{
		{
			name:       "plugin not found",
			err:        fmt.Errorf("plugin 'foo' %w in development directory", plugins.ErrPluginNotFound),
			wantStatus: http.StatusNotFound,
			wantMsg:    "plugin 'foo' not found in development directory",
		},
		{
			name:       "invalid plugin type",
			err:        fmt.Errorf("%w 'bogus': must be 'user' or 'development'", plugins.ErrInvalidPluginType),
			wantStatus: http.StatusBadRequest,
			wantMsg:    "invalid plugin type 'bogus': must be 'user' or 'development'",
		},
		{
			name:       "invalid plugin name",
			err:        fmt.Errorf("%w '..': must be a direct subdirectory of a plugin directory", plugins.ErrInvalidPluginName),
			wantStatus: http.StatusBadRequest,
			wantMsg:    "invalid plugin name '..': must be a direct subdirectory of a plugin directory",
		},
		{
			name:       "unexpected error hides details",
			err:        errors.New("stat /srv/headlamp/user-plugins/aaaa: file name too long"),
			wantStatus: http.StatusInternalServerError,
			wantMsg:    "internal server error",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			status, msg := pluginDeleteErrorResponse(tt.err)
			assert.Equal(t, tt.wantStatus, status)
			assert.Equal(t, tt.wantMsg, msg)
		})
	}
}

func TestDeletePluginErrorStatusCodes(t *testing.T) {
	tempDir := t.TempDir()
	userPluginDir := filepath.Join(tempDir, "user-plugins")
	devPluginDir := filepath.Join(tempDir, "plugins")

	require.NoError(t, os.Mkdir(userPluginDir, 0o750))
	require.NoError(t, os.Mkdir(devPluginDir, 0o750))

	c := HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:    false,
				KubeConfigPath:  filepath.Join("headlamp_testdata", "kubeconfig"),
				PluginDir:       devPluginDir,
				UserPluginDir:   userPluginDir,
				KubeConfigStore: kubeconfig.NewContextStore(),
			},
			Cache: cache.New[interface{}](),
		},
	}

	handler := createHeadlampHandler(newTestHandlerCtx(t), &c)

	tests := []struct {
		name       string
		url        string
		wantStatus int
		skipOnWin  bool
	}{
		{name: "unknown plugin", url: "/plugins/doesnotexist", wantStatus: http.StatusNotFound},
		{name: "invalid type", url: "/plugins/foo?type=bogus", wantStatus: http.StatusBadRequest},
		{
			name:       "name too long",
			url:        "/plugins/" + strings.Repeat("a", 300),
			wantStatus: http.StatusInternalServerError,
			skipOnWin:  true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if tt.skipOnWin && runtime.GOOS == "windows" {
				t.Skip("over-long names do not fail os.Stat the same way on Windows")
			}

			rr, err := getResponseFromRestrictedEndpoint(handler, "DELETE", tt.url, nil)
			require.NoError(t, err)
			assert.Equal(t, tt.wantStatus, rr.Code)

			var resp map[string]any
			require.NoError(t, json.Unmarshal(rr.Body.Bytes(), &resp))
			assert.Equal(t, false, resp["success"])

			// No response may expose the server's plugin directories.
			assert.NotContains(t, rr.Body.String(), tempDir)
		})
	}
}
