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
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/exec"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"k8s.io/client-go/tools/clientcmd/api"
)

const cmdExecPluginHelperEnv = "HEADLAMP_TEST_CMD_EXEC_HELPER"

func TestCmdExecHelperProcess(_ *testing.T) {
	if os.Getenv(cmdExecPluginHelperEnv) != "1" {
		return
	}

	if countFile := os.Getenv("HEADLAMP_TEST_CMD_EXEC_COUNT"); countFile != "" {
		f, err := os.OpenFile(countFile, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600) //nolint:gosec // test counter path.
		if err == nil {
			_, _ = f.WriteString("1\n")
			_ = f.Close()
		}
	}

	os.Exit(1)
}

func TestClusterMetadataIncludesHasExecAuth(t *testing.T) {
	t.Parallel()

	validExec := &api.ExecConfig{
		APIVersion:      "client.authentication.k8s.io/v1beta1",
		Command:         "kubectl",
		InteractiveMode: api.IfAvailableExecInteractiveMode,
	}
	makeCtx := func(name string, auth *api.AuthInfo, proxy *kubeconfig.APIProxySettings) *kubeconfig.Context {
		return &kubeconfig.Context{
			Name:                   name,
			Source:                 kubeconfig.KubeConfig,
			KubeContext:            &api.Context{},
			Cluster:                &api.Cluster{Server: "https://k8s.example.com"},
			TrustedDynamicAPIProxy: proxy,
			AuthInfo:               auth,
		}
	}

	execMeta := clusterMetadata(makeCtx("exec-cluster", &api.AuthInfo{Exec: validExec}, nil), nil)
	assert.Equal(t, true, execMeta["hasExecAuth"])

	plainMeta := clusterMetadata(makeCtx("plain-cluster", &api.AuthInfo{Token: "static-token"}, nil), nil)
	_, hasKey := plainMeta["hasExecAuth"]
	assert.False(t, hasKey)

	mixedMeta := clusterMetadata(
		makeCtx("mixed-token-cluster", &api.AuthInfo{Token: "static-token", Exec: validExec}, nil),
		nil,
	)
	_, hasMixedKey := mixedMeta["hasExecAuth"]
	assert.False(t, hasMixedKey)

	certProxyMeta := clusterMetadata(makeCtx(
		"cert-proxy-exec-cluster",
		&api.AuthInfo{ClientCertificateData: []byte("cert"), ClientKeyData: []byte("key"), Exec: validExec},
		&kubeconfig.APIProxySettings{URL: "https://proxy.example.com"},
	), nil)
	assert.Equal(t, true, certProxyMeta["hasExecAuth"])
}

func TestParseCustomNameClustersIncludesHasExecAuth(t *testing.T) {
	t.Parallel()

	clusters, errs := parseCustomNameClusters([]kubeconfig.Context{
		{
			Name:        "exec-upload",
			Source:      kubeconfig.DynamicCluster,
			KubeContext: &api.Context{},
			Cluster:     &api.Cluster{Server: "https://k8s.example.com"},
			AuthInfo: &api.AuthInfo{
				Exec: &api.ExecConfig{
					APIVersion:      "client.authentication.k8s.io/v1beta1",
					Command:         "kubectl",
					InteractiveMode: api.IfAvailableExecInteractiveMode,
				},
			},
		},
		{
			Name:        "plain-upload",
			Source:      kubeconfig.DynamicCluster,
			KubeContext: &api.Context{},
			Cluster:     &api.Cluster{Server: "https://k8s.example.com"},
			AuthInfo:    &api.AuthInfo{Token: "static-token"},
		},
	})
	require.Empty(t, errs)
	require.Len(t, clusters, 2)
	assert.Equal(t, true, clusters[0].Metadata["hasExecAuth"])
	_, hasKey := clusters[1].Metadata["hasExecAuth"]
	assert.False(t, hasKey)
}

func TestDevModeCORSIncludesExecAuthHeaders(t *testing.T) {
	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:    false,
				DevMode:         true,
				KubeConfigStore: kubeconfig.NewContextStore(),
			},
			Cache:            cache.New[interface{}](),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	handler := createHeadlampHandler(newTestHandlerCtx(t), c)

	req, err := http.NewRequestWithContext(context.Background(), http.MethodOptions, "/config", nil)
	require.NoError(t, err)
	req.Header.Set("Origin", "http://localhost:3000")
	req.Header.Set("Access-Control-Request-Method", http.MethodPost)
	req.Header.Set("Access-Control-Request-Headers", kubeconfig.RetryExecHeader)

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusOK, rec.Code)

	reqGet, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/config", nil)
	require.NoError(t, err)
	reqGet.Header.Set("Origin", "http://localhost:3000")

	recGet := httptest.NewRecorder()
	handler.ServeHTTP(recGet, reqGet)

	assert.Contains(t, recGet.Header().Get("Access-Control-Expose-Headers"), kubeconfig.ExecAuthErrorHeader)
	assert.Equal(t, http.StatusOK, recGet.Code)
}

func TestRestConfigBearerTokenRespectsExecPauseGate(t *testing.T) {
	t.Parallel()

	countFile := filepath.Join(t.TempDir(), "count")
	exe, err := os.Executable()
	require.NoError(t, err)

	kCtx := &kubeconfig.Context{
		Name:   "mux-exec-cluster",
		Source: kubeconfig.KubeConfig,
		Cluster: &api.Cluster{
			Server: "https://127.0.0.1:6443",
		},
		KubeContext: &api.Context{},
		AuthInfo: &api.AuthInfo{
			Exec: &api.ExecConfig{
				APIVersion: "client.authentication.k8s.io/v1beta1",
				Command:    exe,
				Args:       []string{"-test.run=^TestCmdExecHelperProcess$"},
				Env: []api.ExecEnvVar{
					{Name: cmdExecPluginHelperEnv, Value: "1"},
					{Name: "HEADLAMP_TEST_CMD_EXEC_COUNT", Value: countFile},
				},
				InteractiveMode: api.IfAvailableExecInteractiveMode,
			},
		},
	}

	restConf, err := kCtx.RESTConfig()
	require.NoError(t, err)

	_, err = restConfigBearerToken(context.Background(), restConf)
	require.Error(t, err)
	require.ErrorIs(t, err, exec.ErrAuthFailed)

	for range 4 {
		_, err = restConfigBearerToken(context.Background(), restConf)
		require.Error(t, err)
		require.ErrorIs(t, err, exec.ErrAuthPaused)
	}

	raw, readErr := os.ReadFile(countFile) //nolint:gosec // test counter file.
	require.NoError(t, readErr)

	lines := 0

	for _, b := range raw {
		if b == '\n' {
			lines++
		}
	}

	assert.Equal(t, 1, lines, "paused exec must not respawn on multiplexer reconnects")
	assert.False(t, errors.Is(context.Canceled, exec.ErrAuthPaused))
}
