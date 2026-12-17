//go:build e2e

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

package e2e_test

import (
	"encoding/base64"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

func TestLiveBackendRejectsManagedKubeconfigDirectoryAlias(t *testing.T) {
	trustedDir, trustedPath, original := writeTrustedKubeconfig(t)
	managedDir := filepath.Join(t.TempDir(), "state")
	if err := os.Symlink(trustedDir, managedDir); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	backend := startLiveBackendAtPaths(
		t,
		liveBackendBinary(t),
		trustedPath,
		managedDir,
		"-enable-dynamic-clusters",
	)

	require.Empty(t, exposedClusterNames(t, backend.baseURL))
	require.Equal(
		t,
		http.StatusInternalServerError,
		importKubeconfig(t, backend.baseURL, incomingKubeconfig(t, "https://injected.example.test")),
	)
	assertFileUnchanged(t, trustedPath, original)
}

func TestLiveBackendRejectsManagedKubeconfigDirectoryRetarget(t *testing.T) {
	trustedDir, trustedPath, original := writeTrustedKubeconfig(t)
	initialManagedDir := t.TempDir()
	managedDir := filepath.Join(t.TempDir(), "state")
	if err := os.Symlink(initialManagedDir, managedDir); err != nil {
		t.Skipf("symlinks are not supported here: %v", err)
	}

	backend := startLiveBackendAtPaths(
		t,
		liveBackendBinary(t),
		trustedPath,
		managedDir,
		"-enable-dynamic-clusters",
	)
	require.Equal(t, []string{"trusted"}, exposedClusterNames(t, backend.baseURL))

	require.NoError(t, os.Remove(managedDir))
	require.NoError(t, os.Symlink(trustedDir, managedDir))

	require.Equal(
		t,
		http.StatusInternalServerError,
		importKubeconfig(t, backend.baseURL, incomingKubeconfig(t, "https://injected.example.test")),
	)
	assertFileUnchanged(t, trustedPath, original)
}

func TestLiveBackendPersistsManagedKubeconfigImport(t *testing.T) {
	_, trustedPath, _ := writeTrustedKubeconfig(t)
	managedDir := t.TempDir()
	managedPath := filepath.Join(managedDir, "config")
	binary := liveBackendBinary(t)
	const originalServer = "https://injected.example.test"
	const collisionServer = "https://collision.example.test"

	var original []byte
	var originalInfo os.FileInfo

	require.True(t, t.Run("before restart", func(t *testing.T) {
		backend := startLiveBackendAtPaths(t, binary, trustedPath, managedDir, "-enable-dynamic-clusters")

		body := incomingKubeconfig(t, originalServer)
		require.Equal(t, http.StatusCreated, importKubeconfig(t, backend.baseURL, body))
		require.ElementsMatch(t, []string{"injected", "trusted"}, exposedClusterNames(t, backend.baseURL))

		persisted, err := clientcmd.LoadFromFile(managedPath)
		require.NoError(t, err)
		require.Contains(t, persisted.Contexts, "injected")
		require.Contains(t, persisted.Clusters, "injected")
		require.Equal(t, originalServer, persisted.Clusters["injected"].Server)

		original, err = os.ReadFile(managedPath) //nolint:gosec // Test-owned temporary kubeconfig.
		require.NoError(t, err)
		originalInfo, err = os.Stat(managedPath)
		require.NoError(t, err)

		collision := incomingKubeconfig(t, collisionServer)
		require.NotEqual(t, body, collision)
		require.Equal(t, http.StatusConflict, importKubeconfig(t, backend.baseURL, collision))
		assertFileUnchanged(t, managedPath, original)
		afterCollision, err := os.Stat(managedPath)
		require.NoError(t, err)
		require.True(t, os.SameFile(originalInfo, afterCollision))
	}))

	backend := startLiveBackendAtPaths(t, binary, trustedPath, managedDir, "-enable-dynamic-clusters")
	require.ElementsMatch(t, []string{"injected", "trusted"}, exposedClusterNames(t, backend.baseURL))
	assertFileUnchanged(t, managedPath, original)
	afterRestart, err := os.Stat(managedPath)
	require.NoError(t, err)
	require.True(t, os.SameFile(originalInfo, afterRestart))

	persisted, err := clientcmd.LoadFromFile(managedPath)
	require.NoError(t, err)
	require.Contains(t, persisted.Contexts, "injected")
	require.Contains(t, persisted.Clusters, "injected")
	require.Equal(t, originalServer, persisted.Clusters["injected"].Server)
	require.Equal(t, http.StatusConflict, importKubeconfig(t, backend.baseURL, incomingKubeconfig(t, collisionServer)))
	assertFileUnchanged(t, managedPath, original)
}

func liveBackendBinary(t *testing.T) string {
	t.Helper()

	binary, err := filepath.Abs(os.Getenv("HEADLAMP_E2E_BINARY"))
	require.NoError(t, err)
	require.NotEmpty(t, os.Getenv("HEADLAMP_E2E_BINARY"), "set HEADLAMP_E2E_BINARY to a built Headlamp backend")

	return binary
}

func writeTrustedKubeconfig(t *testing.T) (string, string, []byte) {
	t.Helper()

	trustedDir := t.TempDir()
	trustedPath := filepath.Join(trustedDir, "config")
	trusted := clientcmdapi.NewConfig()
	trusted.Clusters["trusted"] = &clientcmdapi.Cluster{Server: "https://trusted.example.test"}
	trusted.AuthInfos["trusted"] = &clientcmdapi.AuthInfo{Token: "trusted-token"}
	trusted.Contexts["trusted"] = &clientcmdapi.Context{Cluster: "trusted", AuthInfo: "trusted"}
	require.NoError(t, clientcmd.WriteToFile(*trusted, trustedPath))

	original, err := os.ReadFile(trustedPath) //nolint:gosec // Test-owned temporary kubeconfig.
	require.NoError(t, err)

	return trustedDir, trustedPath, original
}

func incomingKubeconfig(t *testing.T, server string) []byte {
	t.Helper()

	incoming := clientcmdapi.NewConfig()
	incoming.Clusters["injected"] = &clientcmdapi.Cluster{Server: server}
	incoming.AuthInfos["injected"] = &clientcmdapi.AuthInfo{Token: "injected-token"}
	incoming.Contexts["injected"] = &clientcmdapi.Context{Cluster: "injected", AuthInfo: "injected"}
	encoded, err := clientcmd.Write(*incoming)
	require.NoError(t, err)

	body, err := json.Marshal(map[string]string{
		"kubeconfig": base64.StdEncoding.EncodeToString(encoded),
	})
	require.NoError(t, err)

	return body
}

func exposedClusterNames(t *testing.T, baseURL string) []string {
	t.Helper()

	configResponse, err := http.Get(baseURL + "/config") //nolint:gosec // Loopback-only E2E server.
	require.NoError(t, err)
	require.Equal(t, http.StatusOK, configResponse.StatusCode)

	var exposed struct {
		Clusters []struct {
			Name string `json:"name"`
		} `json:"clusters"`
	}
	require.NoError(t, json.NewDecoder(configResponse.Body).Decode(&exposed))
	require.NoError(t, configResponse.Body.Close())

	names := make([]string, 0, len(exposed.Clusters))
	for _, cluster := range exposed.Clusters {
		names = append(names, cluster.Name)
	}

	return names
}

func importKubeconfig(t *testing.T, baseURL string, body []byte) int {
	t.Helper()

	request, err := http.NewRequestWithContext(
		t.Context(),
		http.MethodPost,
		baseURL+"/cluster",
		strings.NewReader(string(body)),
	)
	require.NoError(t, err)
	request.Header.Set("Content-Type", "application/json")

	response, err := http.DefaultClient.Do(request)
	require.NoError(t, err)
	require.NoError(t, response.Body.Close())

	return response.StatusCode
}

func assertFileUnchanged(t *testing.T, path string, expected []byte) {
	t.Helper()

	after, err := os.ReadFile(path) //nolint:gosec // Test-owned temporary kubeconfig.
	require.NoError(t, err)
	require.Equal(t, expected, after)
}
