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
	"bytes"
	"compress/gzip"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"net/http/httputil"
	"net/textproto"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/auth"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	inventorymetadata "github.com/kubernetes-sigs/headlamp/backend/pkg/clusterinventory/metadata"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/config"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/k8cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/logger"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/propagation"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"go.opentelemetry.io/otel/trace"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	k8sruntime "k8s.io/apimachinery/pkg/runtime"
	k8stypes "k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
	k8stesting "k8s.io/client-go/testing"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

const (
	minikubeName            = "minikube"
	testServiceAccountToken = "service-account-token"
)

func makeJSONReq(method, url string, jsonObj interface{}) (*http.Request, error) {
	var jsonBytes []byte = nil

	if jsonObj != nil {
		b, err := json.Marshal(jsonObj)
		if err != nil {
			return nil, err
		}

		jsonBytes = b
	}

	return http.NewRequestWithContext(context.Background(), method, url, bytes.NewBuffer(jsonBytes))
}

func writeTestTokenFile(t *testing.T) string {
	t.Helper()

	tokenFile := filepath.Join(t.TempDir(), "token")
	require.NoError(t, os.WriteFile(tokenFile, []byte(testServiceAccountToken), 0o600))

	return tokenFile
}

func TestValidateServiceAccountNamespace(t *testing.T) {
	tests := []struct {
		name        string
		contents    string
		want        string
		wantErrText string
	}{
		{name: "valid namespace is trimmed", contents: " team-a\n", want: "team-a"},
		{
			name:        "empty namespace is rejected",
			contents:    " \n",
			wantErrText: "invalid service account namespace",
		},
		{
			name:        "invalid namespace is rejected",
			contents:    "Team_A",
			wantErrText: "invalid service account namespace",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := validateServiceAccountNamespace([]byte(tt.contents))
			if tt.wantErrText != "" {
				require.ErrorContains(t, err, tt.wantErrText)

				return
			}

			require.NoError(t, err)
			assert.Equal(t, tt.want, got)
		})
	}
}

func TestCreateHeadlampHandlerSkipsInClusterContextWhenConfigUnavailable(t *testing.T) {
	t.Setenv("KUBERNETES_SERVICE_HOST", "")
	t.Setenv("KUBERNETES_SERVICE_PORT", "")
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("APPDATA", t.TempDir())

	kubeConfigStore := kubeconfig.NewContextStore()
	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:    true,
				KubeConfigPath:  filepath.Join(t.TempDir(), "missing-kubeconfig"),
				KubeConfigStore: kubeConfigStore,
			},
			Cache:            cache.New[interface{}](),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	var handler http.Handler

	require.NotPanics(t, func() {
		handler = createHeadlampHandler(newTestHandlerCtx(t), cfg)
	})
	require.NotNil(t, handler)

	_, err := kubeConfigStore.GetContext(kubeconfig.DefaultInClusterContextName)
	require.Error(t, err)
}

// TestCreateHeadlampHandlerTracesRequests checks that the handler serving Headlamp
// requests is traced, and that its request span continues an incoming trace.
//
//nolint:funlen // Test traces requests and verifies span continuity
func TestCreateHeadlampHandlerTracesRequests(t *testing.T) {
	const (
		traceID      = "4bf92f3577b34da6a3ce929d0e0e4736"
		parentSpanID = "00f067aa0ba902b7"
	)

	tests := []struct {
		name    string
		baseURL string
	}{
		{name: "no base URL"},
		{name: "with base URL", baseURL: "/headlamp"},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("HEADLAMP_BACKEND_TOKEN", "")

			spanRecorder := tracetest.NewSpanRecorder()
			tracerProvider := sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(spanRecorder))
			originalTracerProvider := otel.GetTracerProvider()
			originalPropagator := otel.GetTextMapPropagator()

			otel.SetTracerProvider(tracerProvider)
			otel.SetTextMapPropagator(propagation.TraceContext{})
			t.Cleanup(func() {
				otel.SetTracerProvider(originalTracerProvider)
				otel.SetTextMapPropagator(originalPropagator)

				_ = tracerProvider.Shutdown(context.Background())
			})

			tel, err := telemetry.NewTelemetry(GetDefaultTestTelemetryConfig())
			require.NoError(t, err)

			metrics, err := telemetry.NewMetrics()
			require.NoError(t, err)

			ctx, cancel := context.WithCancel(context.Background())
			t.Cleanup(cancel)

			handler := createHeadlampHandler(ctx, &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						BaseURL:         tc.baseURL,
						KubeConfigDir:   t.TempDir(),
						PluginDir:       t.TempDir(),
						UserPluginDir:   t.TempDir(),
						KubeConfigStore: kubeconfig.NewContextStore(),
						Telemetry:       tel,
						Metrics:         metrics,
					},
					Cache:            cache.New[interface{}](),
					TelemetryConfig:  GetDefaultTestTelemetryConfig(),
					TelemetryHandler: telemetry.NewRequestHandler(tel, metrics),
				},
			})

			req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, tc.baseURL+"/config", nil)
			req.Header.Set("traceparent", "00-"+traceID+"-"+parentSpanID+"-01")

			rr := httptest.NewRecorder()
			handler.ServeHTTP(rr, req)
			require.Equal(t, http.StatusOK, rr.Code)

			var requestSpans []sdktrace.ReadOnlySpan

			for _, span := range spanRecorder.Ended() {
				if span.Name() == "headlamp-server" {
					requestSpans = append(requestSpans, span)
				}
			}

			require.Len(t, requestSpans, 1, "expected one headlamp-server request span")

			span := requestSpans[0]
			assert.Equal(t, trace.SpanKindServer, span.SpanKind())
			assert.Equal(t, traceID, span.SpanContext().TraceID().String())
			assert.True(t, span.Parent().IsRemote(), "request span should have a remote parent")
			assert.Equal(t, parentSpanID, span.Parent().SpanID().String())
		})
	}
}

func TestLoadKubeConfigClustersLogging(t *testing.T) {
	tests := []struct {
		name          string
		useInCluster  bool
		path          string
		expectedMsg   string
		expectedLevel uint
	}{
		{
			name:          "no kubeconfig",
			expectedMsg:   "No kubeconfig set",
			expectedLevel: logger.LevelInfo,
		},
		{
			name:          "no in-cluster kubeconfig",
			useInCluster:  true,
			expectedMsg:   "No kubeconfig set, using only the in-cluster context",
			expectedLevel: logger.LevelInfo,
		},
		{
			name:          "missing kubeconfig",
			path:          filepath.Join(t.TempDir(), "missing-kubeconfig"),
			expectedMsg:   "kubeconfig not found, set -kubeconfig or the KUBECONFIG env var",
			expectedLevel: logger.LevelError,
		},
		{
			name:          "missing in-cluster kubeconfig",
			useInCluster:  true,
			path:          filepath.Join(t.TempDir(), "missing-in-cluster-kubeconfig"),
			expectedMsg:   "kubeconfig not found, set -kubeconfig or HEADLAMP_CONFIG_KUBECONFIG and mount the file into the pod",
			expectedLevel: logger.LevelError,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			logs := captureLogs(t)

			config := &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						UseInCluster:    test.useInCluster,
						KubeConfigStore: kubeconfig.NewContextStore(),
					},
				},
			}

			loadKubeConfigClusters(config, test.path, nil)

			entries := logs()

			require.Len(t, entries, 1)
			assert.Equal(t, test.expectedLevel, entries[0].level)
			assert.Equal(t, test.expectedMsg, entries[0].msg)
		})
	}
}

func TestLoadKubeConfigClustersSkipsMissingFiles(t *testing.T) {
	logs := captureLogs(t)

	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: kubeconfig.NewContextStore(),
			},
		},
	}

	missing := filepath.Join(t.TempDir(), "missing-kubeconfig")
	path := missing + string(os.PathListSeparator) + "./headlamp_testdata/kubeconfig"

	loadKubeConfigClusters(config, path, nil)

	for _, entry := range logs() {
		assert.NotEqual(t, logger.LevelError, entry.level, "unexpected error log: %s", entry.msg)
	}

	contexts, err := config.KubeConfigStore.GetContexts()
	require.NoError(t, err)
	assert.NotEmpty(t, contexts, "contexts from the existing file should be loaded")
}

func TestLoadDynamicClustersLogging(t *testing.T) {
	invalidKubeconfig := filepath.Join(t.TempDir(), "invalid-kubeconfig")
	require.NoError(t, os.WriteFile(invalidKubeconfig, []byte("contexts: ["), 0o600))

	tests := []struct {
		name          string
		path          string
		expectedLevel uint
		expectedMsg   string
	}{
		{name: "empty path"},
		{
			name:          "missing kubeconfig",
			path:          filepath.Join(t.TempDir(), "missing-dynamic-kubeconfig"),
			expectedLevel: logger.LevelInfo,
			expectedMsg:   "No kubeconfig for dynamically added clusters",
		},
		{
			name:          "invalid kubeconfig",
			path:          invalidKubeconfig,
			expectedLevel: logger.LevelError,
			expectedMsg:   "loading the kubeconfig of dynamically added clusters",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			logs := captureLogs(t)

			config := &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						KubeConfigStore: kubeconfig.NewContextStore(),
					},
				},
			}

			loadDynamicClusters(config, test.path, nil)

			entries := logs()

			if test.expectedMsg == "" {
				assert.Empty(t, entries)

				return
			}

			require.Len(t, entries, 1)
			assert.Equal(t, test.expectedLevel, entries[0].level)
			assert.Equal(t, test.expectedMsg, entries[0].msg)
		})
	}
}

func TestManagedDeletionPersistsWithoutAdministratorFlag(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "test-backend-token")
	dir := filepath.Join(t.TempDir(), "state"+string(os.PathListSeparator)+"dir")
	require.NoError(t, os.Mkdir(dir, 0o700))
	path := filepath.Join(dir, "config")
	writeClusterDeletionConfig(t, path, "selected", "")

	store := kubeconfig.NewContextStore()
	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{
			KubeConfigDir: dir, KubeConfigStore: store, EnableDynamicClusters: true,
		},
		TelemetryHandler: &telemetry.RequestHandler{},
	}}
	loadDynamicClusters(c, path, nil)

	stored, err := store.GetContext("selected")
	require.NoError(t, err)
	require.Equal(t, path, stored.KubeConfigPath)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	watchManagedKubeconfig(ctx, c, path, nil)
	response := deleteClusterTestRequest(c, "selected", nil)
	require.Equal(t, http.StatusOK, response.Code, response.Body.String())

	_, err = store.GetContext("selected")
	require.Error(t, err)
	persisted, err := clientcmd.LoadFromFile(path)
	require.NoError(t, err)
	require.NotContains(t, persisted.Contexts, "selected")
	require.Contains(t, persisted.Contexts, "kept")

	_, err = store.GetContext("kept")
	require.NoError(t, err)
	require.Never(t, func() bool {
		_, err := store.GetContext("selected")
		return err == nil
	}, 250*time.Millisecond, 25*time.Millisecond)
}

func TestLoadDynamicClustersInClusterWarning(t *testing.T) {
	path := filepath.Join(t.TempDir(), "managed-kubeconfig")
	require.NoError(t, os.WriteFile(path, []byte("config"), 0o600))
	logs := captureLogs(t)

	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: kubeconfig.NewContextStore(),
				UseInCluster:    true,
			},
		},
	}

	loadDynamicClusters(config, path, nil)

	entries := logs()
	require.Len(t, entries, 1)
	assert.Equal(t, uint(logger.LevelWarn), entries[0].level)
	assert.Contains(t, entries[0].msg, "move it to a separate path")
	assert.Contains(t, entries[0].msg, "pass that path with -kubeconfig")
}

func TestCreateHeadlampHandlerLoadsDynamicClustersFromKubeConfigDir(t *testing.T) {
	kubeConfigDir := t.TempDir()
	kubeConfigFile := filepath.Join(kubeConfigDir, "config")
	primaryKubeConfigFile := filepath.Join(t.TempDir(), "config")

	dynamicKubeConfig, err := clientcmd.LoadFromFile("./headlamp_testdata/kubeconfig")
	require.NoError(t, err)
	require.NoError(t, clientcmd.WriteToFile(*dynamicKubeConfig, kubeConfigFile))
	require.NoError(t, clientcmd.WriteToFile(api.Config{
		Clusters: map[string]*api.Cluster{
			"primary": {Server: "https://primary.example"},
		},
		Contexts: map[string]*api.Context{
			"primary": {Cluster: "primary", AuthInfo: "primary"},
		},
		AuthInfos: map[string]*api.AuthInfo{
			"primary": {Token: "token"},
		},
		CurrentContext: "primary",
	}, primaryKubeConfigFile))

	kubeConfigStore := kubeconfig.NewContextStore()
	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigPath:  primaryKubeConfigFile,
				KubeConfigDir:   kubeConfigDir,
				KubeConfigStore: kubeConfigStore,
			},
			Cache:            cache.New[interface{}](),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	handler := createHeadlampHandler(ctx, cfg)
	require.NotNil(t, handler)

	primaryContext, err := kubeConfigStore.GetContext("primary")
	require.NoError(t, err)
	assert.Equal(t, kubeconfig.KubeConfig, primaryContext.Source)

	loadedContext, err := kubeConfigStore.GetContext(minikubeName)
	require.NoError(t, err)
	assert.Equal(t, kubeconfig.DynamicCluster, loadedContext.Source)
	assert.Equal(t, kubeConfigFile, loadedContext.KubeConfigPath)
}

func getResponse(handler http.Handler, method, url string, body interface{}) (*httptest.ResponseRecorder, error) {
	req, err := makeJSONReq(method, url, body)
	if err != nil {
		return nil, err
	}

	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)

	return rr, nil
}

func getResponseFromRestrictedEndpoint(handler http.Handler, method, url string, body interface{}) (*httptest.ResponseRecorder, error) { //nolint:lll // Long helper function signature
	token := uuid.New().String()
	_ = os.Setenv("HEADLAMP_BACKEND_TOKEN", token)

	defer func() { _ = os.Unsetenv("HEADLAMP_BACKEND_TOKEN") }()

	req, err := makeJSONReq(method, url, body)
	if err != nil {
		return nil, err
	}

	req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", token)

	rr := httptest.NewRecorder()

	handler.ServeHTTP(rr, req)

	return rr, nil
}

func TestGetConfigIncludesDefaultPodDebugImage(t *testing.T) {
	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: kubeconfig.NewContextStore(),
				PodDebugImage:   "registry.example.com/debug:latest",
			},
		},
	}

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/config", nil)
	recorder := httptest.NewRecorder()

	c.getConfig(recorder, req)

	var config clientConfig

	err := json.Unmarshal(recorder.Body.Bytes(), &config)
	require.NoError(t, err)
	assert.Equal(t, "registry.example.com/debug:latest", config.DefaultPodDebugImage)
}

func TestGetConfigIncludesDefaultNodeShellImage(t *testing.T) {
	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: kubeconfig.NewContextStore(),
				NodeShellImage:  "registry.example.com/shell:latest",
			},
		},
	}

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/config", nil)
	recorder := httptest.NewRecorder()

	c.getConfig(recorder, req)

	var config clientConfig

	err := json.Unmarshal(recorder.Body.Bytes(), &config)
	require.NoError(t, err)
	assert.Equal(t, "registry.example.com/shell:latest", config.DefaultNodeShellImage)
}

func TestGetConfigIncludesDefaultNodeShellNamespace(t *testing.T) {
	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore:    kubeconfig.NewContextStore(),
				NodeShellNamespace: "custom-ns",
			},
		},
	}

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/config", nil)
	recorder := httptest.NewRecorder()

	c.getConfig(recorder, req)

	var config clientConfig

	err := json.Unmarshal(recorder.Body.Bytes(), &config)
	require.NoError(t, err)
	assert.Equal(t, "custom-ns", config.DefaultNodeShellNamespace)
}

func TestGetConfigIncludesOidcAutoLogin(t *testing.T) {
	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: kubeconfig.NewContextStore(),
			},
			OidcAutoLogin: true,
		},
	}

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/config", nil)
	recorder := httptest.NewRecorder()

	c.getConfig(recorder, req)

	var config clientConfig

	err := json.Unmarshal(recorder.Body.Bytes(), &config)
	require.NoError(t, err)
	assert.True(t, config.OidcAutoLogin)
}

func TestGetConfigIncludesAdminSettings(t *testing.T) {
	adminSettings := json.RawMessage(`{"settings":{"tableRowsPerPageOptions":{"$value":[10,20]}}}`)
	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: kubeconfig.NewContextStore(),
			},
			AdminSettings: adminSettings,
		},
	}

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/config", nil)
	recorder := httptest.NewRecorder()

	c.getConfig(recorder, req)

	var config clientConfig

	err := json.Unmarshal(recorder.Body.Bytes(), &config)
	require.NoError(t, err)
	assert.JSONEq(t, string(adminSettings), string(config.AdminSettings))
}

func TestGetConfigOmitsAdminSettingsWhenUnset(t *testing.T) {
	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: kubeconfig.NewContextStore(),
			},
		},
	}

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/config", nil)
	recorder := httptest.NewRecorder()

	c.getConfig(recorder, req)

	assert.NotContains(t, recorder.Body.String(), "adminSettings")
}

//nolint:gocognit,funlen // Integration test executes full dynamic cluster lifecycle
func TestDynamicClusters(t *testing.T) {
	if os.Getenv("HEADLAMP_RUN_INTEGRATION_TESTS") != "true" {
		t.Skip("skipping integration test")
	}

	server := httptest.NewTLSServer(http.NotFoundHandler())
	t.Cleanup(server.Close)
	caData := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})

	var (
		newCluster        = "mynewcluster"
		newClusterServer  = "https://mysupercluster.io"
		newCluster2       = "mynewcluster-2"
		newCluster2Server = "https://mysupercluster2.io"
		newCluster3       = "mynewcluster-3"
		newCluster3Server = "https://mysupercluster3.io"
	)

	tests := []struct {
		name                string
		clusters            []ClusterReq
		expectedStates      []int
		expectedNumClusters int
	}{
		{
			name: "create",
			clusters: []ClusterReq{
				{
					Name:                     &newCluster,
					Server:                   &newClusterServer,
					CertificateAuthorityData: caData,
				},
				{
					Name:                  &newCluster2,
					Server:                &newCluster2Server,
					InsecureSkipTLSVerify: true,
				},
				{
					Name:                     &newCluster3,
					Server:                   &newCluster3Server,
					CertificateAuthorityData: caData,
				},
			},
			expectedStates:      []int{http.StatusCreated, http.StatusCreated, http.StatusCreated},
			expectedNumClusters: 3,
		},
		{
			name: "override",
			clusters: []ClusterReq{
				{
					Name:                     &newCluster,
					Server:                   &newClusterServer,
					CertificateAuthorityData: caData,
				},
				{
					Name:                     &newCluster, // same name will override
					Server:                   &newCluster2Server,
					CertificateAuthorityData: caData,
				},
			},
			expectedStates:      []int{http.StatusCreated, http.StatusConflict},
			expectedNumClusters: 1,
		},
		{
			name: "invalid",
			clusters: []ClusterReq{
				{
					Name:                     nil,
					Server:                   &newClusterServer,
					CertificateAuthorityData: []byte("abcde"),
				},
				{
					Name:                     &newCluster,
					Server:                   nil,
					CertificateAuthorityData: []byte("abcde"),
				},
			},
			expectedStates:      []int{http.StatusBadRequest, http.StatusBadRequest},
			expectedNumClusters: 0,
		},
		{
			name: "invalid CA",
			clusters: []ClusterReq{{
				Name:                     &newCluster,
				Server:                   &newClusterServer,
				CertificateAuthorityData: []byte("abcde"),
			}},
			expectedStates:      []int{http.StatusBadRequest},
			expectedNumClusters: 0,
		},
		{
			name: "CA with insecure TLS",
			clusters: []ClusterReq{{
				Name:                     &newCluster,
				Server:                   &newClusterServer,
				InsecureSkipTLSVerify:    true,
				CertificateAuthorityData: caData,
			}},
			expectedStates:      []int{http.StatusBadRequest},
			expectedNumClusters: 0,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			cache := cache.New[interface{}]()
			kubeConfigStore := kubeconfig.NewContextStore()
			c := HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						UseInCluster:          false,
						KubeConfigPath:        "",
						KubeConfigDir:         t.TempDir(),
						EnableDynamicClusters: true,
						KubeConfigStore:       kubeConfigStore,
					},
					Cache:            cache,
					TelemetryConfig:  GetDefaultTestTelemetryConfig(),
					TelemetryHandler: &telemetry.RequestHandler{},
				},
			}
			handler := createHeadlampHandler(newTestHandlerCtx(t), &c)

			var resp *httptest.ResponseRecorder

			for i, clusterReq := range tc.clusters {
				r, err := getResponseFromRestrictedEndpoint(handler, "POST", "/cluster", clusterReq)
				if err != nil {
					t.Fatal(err)
				}

				assert.Equal(t, tc.expectedStates[i], r.Code, r.Body.String())

				// Verify if the created cluster matches what we asked to be created
				if r.Code == http.StatusCreated {
					var config clientConfig

					err = json.Unmarshal(r.Body.Bytes(), &config)
					if err != nil {
						t.Fatal(err)
					}

					configuredClusters := c.getClusters()

					var cluster *Cluster

					// Get cluster we created
					for i, val := range configuredClusters {
						if val.Name == *clusterReq.Name {
							cluster = &configuredClusters[i]
							break
						}
					}

					assert.NotNil(t, cluster)
					assert.Equal(t, *clusterReq.Name, cluster.Name)
					assert.Equal(t, *clusterReq.Server, cluster.Server)
				}

				resp = r
			}

			// The response for the /config should be the same as the previous /cluster call.
			configResp, err := getResponse(handler, "GET", "/config", nil)
			if err != nil {
				t.Fatal(err)
			}

			if resp.Code == http.StatusCreated {
				var clusterConfig clientConfig

				err = json.Unmarshal(resp.Body.Bytes(), &clusterConfig)
				if err != nil {
					t.Fatal(err)
				}

				var config clientConfig

				err = json.Unmarshal(configResp.Body.Bytes(), &config)
				if err != nil {
					t.Fatal(err)
				}

				assert.Equal(t, len(clusterConfig.Clusters), len(config.Clusters))
			}

			assert.Len(t, c.getClusters(), tc.expectedNumClusters)
		})
	}
}

func TestDynamicClusterUploadRejectsBatchAtomically(t *testing.T) {
	store := kubeconfig.NewContextStore()
	config := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{
			UseInCluster: false, EnableDynamicClusters: true,
			KubeConfigStore: store, KubeConfigDir: t.TempDir(),
		},
		Cache:            cache.New[interface{}](),
		TelemetryConfig:  GetDefaultTestTelemetryConfig(),
		TelemetryHandler: &telemetry.RequestHandler{},
	}}
	handler := createHeadlampHandler(newTestHandlerCtx(t), config)

	upload := api.NewConfig()
	upload.Clusters["valid"] = &api.Cluster{Server: "https://valid.example"}
	upload.AuthInfos["valid"] = &api.AuthInfo{Token: "valid-token"}
	upload.Contexts["valid"] = &api.Context{Cluster: "valid", AuthInfo: "valid"}
	upload.Contexts["broken"] = &api.Context{Cluster: "missing", AuthInfo: "valid"}
	upload.CurrentContext = "valid"
	invalidData, err := clientcmd.Write(*upload)
	require.NoError(t, err)

	invalid := base64.StdEncoding.EncodeToString(invalidData)

	response, err := getResponseFromRestrictedEndpoint(
		handler, http.MethodPost, "/cluster", ClusterReq{KubeConfig: &invalid})
	require.NoError(t, err)
	require.Equal(t, http.StatusBadRequest, response.Code)
	assert.Empty(t, config.getClusters())

	delete(upload.Contexts, "broken")
	validData, err := clientcmd.Write(*upload)
	require.NoError(t, err)

	valid := base64.StdEncoding.EncodeToString(validData)
	response, err = getResponseFromRestrictedEndpoint(
		handler, http.MethodPost, "/cluster", ClusterReq{KubeConfig: &valid})
	require.NoError(t, err)
	require.Equal(t, http.StatusCreated, response.Code, response.Body.String())

	_, err = store.GetContext("valid")
	require.NoError(t, err, "a corrected retry must not encounter an unpersisted cache entry")
}

// TestDynamicClusterRejectsBlankNameOrServer checks that adding a cluster by name and server
// fails when either is blank, instead of adding a cluster that cannot be opened by name.
func TestDynamicClusterRejectsBlankNameOrServer(t *testing.T) {
	tests := []struct {
		name   string
		server string
	}{
		{"", "https://1.2.3.4"},
		{"   ", "https://1.2.3.4"},
		{"blank-server", "   "},
	}

	for _, tc := range tests {
		t.Run(fmt.Sprintf("name %q server %q", tc.name, tc.server), func(t *testing.T) {
			t.Setenv("HOME", t.TempDir())
			t.Setenv("XDG_CONFIG_HOME", t.TempDir())
			t.Setenv("APPDATA", t.TempDir())

			c := HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						EnableDynamicClusters: true,
						KubeConfigStore:       kubeconfig.NewContextStore(),
					},
					Cache:            cache.New[interface{}](),
					TelemetryConfig:  GetDefaultTestTelemetryConfig(),
					TelemetryHandler: &telemetry.RequestHandler{},
				},
			}
			handler := createHeadlampHandler(newTestHandlerCtx(t), &c)

			r, err := getResponseFromRestrictedEndpoint(handler, "POST", "/cluster",
				ClusterReq{Name: &tc.name, Server: &tc.server})
			require.NoError(t, err)

			assert.Equal(t, http.StatusBadRequest, r.Code, r.Body.String())
			assert.Contains(t, r.Body.String(), "must not be blank")
			assert.Empty(t, c.getClusters())
		})
	}
}

func TestDynamicClustersKubeConfig(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("APPDATA", t.TempDir())

	kubeConfigByte, err := os.ReadFile("./headlamp_testdata/kubeconfig")
	require.NoError(t, err)

	kubeConfig := base64.StdEncoding.EncodeToString(kubeConfigByte)
	req := ClusterReq{
		KubeConfig: &kubeConfig,
	}
	newCache := cache.New[interface{}]()
	kubeConfigStore := kubeconfig.NewContextStore()

	c := HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:          false,
				KubeConfigPath:        "",
				EnableDynamicClusters: true,
				KubeConfigStore:       kubeConfigStore,
			},
			Cache:            newCache,
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}
	handler := createHeadlampHandler(newTestHandlerCtx(t), &c)

	r, err := getResponseFromRestrictedEndpoint(handler, "POST", "/cluster", req)
	if err != nil {
		t.Fatal(err)
	}

	clusters := c.getClusters()

	assert.Equal(t, http.StatusCreated, r.Code)
	// Result() returns the headers as they were when the status was written.
	assert.Equal(t, "application/json", r.Result().Header.Get("Content-Type"))

	clustersByName := map[string]Cluster{}
	for _, cl := range clusters {
		clustersByName[cl.Name] = cl
	}

	assert.Contains(t, clustersByName, minikubeName, "expected minikube cluster to exist")
	assert.Contains(t, clustersByName, "docker-desktop", "expected docker-desktop cluster to exist")

	if contextWithoutNamespace, ok := clustersByName["docker-desktop"]; ok {
		assert.Equal(t, "", contextWithoutNamespace.Metadata["namespace"])
	}

	if minikubeCluster, ok := clustersByName[minikubeName]; ok {
		assert.Equal(t, minikubeName, minikubeCluster.Name)
		assert.Equal(t, "default", minikubeCluster.Metadata["namespace"])
	}
}

func TestGetClustersClusterInventorySource(t *testing.T) {
	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(clusterInventoryConfigContext()))

	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: kubeConfigStore},
		},
	}

	clusters := c.getClusters()
	require.Len(t, clusters, 1)
	assert.Equal(t, "cluster_inventory", clusters[0].Metadata["source"])
	assert.Equal(t, false, clusters[0].Metadata["canRename"])
	assert.Equal(t, "cluster-inventory/in-cluster/default/spoke-a", clusters[0].Metadata["clusterID"])
	inventory, ok := clusters[0].Metadata["clusterInventory"].(*inventorymetadata.Metadata)
	require.True(t, ok)
	assert.Equal(t, "default", inventory.Profile.Namespace)
	assert.Equal(t, "spoke-a", inventory.Profile.Name)
	require.Len(t, inventory.Conditions, 1)
	assert.Equal(t, "ControlPlaneHealthy", inventory.Conditions[0].Type)
	assert.Equal(t, metav1.ConditionFalse, inventory.Conditions[0].Status)
	require.NotNil(t, inventory.Version)
	assert.Equal(t, "v1.35.0", inventory.Version.Kubernetes)
	assert.Equal(t, []inventorymetadata.Property{{Name: "region", Value: "us-west1"}}, inventory.Properties)

	recorder := httptest.NewRecorder()
	c.getConfig(recorder, httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/config", nil))

	var config clientConfig
	require.NoError(t, json.Unmarshal(recorder.Body.Bytes(), &config))
	require.Len(t, config.Clusters, 1)
	configInventory, ok := config.Clusters[0].Metadata["clusterInventory"].(map[string]interface{})
	require.True(t, ok)
	configProfile, ok := configInventory["profile"].(map[string]interface{})
	require.True(t, ok)
	assert.Equal(t, "default", configProfile["namespace"])
	assert.Equal(t, "spoke-a", configProfile["name"])

	configConditions, ok := configInventory["conditions"].([]interface{})
	require.True(t, ok)
	require.Len(t, configConditions, 1)
	configCondition, ok := configConditions[0].(map[string]interface{})
	require.True(t, ok)
	assert.Equal(t, "ControlPlaneHealthy", configCondition["type"])
	assert.Equal(t, "False", configCondition["status"])
}

// TestGetClustersUsesServiceAccountToken checks the signal the auth chooser relies on to
// know that a user-supplied token would never be applied to a cluster.
func TestGetClustersUsesServiceAccountToken(t *testing.T) {
	inClusterContext := func() *kubeconfig.Context {
		return &kubeconfig.Context{
			Name:        "in-cluster",
			KubeContext: &api.Context{Cluster: "in-cluster", AuthInfo: "in-cluster"},
			Cluster:     &api.Cluster{Server: "https://kubernetes.default.svc"},
			//nolint:gosec // G101: a path to the mounted service account token, not a credential.
			AuthInfo: &api.AuthInfo{TokenFile: "/var/run/secrets/kubernetes.io/serviceaccount/token"},
			Source:   kubeconfig.InCluster,
		}
	}

	for _, tc := range []struct {
		name     string
		unsafe   bool
		expected bool
	}{
		{name: "reported when the backend authenticates with its own token", unsafe: true, expected: true},
		{name: "not reported when per-user auth is in effect", unsafe: false, expected: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			store := kubeconfig.NewContextStore()
			require.NoError(t, store.AddContext(inClusterContext()))

			c := &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						KubeConfigStore:              store,
						UseInCluster:                 true,
						UnsafeUseServiceAccountToken: tc.unsafe,
					},
				},
			}

			clusters := c.getClusters()
			require.Len(t, clusters, 1)
			assert.Equal(t, tc.expected, clusters[0].UsesServiceAccountToken)
		})
	}
}

// clusterInventoryConfigContext returns a minimal discovered context with Cluster Inventory metadata.
func clusterInventoryConfigContext() *kubeconfig.Context {
	return &kubeconfig.Context{
		Name:        "cluster-inventory-in-cluster--default--spoke-a--dbdb0aa95e5d",
		KubeContext: &api.Context{Cluster: "spoke-a", AuthInfo: "spoke-a", Namespace: "default"},
		Cluster:     &api.Cluster{Server: "https://spoke-a.example.com"},
		AuthInfo:    &api.AuthInfo{},
		Source:      kubeconfig.ClusterInventory,
		ClusterID:   "cluster-inventory/in-cluster/default/spoke-a",
		ClusterInventory: &inventorymetadata.Metadata{
			Profile: inventorymetadata.Profile{
				Namespace: "default",
				Name:      "spoke-a",
				Key:       "in-cluster/default/spoke-a",
			},
			Conditions: []metav1.Condition{
				{
					Type:               "ControlPlaneHealthy",
					Status:             metav1.ConditionFalse,
					Reason:             "HealthCheckFailed",
					Message:            "control plane endpoint is not ready",
					LastTransitionTime: metav1.NewTime(time.Date(2026, 5, 10, 0, 0, 0, 0, time.UTC)),
					ObservedGeneration: 3,
				},
			},
			Version: &inventorymetadata.Version{Kubernetes: "v1.35.0"},
			Properties: []inventorymetadata.Property{
				{Name: "region", Value: "us-west1"},
			},
		},
	}
}

func TestInvalidKubeConfig(t *testing.T) {
	cache := cache.New[interface{}]()
	kubeConfigStore := kubeconfig.NewContextStore()

	absPath, err := filepath.Abs("./headlamp_testdata/kubeconfig_partialcontextvalid")
	assert.NoError(t, err)

	c := HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:          false,
				KubeConfigPath:        absPath,
				EnableDynamicClusters: true,
				KubeConfigStore:       kubeConfigStore,
			},
			Cache: cache,
		},
	}

	err = kubeconfig.LoadAndStoreKubeConfigs(kubeConfigStore, absPath, kubeconfig.KubeConfig, nil)
	assert.Error(t, err)

	clusters := c.getClusters()

	assert.Equal(t, 1, len(clusters))
}

//nolint:funlen // Test covers proxy server setup, routing, and header assertions
func TestExternalProxy(t *testing.T) {
	// Create a new server for testing
	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)

		_, err := w.Write([]byte("OK"))
		if err != nil {
			t.Fatal(err)
		}
	}))
	defer proxyServer.Close()

	type test struct {
		handler             http.Handler
		useForwardedHeaders bool
		useNoProxyURL       bool
		useProxyURL         bool
	}

	// get the proxyServer URL
	proxyURL, err := url.Parse(proxyServer.URL)
	if err != nil {
		t.Fatal(err)
	}

	cache := cache.New[interface{}]()
	kubeConfigStore := kubeconfig.NewContextStore()

	tests := []test{
		{
			handler: createHeadlampHandler(newTestHandlerCtx(t), &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						UseInCluster:    false,
						ProxyURLs:       []string{proxyURL.String()},
						KubeConfigStore: kubeConfigStore,
					},
					Cache: cache,
				},
			}),
			useForwardedHeaders: true,
		},
		{
			handler: createHeadlampHandler(newTestHandlerCtx(t), &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						UseInCluster:    false,
						ProxyURLs:       []string{},
						KubeConfigStore: kubeConfigStore,
					},
					Cache: cache,
				},
			}),
			useNoProxyURL: true,
		},
		{
			handler: createHeadlampHandler(newTestHandlerCtx(t), &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						UseInCluster:    false,
						KubeConfigStore: kubeConfigStore,
						ProxyURLs:       []string{proxyURL.String()},
					},
					Cache: cache,
				},
			}),
			useProxyURL: true,
		},
	}

	for _, tc := range tests {
		ctx := context.Background()

		req, err := http.NewRequestWithContext(ctx, "GET", "/externalproxy", nil)
		if err != nil {
			t.Fatal(err)
		}

		if tc.useForwardedHeaders {
			// Test with Forward-to header
			req.Header.Set("Forward-to", proxyURL.String())
		} else if tc.useProxyURL || tc.useNoProxyURL {
			// Test with proxy-to header
			req.Header.Set("proxy-to", proxyURL.String())
		}

		rr := httptest.NewRecorder()
		tc.handler.ServeHTTP(rr, req)

		if tc.useNoProxyURL {
			if status := rr.Code; status != http.StatusBadRequest {
				t.Errorf("handler returned wrong status code: got %v want %v",
					status, http.StatusBadRequest)
			}

			continue
		}

		if status := rr.Code; status != http.StatusOK {
			t.Errorf("handler returned wrong status code: got %v want %v",
				status, http.StatusOK)
		}

		if rr.Body.String() != "OK" {
			t.Errorf("handler returned unexpected body: got %v want %v",
				rr.Body.String(), "OK")
		}
	}
}

func TestExternalProxyStripsAuthHeaders(t *testing.T) {
	const proxyAuthTokenHeader = "X-Forwarded-Id-Token" // #nosec G101 -- header name, not a credential

	// The proxy target sends back the headers it received over a channel, so the
	// test goroutine reads them without racing the server goroutine.
	receivedCh := make(chan http.Header, 1)

	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedCh <- r.Header.Clone()

		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("OK"))
	}))
	defer target.Close()

	handler := createHeadlampHandler(context.Background(), &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:    false,
				ProxyURLs:       []string{target.URL},
				KubeConfigStore: kubeconfig.NewContextStore(),
			},
			ProxyAuthEnabled:     true,
			ProxyAuthTokenHeader: proxyAuthTokenHeader,
			Cache:                cache.New[interface{}](),
		},
	})

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/externalproxy", nil)
	// Both routing headers name the target; proxy-to is the one the handler picks.
	req.Header.Set("proxy-to", target.URL)
	req.Header.Set("Forward-to", target.URL)
	req.Header.Set("Authorization", "Bearer user-kubernetes-token")
	req.Header.Set("Proxy-Authorization", "Basic proxy-credentials")
	req.Header.Set(proxyAuthTokenHeader, "proxy-auth-id-token")
	req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "headlamp-backend-secret")
	req.Header.Set("Cookie", "headlamp-auth=secret-cookie")
	req.Header.Set("X-Custom-Header", "keep-me")

	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)

	require.Equal(t, http.StatusOK, rr.Code)

	var received http.Header
	select {
	case received = <-receivedCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for the proxy target to receive the request")
	}

	// Sensitive/internal headers must not reach the external target.
	assert.Empty(t, received.Get("Authorization"), "Authorization should be stripped")
	assert.Empty(t, received.Get("Proxy-Authorization"), "Proxy-Authorization should be stripped")
	assert.Empty(t, received.Get(proxyAuthTokenHeader), "proxy auth token header should be stripped")
	assert.Empty(t, received.Get("X-HEADLAMP_BACKEND-TOKEN"), "backend token should be stripped")
	assert.Empty(t, received.Get("Cookie"), "Cookie should be stripped")
	assert.Empty(t, received.Get("proxy-to"), "proxy-to should be stripped")
	assert.Empty(t, received.Get("Forward-to"), "Forward-to should be stripped")

	// Ordinary headers are still forwarded.
	assert.Equal(t, "keep-me", received.Get("X-Custom-Header"))
}

//nolint:funlen // Test covers node drain and cordon lifecycle
func TestDrainAndCordonNode(t *testing.T) {
	type test struct {
		handler http.Handler
	}

	cache := cache.New[interface{}]()
	kubeConfigStore := kubeconfig.NewContextStore()
	kubeConfigPath := filepath.Join("headlamp_testdata", "kubeconfig")

	tests := []test{
		{
			handler: createHeadlampHandler(newTestHandlerCtx(t), &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						UseInCluster:    false,
						KubeConfigPath:  kubeConfigPath,
						KubeConfigStore: kubeConfigStore,
					},
					Cache:            cache,
					TelemetryConfig:  GetDefaultTestTelemetryConfig(),
					TelemetryHandler: &telemetry.RequestHandler{},
				},
			}),
		},
	}

	var drainNodePayload struct {
		Cluster  string `json:"cluster"`
		NodeName string `json:"nodeName"`
	}

	for _, tc := range tests {
		drainNodePayload.Cluster = minikubeName
		drainNodePayload.NodeName = minikubeName

		rr, err := getResponseFromRestrictedEndpoint(tc.handler, "POST", "/drain-node", drainNodePayload)
		if err != nil {
			t.Fatal(err)
		}

		if status := rr.Code; status != http.StatusOK {
			t.Errorf("handler returned wrong status code: got %v want %v",
				status, http.StatusOK)
		}

		cacheKey := uuid.NewSHA1(uuid.Nil, []byte(drainNodePayload.NodeName+"\x00"+drainNodePayload.Cluster)).String()
		cacheItemTTL := DrainNodeCacheTTL * time.Second
		ctx := context.Background()

		err = cache.SetWithTTL(ctx, cacheKey, "success", cacheItemTTL)
		if err != nil {
			t.Fatal(err)
		}

		url := fmt.Sprintf(
			"/drain-node-status?cluster=%s&nodeName=%s",
			drainNodePayload.Cluster, drainNodePayload.NodeName,
		)

		rr, err = getResponseFromRestrictedEndpoint(tc.handler, "GET", url, nil)
		if err != nil {
			t.Fatal(err)
		}

		if status := rr.Code; status != http.StatusOK {
			t.Errorf("handler returned wrong status code: got %v want %v",
				status, http.StatusOK)
		}
	}
}

func TestDrainNodeStatusNonStringCacheValue(t *testing.T) {
	cache := cache.New[interface{}]()
	kubeConfigStore := kubeconfig.NewContextStore()
	kubeConfigPath := filepath.Join("headlamp_testdata", "kubeconfig")

	handler := createHeadlampHandler(newTestHandlerCtx(t), &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:    false,
				KubeConfigPath:  kubeConfigPath,
				KubeConfigStore: kubeConfigStore,
			},
			Cache:            cache,
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	})

	cacheKey := uuid.NewSHA1(uuid.Nil, []byte(minikubeName+"\x00"+minikubeName)).String()

	// A non-string value under the drain status key must not panic the handler.
	if err := cache.SetWithTTL(context.Background(), cacheKey, true, DrainNodeCacheTTL*time.Second); err != nil {
		t.Fatal(err)
	}

	url := fmt.Sprintf("/drain-node-status?cluster=%s&nodeName=%s", minikubeName, minikubeName)

	rr, err := getResponse(handler, "GET", url, nil)
	if err != nil {
		t.Fatal(err)
	}

	if status := rr.Code; status != http.StatusInternalServerError {
		t.Errorf("handler returned wrong status code: got %v want %v",
			status, http.StatusInternalServerError)
	}
}

//nolint:funlen // Test simulates node drain pod deletion failures
func TestDrainNodePodDeletionFailure(t *testing.T) {
	podOk := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:            "pod-ok",
			Namespace:       "default",
			OwnerReferences: managedOwnerRefs(),
		},
		Spec: corev1.PodSpec{
			NodeName: "test-node",
		},
	}
	podDaemonset := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pod-daemonset",
			Namespace: "default",
			OwnerReferences: []metav1.OwnerReference{
				{
					Kind: "DaemonSet", Name: "my-daemonset", APIVersion: "apps/v1",
					Controller: func() *bool { b := true; return &b }(),
				},
			},
		},
		Spec: corev1.PodSpec{
			NodeName: "test-node",
		},
	}
	podFail := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:            "pod-fail",
			Namespace:       "kube-system",
			OwnerReferences: managedOwnerRefs(),
		},
		Spec: corev1.PodSpec{
			NodeName: "test-node",
		},
	}

	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name: "test-node",
		},
	}

	fakeClient := fake.NewClientset(node, podOk, podDaemonset, podFail)
	evictionRemovesPod(fakeClient)

	// Inject error for evicting pod-fail
	fakeClient.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, k8sruntime.Object, error) {
		createAction := action.(k8stesting.CreateAction)

		eviction, ok := createAction.GetObject().(*policyv1.Eviction)
		if action.GetSubresource() == "eviction" && ok && eviction.Name == "pod-fail" {
			return true, nil, fmt.Errorf("eviction webhook denied the request")
		}

		return false, nil, nil
	})

	testCache := cache.New[interface{}]()
	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			Cache: testCache,
		},
	}

	cacheKey := uuid.NewSHA1(uuid.Nil, []byte("test-node"+"\x00"+"test-cluster")).String()
	ctx := context.Background()

	c.drainNode(ctx, fakeClient, "test-node", "test-cluster")

	require.Eventually(t, func() bool {
		cacheItem, err := testCache.Get(ctx, cacheKey)
		if err != nil {
			return false
		}

		status, ok := cacheItem.(string)

		return ok && strings.HasPrefix(status, "error:")
	}, 5*time.Second, 50*time.Millisecond)

	cacheItem, err := testCache.Get(ctx, cacheKey)
	require.NoError(t, err)

	status, ok := cacheItem.(string)
	require.True(t, ok)

	assert.True(t, strings.HasPrefix(status, "error:"),
		"expected error status, got: %s", status)
	assert.Contains(t, status,
		"failed to evict 1 pod(s): kube-system/pod-fail: eviction webhook denied the request")
}

func TestDrainNodeAllPodsDeletedSuccessfully(t *testing.T) {
	pod1 := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:            "pod-1",
			Namespace:       "default",
			OwnerReferences: managedOwnerRefs(),
		},
		Spec: corev1.PodSpec{
			NodeName: "test-node",
		},
	}

	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name: "test-node",
		},
	}

	fakeClient := fake.NewClientset(node, pod1)
	evictionRemovesPod(fakeClient)

	testCache := cache.New[interface{}]()
	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			Cache: testCache,
		},
	}

	cacheKey := uuid.NewSHA1(uuid.Nil, []byte("test-node"+"\x00"+"test-cluster")).String()
	ctx := context.Background()

	c.drainNode(ctx, fakeClient, "test-node", "test-cluster")

	require.Eventually(t, func() bool {
		cacheItem, err := testCache.Get(ctx, cacheKey)
		if err != nil {
			return false
		}

		status, ok := cacheItem.(string)

		return ok && status == "success"
	}, 2*time.Second, 50*time.Millisecond)

	cacheItem, err := testCache.Get(ctx, cacheKey)
	require.NoError(t, err)

	status, ok := cacheItem.(string)
	require.True(t, ok)

	assert.Equal(t, "success", status)
}

func TestIsDaemonSetPod(t *testing.T) {
	controller := true
	tests := []struct {
		name string
		pod  *corev1.Pod
		want bool
	}{
		{
			name: "controller owner reference",
			pod: &corev1.Pod{ObjectMeta: metav1.ObjectMeta{OwnerReferences: []metav1.OwnerReference{{
				Kind: "DaemonSet", Controller: &controller,
			}}}},
			want: true,
		},
		{
			name: "non-controller owner reference",
			pod: &corev1.Pod{ObjectMeta: metav1.ObjectMeta{OwnerReferences: []metav1.OwnerReference{{
				Kind: "DaemonSet",
			}}}},
		},
		{
			name: "deprecated label only",
			pod: &corev1.Pod{ObjectMeta: metav1.ObjectMeta{
				Labels: map[string]string{"kubernetes.io/created-by": "daemonset-controller"},
			}},
		},
		{name: "no owner", pod: &corev1.Pod{}},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.want, isDaemonSetPod(tc.pod))
		})
	}
}

func TestIsMirrorPod(t *testing.T) {
	assert.True(t, isMirrorPod(&corev1.Pod{ObjectMeta: metav1.ObjectMeta{
		Annotations: map[string]string{"kubernetes.io/config.mirror": "hash"},
	}}))
	assert.False(t, isMirrorPod(&corev1.Pod{}))
}

func TestHasEmptyDirVolume(t *testing.T) {
	assert.True(t, hasEmptyDirVolume(&corev1.Pod{Spec: corev1.PodSpec{
		Volumes: []corev1.Volume{{VolumeSource: corev1.VolumeSource{
			EmptyDir: &corev1.EmptyDirVolumeSource{},
		}}},
	}}))
	assert.False(t, hasEmptyDirVolume(&corev1.Pod{Spec: corev1.PodSpec{
		Volumes: []corev1.Volume{{VolumeSource: corev1.VolumeSource{
			ConfigMap: &corev1.ConfigMapVolumeSource{},
		}}},
	}}))
	assert.False(t, hasEmptyDirVolume(&corev1.Pod{}))
}

func TestIsUnmanagedPod(t *testing.T) {
	controller := true
	tests := []struct {
		name string
		pod  *corev1.Pod
		want bool
	}{
		{name: "no owner references", pod: &corev1.Pod{}, want: true},
		{
			name: "owner reference without controller flag",
			pod: &corev1.Pod{ObjectMeta: metav1.ObjectMeta{OwnerReferences: []metav1.OwnerReference{{
				Kind: "ReplicaSet", Name: "rs",
			}}}},
			want: true,
		},
		{
			name: "controller owner reference",
			pod: &corev1.Pod{ObjectMeta: metav1.ObjectMeta{OwnerReferences: []metav1.OwnerReference{{
				Kind: "ReplicaSet", Name: "rs", Controller: &controller,
			}}}},
			want: false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.want, isUnmanagedPod(tc.pod))
		})
	}
}

func TestDrainNodeSkipsMirrorAndFailsOnEmptyDir(t *testing.T) {
	normalPod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name: "normal", Namespace: "default", OwnerReferences: managedOwnerRefs(),
		},
		Spec: corev1.PodSpec{NodeName: "test-node"},
	}
	mirrorPod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "mirror",
			Namespace: "kube-system",
			Annotations: map[string]string{
				"kubernetes.io/config.mirror": "hash",
			},
		},
		Spec: corev1.PodSpec{NodeName: "test-node"},
	}
	emptyDirPod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name: "emptydir", Namespace: "default", OwnerReferences: managedOwnerRefs(),
		},
		Spec: corev1.PodSpec{
			NodeName: "test-node",
			Volumes: []corev1.Volume{{
				VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}},
			}},
		},
	}
	node := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "test-node"}}
	fakeClient := fake.NewClientset(node, normalPod, mirrorPod, emptyDirPod)
	evictionRemovesPod(fakeClient)

	testCache := cache.New[interface{}]()
	config := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{Cache: testCache}}
	cacheKey := uuid.NewSHA1(uuid.Nil, []byte("test-node"+"\x00"+"test-cluster")).String()

	config.drainNode(context.Background(), fakeClient, "test-node", "test-cluster")

	status := waitForDrainStatus(t, testCache, cacheKey)

	assert.Equal(t,
		"error: failed to evict 1 pod(s): "+
			"cannot delete Pods with local storage: default/emptydir",
		status)

	_, err := fakeClient.CoreV1().Pods("default").Get(
		context.Background(), "normal", metav1.GetOptions{})
	assert.NoError(t, err, "normal pod must remain when preflight blocks the drain")

	_, err = fakeClient.CoreV1().Pods("kube-system").Get(
		context.Background(), "mirror", metav1.GetOptions{})
	assert.NoError(t, err, "mirror pod must not be evicted")

	_, err = fakeClient.CoreV1().Pods("default").Get(
		context.Background(), "emptydir", metav1.GetOptions{})
	assert.NoError(t, err, "emptyDir pod must not be evicted")

	for _, action := range fakeClient.Actions() {
		assert.NotEqual(t, "eviction", action.GetSubresource(), "no pods should be evicted after a safety failure")
	}
}

func TestDrainNodeEvictsTerminalEmptyDirPod(t *testing.T) {
	terminalPod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "completed", Namespace: "default"},
		Spec: corev1.PodSpec{
			NodeName: "test-node",
			Volumes: []corev1.Volume{{
				VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}},
			}},
		},
		Status: corev1.PodStatus{Phase: corev1.PodSucceeded},
	}
	node := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "test-node"}}
	fakeClient := fake.NewClientset(node, terminalPod)
	evictionRemovesPod(fakeClient)

	testCache := cache.New[interface{}]()
	config := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{Cache: testCache}}
	cacheKey := uuid.NewSHA1(uuid.Nil, []byte("test-node"+"\x00"+"test-cluster")).String()

	config.drainNode(context.Background(), fakeClient, "test-node", "test-cluster")

	assert.Equal(t, "success", waitForDrainStatus(t, testCache, cacheKey))

	_, err := fakeClient.CoreV1().Pods("default").Get(
		context.Background(), "completed", metav1.GetOptions{})
	assert.True(t, apierrors.IsNotFound(err), "terminal pod should be evicted")
}

// A bare pod (no controller) must fail the drain and must not be evicted, matching kubectl drain,
// which refuses unmanaged pods without --force. A managed pod on the same node is spared because
// the preflight check aborts the drain before any eviction.
func TestDrainNodeRefusesUnmanagedPod(t *testing.T) {
	barePod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "bare", Namespace: "default"},
		Spec:       corev1.PodSpec{NodeName: "test-node"},
	}
	managedPod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name: "managed", Namespace: "default", OwnerReferences: managedOwnerRefs(),
		},
		Spec: corev1.PodSpec{NodeName: "test-node"},
	}
	node := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "test-node"}}
	fakeClient := fake.NewClientset(node, barePod, managedPod)
	evictionRemovesPod(fakeClient)

	testCache := cache.New[interface{}]()
	config := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{Cache: testCache}}
	cacheKey := uuid.NewSHA1(uuid.Nil, []byte("test-node"+"\x00"+"test-cluster")).String()

	config.drainNode(context.Background(), fakeClient, "test-node", "test-cluster")

	assert.Equal(t,
		"error: failed to evict 1 pod(s): "+
			"cannot delete Pods that declare no controller: default/bare",
		waitForDrainStatus(t, testCache, cacheKey))

	_, err := fakeClient.CoreV1().Pods("default").Get(
		context.Background(), "bare", metav1.GetOptions{})
	assert.NoError(t, err, "unmanaged pod must not be evicted")

	_, err = fakeClient.CoreV1().Pods("default").Get(
		context.Background(), "managed", metav1.GetOptions{})
	assert.NoError(t, err, "managed pod must remain when preflight blocks the drain")

	for _, action := range fakeClient.Actions() {
		assert.NotEqual(t, "eviction", action.GetSubresource(),
			"no pods should be evicted after a safety failure")
	}
}

func TestFilterDrainPodsMatchesKubectlSafetyOrder(t *testing.T) {
	pods := []corev1.Pod{
		{
			ObjectMeta: metav1.ObjectMeta{Name: "unmanaged-storage", Namespace: "default"},
			Spec: corev1.PodSpec{Volumes: []corev1.Volume{{
				VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}},
			}}},
		},
		{
			ObjectMeta: metav1.ObjectMeta{
				Name: "terminal-bare", Namespace: "default",
			},
			Status: corev1.PodStatus{Phase: corev1.PodSucceeded},
		},
		{
			ObjectMeta: metav1.ObjectMeta{Name: "failed-bare", Namespace: "default"},
			Status:     corev1.PodStatus{Phase: corev1.PodFailed},
		},
	}

	pending, safetyErrors := filterDrainPods(pods)

	require.Len(t, pending, 2)
	assert.Equal(t, "terminal-bare", pending[0].Name)
	assert.Equal(t, "failed-bare", pending[1].Name)
	assert.Equal(t, []string{
		"cannot delete Pods with local storage: default/unmanaged-storage",
	}, safetyErrors)
}

// managedOwnerRefs returns a controller owner reference so a test pod counts as managed by a
// controller. Without it, filterDrainPods treats the pod as an unmanaged "bare" pod and refuses
// the drain, which is not what these eviction-behaviour tests are exercising.
func managedOwnerRefs() []metav1.OwnerReference {
	controller := true

	return []metav1.OwnerReference{{
		APIVersion: "apps/v1", Kind: "ReplicaSet", Name: "rs", Controller: &controller,
	}}
}

// drainTestSetup returns a fake clientset with one pod on test-node, a config and the cache key.
func drainTestSetup(t *testing.T) (*fake.Clientset, *HeadlampConfig, cache.Cache[interface{}], string) {
	t.Helper()

	node := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "test-node"}}
	pod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name: "pdb-pod", Namespace: "default", UID: "original-uid",
			OwnerReferences: managedOwnerRefs(),
		},
		Spec: corev1.PodSpec{NodeName: "test-node"},
	}
	testCache := cache.New[interface{}]()
	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{Cache: testCache}}
	cacheKey := uuid.NewSHA1(uuid.Nil, []byte("test-node"+"\x00"+"test-cluster")).String()

	return fake.NewClientset(node, pod), c, testCache, cacheKey
}

// waitForDrainStatus waits for the drain to finish and returns its final status.
func waitForDrainStatus(t *testing.T, testCache cache.Cache[interface{}], cacheKey string) string {
	t.Helper()

	var status string

	require.Eventually(t, func() bool {
		item, err := testCache.Get(context.Background(), cacheKey)
		if err != nil {
			return false
		}

		status, _ = item.(string)

		return status != "" && status != drainStatusInProgress
	}, 5*time.Second, 10*time.Millisecond)

	return status
}

// evictionRemovesPod makes an accepted eviction delete the pod, which is what the API server ends up
// doing once the pod has terminated. The fake clientset does not do that by itself.
func evictionRemovesPod(fakeClient *fake.Clientset) {
	fakeClient.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, k8sruntime.Object, error) {
		eviction, ok := action.(k8stesting.CreateAction).GetObject().(*policyv1.Eviction)
		if action.GetSubresource() != "eviction" || !ok {
			return false, nil, nil
		}

		_ = fakeClient.Tracker().Delete(corev1.SchemeGroupVersion.WithResource("pods"), eviction.Namespace, eviction.Name)

		return true, nil, nil
	})
}

// TestDrainNodeEvictsInsteadOfDeleting checks that the drain goes through the Eviction API, so that
// PodDisruptionBudgets and eviction webhooks apply, and never deletes pods directly.
func TestDrainNodeEvictsInsteadOfDeleting(t *testing.T) {
	fakeClient, c, testCache, cacheKey := drainTestSetup(t)
	evictionRemovesPod(fakeClient)

	c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster")
	assert.Equal(t, "success", waitForDrainStatus(t, testCache, cacheKey))

	var evictions, deletes int

	for _, action := range fakeClient.Actions() {
		if action.GetSubresource() == "eviction" {
			evictions++

			eviction := action.(k8stesting.CreateAction).GetObject().(*policyv1.Eviction)
			require.NotNil(t, eviction.DeleteOptions)
			require.NotNil(t, eviction.DeleteOptions.Preconditions)
			assert.Equal(t, k8stypes.UID("original-uid"), *eviction.DeleteOptions.Preconditions.UID)
		}

		if action.GetVerb() == "delete" && action.GetResource().Resource == "pods" {
			deletes++
		}
	}

	assert.Equal(t, 1, evictions)
	assert.Zero(t, deletes, "pods must not be deleted directly")
}

func TestDrainNodeRetriesEvictionBlockedByPDB(t *testing.T) {
	oldInterval := drainEvictRetryInterval
	drainEvictRetryInterval = 10 * time.Millisecond

	t.Cleanup(func() { drainEvictRetryInterval = oldInterval })

	fakeClient, c, testCache, cacheKey := drainTestSetup(t)
	evictionRemovesPod(fakeClient)

	var attempts atomic.Int32

	fakeClient.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, k8sruntime.Object, error) {
		if action.GetSubresource() != "eviction" {
			return false, nil, nil
		}

		if attempts.Add(1) < 3 {
			return true, nil, apierrors.NewTooManyRequests("would violate the pod's disruption budget", 1)
		}

		return false, nil, nil
	})

	c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster")
	assert.Equal(t, "success", waitForDrainStatus(t, testCache, cacheKey))
	assert.Equal(t, int32(3), attempts.Load())
}

func TestDrainNodeFailsWhenPDBBlocksUntilTimeout(t *testing.T) {
	oldInterval, oldTimeout := drainEvictRetryInterval, drainEvictTimeout
	drainEvictRetryInterval, drainEvictTimeout = 10*time.Millisecond, 100*time.Millisecond

	t.Cleanup(func() { drainEvictRetryInterval, drainEvictTimeout = oldInterval, oldTimeout })

	fakeClient, c, testCache, cacheKey := drainTestSetup(t)

	fakeClient.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, k8sruntime.Object, error) {
		if action.GetSubresource() == "eviction" {
			return true, nil, apierrors.NewTooManyRequests("would violate the pod's disruption budget", 1)
		}

		return false, nil, nil
	})

	c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster")
	assert.Equal(t,
		"error: failed to evict 1 pod(s): default/pdb-pod: would violate the pod's disruption budget",
		waitForDrainStatus(t, testCache, cacheKey))
}

func TestEvictErrorStatusNamesTheFirstPods(t *testing.T) {
	podErrors := []string{"a/1: x", "a/2: x", "a/3: x", "a/4: x", "a/5: x", "a/6: x", "a/7: x"}

	assert.Equal(t,
		"error: failed to evict 5 pod(s): a/1: x; a/2: x; a/3: x; a/4: x; a/5: x",
		evictErrorStatus(podErrors[:5]))
	assert.Equal(t,
		"error: failed to evict 7 pod(s): a/1: x; a/2: x; a/3: x; a/4: x; a/5: x; and 2 more",
		evictErrorStatus(podErrors))
}

//nolint:funlen // Test verifies cluster cookie resolution with custom-named contexts
func TestHandleNodeDrainUsesRequestedClusterCookieForCustomNamedContext(t *testing.T) {
	const (
		originalCluster = "original-cluster"
		customCluster   = "custom-cluster"
		nodeName        = "node-a"
		testToken       = "custom-cluster-token"
	)

	authHeaders := make(chan string, 3)
	kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case authHeaders <- r.Header.Get("Authorization"):
		default:
		}

		w.Header().Set("Content-Type", "application/json")

		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/nodes/"+nodeName:
			_ = json.NewEncoder(w).Encode(&corev1.Node{
				ObjectMeta: metav1.ObjectMeta{Name: nodeName},
			})
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/nodes/"+nodeName:
			_ = json.NewEncoder(w).Encode(&corev1.Node{
				ObjectMeta: metav1.ObjectMeta{Name: nodeName},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/pods":
			_ = json.NewEncoder(w).Encode(&corev1.PodList{})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(kubeAPI.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	err := kubeConfigStore.AddContext(&kubeconfig.Context{
		Name: originalCluster,
		KubeContext: &api.Context{
			Cluster:  originalCluster,
			AuthInfo: originalCluster,
			Extensions: map[string]k8sruntime.Object{
				"headlamp_info": &kubeconfig.CustomObject{CustomName: customCluster},
			},
		},
		Cluster: &api.Cluster{
			Server:                kubeAPI.URL,
			InsecureSkipTLSVerify: true,
		},
		AuthInfo: &api.AuthInfo{},
		Source:   kubeconfig.InCluster,
	})
	require.NoError(t, err)

	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:    true,
				KubeConfigStore: kubeConfigStore,
			},
			Cache:            cache.New[interface{}](),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	req, err := makeJSONReq(http.MethodPost, "/drain-node", struct {
		Cluster  string `json:"cluster"`
		NodeName string `json:"nodeName"`
	}{
		Cluster:  customCluster,
		NodeName: nodeName,
	})
	require.NoError(t, err)
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-" + customCluster + ".0",
		Value:    testToken,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	rr := httptest.NewRecorder()
	cfg.handleNodeDrain(rr, req)
	require.Equal(t, http.StatusOK, rr.Code)

	select {
	case got := <-authHeaders:
		assert.Equal(t, "Bearer "+testToken, got)
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for drain request to reach Kubernetes API")
	}
}

// An accepted eviction only starts graceful termination, so the drain is not done, and must not report
// success, until the pod is gone.
func TestDrainNodeWaitsForEvictedPodToTerminate(t *testing.T) {
	oldPoll := drainTerminationPollInterval
	drainTerminationPollInterval = 10 * time.Millisecond

	t.Cleanup(func() { drainTerminationPollInterval = oldPoll })

	fakeClient, c, testCache, cacheKey := drainTestSetup(t)

	// accepted, but the pod stays around, terminating
	fakeClient.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, k8sruntime.Object, error) {
		return action.GetSubresource() == "eviction", nil, nil
	})

	c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster")

	assert.Never(t, func() bool {
		item, err := testCache.Get(context.Background(), cacheKey)
		status, _ := item.(string)

		return err != nil || status != drainStatusInProgress
	}, 200*time.Millisecond, 10*time.Millisecond, "the drain must stay in progress while the pod is terminating")

	require.NoError(t, fakeClient.Tracker().Delete(
		corev1.SchemeGroupVersion.WithResource("pods"), "default", "pdb-pod"))

	assert.Equal(t, "success", waitForDrainStatus(t, testCache, cacheKey))
}

func TestDrainNodeFailsWhenEvictedPodNeverTerminates(t *testing.T) {
	oldPoll, oldTimeout := drainTerminationPollInterval, drainTerminationTimeout
	drainTerminationPollInterval, drainTerminationTimeout = 10*time.Millisecond, 100*time.Millisecond

	t.Cleanup(func() { drainTerminationPollInterval, drainTerminationTimeout = oldPoll, oldTimeout })

	fakeClient, c, testCache, cacheKey := drainTestSetup(t)

	fakeClient.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, k8sruntime.Object, error) {
		return action.GetSubresource() == "eviction", nil, nil
	})

	c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster")
	assert.Equal(t,
		"error: failed to evict 1 pod(s): default/pdb-pod: still terminating after 100ms",
		waitForDrainStatus(t, testCache, cacheKey))
}

// A pod that was recreated under the same name, with a different UID, is not the pod being drained:
// the drain is finished with it, and does not evict it.
func TestDrainNodeDoesNotEvictReplacementPod(t *testing.T) {
	oldInterval := drainEvictRetryInterval
	drainEvictRetryInterval = 10 * time.Millisecond

	t.Cleanup(func() { drainEvictRetryInterval = oldInterval })

	fakeClient, c, testCache, cacheKey := drainTestSetup(t)

	var attempts atomic.Int32

	fakeClient.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, k8sruntime.Object, error) {
		if action.GetSubresource() != "eviction" {
			return false, nil, nil
		}

		if attempts.Add(1) == 1 {
			return true, nil, apierrors.NewTooManyRequests("would violate the pod's disruption budget", 1)
		}

		// Between the attempts the pod was deleted and recreated, so the UID precondition fails.
		_ = fakeClient.Tracker().Update(corev1.SchemeGroupVersion.WithResource("pods"), &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{Name: "pdb-pod", Namespace: "default", UID: "replacement-uid"},
			Spec:       corev1.PodSpec{NodeName: "other-node"},
		}, "default")

		return true, nil, apierrors.NewConflict(
			corev1.Resource("pods"), "pdb-pod", errors.New("precondition failed: UID mismatch"))
	})

	c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster")
	assert.Equal(t, "success", waitForDrainStatus(t, testCache, cacheKey))
	assert.Equal(t, int32(2), attempts.Load(), "the replacement pod must not be evicted")
}

// A pod that was replaced by one that the PodDisruptionBudget still blocks is refused with 429 before
// the UID precondition is checked, so every eviction of it looks like a refusal. The pod being drained
// is gone then, and the drain must finish instead of retrying until the timeout.
func TestDrainNodeDoesNotWaitForReplacementPodBlockedByPDB(t *testing.T) {
	oldInterval, oldTimeout := drainEvictRetryInterval, drainEvictTimeout
	drainEvictRetryInterval, drainEvictTimeout = 10*time.Millisecond, 5*time.Second

	t.Cleanup(func() { drainEvictRetryInterval, drainEvictTimeout = oldInterval, oldTimeout })

	fakeClient, c, testCache, cacheKey := drainTestSetup(t)

	var attempts atomic.Int32

	fakeClient.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, k8sruntime.Object, error) {
		if action.GetSubresource() != "eviction" {
			return false, nil, nil
		}

		// The pod is replaced after the first refusal, and the replacement stays blocked.
		if attempts.Add(1) == 2 {
			_ = fakeClient.Tracker().Update(corev1.SchemeGroupVersion.WithResource("pods"), &corev1.Pod{
				ObjectMeta: metav1.ObjectMeta{Name: "pdb-pod", Namespace: "default", UID: "replacement-uid"},
				Spec:       corev1.PodSpec{NodeName: "other-node"},
			}, "default")
		}

		return true, nil, apierrors.NewTooManyRequests("would violate the pod's disruption budget", 1)
	})

	start := time.Now()

	c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster")
	assert.Equal(t, "success", waitForDrainStatus(t, testCache, cacheKey))
	assert.Less(t, time.Since(start), drainEvictTimeout, "the drain must not wait for the replacement pod")
	assert.Equal(t, int32(2), attempts.Load())
}

// blockingCache holds back SetWithTTL until released, to widen the window between a drain winning the
// guard and publishing its initial status.
type blockingCache struct {
	cache.Cache[interface{}]
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func (b *blockingCache) SetWithTTL(ctx context.Context, key string, value interface{}, ttl time.Duration) error {
	b.once.Do(func() {
		close(b.entered)
		<-b.release
	})

	return b.Cache.SetWithTTL(ctx, key, value, ttl)
}

// A request that joins a drain that has taken the guard but not yet published its status must wait for
// it: otherwise its caller polls too early and finds no status, or the result of an earlier drain.
func TestDrainNodeJoiningRequestWaitsForInitialStatus(t *testing.T) {
	fakeClient, c, testCache, cacheKey := drainTestSetup(t)

	// The result of an earlier drain, which a premature poll would report.
	require.NoError(t, testCache.SetWithTTL(context.Background(), cacheKey, "success", time.Minute))

	blocking := &blockingCache{Cache: testCache, entered: make(chan struct{}), release: make(chan struct{})}
	c.Cache = blocking

	// Stall the drain right after it has published its status, so that it is still running, and make it
	// end with an error once released.
	stall := make(chan struct{})

	fakeClient.PrependReactor("get", "nodes", func(k8stesting.Action) (bool, k8sruntime.Object, error) {
		<-stall

		return true, nil, errors.New("node is gone")
	})

	go c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster")

	<-blocking.entered

	joined := make(chan struct{})

	go func() {
		c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster")
		close(joined)
	}()

	select {
	case <-joined:
		t.Fatal("a joining request returned before the drain published its status")
	case <-time.After(100 * time.Millisecond):
	}

	close(blocking.release)

	select {
	case <-joined:
	case <-time.After(5 * time.Second):
		t.Fatal("the joining request did not return once the status was published")
	}

	item, err := testCache.Get(context.Background(), cacheKey)
	require.NoError(t, err)
	assert.Equal(t, drainStatusInProgress, item,
		"the joining request must see this drain's status, not the earlier result")

	close(stall)
	waitForDrainToEnd(t, c, cacheKey)
}

// The timeout is checked inside the pass over the pods, so slow evictions can't keep the drain going.
func TestDrainNodeStopsEvictingAtTheDeadline(t *testing.T) {
	oldInterval, oldTimeout := drainEvictRetryInterval, drainEvictTimeout
	drainEvictRetryInterval, drainEvictTimeout = 10*time.Millisecond, 100*time.Millisecond

	t.Cleanup(func() { drainEvictRetryInterval, drainEvictTimeout = oldInterval, oldTimeout })

	fakeClient, c, testCache, cacheKey := drainTestSetup(t)

	for _, name := range []string{"second", "third"} {
		require.NoError(t, fakeClient.Tracker().Add(&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name: name, Namespace: "default", UID: k8stypes.UID(name),
				OwnerReferences: managedOwnerRefs(),
			},
			Spec: corev1.PodSpec{NodeName: "test-node"},
		}))
	}

	var attempts atomic.Int32

	fakeClient.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, k8sruntime.Object, error) {
		if action.GetSubresource() != "eviction" {
			return false, nil, nil
		}

		attempts.Add(1)
		time.Sleep(150 * time.Millisecond) // longer than the whole drain timeout

		return true, nil, apierrors.NewTooManyRequests("would violate the pod's disruption budget", 1)
	})

	c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster")
	assert.Equal(t,
		"error: failed to evict 3 pod(s): default/pdb-pod: would violate the pod's disruption budget; "+
			"default/second: timed out before the eviction was attempted; "+
			"default/third: timed out before the eviction was attempted",
		waitForDrainStatus(t, testCache, cacheKey))
	assert.Equal(t, int32(1), attempts.Load(), "no eviction may be started after the deadline")
}

// The drain can outlive the cache TTL, so a status has to exist from the moment it starts and be
// renewed while it runs, or clients polling for it would get a 404 and give up.
func TestDrainNodeReportsInProgressWhileBlocked(t *testing.T) {
	oldInterval, oldTimeout := drainEvictRetryInterval, drainEvictTimeout
	drainEvictRetryInterval, drainEvictTimeout = 10*time.Millisecond, 400*time.Millisecond

	t.Cleanup(func() { drainEvictRetryInterval, drainEvictTimeout = oldInterval, oldTimeout })

	fakeClient, c, testCache, cacheKey := drainTestSetup(t)

	fakeClient.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, k8sruntime.Object, error) {
		if action.GetSubresource() == "eviction" {
			return true, nil, apierrors.NewTooManyRequests("would violate the pod's disruption budget", 1)
		}

		return false, nil, nil
	})

	ctx := context.Background()

	c.drainNode(ctx, fakeClient, "test-node", "test-cluster")

	item, err := testCache.Get(ctx, cacheKey)
	require.NoError(t, err, "a status must exist as soon as the drain is started")
	assert.Equal(t, drainStatusInProgress, item)

	assert.Never(t, func() bool {
		item, err := testCache.Get(ctx, cacheKey)

		return err != nil || item != drainStatusInProgress
	}, 150*time.Millisecond, 10*time.Millisecond, "the status must stay in progress while evictions are blocked")

	// let the drain finish, so that it is not still running when the timings are restored
	assert.Contains(t, waitForDrainStatus(t, testCache, cacheKey), "failed to evict 1 pod(s)")
}

// A request to the API server can take longer than the cache TTL, so the status is renewed on its own
// timer, not only when a request finishes.
func TestDrainNodeRenewsStatusWhileARequestIsStalled(t *testing.T) {
	oldRenew, oldPoll := drainStatusRenewInterval, drainTerminationPollInterval
	drainStatusRenewInterval, drainTerminationPollInterval = 10*time.Millisecond, 10*time.Millisecond

	t.Cleanup(func() { drainStatusRenewInterval, drainTerminationPollInterval = oldRenew, oldPoll })

	fakeClient, c, testCache, cacheKey := drainTestSetup(t)

	release := make(chan struct{})
	started := make(chan struct{}, 1)

	fakeClient.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, k8sruntime.Object, error) {
		if action.GetSubresource() != "eviction" {
			return false, nil, nil
		}

		started <- struct{}{}

		<-release

		return true, nil, nil
	})

	ctx := context.Background()

	c.drainNode(ctx, fakeClient, "test-node", "test-cluster")

	<-started

	// Simulate the TTL running out while the request is stalled.
	require.NoError(t, testCache.Delete(ctx, cacheKey))

	assert.Eventually(t, func() bool {
		item, err := testCache.Get(ctx, cacheKey)

		return err == nil && item == drainStatusInProgress
	}, time.Second, 10*time.Millisecond, "the status must be renewed while the eviction request is stalled")

	// The pod is evicted but not gone, so let it disappear for the drain to finish.
	close(release)
	require.NoError(t, fakeClient.Tracker().Delete(
		corev1.SchemeGroupVersion.WithResource("pods"), "default", "pdb-pod"))

	assert.Equal(t, "success", waitForDrainStatus(t, testCache, cacheKey))
}

// waitForDrainToEnd waits until the drain guard of the node is released.
func waitForDrainToEnd(t *testing.T, c *HeadlampConfig, cacheKey string) {
	t.Helper()

	require.Eventually(t, func() bool {
		_, running := c.activeDrains.Load(cacheKey)

		return !running
	}, time.Second, 10*time.Millisecond)
}

// A second request to drain a node that is already being drained must not start another drain, whose
// renewal timer could overwrite the result of the first. Once the drain is done, the node can be drained again.
func TestDrainNodeIgnoresRequestsWhileDraining(t *testing.T) {
	oldRenew, oldPoll := drainStatusRenewInterval, drainTerminationPollInterval
	drainStatusRenewInterval, drainTerminationPollInterval = 10*time.Millisecond, 10*time.Millisecond

	t.Cleanup(func() { drainStatusRenewInterval, drainTerminationPollInterval = oldRenew, oldPoll })

	fakeClient, c, testCache, cacheKey := drainTestSetup(t)

	var nodeReads atomic.Int32

	fakeClient.PrependReactor("get", "nodes", func(k8stesting.Action) (bool, k8sruntime.Object, error) {
		nodeReads.Add(1)

		return false, nil, nil
	})

	release := make(chan struct{})
	started := make(chan struct{}, 1)

	fakeClient.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, k8sruntime.Object, error) {
		if action.GetSubresource() != "eviction" {
			return false, nil, nil
		}

		started <- struct{}{}

		<-release

		return true, nil, nil
	})

	ctx := context.Background()

	c.drainNode(ctx, fakeClient, "test-node", "test-cluster")

	<-started

	c.drainNode(ctx, fakeClient, "test-node", "test-cluster")

	assert.Equal(t, int32(1), nodeReads.Load(), "a drain that is already running must not be started again")

	close(release)
	require.NoError(t, fakeClient.Tracker().Delete(
		corev1.SchemeGroupVersion.WithResource("pods"), "default", "pdb-pod"))

	assert.Equal(t, "success", waitForDrainStatus(t, testCache, cacheKey))

	// The guard is released when the drain ends.
	waitForDrainToEnd(t, c, cacheKey)

	c.drainNode(ctx, fakeClient, "test-node", "test-cluster")

	assert.Equal(t, "success", waitForDrainStatus(t, testCache, cacheKey))
	assert.Equal(t, int32(2), nodeReads.Load(), "the node must be drainable again after the drain finished")

	// Let the second drain end before the test restores the intervals it shortened.
	waitForDrainToEnd(t, c, cacheKey)
}

// When the pods cannot be read, for example without the get permission, the failure says so instead
// of claiming that the pods are still terminating.
func TestWaitForPodsGoneReportsReadErrors(t *testing.T) {
	oldPoll, oldTimeout := drainTerminationPollInterval, drainTerminationTimeout
	drainTerminationPollInterval, drainTerminationTimeout = 10*time.Millisecond, 100*time.Millisecond

	t.Cleanup(func() { drainTerminationPollInterval, drainTerminationTimeout = oldPoll, oldTimeout })

	pod := &corev1.Pod{ObjectMeta: metav1.ObjectMeta{Name: "pdb-pod", Namespace: "default", UID: "pdb-pod-uid"}}
	fakeClient := fake.NewClientset(pod)

	fakeClient.PrependReactor("get", "pods", func(k8stesting.Action) (bool, k8sruntime.Object, error) {
		return true, nil, apierrors.NewForbidden(corev1.Resource("pods"), "pdb-pod", errors.New("no get permission"))
	})

	stuck, done := waitForPodsGone(context.Background(), fakeClient, []*corev1.Pod{pod})

	require.True(t, done)
	require.Len(t, stuck, 1)
	assert.Contains(t, stuck[0], "default/pdb-pod")
	assert.Contains(t, stuck[0], "could not confirm termination")
	assert.Contains(t, stuck[0], "no get permission")
}

func TestDrainNodeCancelledContextDoesNotWriteCache(t *testing.T) {
	pod1 := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pod-1",
			Namespace: "default",
		},
		Spec: corev1.PodSpec{
			NodeName: "test-node",
		},
	}

	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name: "test-node",
		},
	}

	fakeClient := fake.NewClientset(node, pod1)

	testCache := cache.New[interface{}]()
	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			Cache: testCache,
		},
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	cacheKey := uuid.NewSHA1(uuid.Nil, []byte("test-node"+"\x00"+"test-cluster")).String()

	c.drainNode(ctx, fakeClient, "test-node", "test-cluster")

	assert.Never(t, func() bool {
		_, err := testCache.Get(context.Background(), cacheKey)
		return err == nil
	}, 100*time.Millisecond, 10*time.Millisecond, "cache should not be written when context is already cancelled")
}

func TestDrainNodeSkipsDaemonSetPods(t *testing.T) {
	podDaemonset := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pod-daemonset",
			Namespace: "default",
			OwnerReferences: []metav1.OwnerReference{
				{
					Kind:       "DaemonSet",
					Name:       "my-daemonset",
					APIVersion: "apps/v1",
					Controller: func() *bool { b := true; return &b }(),
				},
			},
		},
		Spec: corev1.PodSpec{
			NodeName: "test-node",
		},
	}

	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name: "test-node",
		},
	}

	fakeClient := fake.NewClientset(node, podDaemonset)

	var evicted atomic.Bool

	fakeClient.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, k8sruntime.Object, error) {
		if action.GetSubresource() == "eviction" {
			evicted.Store(true)
		}

		return false, nil, nil
	})

	testCache := cache.New[interface{}]()
	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			Cache: testCache,
		},
	}

	cacheKey := uuid.NewSHA1(uuid.Nil, []byte("test-node"+"\x00"+"test-cluster")).String()
	ctx := context.Background()

	c.drainNode(ctx, fakeClient, "test-node", "test-cluster")

	require.Eventually(t, func() bool {
		cacheItem, err := testCache.Get(ctx, cacheKey)
		if err != nil {
			return false
		}

		status, ok := cacheItem.(string)

		return ok && status == "success"
	}, 2*time.Second, 50*time.Millisecond)

	assert.False(t, evicted.Load(), "DaemonSet pod should not be evicted during drain")
}

func TestDeletePlugin(t *testing.T) {
	// create temp dir for plugins
	tempDir, err := os.MkdirTemp("", "plugins")
	require.NoError(t, err)

	defer func() { _ = os.RemoveAll(tempDir) }()

	// create user-plugins dir
	userPluginDir := filepath.Join(tempDir, "user-plugins")
	err = os.Mkdir(userPluginDir, 0o750)
	require.NoError(t, err)

	// create dev plugins dir
	devPluginDir := filepath.Join(tempDir, "plugins")
	err = os.Mkdir(devPluginDir, 0o750)
	require.NoError(t, err)

	// create plugin in dev dir
	pluginDir := filepath.Join(devPluginDir, "test-plugin")
	err = os.Mkdir(pluginDir, 0o750)
	require.NoError(t, err)

	// create plugin file
	pluginFile := filepath.Join(pluginDir, "main.js")
	f, err := os.Create(pluginFile) //nolint:gosec // Plugin file path is created inside temporary test directory
	require.NoError(t, err)
	require.NoError(t, f.Close())

	cache := cache.New[interface{}]()
	kubeConfigStore := kubeconfig.NewContextStore()

	kubeConfigPath := filepath.Join("headlamp_testdata", "kubeconfig")

	c := HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:    false,
				KubeConfigPath:  kubeConfigPath,
				PluginDir:       devPluginDir,
				UserPluginDir:   userPluginDir,
				KubeConfigStore: kubeConfigStore,
			},
			Cache:            cache,
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	handler := createHeadlampHandler(newTestHandlerCtx(t), &c)

	rr, err := getResponseFromRestrictedEndpoint(handler, "DELETE", "/plugins/test-plugin", nil)
	require.NoError(t, err)

	assert.Equal(t, http.StatusOK, rr.Code)

	// Verify JSON response body
	var response map[string]bool

	err = json.Unmarshal(rr.Body.Bytes(), &response)
	require.NoError(t, err, "Response should be valid JSON")
	assert.True(t, response["success"], "Response should indicate success")

	// check if plugin was deleted
	_, err = os.Stat(pluginDir)
	assert.True(t, os.IsNotExist(err))
}

// TestRestrictedEndpointsRequireToken is the canary for the backend-token gate:
// dropping the backend token middleware from any listed route would fail here.
//
//nolint:funlen // Test validates security token enforcement across all restricted endpoints
func TestRestrictedEndpointsRequireToken(t *testing.T) {
	const validToken = "valid-token-for-test"

	t.Setenv("HEADLAMP_BACKEND_TOKEN", validToken)

	kubeConfigBytes, err := os.ReadFile("./headlamp_testdata/kubeconfig")
	require.NoError(t, err)

	kubeConfigB64 := base64.StdEncoding.EncodeToString(kubeConfigBytes)

	cases := []struct {
		name   string
		method string
		path   string
		body   interface{}
	}{
		{
			name:   "GET /config",
			method: http.MethodGet,
			path:   "/config",
			body:   nil,
		},
		{
			name:   "GET /externalproxy",
			method: http.MethodGet,
			path:   "/externalproxy",
			body:   nil,
		},
		{
			name:   "POST /cluster (addCluster)",
			method: http.MethodPost,
			path:   "/cluster",
			body:   ClusterReq{KubeConfig: &kubeConfigB64},
		},
		{
			name:   "DELETE /cluster/{name} (deleteCluster)",
			method: http.MethodDelete,
			path:   "/cluster/" + minikubeName,
			body:   nil,
		},
		{
			name:   "PUT /cluster/{name} (renameCluster)",
			method: http.MethodPut,
			path:   "/cluster/" + minikubeName,
			body:   nil,
		},
		{
			name:   "POST /parseKubeConfig",
			method: http.MethodPost,
			path:   "/parseKubeConfig",
			body:   KubeconfigRequest{Kubeconfigs: []string{kubeConfigB64}},
		},
		{
			name:   "POST /auth/set-token",
			method: http.MethodPost,
			path:   "/auth/set-token",
			body:   nil,
		},
		{
			name:   "POST /drain-node",
			method: http.MethodPost,
			path:   "/drain-node",
			body:   nil,
		},
		{
			name:   "GET /drain-node-status",
			method: http.MethodGet,
			path:   "/drain-node-status?cluster=" + minikubeName + "&nodeName=test-node",
			body:   nil,
		},
		{
			name:   "DELETE /plugins/{name} (deletePlugin)",
			method: http.MethodDelete,
			path:   "/plugins/test-plugin",
			body:   nil,
		},
		{
			name:   "GET /clusters/{name}/helm/releases (handleClusterHelm)",
			method: http.MethodGet,
			path:   "/clusters/" + minikubeName + "/helm/releases",
			body:   nil,
		},
		{
			name:   "GET /clusters/{name}/portforward/list",
			method: http.MethodGet,
			path:   "/clusters/" + minikubeName + "/portforward/list",
			body:   nil,
		},
		{
			name:   "POST /clusters/{name}/portforward",
			method: http.MethodPost,
			path:   "/clusters/" + minikubeName + "/portforward",
			body:   nil,
		},
		{
			name:   "DELETE /clusters/{name}/portforward",
			method: http.MethodDelete,
			path:   "/clusters/" + minikubeName + "/portforward",
			body:   nil,
		},
		{
			name:   "GET /clusters/{name}/portforward",
			method: http.MethodGet,
			path:   "/clusters/" + minikubeName + "/portforward",
			body:   nil,
		},
		{
			name:   "GET /clusters/{name}/me",
			method: http.MethodGet,
			path:   "/clusters/" + minikubeName + "/me",
			body:   nil,
		},
		{
			name:   "GET /clusters/{name}/serviceproxy/{namespace}/{name}",
			method: http.MethodGet,
			path:   "/clusters/" + minikubeName + "/serviceproxy/default/test?request=/",
			body:   nil,
		},
		{
			name:   "POST /clusters/{name}/set-token",
			method: http.MethodPost,
			path:   "/clusters/" + minikubeName + "/set-token",
			body:   nil,
		},
		{
			name:   "GET /clusters/{name}/{api}",
			method: http.MethodGet,
			path:   "/clusters/" + minikubeName + "/api/v1/pods",
			body:   nil,
		},
		{
			name:   "GET /wsMultiplexer",
			method: http.MethodGet,
			path:   "/wsMultiplexer",
			body:   nil,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assertRouteRequiresBackendToken(t, tc.method, tc.path, tc.body, validToken)
		})
	}
}

// newRestrictedEndpointsHandler builds a handler with a fresh plugin tree and
// kubeconfig store so the mutating valid-token subtest can't leak state.
func newRestrictedEndpointsHandler(t *testing.T) http.Handler {
	t.Helper()

	pluginRoot := t.TempDir()

	userPluginDir := filepath.Join(pluginRoot, "user-plugins")
	require.NoError(t, os.Mkdir(userPluginDir, 0o750))

	devPluginDir := filepath.Join(pluginRoot, "plugins")
	require.NoError(t, os.Mkdir(devPluginDir, 0o750))

	pluginDir := filepath.Join(devPluginDir, "test-plugin")
	require.NoError(t, os.Mkdir(pluginDir, 0o750))

	//nolint:gosec // Plugin file is created inside temporary test directory
	f, err := os.Create(filepath.Join(pluginDir, "main.js"))
	require.NoError(t, err)
	require.NoError(t, f.Close())

	kubeConfigStore := kubeconfig.NewContextStore()
	c := HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:          false,
				KubeConfigPath:        "./headlamp_testdata/kubeconfig",
				EnableDynamicClusters: true,
				EnableHelm:            true,
				PluginDir:             devPluginDir,
				UserPluginDir:         userPluginDir,
				KubeConfigStore:       kubeConfigStore,
			},
			Cache:            cache.New[interface{}](),
			Multiplexer:      NewMultiplexer(kubeConfigStore, false),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	return createHeadlampHandler(newTestHandlerCtx(t), &c)
}

// assertRouteRequiresBackendToken runs the three auth variants (missing,
// wrong, valid) against a single route. The valid case only asserts the
// gate did not fire; the route's actual response is out of scope.
func assertRouteRequiresBackendToken(t *testing.T, method, path string, body interface{}, validToken string) {
	t.Helper()

	variants := []struct {
		name        string
		setHeader   bool
		headerValue string
		rejected    bool
	}{
		{name: "missing token header", setHeader: false, rejected: true},
		{name: "wrong token value", setHeader: true, headerValue: "not-the-token", rejected: true},
		{name: "valid token", setHeader: true, headerValue: validToken, rejected: false},
	}

	for _, av := range variants {
		t.Run(av.name, func(t *testing.T) {
			handler := newRestrictedEndpointsHandler(t)

			req, err := makeJSONReq(method, path, body)
			require.NoError(t, err)

			if av.setHeader {
				req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", av.headerValue)
			}

			rr := httptest.NewRecorder()
			handler.ServeHTTP(rr, req)

			if av.rejected {
				assert.Equal(t, http.StatusForbidden, rr.Code,
					"%s %s with %s must be rejected by the backend-token gate",
					method, path, av.name)
			} else {
				assert.NotEqual(t, http.StatusForbidden, rr.Code,
					"%s %s with a valid token must NOT be rejected by the backend-token gate",
					method, path)
			}
		})
	}
}

// TestRestrictedEndpointsBypassedWithoutConfiguredToken preserves standalone
// development and test servers where backend-token enforcement is not configured.
func TestRestrictedEndpointsBypassedWithoutConfiguredToken(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "")

	c := HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:          false,
				KubeConfigPath:        "./headlamp_testdata/kubeconfig",
				EnableDynamicClusters: true,
				PluginDir:             t.TempDir(),
				UserPluginDir:         t.TempDir(),
				KubeConfigStore:       kubeconfig.NewContextStore(),
			},
			Cache:            cache.New[interface{}](),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}
	handler := createHeadlampHandler(newTestHandlerCtx(t), &c)

	routes := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/config"},
		{http.MethodPost, "/cluster"},
		{http.MethodDelete, "/cluster/" + minikubeName},
		{http.MethodDelete, "/plugins/test-plugin"},
	}

	for _, route := range routes {
		t.Run(route.method+" "+route.path, func(t *testing.T) {
			req, err := makeJSONReq(route.method, route.path, nil)
			require.NoError(t, err)

			rr := httptest.NewRecorder()
			handler.ServeHTTP(rr, req)

			assert.NotEqual(t, http.StatusForbidden, rr.Code,
				"%s %s must remain available when no backend token is configured",
				route.method, route.path)
		})
	}
}

//nolint:funlen // Covers each plugin bootstrap mode and non-fetchable package asset class.
func TestPluginLoadingRoutesAllowRequestsWithoutBackendToken(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "desktop-token")

	pluginDir := t.TempDir()
	userPluginDir := t.TempDir()
	staticPluginDir := t.TempDir()

	for _, pluginRoot := range []struct {
		dir      string
		basePath string
	}{
		{dir: pluginDir, basePath: "browser-dev"},
		{dir: userPluginDir, basePath: "headless-user"},
		{dir: staticPluginDir, basePath: "headless-bundled"},
	} {
		packageDir := filepath.Join(pluginRoot.dir, pluginRoot.basePath)
		require.NoError(t, os.MkdirAll(filepath.Join(packageDir, "images"), 0o750))
		require.NoError(t, os.MkdirAll(filepath.Join(packageDir, "styles"), 0o750))

		for name, content := range map[string]string{
			"main.js":         "window.plugins = window.plugins || {};",
			"package.json":    `{"name":"example","version":"1.0.0"}`,
			"images/logo.svg": `<svg xmlns="http://www.w3.org/2000/svg"/>`,
			"styles/main.css": ".example { display: block; }",
		} {
			require.NoError(t, os.WriteFile(filepath.Join(packageDir, filepath.FromSlash(name)), []byte(content), 0o600))
		}
	}

	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				PluginDir:       pluginDir,
				UserPluginDir:   userPluginDir,
				StaticPluginDir: staticPluginDir,
			},
			Cache: cache.New[interface{}](),
		},
	}
	router := mux.NewRouter()
	addPluginRoutes(config, router)

	for _, route := range []struct {
		name        string
		path        string
		contentType string
	}{
		{
			name:        "browser development plugin list",
			path:        "/plugins",
			contentType: "application/json",
		},
		{
			name:        "browser development plugin package",
			path:        "/plugins/browser-dev/package.json",
			contentType: "application/json",
		},
		{
			name:        "desktop headless user plugin script",
			path:        "/user-plugins/headless-user/main.js",
			contentType: "javascript",
		},
		{
			name:        "desktop headless bundled plugin package",
			path:        "/static-plugins/headless-bundled/package.json",
			contentType: "application/json",
		},
		{
			name:        "packaged stylesheet asset",
			path:        "/static-plugins/headless-bundled/styles/main.css",
			contentType: "text/css",
		},
		{
			name:        "packaged image asset",
			path:        "/static-plugins/headless-bundled/images/logo.svg",
			contentType: "image/svg+xml",
		},
	} {
		t.Run(route.name, func(t *testing.T) {
			req := httptest.NewRequestWithContext(t.Context(), http.MethodGet, route.path, nil)
			recorder := httptest.NewRecorder()

			router.ServeHTTP(recorder, req)

			assert.Equal(t, http.StatusOK, recorder.Code)
			assert.Contains(t, recorder.Header().Get("Content-Type"), route.contentType)
		})
	}
}

// TestRestrictedEndpointsBypassedInCluster verifies that non-dynamic routes
// do not consult the desktop backend token, while global dynamic mutations
// use the explicit in-cluster deny policy.
func TestRestrictedEndpointsBypassedInCluster(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "some-token")

	c := HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:          true,
				KubeConfigPath:        "./headlamp_testdata/kubeconfig",
				EnableDynamicClusters: true,
				EnableHelm:            true,
				PluginDir:             t.TempDir(),
				UserPluginDir:         t.TempDir(),
				KubeConfigStore:       kubeconfig.NewContextStore(),
			},
			Cache:            cache.New[interface{}](),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}
	handler := createHeadlampHandler(newTestHandlerCtx(t), &c)

	routes := []struct {
		method             string
		path               string
		expectForbidden    bool
		expectUnauthorized bool
	}{
		{http.MethodPost, "/cluster", true, false},
		{http.MethodDelete, "/cluster/" + minikubeName, true, false},
		{http.MethodDelete, "/plugins/test-plugin", false, false},
		{http.MethodGet, "/clusters/" + minikubeName + "/helm/releases", false, true},
	}

	for _, route := range routes {
		t.Run(route.method+" "+route.path, func(t *testing.T) {
			req, err := makeJSONReq(route.method, route.path, nil)
			require.NoError(t, err)
			// No X-HEADLAMP_BACKEND-TOKEN header on purpose.

			rr := httptest.NewRecorder()
			handler.ServeHTTP(rr, req)

			if route.expectForbidden {
				assert.Equal(t, http.StatusForbidden, rr.Code)
			} else {
				assert.NotEqual(t, http.StatusForbidden, rr.Code,
					"%s %s must not be rejected by the backend-token gate when UseInCluster=true",
					route.method, route.path)
			}

			if route.expectUnauthorized {
				assert.Equal(t, http.StatusUnauthorized, rr.Code,
					"%s %s must still require the caller credential", route.method, route.path)
			} else {
				assert.NotEqual(t, http.StatusUnauthorized, rr.Code,
					"%s %s must not require an unrelated caller credential",
					route.method, route.path)
			}
		})
	}
}

func TestHandleClusterAPI_XForwardedHost(t *testing.T) {
	const backendToken = "test-backend-token"
	t.Setenv("HEADLAMP_BACKEND_TOKEN", backendToken)

	// Create a new server for testing
	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Verify that X-Forwarded-Host is set to r.Host
		assert.Equal(t, r.Host, r.Header.Get("X-Forwarded-Host"))
		w.WriteHeader(http.StatusOK)
		_, err := w.Write([]byte("OK"))
		require.NoError(t, err)
	}))
	defer proxyServer.Close()

	kubeConfigStore := kubeconfig.NewContextStore()

	err := kubeConfigStore.AddContext(&kubeconfig.Context{
		Name: "test",
		Cluster: &api.Cluster{
			Server: proxyServer.URL,
		},
	})
	require.NoError(t, err)

	cache := cache.New[interface{}]()

	kubeConfigPath := filepath.Join("headlamp_testdata", "kubeconfig")

	c := HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:    false,
				KubeConfigPath:  kubeConfigPath,
				KubeConfigStore: kubeConfigStore,
			},
			Cache:            cache,
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	handler := createHeadlampHandler(newTestHandlerCtx(t), &c)

	// Create a test request to the cluster API endpoint
	ctx := context.Background()
	req, err := http.NewRequestWithContext(ctx, "GET", "/clusters/test/version", nil)
	require.NoError(t, err)
	req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", backendToken)

	// Create a response recorder to capture the response
	rr := httptest.NewRecorder()

	// Serve the test request
	handler.ServeHTTP(rr, req)

	// Check the status code and response body
	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Equal(t, "OK", rr.Body.String())
}

// Pages that service, pod, and node proxy subresources return come from
// workloads, so they must not run scripts in Headlamp's origin or mutate its
// cookies or site data, even when the workload sends an informational response
// first. Both sides are real servers, because httptest.ResponseRecorder takes
// a 1xx response as the final one.
func TestHandleClusterAPISandboxesProxiedPages(t *testing.T) {
	const backendToken = "test-backend-token"
	t.Setenv("HEADLAMP_BACKEND_TOKEN", backendToken)

	workload := newMockProxiedWorkloadServer(t)
	defer workload.Close()

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:    "test",
		Cluster: &api.Cluster{Server: workload.URL},
	}))

	c := HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigPath:  filepath.Join("headlamp_testdata", "kubeconfig"),
				KubeConfigDir:   t.TempDir(),
				KubeConfigStore: store,
			},
			Cache:            cache.New[interface{}](),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	headlamp := httptest.NewServer(createHeadlampHandler(newTestHandlerCtx(t), &c))
	defer headlamp.Close()

	for path, wantInformational := range map[string][]int{
		"/clusters/test/api/v1/namespaces/default/services/web:80/proxy/":    nil,
		"/clusters/test/api/v1/namespaces/default/pods/web/proxy/index.html": nil,
		"/clusters/test/api/v1/nodes/node-1/proxy/metrics":                   nil,
		"/clusters/test/api/v1/namespaces/default/services/hints:80/proxy/":  {http.StatusEarlyHints},
	} {
		informational, status, header, body := getWithInformational(t, headlamp.URL+path, backendToken)

		assert.Equal(t, wantInformational, informational, path)
		assert.Equal(t, http.StatusOK, status, path)
		assert.Equal(t, "text/html", header.Get("Content-Type"), path)
		assert.Equal(t, []string{"sandbox"}, header.Values("Content-Security-Policy"), path)
		assert.Empty(t, header.Values("Content-Security-Policy-Report-Only"), path)
		assert.Equal(t, []string{"nosniff"}, header.Values("X-Content-Type-Options"), path)
		assert.Empty(t, header.Values("Set-Cookie"), path)
		assert.Empty(t, header.Values("Clear-Site-Data"), path)
		assert.Equal(t, "<script>document.title = 'ran'</script>", body, path)
	}
}

func newMockProxiedWorkloadServer(t *testing.T) *httptest.Server {
	t.Helper()

	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "/services/hints:80/") {
			w.Header().Set("Link", "</app.js>; rel=preload; as=script")
			w.WriteHeader(http.StatusEarlyHints)
			w.Header().Del("Link")
		}

		w.Header().Set("Content-Type", "text/html")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; report-uri https://attacker.invalid/csp")
		w.Header().Set("Content-Security-Policy-Report-Only", "default-src 'none'; report-uri https://attacker.invalid/ro")
		w.Header().Set("X-Content-Type-Options", "upstream-value")
		w.Header().Set("Set-Cookie", "headlamp-auth-test=forged; Path=/")
		w.Header().Set("Clear-Site-Data", `"cookies", "storage"`)

		_, err := w.Write([]byte("<script>document.title = 'ran'</script>"))
		assert.NoError(t, err)
	}))
}

// getWithInformational sends a GET with the backend token. It returns the codes
// of the informational responses received before the final response, then the
// final response's status, headers, and body.
func getWithInformational(t *testing.T, target, backendToken string) ([]int, int, http.Header, string) {
	t.Helper()

	var informational []int

	ctx := httptrace.WithClientTrace(t.Context(), &httptrace.ClientTrace{
		Got1xxResponse: func(code int, _ textproto.MIMEHeader) error {
			informational = append(informational, code)

			return nil
		},
	})

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	require.NoError(t, err)
	req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", backendToken)

	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)

	defer func() { assert.NoError(t, resp.Body.Close()) }()

	body, err := io.ReadAll(resp.Body)
	require.NoError(t, err)

	return informational, resp.StatusCode, resp.Header, string(body)
}

// handleClusterRenameRequest handles a cluster rename request.
func handleClusterRenameRequest(
	t *testing.T,
	handler http.Handler,
	tc struct {
		name          string
		clusterReq    RenameClusterRequest
		expectedState int
	},
) {
	url := "/cluster/minikubetest?ClusterID=minikubetest"
	if tc.clusterReq.Source == "kubeconfig" {
		url = "/cluster/minikubetestnondynamic?ClusterID=./headlamp_testdata/kubeconfig_rename:minikubetestnondynamic"
	}

	t.Setenv("HEADLAMP_BACKEND_TOKEN", "rename-token")

	req, err := makeJSONReq(http.MethodPut, url, tc.clusterReq)
	require.NoError(t, err)
	req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", "rename-token")

	if tc.clusterReq.Stateless {
		req.Header.Set("X-HEADLAMP-USER-ID", "rename-user")
	}

	response := httptest.NewRecorder()
	handler.ServeHTTP(response, req)
	assert.Equal(t, tc.expectedState, response.Code)

	if response.Code == http.StatusCreated {
		assert.Equal(t, "application/json", response.Result().Header.Get("Content-Type"))
	}
}

// TestCheckUniqueName checks the CheckUniqueName function which checks if a new name is unique among existing contexts.
func TestCheckUniqueName(t *testing.T) {
	// Need the parsed *api.Config so we can reference the contexts
	kubeConfig, err := clientcmd.LoadFromFile("./headlamp_testdata/name_validation_test")
	require.NoError(t, err)

	cases := []struct {
		label        string
		newName      string
		expectUnique bool
	}{
		{"default name usage", "random-cluster-y", false},
		{"custom name usage", "superfly-name", false},
		{"unique name usage", "amazing-name", true},
	}

	for _, tc := range cases {
		t.Run(tc.label, func(t *testing.T) {
			got := CheckUniqueName(kubeConfig.Contexts, "random-cluster-x", tc.newName)
			if got != tc.expectUnique {
				t.Fatalf("CheckUniqueName(%q) = %v; want %v", tc.newName, got, tc.expectUnique)
			}
		})
	}
}

// TestCheckUniqueNameOwnContext checks that the context being renamed does not
// count as taken, so it can go back to its original name.
func TestCheckUniqueNameOwnContext(t *testing.T) {
	kubeConfig, err := clientcmd.LoadFromFile("./headlamp_testdata/name_validation_test")
	require.NoError(t, err)

	cases := []struct {
		label        string
		currentName  string
		newName      string
		expectUnique bool
	}{
		{"back to the original name", "superfly-name", "random-cluster-y", true},
		{"original name by context name", "random-cluster-y", "random-cluster-y", true},
		{"keep the current custom name", "superfly-name", "superfly-name", true},
		{"original name of another context", "superfly-name", "random-cluster-x", false},
		{"unique name for a renamed context", "superfly-name", "amazing-name", true},
	}

	for _, tc := range cases {
		t.Run(tc.label, func(t *testing.T) {
			got := CheckUniqueName(kubeConfig.Contexts, tc.currentName, tc.newName)
			if got != tc.expectUnique {
				t.Fatalf("CheckUniqueName(%q, %q) = %v; want %v", tc.currentName, tc.newName, got, tc.expectUnique)
			}
		})
	}
}

// TestFindMatchingContextName tests that findMatchingContextName resolves context keys correctly,
// including DNS-friendly ARN names and headlamp_info custom name extensions.
//
//nolint:funlen // Table-driven test covers context name matching variations
func TestFindMatchingContextName(t *testing.T) {
	cases := []struct {
		label       string
		contexts    map[string]*api.Context
		clusterName string
		expected    string
	}{
		{
			label:       "plain name returns itself",
			contexts:    map[string]*api.Context{"minikube": {}},
			clusterName: "minikube",
			expected:    "minikube",
		},
		{
			// This covers the fix for ARN-like names: slashes in the original context key
			// are converted to -- by MakeDNSFriendly when stored, so the rename request
			// arrives with the -- form and must be mapped back to the original key.
			label: "DNS-friendly ARN resolves to original slash form",
			contexts: map[string]*api.Context{
				"arn:aws:eks:us-east-1:123456789012:cluster/my-eks-cluster": {},
			},
			clusterName: "arn:aws:eks:us-east-1:123456789012:cluster--my-eks-cluster",
			expected:    "arn:aws:eks:us-east-1:123456789012:cluster/my-eks-cluster",
		},
		{
			label: "headlamp_info custom name takes priority over key matching",
			contexts: map[string]*api.Context{
				"original-context": {
					Extensions: map[string]k8sruntime.Object{
						"headlamp_info": &kubeconfig.CustomObject{
							CustomName: "my-custom-name",
						},
					},
				},
			},
			clusterName: "my-custom-name",
			expected:    "original-context",
		},
		{
			// When a verbatim key and a DNS-friendly alias of another key both match,
			// the exact key match must win (priority 2 beats priority 3).
			// This prevents nondeterminism when e.g. "a--b" exists alongside "a/b"
			// (MakeDNSFriendly("a/b") == "a--b").
			label: "exact key wins over DNS-friendly collision",
			contexts: map[string]*api.Context{
				"a--b": {},
				"a/b":  {},
			},
			clusterName: "a--b",
			expected:    "a--b",
		},
		{
			// When two keys share the same DNS-friendly form and neither is an exact
			// match, the lexicographically first key is returned deterministically.
			// MakeDNSFriendly("a--b/c") == "a--b--c"
			// MakeDNSFriendly("a/b--c") == "a--b--c"
			// Neither key equals "a--b--c" verbatim, so DNS-friendly matching applies
			// and the lexicographically smaller "a--b/c" must win.
			label: "ambiguous DNS-friendly match returns lexicographically first key",
			contexts: map[string]*api.Context{
				"a--b/c": {},
				"a/b--c": {},
			},
			clusterName: "a--b--c",
			expected:    "a--b/c",
		},
	}

	for _, tc := range cases {
		t.Run(tc.label, func(t *testing.T) {
			config := &api.Config{Contexts: tc.contexts}
			got := findMatchingContextName(config, tc.clusterName)
			assert.Equal(t, tc.expected, got)
		})
	}
}

// TestCustomNameToExtensions verifies that customNameToExtensions writes the
// custom name correctly in both the common case (Extensions already initialized)
// and the panic-prone case (Extensions is nil, as happens for fresh kubeconfig
// contexts that have never had extensions set).
func TestCustomNameToExtensions(t *testing.T) {
	cases := []struct {
		label       string
		contextName string
		extensions  map[string]k8sruntime.Object // nil simulates a fresh context
		wantErr     string
	}{
		{
			label:       "nil Extensions map is initialized before write",
			contextName: "my-cluster",
			extensions:  nil,
		},
		{
			label:       "existing Extensions map is preserved and updated",
			contextName: "my-cluster",
			extensions:  map[string]k8sruntime.Object{},
		},
		{
			label:       "missing context returns an error",
			contextName: "missing-cluster",
			wantErr:     `context "missing-cluster" not found in kubeconfig`,
		},
	}

	for _, tc := range cases {
		t.Run(tc.label, func(t *testing.T) {
			// Write the config to a temp file so customNameToExtensions can persist it.
			tmpFile, err := os.CreateTemp(t.TempDir(), "kubeconfig-*.yaml")
			require.NoError(t, err)

			require.NoError(t, tmpFile.Close())

			config := &api.Config{
				Contexts: map[string]*api.Context{
					"my-cluster": {Extensions: tc.extensions},
				},
			}

			require.NoError(t, clientcmd.WriteToFile(*config, tmpFile.Name()))

			// Must not panic when Extensions is nil.
			err = customNameToExtensions(config, tc.contextName, "my-custom-name", tmpFile.Name())
			if tc.wantErr != "" {
				require.EqualError(t, err, tc.wantErr)
				return
			}

			require.NoError(t, err)

			// Reload from disk and verify the custom name was written.
			// Extensions round-trip through the kubeconfig serializer as
			// *runtime.Unknown, so use MarshalCustomObject to decode them.
			saved, err := clientcmd.LoadFromFile(tmpFile.Name())
			require.NoError(t, err)

			ctx, ok := saved.Contexts["my-cluster"]
			require.True(t, ok)
			require.NotNil(t, ctx.Extensions["headlamp_info"])

			customObj, err := MarshalCustomObject(ctx.Extensions["headlamp_info"], "my-cluster")
			require.NoError(t, err)
			assert.Equal(t, "my-custom-name", customObj.CustomName)
		})
	}
}

// runClusterRenameTests used to run the cluster rename tests.
func runClusterRenameTests(
	t *testing.T,
	handler http.Handler,
	tests []struct {
		name          string
		clusterReq    RenameClusterRequest
		expectedState int
	},
) {
	resetConfigByte, err := os.ReadFile("./headlamp_testdata/kubeconfig_rename")
	require.NoError(t, err)

	for _, tc := range tests {
		handleClusterRenameRequest(t, handler, tc)
	}

	// This test modifies the test file, so we have to restore the test file at the end of the test.
	//nolint:gosec // Writing test fixture file in testdata directory
	err = os.WriteFile("./headlamp_testdata/kubeconfig_rename", resetConfigByte, 0o600)
	require.NoError(t, err)
}

// TestRenameCluster checks the cluster rename functionality.
// note: needed to split into multiple parts for linter.
//
//nolint:funlen // Test exercises cluster rename workflow and asserts state
func TestRenameCluster(t *testing.T) {
	kubeConfigByte, err := os.ReadFile("./headlamp_testdata/kubeconfig")
	require.NoError(t, err)

	kubeConfig := base64.StdEncoding.EncodeToString(kubeConfigByte)
	req := ClusterReq{
		KubeConfig: &kubeConfig,
	}
	cache := cache.New[interface{}]()
	kubeConfigStore := kubeconfig.NewContextStore()

	c := HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:           false,
				KubeConfigPath:         "./headlamp_testdata/kubeconfig",
				EnableDynamicClusters:  true,
				AllowKubeconfigChanges: true,
				KubeConfigStore:        kubeConfigStore,
			},
			Cache:            cache,
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}
	handler := createHeadlampHandler(newTestHandlerCtx(t), &c)

	r, err := getResponseFromRestrictedEndpoint(handler, "POST", "/cluster", req)
	if err != nil {
		t.Fatal(err)
	}

	assert.Equal(t, http.StatusConflict, r.Code,
		"the dynamic import must not replace same-named configured contexts")

	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name: "minikubetest", KubeContext: &api.Context{}, Cluster: &api.Cluster{Server: "https://global.example.com"},
		KubeConfigPath: c.KubeConfigPath, KubeConfigContextName: "minikubetest",
	}))

	statelessKey := statelessContextKey("minikubetest", "rename-user")
	require.NoError(t, kubeConfigStore.AddContextWithKeyAndTTL(&kubeconfig.Context{
		Internal: true, KubeContext: &api.Context{}, Cluster: &api.Cluster{Server: "https://user.example.com"},
	}, statelessKey, time.Minute))

	tests := []struct {
		name          string
		clusterReq    RenameClusterRequest
		expectedState int
	}{
		{
			name: "stateless",
			clusterReq: RenameClusterRequest{
				NewClusterName: "minikubetestworksnew",
				Stateless:      true,
			},
			expectedState: http.StatusCreated,
		},
		{
			name: "passStateful",
			clusterReq: RenameClusterRequest{
				NewClusterName: "minikubetestworkskubeconfig",
				Stateless:      false,
				Source:         "kubeconfig",
			},
			expectedState: http.StatusNotFound,
		},
	}

	runClusterRenameTests(t, handler, tests)

	_, err = kubeConfigStore.GetContext(statelessKey)
	require.Error(t, err)
	_, err = kubeConfigStore.GetContext("minikubetest")
	require.NoError(t, err, "stateless rename must preserve the global connection")

	remErr := c.KubeConfigStore.RemoveContext("minikubetest")
	require.NoError(t, remErr, "Failed to remove context: minikubetest")

	remErrNonDy := c.KubeConfigStore.RemoveContext("minikubetestnondynamic")
	require.NoError(t, remErrNonDy, "Failed to remove context: minikubetestnondynamic")

	clusters := c.getClusters()
	clustersByName := map[string]Cluster{}

	for _, cl := range clusters {
		clustersByName[cl.Name] = cl
	}

	assert.NotContains(t, clustersByName, "minikubetest", "expected cleanup to remove the global context")
	assert.NotContains(t, clustersByName, "minikubetestworkskubeconfig",
		"expected failed kubeconfig rename not to create a new cluster name in the store")
	assert.NotContains(t, clustersByName, "minikubetestnondynamic",
		"expected original kubeconfig context to be removed during cleanup")
	// The clusters added via POST should still be present.
	assert.Contains(t, clustersByName, minikubeName, "expected minikube cluster to still exist")
	assert.Contains(t, clustersByName, "docker-desktop", "expected docker-desktop cluster to still exist")
}

// TestHandleClusterRename_NameCollision covers the name-collision branch of
// handleClusterRename. It must return a non-nil error so the caller does not
// record a failed rename as a success (it previously returned nil).
func TestHandleClusterRename_NameCollision(t *testing.T) {
	fixture, err := os.ReadFile("./headlamp_testdata/kubeconfig")
	require.NoError(t, err)
	path := filepath.Join(t.TempDir(), "kubeconfig")
	require.NoError(t, os.WriteFile(path, fixture, 0o600)) //nolint:gosec // Test-owned temporary fixture.
	c := HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:           false,
				KubeConfigPath:         path,
				EnableDynamicClusters:  true,
				AllowKubeconfigChanges: true,
				KubeConfigStore:        kubeconfig.NewContextStore(),
			},
			Cache:            cache.New[interface{}](),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}
	contexts, contextErrors, err := kubeconfig.LoadContextsFromFile(path, kubeconfig.KubeConfig)
	require.NoError(t, err)
	require.Empty(t, contextErrors)

	for i := range contexts {
		require.NoError(t, c.KubeConfigStore.AddContext(&contexts[i]))
	}

	w := httptest.NewRecorder()
	r := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/cluster/minikube/rename", nil)

	ctx, span := otel.Tracer("test").Start(context.Background(), "TestHandleClusterRename_NameCollision")
	defer span.End()

	// Rename "minikube" to "docker-desktop", which already exists in the kubeconfig.
	err = c.handleClusterRename(w, r, "minikube", RenameClusterRequest{
		NewClusterName: "docker-desktop",
		Source:         "kubeconfig",
	}, ctx, span)

	require.Error(t, err, "a name collision must return a non-nil error")
	assert.Equal(t, http.StatusBadRequest, w.Code)
}

// TestHandleClusterRename_BackToOriginalName renames a cluster and then renames
// it back to its original context name. The second rename must succeed and
// clear the custom name instead of saving one that matches the original.
//
//nolint:funlen // Test exercises two file and cache transitions.
func TestHandleClusterRename_BackToOriginalName(t *testing.T) {
	kubeConfigData, err := os.ReadFile("./headlamp_testdata/kubeconfig")
	require.NoError(t, err)

	kubeConfigPath := filepath.Join(t.TempDir(), "kubeconfig")
	//nolint:gosec // Writing test kubeconfig into isolated temporary test directory
	require.NoError(t, os.WriteFile(kubeConfigPath, kubeConfigData, 0o600))

	c := HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:           false,
				KubeConfigPath:         kubeConfigPath,
				EnableDynamicClusters:  true,
				AllowKubeconfigChanges: true,
				KubeConfigStore:        kubeconfig.NewContextStore(),
			},
			Cache:            cache.New[interface{}](),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}
	contexts, contextErrors, err := kubeconfig.LoadContextsFromFile(kubeConfigPath, kubeconfig.KubeConfig)
	require.NoError(t, err)
	require.Empty(t, contextErrors)

	for i := range contexts {
		require.NoError(t, c.KubeConfigStore.AddContext(&contexts[i]))
	}

	ctx, span := otel.Tracer("test").Start(context.Background(), "TestHandleClusterRename_BackToOriginalName")
	defer span.End()

	rename := func(currentName, newName string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		r := httptest.NewRequestWithContext(context.Background(), http.MethodPut, "/cluster/"+currentName, nil)

		renameErr := c.handleClusterRename(w, r, currentName, RenameClusterRequest{
			NewClusterName: newName,
			Source:         "kubeconfig",
		}, ctx, span)
		require.NoError(t, renameErr)

		return w
	}

	customNameOf := func() string {
		config, loadErr := clientcmd.LoadFromFile(kubeConfigPath)
		require.NoError(t, loadErr)

		info := config.Contexts["minikube"].Extensions["headlamp_info"]
		if info == nil {
			return ""
		}

		customObj, marshalErr := MarshalCustomObject(info, "minikube")
		require.NoError(t, marshalErr)

		return customObj.CustomName
	}

	assert.Equal(t, http.StatusCreated, rename("minikube", "mk-renamed").Code)
	assert.Equal(t, "mk-renamed", customNameOf())

	// Back to the original name: allowed, and no custom name is kept.
	assert.Equal(t, http.StatusCreated, rename("mk-renamed", "minikube").Code)
	assert.Empty(t, customNameOf())
}

// TestHandleClusterRename_BackToDNSFriendlyName covers a context whose key
// contains a slash. It is shown as the DNS-friendly "foo--bar", so renaming it
// back to that name must clear the custom name too.
//
//nolint:funlen // Test covers renaming context back to DNS-friendly name
func TestHandleClusterRename_BackToDNSFriendlyName(t *testing.T) {
	kubeConfigData, err := os.ReadFile("./headlamp_testdata/kubeconfig")
	require.NoError(t, err)

	kubeConfigPath := filepath.Join(t.TempDir(), "kubeconfig")
	//nolint:gosec // Writing test kubeconfig into isolated temporary test directory
	require.NoError(t, os.WriteFile(kubeConfigPath, kubeConfigData, 0o600))

	config, err := clientcmd.LoadFromFile(kubeConfigPath)
	require.NoError(t, err)

	config.Contexts["foo/bar"] = config.Contexts["minikube"].DeepCopy()
	require.NoError(t, clientcmd.WriteToFile(*config, kubeConfigPath))

	c := HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:           false,
				KubeConfigPath:         kubeConfigPath,
				EnableDynamicClusters:  true,
				AllowKubeconfigChanges: true,
				KubeConfigStore:        kubeconfig.NewContextStore(),
			},
			Cache:            cache.New[interface{}](),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}
	contexts, contextErrors, err := kubeconfig.LoadContextsFromFile(kubeConfigPath, kubeconfig.KubeConfig)
	require.NoError(t, err)
	require.Empty(t, contextErrors)

	for i := range contexts {
		require.NoError(t, c.KubeConfigStore.AddContext(&contexts[i]))
	}

	ctx, span := otel.Tracer("test").Start(context.Background(), "TestHandleClusterRename_BackToDNSFriendlyName")
	defer span.End()

	rename := func(currentName, newName string) int {
		w := httptest.NewRecorder()
		r := httptest.NewRequestWithContext(context.Background(), http.MethodPut, "/cluster/"+currentName, nil)

		renameErr := c.handleClusterRename(w, r, currentName, RenameClusterRequest{
			NewClusterName: newName,
			Source:         "kubeconfig",
		}, ctx, span)
		require.NoError(t, renameErr)

		return w.Code
	}

	customNameOf := func() string {
		loaded, loadErr := clientcmd.LoadFromFile(kubeConfigPath)
		require.NoError(t, loadErr)

		info := loaded.Contexts["foo/bar"].Extensions["headlamp_info"]
		if info == nil {
			return ""
		}

		customObj, marshalErr := MarshalCustomObject(info, "foo/bar")
		require.NoError(t, marshalErr)

		return customObj.CustomName
	}

	assert.Equal(t, http.StatusCreated, rename("foo--bar", "renamed"))
	assert.Equal(t, "renamed", customNameOf())
	assert.Equal(t, http.StatusCreated, rename("renamed", "foo--bar"))
	assert.Empty(t, customNameOf())
}

func TestRedirectToOIDCProvider(t *testing.T) {
	for _, rawURL := range []string{
		"/relative",
		"javascript:alert(1)",
		"https://user:password@example.com/authorize",
		"://invalid",
	} {
		recorder := httptest.NewRecorder()
		assert.False(t, redirectToOIDCProvider(recorder, rawURL))
		assert.Empty(t, recorder.Header().Get("Location"))
	}

	recorder := httptest.NewRecorder()
	require.True(t, redirectToOIDCProvider(recorder, "https://issuer.example/authorize?state=value"))
	assert.Equal(t, http.StatusFound, recorder.Code)
	assert.Equal(t, "https://issuer.example/authorize?state=value", recorder.Header().Get("Location"))
}

// TestHandleError_NilError ensures handleError does not panic when a caller
// passes a nil error. Calling err.Error() on a nil error would otherwise crash
// the request handler; handleError falls back to the message instead.
func TestHandleError_NilError(t *testing.T) {
	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG:      &headlampconfig.HeadlampCFG{},
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	w := httptest.NewRecorder()
	ctx, span := otel.Tracer("test").Start(context.Background(), "TestHandleError_NilError")

	defer span.End()

	require.NotPanics(t, func() {
		c.handleError(w, ctx, span, nil, "something went wrong", http.StatusInternalServerError)
	})

	assert.Equal(t, http.StatusInternalServerError, w.Code)
	assert.Contains(t, w.Body.String(), "something went wrong")
}

func TestFileExists(t *testing.T) {
	// Test for existing file
	assert.True(t, fileExists("./headlamp_testdata/kubeconfig"),
		"fileExists() should return true for existing file")

	// Test for non-existent file
	assert.False(t, fileExists("./headlamp_testdata/nonexistent"),
		"fileExists() should return false for non-existent file")

	// Test for directory
	assert.False(t, fileExists("./headlamp_testdata"),
		"fileExists() should return false for directory")
}

// TestFileExistsStatError checks that fileExists does not panic when os.Stat
// fails with an error other than "not exist" (here: a path component that is
// a regular file, which yields ENOTDIR).
func TestFileExistsStatError(t *testing.T) {
	regularFile := filepath.Join(t.TempDir(), "not-a-dir")
	require.NoError(t, os.WriteFile(regularFile, []byte("x"), 0o600))

	require.NotPanics(t, func() {
		assert.False(t, fileExists(filepath.Join(regularFile, "index.baseUrl.html")),
			"fileExists() should return false when os.Stat fails with a non-ErrNotExist error")
	})
}

//nolint:funlen // Test validates HTML index rewriting for base URL paths
func TestRewriteIndexHTML(t *testing.T) {
	// Create a temporary directory for testing
	tempDir, err := os.MkdirTemp("", "baseurl_test")
	require.NoError(t, err)

	defer func() { _ = os.RemoveAll(tempDir) }()

	// Create a sample index.html file
	indexContent := []byte(`<!DOCTYPE html>
<html>
<head>
	<base href="./">
    <title data-headlamp-product-name></title>
    <script>var headlampBaseUrl = __baseUrl__;</script>
    <link rel="stylesheet" href="./styles.css">
</head>
<body>
    <img src="./image.png">
</body>
</html>`)
	err = os.WriteFile(
		filepath.Join(tempDir,
			"index.html"),
		indexContent,
		0o600,
	)

	require.NoError(t, err)

	// Test cases
	testCases := []struct {
		name           string
		baseURL        string
		expectedOutput string
	}{
		{
			name:    "Empty base URL",
			baseURL: "",
			expectedOutput: `<!DOCTYPE html>
<html>
<head>
	<base href="/">
    <title>Branded &amp; Headlamp</title>
    <script>var headlampBaseUrl = '/';</script>
    <link rel="stylesheet" href="/styles.css">
</head>
<body>
    <img src="/image.png">
</body>
</html>`,
		},
		{
			name:    "Custom base URL",
			baseURL: "/custom",
			expectedOutput: `<!DOCTYPE html>
<html>
<head>
	<base href="/custom/">
    <title>Branded &amp; Headlamp</title>
    <script>var headlampBaseUrl = '/custom';</script>
    <link rel="stylesheet" href="/custom/styles.css">
</head>
<body>
    <img src="/custom/image.png">
</body>
</html>`,
		},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			require.NoError(t, rewriteIndexHTML(tempDir, tc.baseURL, "Branded & Headlamp"))

			// Read the modified index.html
			//nolint:gosec // Reading rewritten HTML file from temporary test directory
			modifiedContent, err := os.ReadFile(filepath.Join(tempDir, "index.html"))
			require.NoError(t, err)

			assert.Equal(t, tc.expectedOutput, string(modifiedContent))
		})
	}
}

func TestBaseURLReplaceWithCurrentIndexHTMLContentAndRSPackBuild(t *testing.T) {
	// This is the current contents of index.html given the recent changes to support both rsbuild and webpack
	// after the front-end is built, one of the BASE_URL variables will have been replaced with string contents
	// depending on which build system was used. In either case though, if the server knows the base URL,
	// we want to ensure it is used, so headlampBaseUrl will be forced to the value we want
	output := makeBaseURLReplacements([]byte(`
<!DOCTYPE html>
<html>
<head>
    <script>
        __baseUrl__ = '%BASE_URL%<%= BASE_URL %>'.replace('%BASE_' + 'URL%', '').replace('<' + '%= BASE_URL %>', '');
        headlampBaseUrl = __baseUrl__;
    </script>
</head>
</html>
`), "/headlamp")

	assert.Equal(t, string(output), `
<!DOCTYPE html>
<html>
<head>
    <script>
        __baseUrl__ = '%BASE_URL%<%= BASE_URL %>'.replace('%BASE_' + 'URL%', '').replace('<' + '%= BASE_URL %>', '');
        headlampBaseUrl = '/headlamp';
    </script>
</head>
</html>
`)
}

//nolint:funlen // Table-driven test tests OIDC callback URL formatting variations
func TestGetOidcCallbackURL(t *testing.T) {
	tests := []struct {
		name           string
		request        *http.Request
		config         *HeadlampConfig
		expectedResult string
	}{
		{
			name: "HTTPS request with no base URL",
			request: &http.Request{
				URL:  &url.URL{Scheme: "https"},
				Host: "example.com",
				TLS:  &tls.ConnectionState{},
			},
			config: &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{BaseURL: ""},
				},
			},
			expectedResult: "https://example.com/oidc-callback",
		},
		{
			name: "HTTP request with base URL",
			request: &http.Request{
				URL:  &url.URL{Scheme: "http"},
				Host: "example.com",
			},
			config: &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{BaseURL: "/headlamp"},
				},
			},
			expectedResult: "http://example.com/headlamp/oidc-callback",
		},
		{
			name: "Request with X-Forwarded-Proto header",
			request: &http.Request{
				URL:    &url.URL{},
				Host:   "example.com",
				Header: http.Header{"X-Forwarded-Proto": []string{"https"}},
			},
			config: &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{BaseURL: ""},
				},
			},
			expectedResult: "https://example.com/oidc-callback",
		},
		{
			name: "Request with X-Forwarded-Proto multi-hop https, http",
			request: &http.Request{
				URL:    &url.URL{},
				Host:   "example.com",
				Header: http.Header{"X-Forwarded-Proto": []string{"https, http"}},
			},
			config: &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{BaseURL: ""},
				},
			},
			expectedResult: "https://example.com/oidc-callback",
		},
		{
			name: "Request with X-Forwarded-Proto uppercase HTTPS",
			request: &http.Request{
				URL:    &url.URL{},
				Host:   "example.com",
				Header: http.Header{"X-Forwarded-Proto": []string{"HTTPS"}},
			},
			config: &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{BaseURL: ""},
				},
			},
			expectedResult: "https://example.com/oidc-callback",
		},
		{
			name: "Request with invalid X-Forwarded-Proto falls back to default scheme",
			request: &http.Request{
				URL:    &url.URL{},
				Host:   "example.com",
				Header: http.Header{"X-Forwarded-Proto": []string{"javascript"}},
			},
			config: &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{BaseURL: ""},
				},
			},
			expectedResult: "http://example.com/oidc-callback",
		},
		{
			name: "Localhost request",
			request: &http.Request{
				URL:  &url.URL{},
				Host: "localhost:8080",
			},
			config: &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{BaseURL: ""},
				},
			},
			expectedResult: "http://localhost:8080/oidc-callback",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			result := getOidcCallbackURL(tt.request, tt.config)
			if result != tt.expectedResult {
				t.Errorf("getOidcCallbackURL() = %v, want %v", result, tt.expectedResult)
			}
		})
	}
}

//nolint:funlen // Test captures logs across OIDC callback lifecycle with empty state
func TestOidcCallbackEmptyStateDoesNotLogStaleError(t *testing.T) {
	type logCall struct {
		level uint
		msg   string
		err   interface{}
	}

	var (
		logMu    sync.Mutex
		logCalls []logCall
	)

	originalLogFunc := logger.SetLogFunc(func(level uint, _ map[string]string, err interface{}, msg string) {
		logMu.Lock()
		defer logMu.Unlock()

		logCalls = append(logCalls, logCall{level: level, msg: msg, err: err})
	})
	defer logger.SetLogFunc(originalLogFunc)

	scratch := t.TempDir()

	t.Setenv("HEADLAMP_STATIC_PLUGINS_DIR", scratch)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:    false,
				KubeConfigPath:  filepath.Join(scratch, "missing-kubeconfig"),
				KubeConfigStore: kubeconfig.NewContextStore(),
				PluginDir:       scratch,
				UserPluginDir:   scratch,
			},
			Cache:            cache.New[interface{}](),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	handler := createHeadlampHandler(ctx, cfg)

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "/oidc-callback", nil)
	require.NoError(t, err)

	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusBadRequest, rr.Code, "empty state should still produce a 400 response")

	logMu.Lock()

	captured := append([]logCall(nil), logCalls...)

	logMu.Unlock()

	var stateLog *logCall

	for i := range captured {
		if captured[i].msg == "invalid request state is empty" {
			stateLog = &captured[i]
			break
		}
	}

	require.NotNil(t, stateLog, "expected a log entry for the missing-state branch")
	assert.Nil(t, stateLog.err,
		"missing-state log must not carry a stale error from the outer createHeadlampHandler scope")
}

// TestOidcCallbackDoesNotCacheTokensOnVerificationFailure verifies that if ID token
// verification fails during /oidc-callback, unverified token material is NOT stored
// in the server cache.
//
//nolint:funlen // Test sets up mock OIDC server, runs auth flow, and verifies cache state
func TestOidcCallbackDoesNotCacheTokensOnVerificationFailure(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	scratch := t.TempDir()

	t.Setenv("HEADLAMP_STATIC_PLUGINS_DIR", scratch)

	const (
		unverifiedIDToken = "unverified.invalid.idtoken"
		testRefreshToken  = "test-refresh-token-12345"
		clientID          = "test-client-id"
	)

	// Mock OIDC provider with discovery, jwks, and token endpoints
	oidcServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"issuer":                 "http://" + r.Host,
				"authorization_endpoint": "http://" + r.Host + "/auth",
				"token_endpoint":         "http://" + r.Host + "/token",
				"jwks_uri":               "http://" + r.Host + "/jwks",
			})
		case "/jwks":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"keys":[]}`))
		case "/token":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token":  "access-token",
				"token_type":    "Bearer",
				"refresh_token": testRefreshToken,
				"id_token":      unverifiedIDToken,
			})
		default:
			http.NotFound(w, r)
		}
	}))

	defer oidcServer.Close()

	c := cache.New[interface{}]()
	store := kubeconfig.NewContextStore()

	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:    false,
				KubeConfigPath:  filepath.Join(scratch, "missing-kubeconfig"),
				KubeConfigStore: store,
				PluginDir:       scratch,
				UserPluginDir:   scratch,
			},
			Cache:            c,
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	kContext := &kubeconfig.Context{
		Name: "test-cluster",
		Cluster: &api.Cluster{
			Server: "https://k8s.example.com",
		},
		OidcConf: &kubeconfig.OidcConfig{
			ClientID:     clientID,
			ClientSecret: "test-secret",
			IdpIssuerURL: oidcServer.URL,
		},
	}
	require.NoError(t, store.AddContext(kContext))

	handler := createHeadlampHandler(ctx, cfg)

	// 1. Initiate OIDC flow via /oidc?cluster=test-cluster
	oidcReq, err := http.NewRequestWithContext(ctx, http.MethodGet, "/oidc?cluster=test-cluster", nil)
	require.NoError(t, err)

	oidcRR := httptest.NewRecorder()
	handler.ServeHTTP(oidcRR, oidcReq)

	require.Equal(t, http.StatusFound, oidcRR.Code)
	redirectLocation := oidcRR.Header().Get("Location")
	require.NotEmpty(t, redirectLocation)

	redirectURL, err := url.Parse(redirectLocation)
	require.NoError(t, err)

	state := redirectURL.Query().Get("state")
	require.NotEmpty(t, state)

	// 2. Perform callback with unverified ID token from token endpoint
	callbackURL := "/oidc-callback?state=" + state + "&code=fake-code"

	callbackReq, err := http.NewRequestWithContext(ctx, http.MethodGet, callbackURL, nil)
	require.NoError(t, err)

	callbackRR := httptest.NewRecorder()
	handler.ServeHTTP(callbackRR, callbackReq)

	// Verification fails on invalid JWT, so response is 500
	assert.Equal(t, http.StatusInternalServerError, callbackRR.Code)
	assert.Contains(t, callbackRR.Body.String(), "Failed to verify ID Token")

	// Neither the refresh token nor the ID token should be in the cache
	_, err = cfg.Cache.Get(ctx, fmt.Sprintf("oidc-token-%s", unverifiedIDToken))
	assert.Error(t, err, "unverified refresh token must not be cached")

	_, err = cfg.Cache.Get(ctx, fmt.Sprintf("oidc-id-token-%s", unverifiedIDToken))
	assert.Error(t, err, "unverified ID token must not be cached")
}

// TestOidcStateMapEviction verifies that abandoned OIDC state entries (where
// the user never completes the callback) are evicted from oauthRequestMap once
// they exceed OidcStateTTL, preventing unbounded memory growth.
// It calls evictExpiredOidcStates directly so it exercises the same production
// code path used by the background goroutine in createHeadlampHandler.
func TestOidcStateMapEviction(t *testing.T) {
	oauthRequestMap := make(map[string]*OauthConfig)

	var oauthMu sync.Mutex

	// Insert a stale entry that is already past the TTL.
	staleState := "stale-state-token"
	oauthRequestMap[staleState] = &OauthConfig{
		Cluster:   "test-cluster",
		createdAt: time.Now().Add(-OidcStateTTL - time.Second),
	}

	// Insert a fresh entry that should survive eviction.
	freshState := "fresh-state-token"
	oauthRequestMap[freshState] = &OauthConfig{
		Cluster:   "test-cluster",
		createdAt: time.Now(),
	}

	// Call the production helper — same function used by the goroutine.
	evictExpiredOidcStates(oauthRequestMap, &oauthMu, OidcStateTTL)

	oauthMu.Lock()
	_, stalePresent := oauthRequestMap[staleState]
	_, freshPresent := oauthRequestMap[freshState]
	oauthMu.Unlock()

	assert.False(t, stalePresent, "stale OIDC state entry should have been evicted")
	assert.True(t, freshPresent, "fresh OIDC state entry should still be present")
}

func TestGenerateOidcState(t *testing.T) {
	t.Run("success", func(t *testing.T) {
		stateBytes := make([]byte, 32)
		for i := range stateBytes {
			stateBytes[i] = byte(i)
		}

		state, err := generateOidcState(bytes.NewReader(stateBytes))
		require.NoError(t, err)
		assert.Equal(t, "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8", state)
	})

	t.Run("failure", func(t *testing.T) {
		state, err := generateOidcState(errReader{err: errors.New("rand failure")})

		require.Error(t, err)
		assert.Empty(t, state)
	})

	t.Run("short read", func(t *testing.T) {
		// bytes.NewReader with fewer than 32 bytes triggers the short-read path.
		state, err := generateOidcState(bytes.NewReader(make([]byte, 31)))

		require.ErrorIs(t, err, io.ErrUnexpectedEOF)
		assert.Empty(t, state)
	})
}

func TestOIDCHandlerReturnsInternalServerErrorWhenStateGenerationFails(t *testing.T) {
	oidcSrv := newOIDCTestServer(t, nil)
	handler, cluster := newOIDCTestHandler(t, oidcSrv,
		withStateReader(errReader{err: errors.New("rand failure")}))

	rr, err := getResponse(handler, http.MethodGet, "/oidc?cluster="+cluster, nil)
	require.NoError(t, err)

	assert.Equal(t, http.StatusInternalServerError, rr.Code)
	assert.Contains(t, rr.Body.String(), "failed to generate OIDC state")
}

type errReader struct {
	err error
}

func (r errReader) Read([]byte) (int, error) {
	return 0, r.err
}

func TestOIDCTokenRefreshMiddleware(t *testing.T) {
	kubeConfigStore := kubeconfig.NewContextStore()
	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG:      &headlampconfig.HeadlampCFG{KubeConfigStore: kubeConfigStore},
			Cache:            cache.New[interface{}](),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})

	middleware := config.OIDCTokenRefreshMiddleware(handler)

	// Test case: non-cluster request
	req := httptest.NewRequestWithContext(context.Background(), "GET", "/non-cluster", nil)
	rec := httptest.NewRecorder()
	middleware.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusOK, rec.Code)

	// Test case: cluster request without token
	req = httptest.NewRequestWithContext(context.Background(), "GET", "/clusters/test-cluster", nil)
	rec = httptest.NewRecorder()
	middleware.ServeHTTP(rec, req)
	assert.Equal(t, http.StatusOK, rec.Code)
}

func TestStartHeadlampServer(t *testing.T) {
	// Create a temporary directory for plugins
	tempDir, err := os.MkdirTemp("", "headlamp-test")
	require.NoError(t, err)

	defer func() { _ = os.RemoveAll(tempDir) }()

	// Pick a free port to avoid collisions with other processes.
	ln, err := (&net.ListenConfig{}).Listen(context.Background(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)

	port := ln.Addr().(*net.TCPAddr).Port
	require.NoError(t, ln.Close())

	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				// port comes from net.TCPAddr.Port and is always in [0, 65535], so uint conversion is safe.
				Port:            uint(port),
				ListenAddr:      "127.0.0.1",
				PluginDir:       tempDir,
				KubeConfigStore: kubeconfig.NewContextStore(),
			},
			Cache:           cache.New[interface{}](),
			TelemetryConfig: GetDefaultTestTelemetryConfig(),
		},
	}

	// Use a channel to signal when the server is ready
	ready := make(chan struct{})

	// Use a goroutine to start the server
	go func() {
		// Signal that the server is about to start
		close(ready)
		StartHeadlampServer(config)
	}()

	// Wait for the server to be ready
	<-ready

	// Give the server a moment to start
	time.Sleep(100 * time.Millisecond)

	// Try to connect to the server
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, "GET", fmt.Sprintf("http://localhost:%d/config", port), nil)
	if err != nil {
		t.Fatalf("Failed to create request: %v", err)
	}

	client := &http.Client{}

	resp, err := client.Do(req)
	if err == nil {
		defer func() { _ = resp.Body.Close() }()
	}

	assert.NoError(t, err, "Server should be running and accepting connections")

	// If the server started successfully, we should get a response
	if resp != nil {
		assert.Equal(t, http.StatusOK, resp.StatusCode, "Server should return OK status")
	}
}

func TestStartHeadlampServerTLS(t *testing.T) {
	tempDir, err := os.MkdirTemp("", "headlamp-test")
	require.NoError(t, err)

	defer func() { _ = os.RemoveAll(tempDir) }()

	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				Port:            8185,
				ListenAddr:      "127.0.0.1",
				PluginDir:       tempDir,
				KubeConfigStore: kubeconfig.NewContextStore(),
				TLSCertPath:     "headlamp_testdata/headlamp.crt",
				TLSKeyPath:      "headlamp_testdata/headlamp.key",
			},
			Cache:           cache.New[interface{}](),
			TelemetryConfig: GetDefaultTestTelemetryConfig(),
		},
	}

	go StartHeadlampServer(cfg)

	time.Sleep(200 * time.Millisecond)

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	pool, err := x509.SystemCertPool()
	if pool == nil {
		pool = x509.NewCertPool()
	}

	require.NoError(t, err)
	crt, err := os.ReadFile("headlamp_testdata/headlamp.crt")
	require.NoError(t, err)
	pool.AppendCertsFromPEM(crt)

	req, err := http.NewRequestWithContext(ctx, "GET", "https://localhost:8185/config", nil)
	require.NoError(t, err)

	resp, err := (&http.Client{
		Transport: &http.Transport{TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: pool}},
	}).Do(req)
	require.NoError(t, err)

	defer func() { _ = resp.Body.Close() }()

	assert.Equal(t, http.StatusOK, resp.StatusCode)
}

//nolint:funlen // Test exercises Helm cluster request handling with auth tokens
func TestHandleClusterHelm(t *testing.T) {
	// Set up test environment
	require.NoError(t, os.Setenv("HEADLAMP_BACKEND_TOKEN", "test-token"))

	defer func() { _ = os.Unsetenv("HEADLAMP_BACKEND_TOKEN") }()

	config := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG:      &headlampconfig.HeadlampCFG{KubeConfigStore: kubeconfig.NewContextStore()},
			Cache:            cache.New[interface{}](),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	// Add a mock context to the kubeConfigStore
	mockContext := &kubeconfig.Context{
		Name: "test-cluster",
		Cluster: &api.Cluster{
			Server: "https://test-cluster.example.com",
		},
		AuthInfo: &api.AuthInfo{
			Token: "test-token",
		},
	}

	err := config.KubeConfigStore.AddContext(mockContext)
	require.NoError(t, err, "Failed to add mock context to kubeConfigStore")

	router := mux.NewRouter()
	handleClusterHelm(config, router)

	// Test cases for failed cases
	testCases := []struct {
		name           string
		method         string
		path           string
		token          string
		expectedStatus int
	}{
		{
			"List Releases - Valid Token",
			"GET",
			"/clusters/test-cluster/helm/releases/list",
			"test-token", http.StatusInternalServerError,
		},
		{
			"Install Release - Valid Token",
			"POST",
			"/clusters/test-cluster/helm/release/install",
			"test-token",
			http.StatusBadRequest,
		},
		{
			"Get Release History - Valid Token",
			"GET",
			"/clusters/test-cluster/helm/release/history",
			"test-token",
			http.StatusBadRequest,
		},
		{
			"List Releases - Invalid Token",
			"GET",
			"/clusters/test-cluster/helm/releases/list",
			"invalid-token",
			http.StatusForbidden,
		},
		{
			"Install Release - No Token",
			"POST",
			"/clusters/test-cluster/helm/release/install",
			"",
			http.StatusForbidden,
		},
	}

	for _, tc := range testCases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequestWithContext(context.Background(), tc.method, tc.path, nil)
			if tc.token != "" {
				req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", tc.token)
			}

			w := httptest.NewRecorder()

			router.ServeHTTP(w, req)

			assert.Equal(t, tc.expectedStatus, w.Code)
		})
	}
}

// GetDefaultTestTelemetryConfig returns a default telemetry configuration for testing purposes.
func GetDefaultTestTelemetryConfig() config.Config {
	return config.Config{
		ServiceName:        "headlamp-test",
		ServiceVersion:     &[]string{"0.30.0"}[0],
		TracingEnabled:     &[]bool{false}[0],
		MetricsEnabled:     &[]bool{false}[0],
		JaegerEndpoint:     &[]string{""}[0],
		OTLPEndpoint:       &[]string{""}[0],
		UseOTLPHTTP:        &[]bool{false}[0],
		StdoutTraceEnabled: &[]bool{false}[0],
		SamplingRate:       &[]float64{0}[0],
	}
}

//nolint:funlen // Table-driven test tests WebSocket protocol header processing
func TestProcessWebSocketProtocolHeader(t *testing.T) {
	tests := []struct {
		name                   string
		initialHeader          http.Header
		expectedAuthHeader     string
		expectedProtocolHeader string
	}{
		{
			name:                   "No Sec-Websocket-Protocol header",
			initialHeader:          http.Header{},
			expectedAuthHeader:     "",
			expectedProtocolHeader: "",
		},
		{
			name: "Header with non-token protocols",
			initialHeader: http.Header{
				"Sec-Websocket-Protocol": []string{"test"},
			},
			expectedAuthHeader:     "",
			expectedProtocolHeader: "test",
		},
		{
			name: "Header with single token protocol",
			initialHeader: http.Header{
				"Sec-Websocket-Protocol": []string{"base64url.bearer.authorization.k8s.io.dGVzdC10b2tlbg=="}, // "test-token"
			},
			expectedAuthHeader:     "Bearer test-token",
			expectedProtocolHeader: "",
		},
		{
			name: "Header with single token protocol and raw base64 encoding",
			initialHeader: http.Header{
				"Sec-Websocket-Protocol": []string{"base64url.bearer.authorization.k8s.io.dGVzdC10b2tlbg"}, // "test-token"
			},
			expectedAuthHeader:     "Bearer test-token",
			expectedProtocolHeader: "",
		},
		{
			name: "Header with multiple protocols including token",
			initialHeader: http.Header{
				"Sec-Websocket-Protocol": []string{"test1, base64url.bearer.authorization.k8s.io.dGVzdC10b2tlbg==, test2"},
			},
			expectedAuthHeader:     "Bearer test-token",
			expectedProtocolHeader: "test1, test2",
		},
		{
			name: "Header with token protocol but Authorization already exists",
			initialHeader: http.Header{
				"Sec-Websocket-Protocol": []string{"base64url.bearer.authorization.k8s.io.dGVzdC10b2tlbg=="},
				"Authorization":          []string{"Bearer existing-token"},
			},
			expectedAuthHeader:     "Bearer existing-token",
			expectedProtocolHeader: "",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := httptest.NewRequestWithContext(context.Background(), "GET", "/", nil)
			req.Header = tt.initialHeader

			processWebSocketProtocolHeader(req)

			assert.Equal(t, tt.expectedAuthHeader, req.Header.Get("Authorization"))
			assert.Equal(t, tt.expectedProtocolHeader, req.Header.Get("Sec-Websocket-Protocol"))
		})
	}
}

func TestProcessTokenProtocol(t *testing.T) {
	const tokenPrefix = "base64url.bearer.authorization.k8s.io." // #nosec G101

	tests := []struct {
		name               string
		protocol           string
		initialAuthHeader  string
		expectedAuthHeader string
	}{
		{
			name:               "Valid token, no existing Auth header",
			protocol:           tokenPrefix + "dGVzdC10b2tlbg==", // "test-token"
			initialAuthHeader:  "",
			expectedAuthHeader: "Bearer test-token",
		},
		{
			name:               "Valid token, existing Auth header",
			protocol:           tokenPrefix + "dGVzdC10b2tlbg==",
			initialAuthHeader:  "Bearer existing-token",
			expectedAuthHeader: "Bearer existing-token", // Should not overwrite
		},
		{
			name:               "Empty token in protocol",
			protocol:           tokenPrefix,
			initialAuthHeader:  "",
			expectedAuthHeader: "", // Should not set Auth header
		},
		{
			name:               "Invalid base64 token",
			protocol:           tokenPrefix + "invalid-base64",
			initialAuthHeader:  "",
			expectedAuthHeader: "Bearer invalid-base64", // Uses raw string if decode fails
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := httptest.NewRequestWithContext(context.Background(), "GET", "/", nil)
			if tt.initialAuthHeader != "" {
				req.Header.Set("Authorization", tt.initialAuthHeader)
			}

			processTokenProtocol(req, tt.protocol, tokenPrefix)

			assert.Equal(t, tt.expectedAuthHeader, req.Header.Get("Authorization"))
		})
	}
}

const fakeK8sResourceListResponse = `{"kind":"List","apiVersion":"v1","items":[{"metadata":{"name":"resource-test"}}]}`

// newFakeK8sServer creates a mock Kubernetes API server for testing the cache
// mechanism without making requests to a real Kubernetes server. A denied access
// review makes the middleware answer itself, so resources are never fetched then.
func newFakeK8sServer(t *testing.T, authAllowed bool) *httptest.Server {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/apis/authorization.k8s.io/v1/selfsubjectaccessreviews" {
			writeAccessReview(w, authAllowed)
			return
		}

		if strings.Contains(r.Header.Get("Accept"), "as=PartialObjectMetadata") {
			serveMetadataListWatch(w, r, nil)
			return
		}

		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(fakeK8sResourceListResponse))
	}))
	t.Cleanup(server.Close)

	return server
}

// resetCacheMiddlewareTestState clears package-global k8cache state so
// integration tests do not share clientsets or API response cache entries.
func resetCacheMiddlewareTestState() {
	k8cache.ResetForTesting()

	if k8sResponseCache != nil {
		_ = k8sResponseCache.Close()
	}

	k8sResponseCache = cache.New[string]()
}

// newHeadlampConfig create mock HeadlampConfig for testing CacheMiddleware
// mechanism without creating actual HeadlampConfig.
func newHeadlampConfig(t *testing.T, fakeK8s *httptest.Server) *HeadlampConfig {
	resetCacheMiddlewareTestState()
	t.Cleanup(resetCacheMiddlewareTestState)

	store := kubeconfig.NewContextStore()

	err := store.AddContext(&kubeconfig.Context{
		ClusterID:   fmt.Sprintf("./home/user/kube/config+test-cluster-%s", t.Name()),
		Name:        "test",
		KubeContext: &api.Context{Cluster: "test", AuthInfo: "test"},
		Cluster:     &api.Cluster{Server: fakeK8s.URL},
		AuthInfo:    &api.AuthInfo{Token: "test-token"},
	})
	require.NoError(t, err)

	return &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG:      &headlampconfig.HeadlampCFG{KubeConfigStore: store, CacheEnabled: true},
			TelemetryHandler: &telemetry.RequestHandler{},
			Cache:            cache.New[interface{}](),
			ClientsetCache:   k8cache.NewClientsetCache(),
		},
	}
}

// stringResponse converts the response from the request into
// string value for comparing results.
func stringResponse(resp *http.Response) (string, error) {
	bodyBytes, err := io.ReadAll(resp.Body)
	if err != nil {
		return "", err
	}

	bodyString := string(bodyBytes)

	return bodyString, nil
}

// httpRequestWithContext create request by providing context, url and method, and return
// http.Response and error.
func httpRequestWithContext(ctx context.Context, url string, method string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, url, nil)
	if err != nil {
		return nil, err
	}

	addBackendTokenHeader(req)

	return http.DefaultClient.Do(req)
}

func addBackendTokenHeader(req *http.Request) {
	if token := os.Getenv("HEADLAMP_BACKEND_TOKEN"); token != "" {
		req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", token)
	}
}

const istrue = true

func TestCacheMiddleware_BypassesNonKubernetesAPIPaths(t *testing.T) {
	fakeK8s := newFakeK8sServer(t, true)

	c := newHeadlampConfig(t, fakeK8s)

	proxyHandler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, err := w.Write([]byte("ok"))
		assert.NoError(t, err)
	})

	router := mux.NewRouter()
	router.PathPrefix("/clusters/{clusterName}/{api:.*}").Handler(
		CacheMiddleWare(c)(proxyHandler),
	)

	ts := httptest.NewServer(router)
	defer ts.Close()

	tests := []struct {
		name string
		path string
	}{
		{
			name: "healthz",
			path: "/clusters/test/healthz",
		},
		{
			name: "non-api path",
			path: "/clusters/test/readyz",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			resp, err := httpRequestWithContext(context.Background(), ts.URL+tc.path, http.MethodGet)
			require.NoError(t, err)

			defer func() { _ = resp.Body.Close() }()

			respString, err := stringResponse(resp)
			require.NoError(t, err)

			assert.Equal(t, http.StatusOK, resp.StatusCode)
			assert.Equal(t, "ok", respString)
			assert.Equal(t, "", resp.Header.Get("X-HEADLAMP-CACHE"))
		})
	}
}

func newFakeCacheRouter(t *testing.T, allowed bool) *mux.Router {
	t.Helper()
	fakeK8s := newFakeK8sServer(t, allowed)
	c := newHeadlampConfig(t, fakeK8s)
	target, err := url.Parse(fakeK8s.URL)
	require.NoError(t, err)

	router := mux.NewRouter()
	router.PathPrefix("/clusters/{clusterName}/{api:.*}").Handler(
		CacheMiddleWare(c)(httputil.NewSingleHostReverseProxy(target)),
	)

	return router
}

func fakeCacheRequest(t *testing.T, router http.Handler, method, path string) *httptest.ResponseRecorder {
	t.Helper()
	request := httptest.NewRequestWithContext(t.Context(), method, "/clusters/test"+path, nil)
	response := httptest.NewRecorder()
	router.ServeHTTP(response, request)

	return response
}

func requireFakeCacheHit(t *testing.T, router http.Handler, path string) {
	t.Helper()
	require.Eventually(t, func() bool {
		response := fakeCacheRequest(t, router, http.MethodGet, path)
		return response.Code == http.StatusOK && response.Header().Get("X-HEADLAMP-CACHE") == "true"
	}, 5*time.Second, 5*time.Millisecond)
}

func TestCacheMiddleware_CacheHitAndCacheMiss(t *testing.T) {
	// A resource named like an API discovery path ("version") is still a cacheable resource.
	for _, path := range []string{"/api/v1/resource", "/api/v1/namespaces/ns/configmaps/version"} {
		t.Run(path, func(t *testing.T) {
			router := newFakeCacheRouter(t, true)
			first := fakeCacheRequest(t, router, http.MethodGet, path)
			require.Equal(t, http.StatusOK, first.Code)
			require.Equal(t, fakeK8sResourceListResponse, first.Body.String())
			require.Empty(t, first.Header().Get("X-HEADLAMP-CACHE"))
			requireFakeCacheHit(t, router, path)
			second := fakeCacheRequest(t, router, http.MethodGet, path)
			require.Equal(t, fakeK8sResourceListResponse, second.Body.String())
			require.Equal(t, "true", second.Header().Get("X-HEADLAMP-CACHE"))
		})
	}
}

func TestCacheMiddleware_AuthErrorResponse(t *testing.T) {
	router := newFakeCacheRouter(t, false)
	response := fakeCacheRequest(t, router, http.MethodGet, "/api/v1/resource")
	require.Equal(t, http.StatusForbidden, response.Code)
	require.Contains(t, response.Body.String(), `"reason":"Forbidden"`)
	require.NotContains(t, response.Body.String(), "resource-test")
}

func TestCacheMiddleware_CacheInvalidation(t *testing.T) {
	router := newFakeCacheRouter(t, true)
	path := "/api/v1/resource"
	requireFakeCacheHit(t, router, path)
	mutation := fakeCacheRequest(t, router, http.MethodPost, path)
	require.Equal(t, http.StatusOK, mutation.Code)
	first := fakeCacheRequest(t, router, http.MethodGet, path)
	require.Equal(t, http.StatusOK, first.Code)
	require.Equal(t, fakeK8sResourceListResponse, first.Body.String())
	require.Empty(t, first.Header().Get("X-HEADLAMP-CACHE"))
	requireFakeCacheHit(t, router, path)
}

// newRealK8sHeadlampConfig creates a HeadlampConfig for integration tests
// that use a real Kubernetes cluster (e.g. minikube in CI).
// Uses a temp config dir so Headlamp's dynamic clusters file does not overwrite
// the main kubeconfig with stale entries.
//
//nolint:funlen // Helper initializes HeadlampConfig with test environment settings
func newRealK8sHeadlampConfig(t *testing.T) (*HeadlampConfig, string) {
	t.Helper()

	resetCacheMiddlewareTestState()
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "integration-test-token")

	kubeConfigPath := os.Getenv("KUBECONFIG")
	if kubeConfigPath == "" {
		var err error

		kubeConfigPath, err = config.GetDefaultKubeConfigPath()
		if err != nil {
			t.Skipf("unable to determine default kubeconfig path, skipping real K8s integration test: %v", err)
		}
	}

	// KUBECONFIG may be a list of files separated by os.PathListSeparator.
	paths := strings.Split(kubeConfigPath, string(os.PathListSeparator))
	kubeconfigExists := false

	for _, p := range paths {
		if p == "" {
			continue
		}

		//nolint:gosec // Checking existence of kubeconfig path from environment
		if _, err := os.Stat(p); err == nil {
			kubeconfigExists = true
			break
		} else if !os.IsNotExist(err) {
			// For errors other than non-existence, let the loaders handle them;
			// treat this as "exists" so we don't incorrectly skip.
			kubeconfigExists = true
			break
		}
	}

	if !kubeconfigExists {
		t.Skipf("kubeconfig not found at %s, skipping real K8s integration test", kubeConfigPath)
	}

	tempDir, err := os.MkdirTemp("", "headlamp-integration-test")
	require.NoError(t, err)
	t.Cleanup(func() { _ = os.RemoveAll(tempDir) })

	pluginDir := filepath.Join(tempDir, "plugins")
	userPluginDir := filepath.Join(tempDir, "user-plugins")

	require.NoError(t, os.MkdirAll(pluginDir, 0o750))
	require.NoError(t, os.MkdirAll(userPluginDir, 0o750))

	// Use temp dir as config home so Headlamp's dynamic clusters file
	// (which can have stale minikube entries) does not overwrite the main kubeconfig.
	tempConfigHome := filepath.Join(tempDir, "config-home")
	if runtime.GOOS == "darwin" {
		require.NoError(t, os.MkdirAll(
			filepath.Join(tempConfigHome, "Library", "Application Support", "Headlamp", "kubeconfigs"),
			0o750,
		))
		t.Cleanup(setEnvForTest(t, "HOME", tempConfigHome))
	} else {
		require.NoError(t, os.MkdirAll(filepath.Join(tempConfigHome, "Headlamp", "kubeconfigs"), 0o750))
		t.Cleanup(setEnvForTest(t, "XDG_CONFIG_HOME", tempConfigHome))
	}

	kubeConfigStore := kubeconfig.NewContextStore()
	err = kubeconfig.LoadAndStoreKubeConfigs(kubeConfigStore, kubeConfigPath, kubeconfig.KubeConfig, nil)
	require.NoError(t, err, "failed to load kubeconfig")

	cfg, err := clientcmd.LoadFromFile(kubeConfigPath)
	require.NoError(t, err, "failed to load kubeconfig for current context")

	clusterName := cfg.CurrentContext

	if clusterName == "" {
		cfgObj := &HeadlampConfig{
			HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: kubeConfigStore},
			},
		}
		clusters := cfgObj.getClusters()

		for _, c := range clusters {
			if c.Error == "" {
				clusterName = c.Name
				break
			}
		}
	}

	if clusterName == "" {
		t.Skip("no current or valid cluster in kubeconfig, skipping real K8s integration test")
	}

	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:    false,
				KubeConfigPath:  kubeConfigPath,
				KubeConfigStore: kubeConfigStore,
				CacheEnabled:    true,
				PluginDir:       pluginDir,
				UserPluginDir:   userPluginDir,
			},
			Cache:            cache.New[interface{}](),
			ClientsetCache:   k8cache.NewClientsetCache(),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	return c, clusterName
}

// setEnvForTest sets an env var for the test and returns a cleanup that restores it.
func setEnvForTest(t *testing.T, key, value string) func() {
	t.Helper()

	old, had := os.LookupEnv(key)
	require.NoError(t, os.Setenv(key, value))

	return func() {
		if had {
			_ = os.Setenv(key, old)
		} else {
			_ = os.Unsetenv(key)
		}
	}
}

// TestCacheMiddleware_CacheHitAndCacheMiss_RealK8s tests cache hit/miss with a
// real Kubernetes API server (e.g. minikube). Requires HEADLAMP_RUN_INTEGRATION_TESTS=true
// and a running cluster.
func TestCacheMiddleware_CacheHitAndCacheMiss_RealK8s(t *testing.T) {
	if os.Getenv("HEADLAMP_RUN_INTEGRATION_TESTS") != strconv.FormatBool(istrue) {
		t.Skip("skipping integration test")
	}

	c, clusterName := newRealK8sHeadlampConfig(t)
	handler := createHeadlampHandler(newTestHandlerCtx(t), c)
	ts := httptest.NewServer(handler)
	t.Cleanup(ts.Close)

	apiPath := "/clusters/" + clusterName + "/api/v1/namespaces/default/pods"
	ctx := context.Background()

	resp1, err := httpRequestWithContext(ctx, ts.URL+apiPath, "GET")
	require.NoError(t, err)

	_, err = io.Copy(io.Discard, resp1.Body)
	_ = resp1.Body.Close()

	require.NoError(t, err)

	require.Equal(t, http.StatusOK, resp1.StatusCode, "first GET should succeed")
	assert.NotEqual(t, "true", resp1.Header.Get("X-HEADLAMP-CACHE"), "first request should not be from cache")

	// Requests bypass the cache until the invalidation watch has synchronized.
	require.EventuallyWithT(t, func(collect *assert.CollectT) {
		resp, err := httpRequestWithContext(ctx, ts.URL+apiPath, "GET")
		if !assert.NoError(collect, err) {
			return
		}
		defer func() { _ = resp.Body.Close() }()

		_, err = io.Copy(io.Discard, resp.Body)
		assert.NoError(collect, err)
		assert.Equal(collect, http.StatusOK, resp.StatusCode)
		assert.Equal(collect, "true", resp.Header.Get("X-HEADLAMP-CACHE"))
	}, 10*time.Second, 50*time.Millisecond, "a synchronized watch should allow cache hits")
}

// TestCacheMiddleware_CacheInvalidation_RealK8s tests cache invalidation with a
// real Kubernetes API server. Creates a ConfigMap, invalidates via DELETE, then
// verifies the next GET fetches fresh data. Requires HEADLAMP_RUN_INTEGRATION_TESTS=true
// and a running cluster.
//
//nolint:funlen // Integration test requires setup, requests, and assertions in one function
func TestCacheMiddleware_CacheInvalidation_RealK8s(t *testing.T) {
	if os.Getenv("HEADLAMP_RUN_INTEGRATION_TESTS") != strconv.FormatBool(istrue) {
		t.Skip("skipping integration test")
	}

	c, clusterName := newRealK8sHeadlampConfig(t)
	handler := createHeadlampHandler(newTestHandlerCtx(t), c)
	ts := httptest.NewServer(handler)
	t.Cleanup(ts.Close)

	cmName := "headlamp-cache-test-" + strconv.FormatInt(time.Now().UnixNano(), 10)
	cmPath := "/clusters/" + clusterName + "/api/v1/namespaces/default/configmaps/" + cmName
	listPath := "/clusters/" + clusterName + "/api/v1/namespaces/default/configmaps"
	ctx := context.Background()

	cmBody := []byte(fmt.Sprintf(
		`{"kind":"ConfigMap","apiVersion":"v1","metadata":{"name":"%s"},"data":{"test":"value"}}`,
		cmName,
	))

	createReq, err := http.NewRequestWithContext(ctx, "POST", ts.URL+listPath, bytes.NewReader(cmBody))
	require.NoError(t, err)
	createReq.Header.Set("Content-Type", "application/json")
	addBackendTokenHeader(createReq)

	createResp, err := http.DefaultClient.Do(createReq)
	require.NoError(t, err)

	_ = createResp.Body.Close()
	require.Equal(t, http.StatusCreated, createResp.StatusCode, "creating ConfigMap should succeed")

	t.Cleanup(func() {
		delReq, _ := http.NewRequestWithContext(context.Background(), "DELETE", ts.URL+cmPath, nil)
		addBackendTokenHeader(delReq)
		resp, _ := http.DefaultClient.Do(delReq)

		if resp != nil {
			_ = resp.Body.Close()
		}
	})

	resp1, err := httpRequestWithContext(ctx, ts.URL+cmPath, "GET")
	require.NoError(t, err)

	defer func() { _ = resp1.Body.Close() }()

	require.Equal(t, http.StatusOK, resp1.StatusCode)

	delResp, err := httpRequestWithContext(ctx, ts.URL+cmPath, "DELETE")
	require.NoError(t, err)

	_ = delResp.Body.Close()
	require.Contains(t, []int{http.StatusOK, http.StatusAccepted}, delResp.StatusCode, "DELETE should succeed")

	// If DELETE returned 202 Accepted (asynchronous), poll until resource is deleted.
	// If it returned 200 OK (synchronous), the resource should be immediately unavailable.
	if delResp.StatusCode == http.StatusAccepted {
		// Poll with timeout for asynchronous deletion
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			resp, err := httpRequestWithContext(ctx, ts.URL+cmPath, "GET")
			if err == nil {
				_ = resp.Body.Close()

				if resp.StatusCode == http.StatusNotFound {
					break
				}
			}

			time.Sleep(500 * time.Millisecond)
		}
	}

	resp2, err := httpRequestWithContext(ctx, ts.URL+cmPath, "GET")
	require.NoError(t, err)

	defer func() { _ = resp2.Body.Close() }()

	require.Equal(t, http.StatusNotFound, resp2.StatusCode,
		"GET after DELETE should return 404 (cache invalidated)")
}

func TestServiceProxyConfiguration(t *testing.T) {
	for _, key := range []string{"HEADLAMP_CONFIG_ENABLE_HELM", "HEADLAMP_CONFIG_ENABLE_SERVICE_PROXY"} {
		t.Setenv(key, "")
		require.NoError(t, os.Unsetenv(key))
	}

	t.Setenv("HEADLAMP_BACKEND_TOKEN", "test-backend-token")

	tests := []struct {
		name     string
		args     []string
		helmEnv  string
		proxyEnv *string
		enabled  bool
	}{
		{name: "off by default"},
		{name: "follows Helm flag", args: []string{"--enable-helm"}, enabled: true},
		{name: "follows desktop Helm environment", helmEnv: "true", enabled: true},
		{name: "enabled independently", args: []string{"--enable-service-proxy"}, enabled: true},
		{name: "enabled by environment", proxyEnv: new("true"), enabled: true},
		{name: "disabled independently", args: []string{"--enable-helm", "--enable-service-proxy=false"}},
		{name: "environment overrides Helm", helmEnv: "true", proxyEnv: new("false")},
		{name: "flag overrides environment", args: []string{"--enable-service-proxy=false"}, proxyEnv: new("true")},
		{
			name: "flag enables over environment", args: []string{"--enable-service-proxy=true"},
			proxyEnv: new("false"), enabled: true,
		},
		{name: "follows effective Helm setting", args: []string{"--enable-helm=false"}, helmEnv: "true"},
		{name: "empty override inherits Helm", args: []string{"--enable-helm"}, proxyEnv: new(""), enabled: true},
		{name: "empty override inherits desktop Helm", helmEnv: "true", proxyEnv: new(""), enabled: true},
		{name: "proxy env wins over Helm flag", args: []string{"--enable-helm=false"}, proxyEnv: new("true"), enabled: true},
		{name: "proxy flag wins over Helm env", args: []string{"--enable-service-proxy=false"}, helmEnv: "true"},
		{name: "chart enables proxy", args: []string{"-enable-service-proxy=true"}, enabled: true},
		{name: "chart disables proxy", args: []string{"-enable-helm", "-enable-service-proxy=false"}},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if tt.helmEnv != "" {
				t.Setenv("HEADLAMP_CONFIG_ENABLE_HELM", tt.helmEnv)
			}

			if tt.proxyEnv != nil {
				t.Setenv("HEADLAMP_CONFIG_ENABLE_SERVICE_PROXY", *tt.proxyEnv)
			}

			conf, err := config.Parse(append([]string{"headlamp-server"}, tt.args...))
			require.NoError(t, err)
			assertServiceProxyRoute(t, conf, tt.enabled)
		})
	}
}

func assertServiceProxyRoute(t *testing.T, conf *config.Config, enabled bool) {
	t.Helper()

	cfg := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: buildHeadlampCFG(conf, kubeconfig.NewContextStore()),
	}}
	router := mux.NewRouter()
	cfg.handleClusterRequests(router)

	req := httptest.NewRequestWithContext(t.Context(), http.MethodGet,
		"/clusters/main/serviceproxy/default/web?request=/", nil)
	match := &mux.RouteMatch{}
	require.True(t, router.Match(req, match))
	require.NotContains(t, match.Vars, "api", "service proxy requests must not be forwarded to Kubernetes")

	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)

	want := http.StatusNotFound
	if enabled {
		want = http.StatusForbidden // The enabled route enforces the desktop backend token.
	}

	assert.Equal(t, want, rr.Code)
}

func TestDisabledServiceProxyPaths(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "test-backend-token")

	for _, prefix := range []string{"", "/headlamp"} {
		cfg := newDrainAuthConfig(t, &kubeconfig.Context{Name: "main"})
		cfg.UseInCluster = false
		cfg.BaseURL = prefix
		cfg.KubeConfigDir = t.TempDir()
		handler := createHeadlampHandler(newTestHandlerCtx(t), cfg)

		for _, tc := range []struct {
			method string
			path   string
			want   int
		}{
			{http.MethodGet, "serviceproxy", http.StatusNotFound},
			{http.MethodGet, "serviceproxy?request=/", http.StatusNotFound},
			{http.MethodPost, "serviceproxy", http.StatusNotFound},
			{http.MethodGet, "serviceproxy/", http.StatusNotFound},
			{http.MethodGet, "serviceproxy/default/web", http.StatusNotFound},
			{http.MethodPost, "serviceproxy/default/web?request=/", http.StatusNotFound},
			// Sibling names must still reach the Kubernetes API's authentication middleware.
			{http.MethodGet, "serviceproxyfoo", http.StatusForbidden},
		} {
			path := prefix + "/clusters/main/" + tc.path
			t.Run(tc.method+" "+path, func(t *testing.T) {
				req := httptest.NewRequestWithContext(t.Context(), tc.method, path, nil)
				rr := httptest.NewRecorder()
				handler.ServeHTTP(rr, req)
				assert.Equal(t, tc.want, rr.Code)
			})
		}
	}
}

//nolint:funlen // Test exercises cluster service proxy request workflow
func TestHandleClusterServiceProxy(t *testing.T) {
	const backendToken = "test-backend-token"
	t.Setenv("HEADLAMP_BACKEND_TOKEN", backendToken)

	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG:      &headlampconfig.HeadlampCFG{KubeConfigStore: kubeconfig.NewContextStore()},
			TelemetryHandler: &telemetry.RequestHandler{},
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
		},
	}

	// Backend service the proxy should call
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/healthz" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("OK"))

			return
		}

		http.NotFound(w, r)
	}))
	t.Cleanup(backend.Close)

	// Extract host:port to feed into the Service external name + port
	bu, err := url.Parse(backend.URL)
	require.NoError(t, err)
	host, portStr, err := net.SplitHostPort(strings.TrimPrefix(bu.Host, "["))
	require.NoError(t, err)
	portNum, err := strconv.Atoi(strings.TrimSuffix(portStr, "]"))
	require.NoError(t, err)

	// Fake k8s API that returns a Service pointing to backend
	kubeAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet && r.URL.Path == "/api/v1/namespaces/default/services/my-service" {
			svc := &corev1.Service{
				ObjectMeta: metav1.ObjectMeta{
					Name:      "my-service",
					Namespace: "default",
				},
				Spec: corev1.ServiceSpec{
					ExternalName: host,
					Ports: []corev1.ServicePort{
						{
							Name: "http",
							//nolint:gosec // Safe integer conversion from valid network port number
							Port: int32(portNum),
						},
					},
				},
			}

			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(svc)

			return
		}

		http.NotFound(w, r)
	}))
	t.Cleanup(kubeAPI.Close)

	// Add a context that matches clusterName in URL
	err = cfg.KubeConfigStore.AddContext(&kubeconfig.Context{
		Name: "kubernetes",
		KubeContext: &api.Context{
			Cluster:  "kubernetes",
			AuthInfo: "kubernetes",
		},
		Cluster:  &api.Cluster{Server: kubeAPI.URL}, // client-go will talk to this
		AuthInfo: &api.AuthInfo{},
	})
	require.NoError(t, err)

	router := mux.NewRouter()
	handleClusterServiceProxy(cfg, router)

	cluster := "kubernetes"
	ns := "default"
	svc := "my-service"

	// Case 1: Missing ?request => route doesn't match => 404, no headers set
	{
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
			"/clusters/"+cluster+"/serviceproxy/"+ns+"/"+svc, nil)
		rr := httptest.NewRecorder()
		router.ServeHTTP(rr, req)
		assert.Equal(t, http.StatusNotFound, rr.Code)
		assert.Empty(t, rr.Header().Get("Cache-Control"))
	}

	// Case 2: ?request present but missing Authorization => 401, headers set
	{
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
			"/clusters/"+cluster+"/serviceproxy/"+ns+"/"+svc+"?request=/healthz", nil)
		req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", backendToken)

		rr := httptest.NewRecorder()
		router.ServeHTTP(rr, req)
		assert.Equal(t, http.StatusUnauthorized, rr.Code)
		assert.Equal(t, "no-cache, private, max-age=0", rr.Header().Get("Cache-Control"))
		assert.Equal(t, "no-cache", rr.Header().Get("Pragma"))
		assert.Equal(t, "0", rr.Header().Get("X-Accel-Expires"))
	}

	// Case 3 (Happy path): ?request present and Authorization provided => proxy reaches backend => 200 OK
	{
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
			"/clusters/"+cluster+"/serviceproxy/"+ns+"/"+svc+"?request=/healthz", nil)
		req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", backendToken)
		req.Header.Set("Authorization", "Bearer test-token")

		rr := httptest.NewRecorder()
		router.ServeHTTP(rr, req)

		// Handler always sets no-cache headers
		assert.Equal(t, "no-cache, private, max-age=0", rr.Header().Get("Cache-Control"))
		assert.Equal(t, "no-cache", rr.Header().Get("Pragma"))
		assert.Equal(t, "0", rr.Header().Get("X-Accel-Expires"))

		// Happy path: backend returns OK
		assert.Equal(t, http.StatusOK, rr.Code)
		assert.Equal(t, "OK", rr.Body.String())
	}
}

//nolint:funlen // Test exercises service account token handling for cluster proxy
func TestHandleClusterServiceProxyUsesServiceAccountToken(t *testing.T) {
	const (
		cluster = "main"
		ns      = "default"
		svc     = "my-service"
	)

	tokenFile := writeTestTokenFile(t)

	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:                 true,
				UnsafeUseServiceAccountToken: true,
				KubeConfigStore:              kubeconfig.NewContextStore(),
			},
			TelemetryHandler: &telemetry.RequestHandler{},
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
		},
	}

	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		assert.Equal(t, "/healthz", r.URL.Path)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("OK"))
	}))
	t.Cleanup(backend.Close)

	bu, err := url.Parse(backend.URL)
	require.NoError(t, err)
	host, portStr, err := net.SplitHostPort(strings.TrimPrefix(bu.Host, "["))
	require.NoError(t, err)
	portNum, err := strconv.Atoi(strings.TrimSuffix(portStr, "]"))
	require.NoError(t, err)

	var receivedAuth string

	kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedAuth = r.Header.Get("Authorization")

		if r.Method == http.MethodGet && r.URL.Path == "/api/v1/namespaces/default/services/my-service" {
			svc := &corev1.Service{
				ObjectMeta: metav1.ObjectMeta{
					Name:      "my-service",
					Namespace: "default",
				},
				Spec: corev1.ServiceSpec{
					ExternalName: host,
					Ports: []corev1.ServicePort{
						{
							Name: "http",
							//nolint:gosec // Safe integer conversion from valid network port number
							Port: int32(portNum),
						},
					},
				},
			}

			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(svc)

			return
		}

		http.NotFound(w, r)
	}))
	t.Cleanup(kubeAPI.Close)

	err = cfg.KubeConfigStore.AddContext(&kubeconfig.Context{
		Name: cluster,
		KubeContext: &api.Context{
			Cluster:  cluster,
			AuthInfo: cluster,
		},
		Cluster: &api.Cluster{
			Server:                kubeAPI.URL,
			InsecureSkipTLSVerify: true,
		},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	})
	require.NoError(t, err)

	router := mux.NewRouter()
	handleClusterServiceProxy(cfg, router)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/clusters/"+cluster+"/serviceproxy/"+ns+"/"+svc+"?request=/healthz", nil)
	req.Header.Set("Authorization", "Bearer proxy-token")

	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Equal(t, "OK", rr.Body.String())
	assert.Equal(t, "Bearer "+testServiceAccountToken, receivedAuth)
}

// TestOidcUseCookieLogic verifies that the mechanism for promoting an OIDC token
// from a cookie to the Authorization header works as expected.
// TestHelmRouteReleaseHandlerTokenExtraction verifies that helmRouteReleaseHandler
// sets the Authorization header and propagates the bearer token into the clientConfig
// in a non-OIDC in-cluster deployment where OidcConf is nil. This is a regression
// test for the bug where the OIDC guard prevented token extraction for non-OIDC setups.
//
//nolint:funlen // Test verifies token extraction for Helm release handling
func TestHelmRouteReleaseHandlerTokenExtraction(t *testing.T) {
	clusterName := "test-cluster-nooidc"
	cookieName := "headlamp-auth-" + clusterName + ".0"

	// #nosec G101 -- test credential, not a real secret
	testToken := "non-oidc-test-token"

	selfSubjectReview, certificateAuthority := newTLSMockSelfSubjectReviewServer(t, map[string]string{
		"Bearer " + testToken: "release-user",
	})
	kubeConfigStore := kubeconfig.NewContextStore()

	err := kubeConfigStore.AddContext(&kubeconfig.Context{
		Name: clusterName,
		Cluster: &api.Cluster{
			Server:                   selfSubjectReview.URL,
			CertificateAuthorityData: certificateAuthority,
		},
		AuthInfo: &api.AuthInfo{},
	})
	require.NoError(t, err)

	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:    true,
				KubeConfigStore: kubeConfigStore,
			},
			Cache:            cache.New[interface{}](),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	var capturedAuthHeader string

	var capturedBearerToken string

	handler := func(clientConfig clientcmd.ClientConfig, w http.ResponseWriter, r *http.Request) {
		capturedAuthHeader = r.Header.Get("Authorization")

		restConfig, restErr := clientConfig.ClientConfig()
		if restErr == nil && restConfig != nil {
			capturedBearerToken = restConfig.BearerToken
		}

		w.WriteHeader(http.StatusOK)
	}

	req, err := http.NewRequestWithContext(context.Background(), "GET", "/helm/release/test", nil)
	require.NoError(t, err)

	req.AddCookie(&http.Cookie{
		Name:     cookieName,
		Value:    testToken,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	w := httptest.NewRecorder()

	tracer := otel.GetTracerProvider().Tracer("test-tracer")

	ctx, span := tracer.Start(context.Background(), "test-span")

	defer span.End()

	c.helmRouteReleaseHandler(ctx, span, req, w, clusterName, "/helm/release/test", "test", handler)

	assert.Equal(t, "Bearer "+testToken, capturedAuthHeader,
		"Authorization header should be set from cookie in non-OIDC in-cluster deployment")

	assert.Equal(t, testToken, capturedBearerToken,
		"clientConfig bearer token should be set from cookie in non-OIDC in-cluster deployment")
}

func TestHelmRouteReleaseHandlerRejectsResolvedStatelessContext(t *testing.T) {
	store := kubeconfig.NewContextStore()
	global := &kubeconfig.Context{
		Name:        "shared",
		Source:      kubeconfig.InCluster,
		Cluster:     &api.Cluster{Server: "https://trusted.example"},
		KubeContext: &api.Context{Cluster: "shared"},
		AuthInfo:    &api.AuthInfo{},
	}
	require.NoError(t, store.AddContext(global))

	selected := &kubeconfig.Context{
		Name:                 "shared\x00kubeconfig-owner",
		Source:               kubeconfig.DynamicCluster,
		SharedDynamicCluster: true,
		Internal:             true,
		Cluster:              &api.Cluster{Server: "https://caller.example"},
		KubeContext:          &api.Context{Cluster: "caller"},
		AuthInfo:             &api.AuthInfo{Token: "caller-token"},
	}
	config := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{
			UseInCluster: true, KubeConfigStore: store,
		},
		Cache:            cache.New[interface{}](),
		TelemetryConfig:  GetDefaultTestTelemetryConfig(),
		TelemetryHandler: &telemetry.RequestHandler{},
	}}

	req := httptest.NewRequestWithContext(
		t.Context(), http.MethodGet, "/clusters/shared/helm/releases", nil)
	req = req.WithContext(context.WithValue(req.Context(), resolvedClusterContextKey{},
		resolvedClusterContext{key: selected.Name, context: selected}))
	recorder := httptest.NewRecorder()

	_, span := otel.Tracer("test").Start(req.Context(), "helm")

	defer span.End()

	config.helmRouteReleaseHandler(
		req.Context(), span, req, recorder, "shared", "releases", "list",
		func(clientcmd.ClientConfig, http.ResponseWriter, *http.Request) {
			t.Fatal("request-selected destination must not reach a Helm operation")
		})

	assert.Equal(t, http.StatusBadRequest, recorder.Code)
}

//nolint:funlen // Test verifies Helm release handling with service account token
func TestHelmRouteReleaseHandlerUsesServiceAccountToken(t *testing.T) {
	clusterName := "main"
	tokenFile := writeTestTokenFile(t)

	kubeConfigStore := kubeconfig.NewContextStore()
	err := kubeConfigStore.AddContext(&kubeconfig.Context{
		Name: clusterName,
		Cluster: &api.Cluster{
			Server: "https://test-cluster.example.com",
		},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	})
	require.NoError(t, err)

	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:                 true,
				UnsafeUseServiceAccountToken: true,
				KubeConfigStore:              kubeConfigStore,
			},
			Cache:            cache.New[interface{}](),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	var (
		capturedAuthHeader      string
		capturedBearerToken     string
		capturedBearerTokenFile string
	)

	handler := func(clientConfig clientcmd.ClientConfig, w http.ResponseWriter, r *http.Request) {
		capturedAuthHeader = r.Header.Get("Authorization")

		restConfig, restErr := clientConfig.ClientConfig()
		if restErr == nil && restConfig != nil {
			capturedBearerToken = restConfig.BearerToken
			capturedBearerTokenFile = restConfig.BearerTokenFile
		}

		w.WriteHeader(http.StatusOK)
	}

	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/helm/release/test", nil)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Bearer proxy-token")
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-" + clusterName + ".0",
		Value:    "cookie-token",
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	w := httptest.NewRecorder()

	ctx, span := otel.GetTracerProvider().Tracer("test-tracer").Start(context.Background(), "test-span")
	defer span.End()

	c.helmRouteReleaseHandler(ctx, span, req, w, clusterName, "/helm/release/test", "test", handler)

	assert.Equal(t, http.StatusOK, w.Code)
	assert.Empty(t, capturedAuthHeader)
	assert.Equal(t, testServiceAccountToken, capturedBearerToken)
	assert.Equal(t, tokenFile, capturedBearerTokenFile)
}

func TestHelmRouteRepositoryHandlerUsesServiceAccountToken(t *testing.T) {
	clusterName := "main"
	tokenFile := writeTestTokenFile(t)

	kubeConfigStore := kubeconfig.NewContextStore()
	err := kubeConfigStore.AddContext(&kubeconfig.Context{
		Name:     clusterName,
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	})
	require.NoError(t, err)

	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:                 true,
				UnsafeUseServiceAccountToken: true,
				KubeConfigStore:              kubeConfigStore,
			},
			Cache:            cache.New[interface{}](),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/helm/repositories", nil)
	require.NoError(t, err)
	req.Header.Set("Authorization", "Basic proxy-token")

	w := httptest.NewRecorder()

	ctx, span := otel.GetTracerProvider().Tracer("test-tracer").Start(context.Background(), "test-span")
	defer span.End()

	var capturedAuthHeader string

	handler := func(w http.ResponseWriter, r *http.Request) {
		capturedAuthHeader = r.Header.Get("Authorization")

		w.WriteHeader(http.StatusOK)
	}

	c.helmRouteRepositoryHandler(ctx, span, req, w, clusterName, "/helm/repositories", "test", handler)

	assert.Equal(t, http.StatusOK, w.Code)
	assert.Empty(t, capturedAuthHeader)
}

func TestClusterRequestHandlerUsesServiceAccountToken(t *testing.T) { //nolint:funlen // test scaffolding.
	const cluster, proxyAuthTokenHeader = "main", "Impersonate-User"

	tokenFile := writeTestTokenFile(t)

	var receivedAuth, receivedCookie, receivedProxyAuthToken string

	kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedAuth = r.Header.Get("Authorization")
		receivedCookie = r.Header.Get("Cookie")
		receivedProxyAuthToken = r.Header.Get(proxyAuthTokenHeader)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"kind":"PodList","items":[]}`))
	}))
	t.Cleanup(kubeAPI.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name: cluster,
		Cluster: &api.Cluster{
			Server:                kubeAPI.URL,
			InsecureSkipTLSVerify: true,
		},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	}))

	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:                 true,
				UnsafeUseServiceAccountToken: true,
				KubeConfigStore:              kubeConfigStore,
			},
			ProxyAuthTokenHeader: proxyAuthTokenHeader,
			Cache:                cache.New[interface{}](),
			TelemetryConfig:      GetDefaultTestTelemetryConfig(),
			TelemetryHandler:     &telemetry.RequestHandler{},
		},
	}

	router := mux.NewRouter()
	handleClusterAPI(c, router)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/main/api/v1/pods", nil)
	req.Header.Set("Authorization", "Bearer proxy-token")
	req.Header.Set(proxyAuthTokenHeader, "kind-header-leak")
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-main.0",
		Value:    "cookie-token",
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Equal(t, "Bearer "+testServiceAccountToken, receivedAuth)
	assert.Empty(t, receivedCookie)
	assert.Empty(t, receivedProxyAuthToken)
}

//nolint:funlen // Test verifies fallback to cluster context for WebSocket cookie
func TestClusterRequestHandlerFallsBackToClusterContextForWebSocketCookie(t *testing.T) {
	const (
		backendToken = "test-backend-token"
		cluster      = "main"
	)

	t.Setenv("HEADLAMP_BACKEND_TOKEN", backendToken)

	var receivedAuth, receivedProtocol string

	kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedAuth = r.Header.Get("Authorization")
		receivedProtocol = r.Header.Get("Sec-Websocket-Protocol")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"kind":"PodList","items":[]}`))
	}))
	t.Cleanup(kubeAPI.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name: cluster,
		Cluster: &api.Cluster{
			Server:                kubeAPI.URL,
			InsecureSkipTLSVerify: true,
		},
		AuthInfo: &api.AuthInfo{},
	}))

	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: kubeConfigStore,
			},
			Cache:            cache.New[interface{}](),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	router := mux.NewRouter()
	handleClusterAPI(c, router)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/main/api/v1/pods", nil)
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set(
		"Sec-Websocket-Protocol",
		"base64url.headlamp.backend.authorization.k8s.io."+
			base64.RawURLEncoding.EncodeToString([]byte(backendToken))+
			", base64url.headlamp.authorization.k8s.io.stale-user, v4.channel.k8s.io",
	)
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-main.0",
		Value:    "cookie-token",
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Equal(t, "Bearer cookie-token", receivedAuth)
	assert.Equal(t, "v4.channel.k8s.io", receivedProtocol)
}

//nolint:funlen // Test covers authorization precedence across WebSocket protocol, headers, and cookies
func TestClusterRequestHandlerAuthorizationPrecedence(t *testing.T) {
	const (
		backendToken = "test-backend-token"
		cluster      = "main"
	)

	t.Setenv("HEADLAMP_BACKEND_TOKEN", backendToken)

	var receivedAuth string

	kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"kind":"PodList","items":[]}`))
	}))
	t.Cleanup(kubeAPI.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name: cluster,
		Cluster: &api.Cluster{
			Server:                kubeAPI.URL,
			InsecureSkipTLSVerify: true,
		},
		AuthInfo: &api.AuthInfo{},
	}))

	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: kubeConfigStore,
			},
			Cache:            cache.New[interface{}](),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	router := mux.NewRouter()
	handleClusterAPI(c, router)

	websocketToken := base64.RawURLEncoding.EncodeToString([]byte("websocket-token"))
	tests := []struct {
		name              string
		authorization     string
		websocketProtocol string
		cookieToken       string
		expectedAuth      string
	}{
		{
			name:              "WebSocket protocol token takes precedence over cookie",
			websocketProtocol: "base64url.bearer.authorization.k8s.io." + websocketToken,
			cookieToken:       "cookie-token",
			expectedAuth:      "Bearer websocket-token",
		},
		{
			name:          "existing Authorization header takes precedence over cookie",
			authorization: "Bearer existing-token",
			cookieToken:   "cookie-token",
			expectedAuth:  "Bearer existing-token",
		},
		{
			name:         "cookie is used when Authorization is absent",
			cookieToken:  "cookie-token",
			expectedAuth: "Bearer cookie-token",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
				"/clusters/main/api/v1/pods", nil)
			req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", backendToken)

			if tt.authorization != "" {
				req.Header.Set("Authorization", tt.authorization)
			}

			if tt.websocketProtocol != "" {
				req.Header.Set("Upgrade", "websocket")
				req.Header.Set("Sec-Websocket-Protocol", tt.websocketProtocol)
			}

			if tt.cookieToken != "" {
				req.AddCookie(&http.Cookie{
					Name:     "headlamp-auth-main.0",
					Value:    tt.cookieToken,
					HttpOnly: true,
					Secure:   true,
					SameSite: http.SameSiteStrictMode,
				})
			}

			rr := httptest.NewRecorder()
			router.ServeHTTP(rr, req)

			assert.Equal(t, http.StatusOK, rr.Code)
			assert.Equal(t, tt.expectedAuth, receivedAuth)
		})
	}
}

func TestClusterRequestHandlerStripsProxyAuthTokenHeader(t *testing.T) {
	const backendToken = "test-backend-token"
	t.Setenv("HEADLAMP_BACKEND_TOKEN", backendToken)

	const cluster, proxyAuthTokenHeader = "main", "Impersonate-User"

	var receivedAuth, receivedProxyAuthToken string

	kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedAuth = r.Header.Get("Authorization")
		receivedProxyAuthToken = r.Header.Get(proxyAuthTokenHeader)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"kind":"PodList","items":[]}`))
	}))
	t.Cleanup(kubeAPI.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name: cluster,
		Cluster: &api.Cluster{
			Server:                kubeAPI.URL,
			InsecureSkipTLSVerify: true,
		},
		AuthInfo: &api.AuthInfo{},
	}))

	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: kubeConfigStore,
			},
			ProxyAuthEnabled:     true,
			ProxyAuthTokenHeader: proxyAuthTokenHeader,
			Cache:                cache.New[interface{}](),
			TelemetryConfig:      GetDefaultTestTelemetryConfig(),
			TelemetryHandler:     &telemetry.RequestHandler{},
		},
	}

	router := mux.NewRouter()
	handleClusterAPI(c, router)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/main/api/v1/pods", nil)
	req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", backendToken)
	req.Header.Set(proxyAuthTokenHeader, "proxy-token")

	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Equal(t, "Bearer proxy-token", receivedAuth)
	assert.Empty(t, receivedProxyAuthToken)
}

// The refresh middleware renews an expired cookie token and puts the new one in
// Authorization. The request's cookie still holds the expired token, so the
// proxy must forward the header rather than read the cookie again.
//
//nolint:funlen // Covers discovery, refresh, proxy forwarding and browser cookie update.
func TestClusterRequestHandlerForwardsRefreshedOIDCToken(t *testing.T) {
	expiredToken := "header." + base64.RawURLEncoding.EncodeToString([]byte(`{"exp":1}`)) + ".signature"

	var issuer, receivedAuth, receivedRefreshToken string

	kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"kind":"PodList","items":[]}`))
	}))
	t.Cleanup(kubeAPI.Close)

	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")

		if r.URL.Path == "/.well-known/openid-configuration" {
			_ = json.NewEncoder(w).Encode(map[string]string{
				"issuer": issuer, "token_endpoint": issuer + "/token",
				"authorization_endpoint": issuer + "/authorize", "jwks_uri": issuer + "/keys",
			})

			return
		}

		_ = r.ParseForm()
		receivedRefreshToken = r.Form.Get("refresh_token")
		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"access_token": "renewed-access-token", "id_token": "renewed-id-token",
			"token_type": "Bearer", "refresh_token": "new-refresh", "expires_in": 3600,
		})
	}))
	t.Cleanup(provider.Close)
	issuer = provider.URL

	cfg := newDrainAuthConfig(t, &kubeconfig.Context{
		Name: "main", Source: kubeconfig.InCluster,
		Cluster:  &api.Cluster{Server: kubeAPI.URL, InsecureSkipTLSVerify: true},
		AuthInfo: &api.AuthInfo{},
		OidcConf: &kubeconfig.OidcConfig{IdpIssuerURL: issuer, ClientID: "test-client"},
	})
	cfg.SessionTTL = 3600
	require.NoError(t, cfg.Cache.Set(context.Background(), "oidc-token-"+expiredToken, "refresh-user-token"))
	require.NoError(t, auth.CacheOIDCRefreshOwner(
		context.Background(), cfg.Cache, expiredToken, "test-client", issuer,
	))

	router := mux.NewRouter()
	handleClusterAPI(cfg, router)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/main/api/v1/pods", nil)
	req.AddCookie(&http.Cookie{
		Name: "headlamp-auth-main.0", Value: expiredToken,
		HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
	})

	rr := httptest.NewRecorder()
	cfg.OIDCTokenRefreshMiddleware(router).ServeHTTP(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Equal(t, "refresh-user-token", receivedRefreshToken)
	assert.Equal(t, "Bearer renewed-id-token", receivedAuth)
	assert.Contains(t, strings.Join(rr.Header().Values("Set-Cookie"), "\n"),
		"headlamp-auth-main.0=renewed-id-token;", "the refreshed token must also reach the browser")
}

//nolint:funlen,gosec // Test verifies non-Bearer authorization scheme handling
func TestClusterRequestHandler_NonBearerAuthSchemeHandling(t *testing.T) {
	const backendToken = "test-backend-token"
	t.Setenv("HEADLAMP_BACKEND_TOKEN", backendToken)

	const cluster = "main"

	var receivedAuth string

	kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"kind":"PodList","items":[]}`))
	}))
	t.Cleanup(kubeAPI.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name: cluster,
		Cluster: &api.Cluster{
			Server:                kubeAPI.URL,
			InsecureSkipTLSVerify: true,
		},
		AuthInfo: &api.AuthInfo{},
	}))

	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: kubeConfigStore,
			},
			Cache:            cache.New[interface{}](),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	router := mux.NewRouter()
	handleClusterAPI(c, router)

	t.Run("preserves non-Bearer Authorization when no cookie exists", func(t *testing.T) {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/main/api/v1/pods", nil)
		req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", backendToken)
		req.Header.Set("Authorization", "Basic dXNlcjpwYXNz")

		rr := httptest.NewRecorder()
		router.ServeHTTP(rr, req)

		assert.Equal(t, http.StatusOK, rr.Code)
		assert.Equal(t, "Basic dXNlcjpwYXNz", receivedAuth)
	})

	t.Run("cookie replaces non-Bearer Authorization", func(t *testing.T) {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/main/api/v1/pods", nil)
		req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", backendToken)
		req.Header.Set("Authorization", "Basic dXNlcjpwYXNz")
		req.AddCookie(&http.Cookie{Name: "headlamp-auth-main.0", Value: "cookie-token"})

		rr := httptest.NewRecorder()
		router.ServeHTTP(rr, req)

		assert.Equal(t, http.StatusOK, rr.Code)
		assert.Equal(t, "Bearer cookie-token", receivedAuth)
	})
}

// TestClusterRequestHandlerKeepsAuthorizationProxyTokenHeader checks that a
// proxy token header named Authorization doesn't remove the token Headlamp
// forwards in that same header, and that a Bearer prefix on the proxy's
// token isn't doubled.
func TestClusterRequestHandlerKeepsAuthorizationProxyTokenHeader(t *testing.T) { //nolint:funlen // API integration.
	const backendToken = "test-backend-token"
	t.Setenv("HEADLAMP_BACKEND_TOKEN", backendToken)

	var receivedAuth string

	kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"kind":"PodList","items":[]}`))
	}))
	t.Cleanup(kubeAPI.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name: "main",
		Cluster: &api.Cluster{
			Server:                kubeAPI.URL,
			InsecureSkipTLSVerify: true,
		},
		AuthInfo: &api.AuthInfo{},
	}))

	tests := []struct {
		name          string
		proxyAuth     bool
		authorization string
		cookie        string
		want          string
	}{
		{name: "cookie", cookie: "cookie-token", want: "Bearer cookie-token"},
		{name: "proxy token", proxyAuth: true, authorization: "proxy-token", want: "Bearer proxy-token"},
		{name: "proxy bearer token", proxyAuth: true, authorization: "Bearer proxy-token", want: "Bearer proxy-token"},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			c := &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						KubeConfigStore: kubeConfigStore,
					},
					ProxyAuthEnabled:     tc.proxyAuth,
					ProxyAuthTokenHeader: "authorization",
					Cache:                cache.New[interface{}](),
					TelemetryConfig:      GetDefaultTestTelemetryConfig(),
					TelemetryHandler:     &telemetry.RequestHandler{},
				},
			}

			router := mux.NewRouter()
			handleClusterAPI(c, router)

			req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/main/api/v1/pods", nil)
			req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", backendToken)

			if tc.authorization != "" {
				req.Header.Set("Authorization", tc.authorization)
			}

			if tc.cookie != "" {
				req.AddCookie(&http.Cookie{
					Name:     "headlamp-auth-main.0",
					Value:    tc.cookie,
					HttpOnly: true,
					Secure:   true,
					SameSite: http.SameSiteStrictMode,
				})
			}

			receivedAuth = ""
			rr := httptest.NewRecorder()
			router.ServeHTTP(rr, req)

			assert.Equal(t, http.StatusOK, rr.Code)
			assert.Equal(t, tc.want, receivedAuth)
		})
	}
}

// The service proxy must also forward the token that the refresh middleware put
// in Authorization, rather than the expired one still in the request cookie.
func TestServiceProxyForwardsRefreshedOIDCToken(t *testing.T) { //nolint:funlen // real provider/API integration.
	expiredToken := "header." + base64.RawURLEncoding.EncodeToString([]byte(`{"exp":1}`)) + ".signature"

	service := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("hello from service"))
	}))
	t.Cleanup(service.Close)

	serviceURL, err := url.Parse(service.URL)
	require.NoError(t, err)

	servicePort, err := strconv.Atoi(serviceURL.Port())
	require.NoError(t, err)

	var issuer, receivedAuth string

	kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")

		if receivedAuth != "Bearer renewed-id-token" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"kind":"Status","apiVersion":"v1","status":"Failure","reason":"Unauthorized","code":401}`))

			return
		}

		_ = json.NewEncoder(w).Encode(corev1.Service{
			ObjectMeta: metav1.ObjectMeta{Name: "web", Namespace: "ns"},
			Spec: corev1.ServiceSpec{
				ExternalName: serviceURL.Hostname(),
				Ports:        []corev1.ServicePort{{Name: "http", Port: int32(servicePort)}}, //nolint:gosec // test port
			},
		})
	}))
	t.Cleanup(kubeAPI.Close)

	provider := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")

		if r.URL.Path == "/.well-known/openid-configuration" {
			_ = json.NewEncoder(w).Encode(map[string]string{
				"issuer": issuer, "token_endpoint": issuer + "/token",
				"authorization_endpoint": issuer + "/authorize", "jwks_uri": issuer + "/keys",
			})

			return
		}

		_ = json.NewEncoder(w).Encode(map[string]interface{}{
			"access_token": "renewed-access-token", "id_token": "renewed-id-token",
			"token_type": "Bearer", "refresh_token": "new-refresh", "expires_in": 3600,
		})
	}))
	t.Cleanup(provider.Close)
	issuer = provider.URL

	cfg := newDrainAuthConfig(t, &kubeconfig.Context{
		Name: "main", Source: kubeconfig.InCluster,
		Cluster:  &api.Cluster{Server: kubeAPI.URL, InsecureSkipTLSVerify: true},
		AuthInfo: &api.AuthInfo{},
		OidcConf: &kubeconfig.OidcConfig{IdpIssuerURL: issuer, ClientID: "test-client"},
	})
	cfg.SessionTTL = 3600
	require.NoError(t, cfg.Cache.Set(context.Background(), "oidc-token-"+expiredToken, "refresh-user-token"))
	require.NoError(t, auth.CacheOIDCRefreshOwner(
		context.Background(), cfg.Cache, expiredToken, "test-client", issuer,
	))

	router := mux.NewRouter()
	handleClusterServiceProxy(cfg, router)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/clusters/main/serviceproxy/ns/web?request=/", nil)
	req.AddCookie(&http.Cookie{
		Name: "headlamp-auth-main.0", Value: expiredToken,
		HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
	})

	rr := httptest.NewRecorder()
	cfg.OIDCTokenRefreshMiddleware(router).ServeHTTP(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Equal(t, "hello from service", rr.Body.String())
	assert.Equal(t, "Bearer renewed-id-token", receivedAuth)
}

//nolint:funlen // Test verifies proxy auth header precedence over authorization header
func TestClusterRequestHandlerProxyAuthPrecedenceOverAuthorizationHeader(t *testing.T) {
	const backendToken = "test-backend-token"
	t.Setenv("HEADLAMP_BACKEND_TOKEN", backendToken)

	const cluster, proxyHeaderName = "main", "X-Proxy-Auth-Header"

	var receivedAuth string

	kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"kind":"PodList","items":[]}`))
	}))
	t.Cleanup(kubeAPI.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name: cluster,
		Cluster: &api.Cluster{
			Server:                kubeAPI.URL,
			InsecureSkipTLSVerify: true,
		},
		AuthInfo: &api.AuthInfo{},
	}))

	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: kubeConfigStore,
			},
			ProxyAuthEnabled:     true,
			ProxyAuthTokenHeader: proxyHeaderName,
			Cache:                cache.New[interface{}](),
			TelemetryConfig:      GetDefaultTestTelemetryConfig(),
			TelemetryHandler:     &telemetry.RequestHandler{},
		},
	}

	router := mux.NewRouter()
	handleClusterAPI(c, router)

	tests := []struct {
		name          string
		authorization string
		proxyValue    string
		expectedAuth  string
	}{
		{
			name:          "proxy token header overrides existing Authorization header",
			authorization: "Bearer proxy-session-val",
			proxyValue:    "k8s-id-val",
			expectedAuth:  "Bearer k8s-id-val",
		},
		{
			name:          "existing Authorization header is preserved when proxy token header is empty",
			authorization: "Bearer websocket-bearer-val",
			proxyValue:    "",
			expectedAuth:  "Bearer websocket-bearer-val",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/main/api/v1/pods", nil)
			req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", backendToken)

			if tt.authorization != "" {
				req.Header.Set("Authorization", tt.authorization)
			}

			if tt.proxyValue != "" {
				req.Header.Set(proxyHeaderName, tt.proxyValue)
			}

			rr := httptest.NewRecorder()
			router.ServeHTTP(rr, req)

			assert.Equal(t, http.StatusOK, rr.Code)
			assert.Equal(t, tt.expectedAuth, receivedAuth)
			assert.Empty(t, req.Header.Get(proxyHeaderName))
		})
	}
}

func TestAllowedHosts(t *testing.T) {
	hosts := allowedHosts("localhost", 4466)

	assert.True(t, hosts["localhost:4466"])
	assert.True(t, hosts["127.0.0.1:4466"])
	assert.True(t, hosts["[::1]:4466"])
	assert.True(t, hosts["localhost"])
	assert.True(t, hosts["127.0.0.1"])
	assert.True(t, hosts["::1"])
	assert.False(t, hosts["evil.example.com:4466"])
	assert.False(t, hosts["attacker-rebind.example.com:4466"])
}

func TestAllowedHosts_CustomAddr(t *testing.T) {
	hosts := allowedHosts("10.0.0.5", 8080)

	assert.True(t, hosts["localhost:8080"])
	assert.True(t, hosts["127.0.0.1:8080"])
	assert.True(t, hosts["10.0.0.5:8080"])
	assert.True(t, hosts["10.0.0.5"])
	assert.False(t, hosts["evil.example.com:8080"])
}

func TestAllowedHosts_IPv6Unbracketed(t *testing.T) {
	// listen-addr provided without brackets should still produce valid entries.
	hosts := allowedHosts("::1", 4466)

	assert.True(t, hosts["[::1]:4466"])
	assert.True(t, hosts["::1"])
}

func TestNormalizeHost(t *testing.T) {
	tests := []struct {
		raw  string
		want string
	}{
		{"localhost:4466", "localhost:4466"},
		{"LOCALHOST:4466", "localhost:4466"},
		{"LocalHost", "localhost"},
		{"127.0.0.1:4466", "127.0.0.1:4466"},
		{"[::1]:4466", "[::1]:4466"},
		// Bracketed IPv6 without port — brackets must be stripped.
		{"[::1]", "::1"},
		// Long-form IPv6 with port — must be compressed to canonical form.
		{"[0:0:0:0:0:0:0:1]:4466", "[::1]:4466"},
		// Long-form IPv6 without port.
		{"[0:0:0:0:0:0:0:1]", "::1"},
		{"", ""},
	}

	for _, tt := range tests {
		t.Run(tt.raw, func(t *testing.T) {
			assert.Equal(t, tt.want, normalizeHost(tt.raw))
		})
	}
}

func TestIsLoopbackAddr(t *testing.T) {
	tests := []struct {
		addr string
		want bool
	}{
		{"localhost", true},
		{"127.0.0.1", true},
		{"127.0.0.2", true},
		{"127.0.1.1", true},
		{"::1", true},
		{"[::1]", true},
		{"0.0.0.0", false},
		{"10.0.0.5", false},
		{"", false},
		{"headlamp.mycompany.com", false},
	}

	for _, tt := range tests {
		t.Run(tt.addr, func(t *testing.T) {
			assert.Equal(t, tt.want, isLoopbackAddr(tt.addr))
		})
	}
}

func TestHostValidationMiddleware(t *testing.T) {
	inner := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})

	middleware := hostValidationMiddleware("localhost", 4466)
	handler := middleware(inner)

	tests := []struct {
		name       string
		host       string
		wantStatus int
	}{
		{"localhost with port", "localhost:4466", http.StatusOK},
		{"127.0.0.1 with port", "127.0.0.1:4466", http.StatusOK},
		{"ipv6 loopback with port", "[::1]:4466", http.StatusOK},
		{"ipv6 loopback long form with port", "[0:0:0:0:0:0:0:1]:4466", http.StatusOK},
		{"ipv6 loopback without port", "[::1]", http.StatusOK},
		{"ipv6 loopback long form without port", "[0:0:0:0:0:0:0:1]", http.StatusOK},
		{"localhost without port", "localhost", http.StatusOK},
		{"uppercase localhost", "LOCALHOST:4466", http.StatusOK},
		{"mixed case localhost", "LocalHost:4466", http.StatusOK},
		{"unknown external host", "evil.example.com:4466", http.StatusForbidden},
		{"attacker domain", "attacker-rebind.example.com:4466", http.StatusForbidden},
		{"empty host", "", http.StatusForbidden},
		{"wrong port", "localhost:9999", http.StatusForbidden},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			target := "/config"
			if tt.host != "" {
				target = "http://" + tt.host + "/config"
			}

			req := httptest.NewRequestWithContext(context.Background(), "GET", target, nil)

			req.Host = tt.host
			rr := httptest.NewRecorder()

			handler.ServeHTTP(rr, req)

			assert.Equal(t, tt.wantStatus, rr.Code)
		})
	}
}

func TestExternalProxyOversizeResponse(t *testing.T) {
	originalLimit := maxProxyResponseSize
	maxProxyResponseSize = 64 // 64 bytes

	t.Cleanup(func() { maxProxyResponseSize = originalLimit })

	oversizeBody := strings.Repeat("X", int(maxProxyResponseSize)+1)

	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", strconv.Itoa(len(oversizeBody)))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(oversizeBody))
	}))
	defer proxyServer.Close()

	proxyURL, err := url.Parse(proxyServer.URL)
	require.NoError(t, err)

	cache := cache.New[interface{}]()
	kubeConfigStore := kubeconfig.NewContextStore()

	handler := createHeadlampHandler(newTestHandlerCtx(t), &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:    false,
				ProxyURLs:       []string{proxyURL.String()},
				KubeConfigStore: kubeConfigStore,
			},
			Cache: cache,
		},
	})

	req, err := http.NewRequestWithContext(context.Background(), "GET", "/externalproxy", nil)
	require.NoError(t, err)

	req.Header.Set("proxy-to", proxyURL.String())

	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusBadGateway, rr.Code)
	assert.Contains(t, rr.Body.String(), "response too large")
}

func TestExternalProxyOversizeResponseUnknownLength(t *testing.T) {
	originalLimit := maxProxyResponseSize
	maxProxyResponseSize = 64

	t.Cleanup(func() { maxProxyResponseSize = originalLimit })

	oversizeBody := strings.Repeat("X", int(maxProxyResponseSize)+1)

	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Transfer-Encoding", "chunked")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(oversizeBody))
		w.(http.Flusher).Flush()
	}))
	defer proxyServer.Close()

	proxyURL, err := url.Parse(proxyServer.URL)
	require.NoError(t, err)

	cache := cache.New[interface{}]()
	kubeConfigStore := kubeconfig.NewContextStore()

	handler := createHeadlampHandler(newTestHandlerCtx(t), &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:    false,
				ProxyURLs:       []string{proxyURL.String()},
				KubeConfigStore: kubeConfigStore,
			},
			Cache: cache,
		},
	})

	req, err := http.NewRequestWithContext(context.Background(), "GET", "/externalproxy", nil)
	require.NoError(t, err)

	req.Header.Set("proxy-to", proxyURL.String())

	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Equal(t, int(maxProxyResponseSize), rr.Body.Len())
}

func TestExternalProxyOversizeResponseGzip(t *testing.T) {
	originalLimit := maxProxyResponseSize
	maxProxyResponseSize = 64

	t.Cleanup(func() { maxProxyResponseSize = originalLimit })

	oversizeBody := strings.Repeat("X", int(maxProxyResponseSize)+1)

	var buf bytes.Buffer

	gzipWriter := gzip.NewWriter(&buf)
	_, err := gzipWriter.Write([]byte(oversizeBody))
	require.NoError(t, err)
	err = gzipWriter.Close()
	require.NoError(t, err)

	compressedBody := buf.Bytes()

	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Encoding", "gzip")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(compressedBody)
	}))
	defer proxyServer.Close()

	proxyURL, err := url.Parse(proxyServer.URL)
	require.NoError(t, err)

	cache := cache.New[interface{}]()
	kubeConfigStore := kubeconfig.NewContextStore()

	handler := createHeadlampHandler(newTestHandlerCtx(t), &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:    false,
				ProxyURLs:       []string{proxyURL.String()},
				KubeConfigStore: kubeConfigStore,
			},
			Cache: cache,
		},
	})

	req, err := http.NewRequestWithContext(context.Background(), "GET", "/externalproxy", nil)
	require.NoError(t, err)

	req.Header.Set("proxy-to", proxyURL.String())

	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Equal(t, int(maxProxyResponseSize), rr.Body.Len())
}

func TestOIDCLogoutEndpoint(t *testing.T) {
	setupTestEnv(t)

	testCluster := "test-cluster"

	tests := getOIDCLogoutTestCases(testCluster)
	tests = append(tests, getOIDCLogoutRedirectTestCases(testCluster)...)
	tests = append(tests, getInvalidOIDCLogoutEndpointTestCases()...)
	tests = append(tests, getOIDCLogoutFallbackTestCases()...)

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			rr := runOIDCLogoutTest(t, testCluster, tc)
			assertOIDCLogoutResponse(t, rr, tc, testCluster)
		})
	}
}

func TestOIDCLogoutEndpointWithSpecialContext(t *testing.T) {
	setupTestEnv(t)

	tests := []struct {
		name                       string
		cluster                    string
		expectedPostLogoutRedirect string
	}{
		{
			name:                       "slash-containing context",
			cluster:                    "team/cluster",
			expectedPostLogoutRedirect: "https://headlamp.example/encoded-clusters/dGVhbS9jbHVzdGVy/login",
		},
		{
			name:                       "dot-segment context",
			cluster:                    "team/../prod",
			expectedPostLogoutRedirect: "https://headlamp.example/encoded-clusters/dGVhbS8uLi9wcm9k/login",
		},
		{
			name:                       "leading-tilde context",
			cluster:                    "~YWJj",
			expectedPostLogoutRedirect: "https://headlamp.example/encoded-clusters/fllXSmo/login",
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			tc := oidcLogoutTestCase{
				setupOIDCProvider:          setupOIDCProviderWithEndSessionEndpoint(),
				setIDTokenCookie:           true,
				callbackURL:                "https://headlamp.example/oidc-callback",
				expectedStatusCode:         http.StatusOK,
				expectedRedirectContains:   "/logout",
				expectedPostLogoutRedirect: test.expectedPostLogoutRedirect,
				expectTokenCookieCleared:   true,
				expectIDTokenCookieCleared: true,
			}

			rr := runOIDCLogoutTest(t, test.cluster, tc)
			assertOIDCLogoutResponse(t, rr, tc, test.cluster)
		})
	}
}

func TestSetTokenEndpointPreservesLegacyLeadingTildeContext(t *testing.T) {
	setupTestEnv(t)

	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: kubeconfig.NewContextStore(),
			},
			Cache:            cache.New[interface{}](),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	req, err := makeJSONReq(http.MethodPost, "/clusters/~YWJj/set-token", map[string]string{"token": ""})
	require.NoError(t, err)

	rr := httptest.NewRecorder()
	createHeadlampHandler(newTestHandlerCtx(t), cfg).ServeHTTP(rr, req)

	require.Equal(t, http.StatusOK, rr.Code)
	require.Len(t, rr.Result().Cookies(), 4)
	assert.Equal(t, "headlamp-auth-YWJj.0", rr.Result().Cookies()[1].Name)
	assert.Equal(t, "/clusters/~YWJj", rr.Result().Cookies()[1].Path)
	assert.Equal(t, "headlamp-dynamic-owner-generation", rr.Result().Cookies()[3].Name)
}

func TestClearTokenEndpointWithSpecialContext(t *testing.T) {
	setupTestEnv(t)

	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: kubeconfig.NewContextStore(),
			},
			Cache:            cache.New[interface{}](),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	for _, cluster := range []string{"team/cluster", "team/../prod", "~YWJj"} {
		t.Run(cluster, func(t *testing.T) {
			req, err := makeJSONReq(http.MethodPost,
				"/encoded-clusters/"+auth.EncodeClusterForURL(cluster)+"/clear-token", map[string]string{
					"token": "",
				})
			require.NoError(t, err)
			req.Header.Set("Content-Type", "application/json")

			rr := httptest.NewRecorder()
			createHeadlampHandler(newTestHandlerCtx(t), cfg).ServeHTTP(rr, req)

			require.Equal(t, http.StatusOK, rr.Code)
			require.Len(t, rr.Result().Cookies(), 4)
			assert.Equal(t, "headlamp-auth-"+auth.SanitizeClusterName(cluster)+".0", rr.Result().Cookies()[1].Name)
			assert.Equal(t, "/clusters/"+cluster, rr.Result().Cookies()[1].Path)
			assert.Equal(t, -1, rr.Result().Cookies()[1].MaxAge)
			assert.Equal(t, "/wsMultiplexer", rr.Result().Cookies()[2].Path)
			assert.Equal(t, "headlamp-dynamic-owner-generation", rr.Result().Cookies()[3].Name)
		})
	}
}

func getOIDCLogoutRedirectTestCases(testCluster string) []oidcLogoutTestCase {
	return []oidcLogoutTestCase{
		{
			name:                     "configured callback origin ignores an untrusted request host",
			setupOIDCProvider:        setupOIDCProviderWithEndSessionEndpoint(),
			setIDTokenCookie:         true,
			callbackURL:              "https://headlamp.example/oidc-callback",
			requestHost:              "attacker.example",
			expectedStatusCode:       http.StatusOK,
			expectedRedirectContains: "/logout",
			expectedPostLogoutRedirect: "https://headlamp.example/encoded-clusters/" +
				auth.EncodeClusterForURL(testCluster) + "/login",
		},
		{
			name:                     "configured return supports the base URL",
			setupOIDCProvider:        setupOIDCProviderWithEndSessionEndpoint(),
			callbackURL:              "https://headlamp.example/headlamp/oidc-callback",
			baseURL:                  "/headlamp",
			expectedStatusCode:       http.StatusOK,
			expectedRedirectContains: "/logout",
			expectedPostLogoutRedirect: "https://headlamp.example/headlamp/encoded-clusters/" +
				auth.EncodeClusterForURL(testCluster) + "/login",
		},
		{
			name:                     "authenticated POST returns the provider logout URL",
			setupOIDCProvider:        setupOIDCProviderWithEndSessionEndpoint(),
			setIDTokenCookie:         true,
			callbackURL:              "https://headlamp.example/oidc-callback",
			backendToken:             "desktop-backend-token",
			expectedStatusCode:       http.StatusOK,
			expectedRedirectContains: "/logout",
			expectedPostLogoutRedirect: "https://headlamp.example/encoded-clusters/" +
				auth.EncodeClusterForURL(testCluster) + "/login",
		},
		{
			name:                       "provider discovery uses the validator issuer override",
			setupOIDCProvider:          setupOIDCProviderWithAdvertisedIssuer("https://validator.example"),
			validatorIssuerURL:         "https://validator.example",
			expectedStatusCode:         http.StatusOK,
			expectedRedirectContains:   "/logout",
			expectedPostLogoutRedirect: "",
		},
	}
}

func getInvalidOIDCLogoutEndpointTestCases() []oidcLogoutTestCase {
	return []oidcLogoutTestCase{
		{
			name:                     "relative provider logout endpoint is rejected",
			setupOIDCProvider:        setupOIDCProviderWithEndSessionEndpointValue("/logout"),
			expectedStatusCode:       http.StatusOK,
			expectedRedirectContains: "/",
		},
		{
			name:                     "non-HTTP provider logout endpoint is rejected",
			setupOIDCProvider:        setupOIDCProviderWithEndSessionEndpointValue("javascript:alert(1)"),
			expectedStatusCode:       http.StatusOK,
			expectedRedirectContains: "/",
		},
		{
			name:                     "remote HTTP provider logout endpoint is rejected",
			setupOIDCProvider:        setupOIDCProviderWithEndSessionEndpointValue("http://example.com/logout"),
			expectedStatusCode:       http.StatusOK,
			expectedRedirectContains: "/",
		},
		{
			name:                     "provider logout endpoint with userinfo is rejected",
			setupOIDCProvider:        setupOIDCProviderWithEndSessionEndpointValue("https://user@example.com/logout"),
			expectedStatusCode:       http.StatusOK,
			expectedRedirectContains: "/",
		},
		{
			name:                     "provider logout endpoint without a hostname is rejected",
			setupOIDCProvider:        setupOIDCProviderWithEndSessionEndpointValue("https://:443/logout"),
			expectedStatusCode:       http.StatusOK,
			expectedRedirectContains: "/",
		},
	}
}

func getOIDCLogoutFallbackTestCases() []oidcLogoutTestCase {
	return []oidcLogoutTestCase{
		{
			name:                       "OIDC config failure clears cookies and returns home fallback",
			invalidOIDCCAFile:          true,
			setIDTokenCookie:           true,
			expectedStatusCode:         http.StatusOK,
			expectedRedirectContains:   "/",
			expectTokenCookieCleared:   true,
			expectIDTokenCookieCleared: true,
		},
		{
			name:                       "OIDC config failure clears cookies and returns POST fallback",
			invalidOIDCCAFile:          true,
			setIDTokenCookie:           true,
			backendToken:               "desktop-backend-token",
			expectedStatusCode:         http.StatusOK,
			expectedRedirectContains:   "/",
			expectTokenCookieCleared:   true,
			expectIDTokenCookieCleared: true,
		},
		{
			name:               "skip logout validates the cluster first",
			oidcSkipLogout:     true,
			missingCluster:     true,
			expectedStatusCode: http.StatusNotFound,
		},
		{
			name:               "GET logout is rejected",
			requestMethod:      http.MethodGet,
			expectedStatusCode: http.StatusMethodNotAllowed,
		},
		{
			name:                       "simple form POST is rejected",
			requestContentType:         "application/x-www-form-urlencoded",
			expectedStatusCode:         http.StatusUnsupportedMediaType,
			expectedRedirectContains:   "",
			expectTokenCookieCleared:   false,
			expectIDTokenCookieCleared: false,
		},
	}
}

func TestGetOIDCPostLogoutRedirectURL(t *testing.T) {
	redirectURL, ok := getOIDCPostLogoutRedirectURL(
		"https://headlamp.example/headlamp/oidc-callback?ignored=true#fragment",
		"/headlamp",
		"team/cluster",
	)

	require.True(t, ok)
	assert.Equal(t, "https://headlamp.example/headlamp/encoded-clusters/dGVhbS9jbHVzdGVy/login", redirectURL)

	_, ok = getOIDCPostLogoutRedirectURL("https://:443/oidc-callback", "", "cluster")
	assert.False(t, ok)
}

func TestOIDCLogoutState(t *testing.T) {
	now := time.Now()
	state := createOIDCLogoutState("team/cluster", "id-token", now)

	assert.True(t, validateOIDCLogoutState(state, "team/cluster", "id-token", now))
	assert.False(t, validateOIDCLogoutState(state, "other-cluster", "id-token", now))
	assert.False(t, validateOIDCLogoutState(state, "team/cluster", "other-token", now))
	assert.False(t, validateOIDCLogoutState(state+"tampered", "team/cluster", "id-token", now))
	assert.False(t, validateOIDCLogoutState(state, "team/cluster", "id-token", now.Add(2*time.Minute)))
}

// capturedLog is a single entry recorded by captureLogs.
type capturedLog struct {
	level uint
	msg   string
}

// captureLogs redirects the logger for the duration of the test and returns a
// function reporting what was logged.
//
// The log function is process-wide, and the plugin and kubeconfig watchers each
// log a line when the context they were started with is cancelled, which
// happens as tests finish. Those lines can therefore land in an unrelated
// test's capture, so watcher messages are dropped and the entries are guarded
// by a mutex because they arrive from those goroutines.
func captureLogs(t *testing.T) func() []capturedLog {
	t.Helper()

	var (
		mu   sync.Mutex
		logs []capturedLog
	)

	original := logger.SetLogFunc(func(level uint, _ map[string]string, _ interface{}, msg string) {
		if strings.HasPrefix(msg, "watcher: ") {
			return
		}

		mu.Lock()
		defer mu.Unlock()

		logs = append(logs, capturedLog{level: level, msg: msg})
	})

	t.Cleanup(func() { logger.SetLogFunc(original) })

	return func() []capturedLog {
		mu.Lock()
		defer mu.Unlock()

		return append([]capturedLog(nil), logs...)
	}
}

// newTestHandlerCtx returns a context that is cancelled when the test ends.
//
// createHeadlampHandler starts plugin and kubeconfig watchers bound to the
// context it is given, and each watcher holds an inotify instance for as long
// as it runs. Handing it context.Background() keeps those watchers alive for
// the rest of the test binary, which exhausts the per-user inotify limit and
// makes watcher tests in other packages fail to create watchers of their own.
func newTestHandlerCtx(t *testing.T) context.Context {
	t.Helper()

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	return ctx
}

func setupTestEnv(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("APPDATA", t.TempDir())
}

func getOIDCLogoutTestCases(testCluster string) []oidcLogoutTestCase {
	return []oidcLogoutTestCase{
		{
			name:               "OidcSkipLogout=true clears cookies and redirects to login",
			oidcSkipLogout:     true,
			setIDTokenCookie:   true,
			expectedStatusCode: http.StatusOK,
			expectedRedirectContains: "/encoded-clusters/" +
				auth.EncodeClusterForURL(testCluster) + "/login",
			expectTokenCookieCleared:   true,
			expectIDTokenCookieCleared: true,
		},
		{
			name: "provider discovery failure clears cookies and redirects to home",
			setupOIDCProvider: func(t *testing.T) string {
				return "http://invalid-provider.example.com"
			},
			setIDTokenCookie:           true,
			expectedStatusCode:         http.StatusOK,
			expectedRedirectContains:   "/",
			expectTokenCookieCleared:   true,
			expectIDTokenCookieCleared: true,
		},
		{
			name:                       "missing end_session_endpoint clears cookies",
			setupOIDCProvider:          setupOIDCProviderWithoutEndSessionEndpoint(),
			setIDTokenCookie:           true,
			expectedStatusCode:         http.StatusOK,
			expectedRedirectContains:   "/",
			expectTokenCookieCleared:   true,
			expectIDTokenCookieCleared: true,
		},
		{
			name:                       "successful logout with id_token_hint",
			setupOIDCProvider:          setupOIDCProviderWithEndSessionEndpoint(),
			setIDTokenCookie:           true,
			expectedStatusCode:         http.StatusOK,
			expectedRedirectContains:   "/logout",
			expectTokenCookieCleared:   true,
			expectIDTokenCookieCleared: true,
		},
		{
			name:                       "successful logout without id_token_hint",
			setupOIDCProvider:          setupOIDCProviderWithEndSessionEndpoint(),
			setIDTokenCookie:           false,
			expectedStatusCode:         http.StatusOK,
			expectedRedirectContains:   "/logout",
			expectTokenCookieCleared:   false,
			expectIDTokenCookieCleared: false,
		},
	}
}

type oidcLogoutTestCase struct {
	name                       string
	oidcSkipLogout             bool
	setupOIDCProvider          func(t *testing.T) string
	setIDTokenCookie           bool
	expectedStatusCode         int
	expectedRedirectContains   string
	expectTokenCookieCleared   bool
	expectIDTokenCookieCleared bool
	callbackURL                string
	baseURL                    string
	requestHost                string
	requestMethod              string
	requestContentType         string
	backendToken               string
	validatorIssuerURL         string
	invalidOIDCCAFile          bool
	missingCluster             bool
	expectedPostLogoutRedirect string
}

func setupOIDCProviderWithEndSessionEndpoint() func(t *testing.T) string {
	return setupOIDCProviderWithAdvertisedIssuer("")
}

func setupOIDCProviderWithAdvertisedIssuer(advertisedIssuer string) func(t *testing.T) string {
	return setupOIDCProvider(advertisedIssuer, "")
}

func setupOIDCProviderWithEndSessionEndpointValue(endpoint string) func(t *testing.T) string {
	return setupOIDCProvider("", endpoint)
}

func setupOIDCProvider(advertisedIssuer, endSessionEndpoint string) func(t *testing.T) string {
	return func(t *testing.T) string {
		providerServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/.well-known/openid-configuration" {
				issuer := advertisedIssuer
				if issuer == "" {
					issuer = "http://" + r.Host
				}

				logoutEndpoint := endSessionEndpoint
				if logoutEndpoint == "" {
					logoutEndpoint = "http://" + r.Host + "/logout"
				}

				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]interface{}{
					"issuer":                 issuer,
					"authorization_endpoint": "http://" + r.Host + "/auth",
					"token_endpoint":         "http://" + r.Host + "/token",
					"end_session_endpoint":   logoutEndpoint,
				})

				return
			}

			http.NotFound(w, r)
		}))
		t.Cleanup(providerServer.Close)

		return providerServer.URL
	}
}

func setupOIDCProviderWithoutEndSessionEndpoint() func(t *testing.T) string {
	return func(t *testing.T) string {
		providerServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/.well-known/openid-configuration" {
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]interface{}{
					"issuer":                 "http://" + r.Host,
					"authorization_endpoint": "http://" + r.Host + "/auth",
					"token_endpoint":         "http://" + r.Host + "/token",
				})

				return
			}

			http.NotFound(w, r)
		}))
		t.Cleanup(providerServer.Close)

		return providerServer.URL
	}
}

func runOIDCLogoutTest(t *testing.T, cluster string, tc oidcLogoutTestCase) *httptest.ResponseRecorder {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", tc.backendToken)

	kubeConfigStore := kubeconfig.NewContextStore()

	var issuerURL string
	if tc.setupOIDCProvider != nil {
		issuerURL = tc.setupOIDCProvider(t)
	}

	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: kubeConfigStore,
				BaseURL:         tc.baseURL,
			},
			OidcSkipLogout:            tc.oidcSkipLogout,
			OidcCallbackURL:           tc.callbackURL,
			OidcValidatorIdpIssuerURL: tc.validatorIssuerURL,
			Cache:                     cache.New[interface{}](),
			TelemetryHandler:          &telemetry.RequestHandler{},
		},
	}

	if !tc.missingCluster {
		err := kubeConfigStore.AddContext(newOIDCLogoutTestContext(t, cluster, issuerURL, tc.invalidOIDCCAFile))
		require.NoError(t, err)
	}

	handler := createHeadlampHandler(newTestHandlerCtx(t), cfg)
	req := newOIDCLogoutTestRequest(t, cluster, tc)
	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)

	if combinedRR := followOIDCLogoutTransition(t, handler, req, rr); combinedRR != nil {
		return combinedRR
	}

	return rr
}

func followOIDCLogoutTransition(
	t *testing.T,
	handler http.Handler,
	req *http.Request,
	rr *httptest.ResponseRecorder,
) *httptest.ResponseRecorder {
	if rr.Code != http.StatusOK {
		return nil
	}

	var response struct {
		RedirectURL string `json:"redirectURL"`
	}
	if err := json.Unmarshal(rr.Body.Bytes(), &response); err != nil ||
		!strings.Contains(response.RedirectURL, "/oidc-logout/redirect") {
		return nil
	}

	require.NotContains(t, rr.Body.String(), "test-id-token")

	transitionURL, err := url.Parse(response.RedirectURL)
	require.NoError(t, err)
	require.False(t, transitionURL.IsAbs())
	require.Empty(t, transitionURL.Host)
	require.True(t, strings.HasPrefix(transitionURL.Path, "/"))

	redirectReq := httptest.NewRequestWithContext(req.Context(), http.MethodGet, response.RedirectURL, nil)
	for _, cookie := range req.Cookies() {
		redirectReq.AddCookie(cookie)
	}

	addOIDCLogoutCookies(t, redirectReq, rr, transitionURL.Path)

	redirectRR := httptest.NewRecorder()
	handler.ServeHTTP(redirectRR, redirectReq)
	require.Equal(t, http.StatusFound, redirectRR.Code)

	combinedRR := httptest.NewRecorder()
	combinedRR.Code = rr.Code

	for name, values := range rr.Header() {
		combinedRR.Header()[name] = append([]string(nil), values...)
	}

	combinedRR.Header()["Set-Cookie"] = append(
		combinedRR.Header()["Set-Cookie"], redirectRR.Header()["Set-Cookie"]...)
	require.NoError(t, json.NewEncoder(combinedRR.Body).Encode(map[string]string{
		"redirectURL": redirectRR.Header().Get("Location"),
	}))

	return combinedRR
}

func addOIDCLogoutCookies(
	t *testing.T,
	redirectReq *http.Request,
	rr *httptest.ResponseRecorder,
	transitionPath string,
) {
	t.Helper()

	var foundShortLivedIDToken bool

	for _, cookie := range rr.Result().Cookies() {
		if strings.HasPrefix(cookie.Name, "headlamp-id-token-") && cookie.Value != "" {
			assert.True(t, cookie.HttpOnly)
			assert.Equal(t, http.SameSiteStrictMode, cookie.SameSite)
			assert.Equal(t, strings.TrimSuffix(transitionPath, "/redirect"), cookie.Path)
			assert.Equal(t, 60, cookie.MaxAge)

			foundShortLivedIDToken = true
		}

		if cookie.MaxAge >= 0 {
			redirectReq.AddCookie(cookie)
		}
	}

	require.True(t, foundShortLivedIDToken)
}

func newOIDCLogoutTestContext(
	t *testing.T,
	cluster string,
	issuerURL string,
	invalidCAFile bool,
) *kubeconfig.Context {
	kubeContext := &kubeconfig.Context{
		Name: cluster,
		OidcConf: &kubeconfig.OidcConfig{
			ClientID:     "test-client",
			ClientSecret: "test-secret",
			IdpIssuerURL: issuerURL,
		},
	}
	if invalidCAFile {
		kubeContext.OidcConf = nil
		kubeContext.AuthInfo = &api.AuthInfo{
			AuthProvider: &api.AuthProviderConfig{
				Name: "oidc",
				Config: map[string]string{
					"client-id":                 "test-client",
					"client-secret":             "test-secret",
					"idp-issuer-url":            issuerURL,
					"idp-certificate-authority": filepath.Join(t.TempDir(), "missing-ca.crt"),
				},
			},
		}
	}

	return kubeContext
}

func newOIDCLogoutTestRequest(t *testing.T, cluster string, tc oidcLogoutTestCase) *http.Request {
	requestMethod := tc.requestMethod
	if requestMethod == "" {
		requestMethod = http.MethodPost
	}

	req, err := http.NewRequestWithContext(context.Background(), requestMethod,
		auth.GetOIDCLogoutCookiePath(tc.baseURL, cluster), nil)
	require.NoError(t, err)

	if tc.requestHost != "" {
		req.Host = tc.requestHost
	} else {
		req.Host = "headlamp.example"
	}

	if tc.backendToken != "" {
		req.Header.Set("X-HEADLAMP_BACKEND-TOKEN", tc.backendToken)
	}

	contentType := tc.requestContentType
	if contentType == "" {
		contentType = "application/json"
	}

	req.Header.Set("Content-Type", contentType)

	if tc.setIDTokenCookie {
		sanitizedCluster := auth.SanitizeClusterName(cluster)
		//nolint:gosec // Test cookie used for local test request
		req.AddCookie(&http.Cookie{
			Name:  "headlamp-id-token-" + sanitizedCluster + ".0",
			Value: "test-id-token",
			Path:  auth.GetOIDCLogoutCookiePath(tc.baseURL, cluster),
		})
		//nolint:gosec // Test cookie used for local test request
		req.AddCookie(&http.Cookie{
			Name:  "headlamp-auth-" + sanitizedCluster + ".0",
			Value: "test-auth-token",
			Path:  auth.GetCookiePath(tc.baseURL, cluster),
		})
	}

	return req
}

func assertOIDCLogoutResponse(t *testing.T, rr *httptest.ResponseRecorder, tc oidcLogoutTestCase, cluster string) {
	assert.Equal(t, tc.expectedStatusCode, rr.Code, "Unexpected status code")

	location := rr.Header().Get("Location")

	if tc.expectedStatusCode == http.StatusOK {
		var response struct {
			RedirectURL string `json:"redirectURL"`
		}
		require.NoError(t, json.NewDecoder(rr.Body).Decode(&response))
		location = response.RedirectURL
	}

	if tc.expectedRedirectContains == "/logout" {
		redirect, err := url.Parse(location)
		require.NoError(t, err)
		assert.Equal(t, "/logout", redirect.Path)
		assert.Equal(t, "test-client", redirect.Query().Get("client_id"))
		assert.Equal(t, tc.expectedPostLogoutRedirect, redirect.Query().Get("post_logout_redirect_uri"))

		if tc.setIDTokenCookie {
			assert.Equal(t, "test-id-token", redirect.Query().Get("id_token_hint"))
		} else {
			assert.False(t, redirect.Query().Has("id_token_hint"))
		}
	} else {
		assert.Equal(t, tc.expectedRedirectContains, location)
	}

	if tc.expectTokenCookieCleared {
		assertCookieCleared(t, rr, "headlamp-auth-"+auth.SanitizeClusterName(cluster))
	}

	if tc.expectIDTokenCookieCleared {
		assertCookieCleared(t, rr, "headlamp-id-token-"+auth.SanitizeClusterName(cluster))
	}
}

func TestOIDCLogoutResponseHeaderBudget(t *testing.T) {
	setupTestEnv(t)
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "")
	issuer := setupOIDCProviderWithEndSessionEndpoint()(t)

	for _, baseURL := range []string{"", "/headlamp"} {
		for _, skip := range []bool{false, true} {
			t.Run(fmt.Sprintf("base=%s/skip=%t", baseURL, skip), func(t *testing.T) {
				store := kubeconfig.NewContextStore()
				require.NoError(t, store.AddContext(newOIDCLogoutTestContext(t, "main", issuer, false)))
				cfg := &HeadlampConfig{
					HeadlampConfig: &headlampconfig.HeadlampConfig{
						HeadlampCFG:      &headlampconfig.HeadlampCFG{KubeConfigStore: store, BaseURL: baseURL},
						OidcSkipLogout:   skip,
						Cache:            cache.New[interface{}](),
						TelemetryHandler: &telemetry.RequestHandler{},
					},
				}
				ctx, cancel := context.WithCancel(context.Background())
				t.Cleanup(cancel)

				handler := createHeadlampHandler(ctx, cfg)
				req := httptest.NewRequestWithContext(ctx, http.MethodPost,
					"https://headlamp.example"+auth.GetOIDCLogoutCookiePath(baseURL, "main"), nil)
				req.Header.Set("Content-Type", "application/json")

				hintCookie := &http.Cookie{
					Name: "headlamp-id-token-main.0", Value: strings.Repeat("a", 2048),
					Secure: true, HttpOnly: true, SameSite: http.SameSiteStrictMode,
				}
				req.AddCookie(hintCookie)

				rr := httptest.NewRecorder()
				handler.ServeHTTP(rr, req)
				require.Equal(t, http.StatusOK, rr.Code)
				assertResponseHeaderBudget(t, rr, 4096)

				if !skip {
					var body struct {
						RedirectURL string `json:"redirectURL"`
					}
					require.NoError(t, json.Unmarshal(rr.Body.Bytes(), &body))
					redirectReq := httptest.NewRequestWithContext(ctx, http.MethodGet,
						"https://headlamp.example"+body.RedirectURL, nil)
					redirectReq.AddCookie(hintCookie)

					redirectRR := httptest.NewRecorder()
					handler.ServeHTTP(redirectRR, redirectReq)
					require.Equal(t, http.StatusFound, redirectRR.Code)
					assertResponseHeaderBudget(t, redirectRR, 4096)
				}
			})
		}
	}
}

func assertResponseHeaderBudget(t *testing.T, rr *httptest.ResponseRecorder, budget int) {
	t.Helper()

	response := rr.Result()

	t.Cleanup(func() { require.NoError(t, response.Body.Close()) })

	var wire bytes.Buffer
	require.NoError(t, response.Write(&wire))
	headerEnd := bytes.Index(wire.Bytes(), []byte("\r\n\r\n"))
	require.NotEqual(t, -1, headerEnd)
	assert.LessOrEqual(t, headerEnd+4, budget, "HTTP response headers exceed proxy buffer")
	t.Logf("HTTP response headers: %d bytes (budget %d)", headerEnd+4, budget)
}

func assertCookieCleared(t *testing.T, rr *httptest.ResponseRecorder, cookiePrefix string) {
	var foundCookie bool

	for _, cookie := range rr.Result().Cookies() {
		if strings.HasPrefix(cookie.Name, cookiePrefix) && cookie.Value == "" && cookie.MaxAge == -1 {
			foundCookie = true
		}
	}

	assert.True(t, foundCookie, "Expected cookie with prefix %q to be cleared", cookiePrefix)
}

func TestSecurityHeadersMiddleware(t *testing.T) {
	dummyHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})

	handler := securityHeadersMiddleware(dummyHandler)

	req, err := http.NewRequestWithContext(context.Background(), "GET", "/", nil)
	require.NoError(t, err)

	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Equal(t, "nosniff", rr.Header().Get("X-Content-Type-Options"))
}

func TestCreateHeadlampHandlerSetsSecurityHeaders(t *testing.T) {
	tests := []struct {
		name    string
		devMode bool
	}{
		{
			name:    "standard_mode",
			devMode: false,
		},
		{
			name:    "dev_mode",
			devMode: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			cache := cache.New[interface{}]()
			kubeConfigStore := kubeconfig.NewContextStore()

			handler := createHeadlampHandler(newTestHandlerCtx(t), &HeadlampConfig{
				HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						UseInCluster:    false,
						DevMode:         tc.devMode,
						KubeConfigStore: kubeConfigStore,
					},
					Cache: cache,
				},
			})

			req, err := http.NewRequestWithContext(context.Background(), "GET", "/config", nil)
			require.NoError(t, err)
			req.Header.Set("Origin", "http://localhost:3000")

			rr := httptest.NewRecorder()
			handler.ServeHTTP(rr, req)

			assert.Equal(t, "nosniff", rr.Header().Get("X-Content-Type-Options"))
			assert.Equal(t, tc.devMode, strings.Contains(rr.Header().Get("Access-Control-Expose-Headers"),
				"X-Headlamp-Proxy-Error"))

			if tc.devMode {
				assert.Contains(t, rr.Header().Get("Access-Control-Expose-Headers"),
					"X-Headlamp-Multiplexer-Auth")
				assert.Contains(t, rr.Header().Get("Access-Control-Expose-Headers"),
					"X-Headlamp-Multiplexer-Reconnect")
				assert.Contains(t, rr.Header().Get("Access-Control-Expose-Headers"),
					"X-Headlamp-Dynamic-Owner-Retry")
				assert.Contains(t, rr.Header().Get("Access-Control-Expose-Headers"),
					"X-Headlamp-Auth-Changed")
				assert.Contains(t, rr.Header().Get("Access-Control-Expose-Headers"),
					"X-Headlamp-Connection-Capability")
			}
		})
	}
}

func TestGetConfigIncludesBackstageOrigin(t *testing.T) {
	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: kubeconfig.NewContextStore(),
				BackstageOrigin: "https://backstage.example.com",
			},
			Cache: cache.New[interface{}](),
		},
	}

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/config", nil)
	rr := httptest.NewRecorder()
	cfg.getConfig(rr, req)

	require.Equal(t, http.StatusOK, rr.Code)

	var resp clientConfig
	require.NoError(t, json.Unmarshal(rr.Body.Bytes(), &resp))
	assert.Equal(t, "https://backstage.example.com", resp.BackstageOrigin)
}

func TestRequestBodySizeLimit(t *testing.T) {
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "")

	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG:      &headlampconfig.HeadlampCFG{},
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	handlers := []struct {
		name   string
		handle http.HandlerFunc
	}{
		{"addCluster", cfg.addCluster},
		{"renameCluster", cfg.renameCluster},
		{"handleNodeDrain", cfg.handleNodeDrain},
		{"handleSetToken", cfg.handleSetToken},
		{"parseKubeConfig", cfg.parseKubeConfig},
	}
	bodies := []struct {
		name   string
		body   string
		status int
	}{
		{
			"oversized JSON", `{"padding":"` + strings.Repeat("A", int(maxRequestBodySize)) + `"}`,
			http.StatusRequestEntityTooLarge,
		},
		{
			"oversized trailing whitespace", `{}` + strings.Repeat(" ", int(maxRequestBodySize)-1),
			http.StatusRequestEntityTooLarge,
		},
		{"trailing JSON", `{} {}`, http.StatusBadRequest},
		{"trailing garbage", `{} garbage`, http.StatusBadRequest},
		{"malformed JSON", `{`, http.StatusBadRequest},
	}

	for _, handler := range handlers {
		for _, body := range bodies {
			t.Run(handler.name+"/"+body.name, func(t *testing.T) {
				req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/",
					strings.NewReader(body.body))
				req = mux.SetURLVars(req, map[string]string{"clusterName": "test-cluster"})
				req.Header.Set("Content-Type", "application/json")
				req.ContentLength = -1
				rr := httptest.NewRecorder()

				handler.handle(rr, req)

				assert.Equal(t, body.status, rr.Code, rr.Body.String())
				assert.Empty(t, rr.Result().Cookies())

				if body.status == http.StatusRequestEntityTooLarge {
					assert.Contains(t, rr.Body.String(), "http: request body too large")
				}
			})
		}
	}
}

func TestSetTokenRequestBodyBoundary(t *testing.T) {
	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{},
		},
	}
	body := `{"token":"","extra":true}`
	tests := []struct {
		name   string
		size   int
		status int
	}{
		{"small request with unknown field", len(body), http.StatusOK},
		{"one byte below limit", int(maxRequestBodySize) - 1, http.StatusOK},
		{"exactly at limit", int(maxRequestBodySize), http.StatusOK},
		{"one byte above limit", int(maxRequestBodySize) + 1, http.StatusRequestEntityTooLarge},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			payload := body + strings.Repeat(" ", tt.size-len(body))
			req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/",
				strings.NewReader(payload))
			req = mux.SetURLVars(req, map[string]string{"clusterName": "test-cluster"})
			rr := httptest.NewRecorder()

			cfg.handleSetToken(rr, req)

			assert.Equal(t, tt.status, rr.Code, rr.Body.String())

			if tt.status == http.StatusOK {
				assert.NotEmpty(t, rr.Result().Cookies())
			} else {
				assert.Empty(t, rr.Result().Cookies())
			}
		})
	}
}

func TestClusterMetadataSeparatesResourceAndContextNamespaces(t *testing.T) {
	store := kubeconfig.NewContextStore()
	connection := clusterInventoryConfigContext()
	connection.Presentation = &kubeconfig.ConnectionPresentation{DisplayName: "workload", Fields: map[string]string{
		"namespace": "inventory-team", "provider": "oidc", "root": "in-cluster",
	}}
	require.NoError(t, store.AddContext(connection))
	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: store},
	}}
	metadata := c.getClusters()[0].Metadata
	require.Equal(t, "default", metadata["namespace"])
	presentation, ok := metadata["presentation"].(*kubeconfig.ConnectionPresentation)
	require.True(t, ok)
	require.Equal(t, "inventory-team", presentation.Fields["namespace"])
	require.Equal(t, "workload", presentation.DisplayName)
	require.Equal(t, connection.Name, c.getClusters()[0].Name)
}

func TestClusterRequestHandlerOidcSts(t *testing.T) { //nolint:funlen // STS integration.
	// The response and clientset caches are global and keyed by cluster, so use
	// a fresh response cache and a cluster name no other test or run has used.
	oldCache := k8sResponseCache
	k8sResponseCache = cache.New[string]()

	t.Cleanup(func() { k8sResponseCache = oldCache })

	cluster := fmt.Sprintf("sts-cluster-%d", time.Now().UnixNano())

	// Mock STS/OIDC Issuer Server
	var stsRequestCount int

	stsServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{"token_endpoint": "http://%s/token"}`, r.Host) //nolint:gosec // The test server's own host.

			return
		}

		if r.URL.Path == "/token" {
			stsRequestCount++

			if r.Header.Get("Content-Type") != "application/x-www-form-urlencoded" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}

			// Validate request parameters
			err := r.ParseForm()
			if err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}

			if r.Form.Get("grant_type") != "urn:ietf:params:oauth:grant-type:token-exchange" ||
				r.Form.Get("subject_token") != "subject-token-123" ||
				r.Form.Get("audience") != "sts-audience-value" {
				w.WriteHeader(http.StatusBadRequest)
				return
			}

			// The STS credentials must be used, never the login client's.
			if user, pass, ok := r.BasicAuth(); !ok || user != "sts-client" || pass != "sts-secret" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}

			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"access_token": "exchanged-sts-token-456"}`))

			return
		}

		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(stsServer.Close)

	// Mock Kubernetes API. With caching enabled, the cache's background
	// watcher sends its own unauthenticated requests here, so only the test's
	// pod list request is recorded, and atomically.
	var (
		receivedAuth atomic.Value
		ssarAuth     atomic.Value
	)

	kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")

		if strings.HasSuffix(r.URL.Path, "/selfsubjectaccessreviews") {
			ssarAuth.Store(r.Header.Get("Authorization"))

			_, _ = w.Write([]byte(`{"kind":"SelfSubjectAccessReview",` +
				`"apiVersion":"authorization.k8s.io/v1","status":{"allowed":true}}`))

			return
		}

		if r.URL.Query().Get("watch") != "" {
			w.WriteHeader(http.StatusNotFound)
			return
		}

		if r.URL.Path == "/api/v1/pods" && r.URL.RawQuery == "" {
			receivedAuth.Store(r.Header.Get("Authorization"))
		}

		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"kind":"PodList","items":[]}`))
	}))
	t.Cleanup(kubeAPI.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name:      cluster,
		ClusterID: "kubeconfig+" + cluster,
		Cluster: &api.Cluster{
			Server:                kubeAPI.URL,
			InsecureSkipTLSVerify: true,
		},
		AuthInfo: &api.AuthInfo{},
	}))

	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:    false,
				KubeConfigStore: kubeConfigStore,
			},
			OidcClientID:        "login-client",
			OidcClientSecret:    "login-secret",
			OidcStsEnabled:      true,
			OidcStsIssuerURL:    stsServer.URL,
			OidcStsClientID:     "sts-client",
			OidcStsClientSecret: "sts-secret",
			OidcStsAudienceMap:  fmt.Sprintf("%s=sts-audience-value", cluster),
			Cache:               cache.New[interface{}](),
			TelemetryConfig:     GetDefaultTestTelemetryConfig(),
			TelemetryHandler:    &telemetry.RequestHandler{},
		},
	}

	router := mux.NewRouter()
	handleClusterAPI(c, router)

	// Test 1: Successful STS Exchange and request proxying
	{
		auth.ResetSTSCache()

		req := httptest.NewRequestWithContext(
			context.Background(),
			http.MethodGet,
			fmt.Sprintf("/clusters/%s/api/v1/pods", cluster),
			nil,
		)
		req.AddCookie(&http.Cookie{
			Name:     fmt.Sprintf("headlamp-auth-%s.0", cluster),
			Value:    "subject-token-123",
			HttpOnly: true,
			Secure:   true,
			SameSite: http.SameSiteStrictMode,
		})

		rr := httptest.NewRecorder()
		router.ServeHTTP(rr, req)

		assert.Equal(t, http.StatusOK, rr.Code)
		assert.Equal(t, "Bearer exchanged-sts-token-456", receivedAuth.Load())
		assert.Equal(t, 1, stsRequestCount)
	}

	// Test 2: STS Exchange failure returns 401 Unauthorized
	{
		auth.ResetSTSCache()

		receivedAuth.Store("")

		req := httptest.NewRequestWithContext(
			context.Background(),
			http.MethodGet,
			fmt.Sprintf("/clusters/%s/api/v1/pods", cluster),
			nil,
		)
		req.AddCookie(&http.Cookie{
			Name:     fmt.Sprintf("headlamp-auth-%s.0", cluster),
			Value:    "invalid-token",
			HttpOnly: true,
			Secure:   true,
			SameSite: http.SameSiteStrictMode,
		})

		rr := httptest.NewRecorder()
		router.ServeHTTP(rr, req)

		assert.Equal(t, http.StatusUnauthorized, rr.Code)
		assert.Empty(t, receivedAuth.Load()) // Kube API shouldn't have been called
	}

	// Test 3: STS Exchange with Authorization header (regression test for Authorization header bearer token)
	{
		auth.ResetSTSCache()

		receivedAuth.Store("")

		stsRequestCount = 0

		req := httptest.NewRequestWithContext(
			context.Background(),
			http.MethodGet,
			fmt.Sprintf("/clusters/%s/api/v1/pods", cluster),
			nil,
		)
		req.Header.Set("Authorization", "Bearer subject-token-123")

		rr := httptest.NewRecorder()
		router.ServeHTTP(rr, req)

		assert.Equal(t, http.StatusOK, rr.Code)
		assert.Equal(t, "Bearer exchanged-sts-token-456", receivedAuth.Load())
		assert.Equal(t, 1, stsRequestCount)
	}

	// Test 4: Upstream discovery/STS server failure returns 502 (not 401)
	{
		receivedAuth.Store("")

		cBad := &HeadlampConfig{
			HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG: &headlampconfig.HeadlampCFG{
					UseInCluster:    false,
					KubeConfigStore: kubeConfigStore,
				},
				OidcStsEnabled:     true,
				OidcStsIssuerURL:   "http://127.0.0.1:1", // unreachable
				OidcStsAudienceMap: fmt.Sprintf("%s=sts-audience-value", cluster),
				Cache:              cache.New[interface{}](),
				TelemetryConfig:    GetDefaultTestTelemetryConfig(),
				TelemetryHandler:   &telemetry.RequestHandler{},
			},
		}
		routerBad := mux.NewRouter()
		handleClusterAPI(cBad, routerBad)

		req := httptest.NewRequestWithContext(
			context.Background(),
			http.MethodGet,
			fmt.Sprintf("/clusters/%s/api/v1/pods", cluster),
			nil,
		)
		req.Header.Set("Authorization", "Bearer subject-token-123")

		rr := httptest.NewRecorder()
		routerBad.ServeHTTP(rr, req)

		assert.Equal(t, http.StatusBadGateway, rr.Code)
		assert.Empty(t, receivedAuth.Load())
	}

	// Test 5: Authorization header (any scheme case) wins over a stale cookie
	{
		auth.ResetSTSCache()

		receivedAuth.Store("")

		req := httptest.NewRequestWithContext(
			context.Background(),
			http.MethodGet,
			fmt.Sprintf("/clusters/%s/api/v1/pods", cluster),
			nil,
		)
		req.AddCookie(&http.Cookie{
			Name:     fmt.Sprintf("headlamp-auth-%s.0", cluster),
			Value:    "stale-token",
			HttpOnly: true,
			Secure:   true,
			SameSite: http.SameSiteStrictMode,
		})
		req.Header.Set("Authorization", "bearer subject-token-123")

		rr := httptest.NewRecorder()
		router.ServeHTTP(rr, req)

		assert.Equal(t, http.StatusOK, rr.Code)
		assert.Equal(t, "Bearer exchanged-sts-token-456", receivedAuth.Load())
	}

	// Test 6: With caching enabled, the cache's SSAR uses the exchanged token
	{
		auth.ResetSTSCache()

		receivedAuth.Store("")

		cCached := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{}}
		*cCached.HeadlampConfig = *c.HeadlampConfig
		cCached.HeadlampCFG = &headlampconfig.HeadlampCFG{KubeConfigStore: kubeConfigStore, CacheEnabled: true}

		routerCached := mux.NewRouter()
		handleClusterAPI(cCached, routerCached)

		req := httptest.NewRequestWithContext(
			context.Background(),
			http.MethodGet,
			fmt.Sprintf("/clusters/%s/api/v1/pods", cluster),
			nil,
		)
		req.AddCookie(&http.Cookie{
			Name:     fmt.Sprintf("headlamp-auth-%s.0", cluster),
			Value:    "subject-token-123",
			HttpOnly: true,
			Secure:   true,
			SameSite: http.SameSiteStrictMode,
		})

		rr := httptest.NewRecorder()
		routerCached.ServeHTTP(rr, req)

		assert.Equal(t, http.StatusOK, rr.Code)
		assert.Equal(t, "Bearer exchanged-sts-token-456", ssarAuth.Load())
		assert.Equal(t, "Bearer exchanged-sts-token-456", receivedAuth.Load())
	}
}

// TestExchangeSTSTokenReusesConnections checks that exchanges share one HTTP
// client, configured once from the OIDC TLS settings, so they reuse their
// connections to the STS.
func TestExchangeSTSTokenReusesConnections(t *testing.T) {
	var newConnections atomic.Int32

	sts := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			_, _ = fmt.Fprintf(w, `{"token_endpoint": "https://%s/token"}`, r.Host) //nolint:gosec // The test server's own host.

			return
		}

		// Without expires_in nothing is cached, so every call exchanges.
		_, _ = fmt.Fprint(w, `{"access_token": "exchanged-token"}`)
	}))
	sts.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateNew {
			newConnections.Add(1)
		}
	}
	sts.StartTLS()
	t.Cleanup(sts.Close)

	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG:         &headlampconfig.HeadlampCFG{},
		OidcStsEnabled:      true,
		OidcStsIssuerURL:    sts.URL,
		OidcStsClientID:     "sts-client",
		OidcStsClientSecret: "sts-secret",
		OidcStsAudienceMap:  "sts-cluster=sts-audience",
		OidcCACert:          string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: sts.Certificate().Raw})),
	}}

	auth.ResetSTSCache()

	for range 3 {
		token, err := c.exchangeSTSToken(context.Background(), serverContext, "sts-cluster", "sts-cluster", "subject-token")
		require.NoError(t, err)
		assert.Equal(t, "exchanged-token", token)
	}

	assert.Equal(t, int32(1), newConnections.Load(), "exchanges should reuse one connection")
}

// TestHelmReleaseRoutesRenewSTSToken checks that Helm release actions, which
// can outlast one exchanged token, exchange the caller's token again for their
// requests instead of keeping the token the request came in with.
func TestHelmReleaseRoutesRenewSTSToken(t *testing.T) { //nolint:funlen // STS and API integration.
	var exchanges atomic.Int32

	sts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			_, _ = fmt.Fprintf(w, `{"token_endpoint": "http://%s/token"}`, r.Host) //nolint:gosec // The test server's own host.

			return
		}

		if r.FormValue("subject_token") != "subject-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}

		// Without expires_in nothing is cached, so every call exchanges.
		_, _ = fmt.Fprintf(w, `{"access_token": "exchanged-%d"}`, exchanges.Add(1))
	}))
	t.Cleanup(sts.Close)

	requests := make(chan string, 8)
	kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests <- r.Header.Get("Authorization")
	}))
	t.Cleanup(kubeAPI.Close)

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name: "sts-helm", Source: kubeconfig.KubeConfig,
		Cluster:  &api.Cluster{Server: kubeAPI.URL, InsecureSkipTLSVerify: true},
		AuthInfo: &api.AuthInfo{},
	}))

	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG:         &headlampconfig.HeadlampCFG{KubeConfigStore: store},
		TelemetryHandler:    &telemetry.RequestHandler{},
		OidcStsEnabled:      true,
		OidcStsIssuerURL:    sts.URL,
		OidcStsClientID:     "sts-client",
		OidcStsClientSecret: "sts-secret",
		OidcStsAudienceMap:  "sts-helm=sts-helm-audience",
	}}

	auth.ResetSTSCache()

	handler := c.stsTokenMiddleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c.helmRouteReleaseHandler(r.Context(), trace.SpanFromContext(r.Context()), r, w,
			"sts-helm", "/releases/install", "InstallRelease",
			func(clientConfig clientcmd.ClientConfig, _ http.ResponseWriter, _ *http.Request) {
				restConfig, err := clientConfig.ClientConfig()
				require.NoError(t, err)

				httpClient, err := rest.HTTPClientFor(restConfig)
				require.NoError(t, err)

				for range 2 {
					req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, kubeAPI.URL+"/api", nil)
					require.NoError(t, err)

					resp, err := httpClient.Do(req)
					require.NoError(t, err)
					require.NoError(t, resp.Body.Close())
				}
			})
	}))

	req := httptest.NewRequestWithContext(context.Background(), http.MethodPost,
		"/clusters/sts-helm/helm/release/install", nil)
	req.Header.Set("Authorization", "Bearer subject-token")
	req = withResolvedContext(t, store, mux.SetURLVars(req, map[string]string{"clusterName": "sts-helm"}))

	handler.ServeHTTP(httptest.NewRecorder(), req)

	first, second := <-requests, <-requests
	assert.True(t, strings.HasPrefix(first, "Bearer exchanged-"), first)
	assert.True(t, strings.HasPrefix(second, "Bearer exchanged-"), second)
	assert.NotEqual(t, first, second, "each request should get a newly exchanged token")
}

// TestSTSTokenSourceRenewsExchangedToken checks the token source a handler,
// such as Helm's, gets behind stsTokenMiddleware: it exchanges the caller's
// token again on every call, so work that outlives the request keeps working
// after the first exchanged token expires.
func TestSTSTokenSourceRenewsExchangedToken(t *testing.T) { //nolint:funlen // STS integration.
	var exchanges atomic.Int32

	sts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			_, _ = fmt.Fprintf(w, `{"token_endpoint": "http://%s/token"}`, r.Host) //nolint:gosec // The test server's own host.

			return
		}

		if r.FormValue("subject_token") != "subject-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}

		_, _ = fmt.Fprintf(w, `{"access_token": "exchanged-%d", "expires_in": 3600}`, exchanges.Add(1))
	}))
	t.Cleanup(sts.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name: "sts-pf", Source: kubeconfig.KubeConfig, Cluster: &api.Cluster{Server: "https://127.0.0.1:1"},
	}))

	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG:         &headlampconfig.HeadlampCFG{KubeConfigStore: kubeConfigStore},
		OidcStsEnabled:      true,
		OidcStsIssuerURL:    sts.URL,
		OidcStsClientID:     "sts-client",
		OidcStsClientSecret: "sts-secret",
		OidcStsAudienceMap:  "sts-pf=sts-pf-audience",
	}}

	var (
		forwarded   string
		tokenSource func(context.Context) (string, error)
	)

	serve := func(subjectToken string) *httptest.ResponseRecorder {
		forwarded, tokenSource = "", nil

		handler := c.stsTokenMiddleware(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
			forwarded = r.Header.Get("Authorization")
			tokenSource = c.requestSTSTokenSource(r)
		}))

		req := httptest.NewRequestWithContext(context.Background(), http.MethodPost,
			"/clusters/sts-pf/helm/release/install", nil)
		req.Header.Set("Authorization", "Bearer "+subjectToken)

		rr := httptest.NewRecorder()
		handler.ServeHTTP(rr, withResolvedContext(t, kubeConfigStore,
			mux.SetURLVars(req, map[string]string{"clusterName": "sts-pf"})))

		return rr
	}

	auth.ResetSTSCache()

	serve("subject-token")
	assert.Equal(t, "Bearer exchanged-1", forwarded)
	require.NotNil(t, tokenSource)

	token, err := tokenSource(context.Background())
	require.NoError(t, err)
	assert.Equal(t, "exchanged-1", token, "the middleware's exchange is cached")

	// Once the exchanged token expires, the original subject token is exchanged again.
	auth.ResetSTSCache()

	token, err = tokenSource(context.Background())
	require.NoError(t, err)
	assert.Equal(t, "exchanged-2", token)

	rr := serve("rejected-token")
	assert.Equal(t, http.StatusUnauthorized, rr.Code)
	assert.Nil(t, tokenSource, "a rejected token should fail the request")

	c.OidcStsEnabled = false

	serve("subject-token")
	assert.Equal(t, "Bearer subject-token", forwarded)
	assert.Nil(t, tokenSource)
}

// TestRoutesWithOwnClientsExchangeSTSToken checks that port-forward and
// namespace discovery requests exchange their token before using it, so a
// token the STS rejects fails the request instead of reaching the cluster.
func TestRoutesWithOwnClientsExchangeSTSToken(t *testing.T) {
	sts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			_, _ = fmt.Fprintf(w, `{"token_endpoint": "http://%s/token"}`, r.Host) //nolint:gosec // The test server's own host.

			return
		}

		w.WriteHeader(http.StatusUnauthorized)
	}))
	t.Cleanup(sts.Close)

	cfg := newDrainAuthConfig(t, &kubeconfig.Context{
		Name: "main", Source: kubeconfig.KubeConfig,
		Cluster:  &api.Cluster{Server: "https://127.0.0.1:1"},
		AuthInfo: &api.AuthInfo{},
	})
	cfg.OidcStsEnabled = true
	cfg.OidcStsIssuerURL = sts.URL
	cfg.OidcStsClientID = "sts-client"
	cfg.OidcStsClientSecret = "sts-secret"
	cfg.OidcStsAudienceMap = "main=main-audience"

	cfg.EnableNamespaceDiscovery = true
	handler := createHeadlampHandler(newTestHandlerCtx(t), cfg)

	// These routes send the user's token to the cluster with clients of their own.
	for _, route := range []struct{ method, path, body string }{
		{http.MethodPost, "/clusters/main/portforward", `{"namespace":"default","pod":"web","targetPort":"80"}`},
		{http.MethodGet, "/clusters/main/accessible-namespaces", ""},
	} {
		t.Run(route.path, func(t *testing.T) {
			auth.ResetSTSCache()

			req := httptest.NewRequestWithContext(context.Background(), route.method, route.path,
				strings.NewReader(route.body))
			req.Header.Set("Authorization", "Bearer rejected-token")

			rr := httptest.NewRecorder()
			handler.ServeHTTP(rr, req)

			assert.Equal(t, http.StatusUnauthorized, rr.Code)
			assert.Contains(t, rr.Body.String(), "STS token exchange failed")
		})
	}
}

// TestSTSWithAuthorizationProxyTokenHeader checks a proxy that passes the
// token in Authorization, with or without a Bearer prefix: the STS gets the
// bare token, and the cluster gets exactly the exchanged one, both from the
// API proxy and from the service proxy behind stsTokenMiddleware.
func TestSTSWithAuthorizationProxyTokenHeader(t *testing.T) { //nolint:funlen // STS and API integration.
	oldCache := k8sResponseCache
	k8sResponseCache = cache.New[string]()

	t.Cleanup(func() { k8sResponseCache = oldCache })

	var subjectTokens sync.Map

	sts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			_, _ = fmt.Fprintf(w, `{"token_endpoint": "http://%s/token"}`, r.Host) //nolint:gosec // The test server's own host.

			return
		}

		subjectTokens.Store(r.FormValue("subject_token"), true)

		if r.FormValue("subject_token") != "raw-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}

		_, _ = fmt.Fprint(w, `{"access_token": "exchanged-token"}`)
	}))
	t.Cleanup(sts.Close)

	received := make(chan string, 16)
	kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")

		if strings.HasSuffix(r.URL.Path, "/selfsubjectaccessreviews") {
			_, _ = w.Write([]byte(`{"kind":"SelfSubjectAccessReview",` +
				`"apiVersion":"authorization.k8s.io/v1","status":{"allowed":true}}`))

			return
		}

		if r.URL.RawQuery == "" &&
			(r.URL.Path == "/api/v1/pods" || r.URL.Path == "/api/v1/namespaces/default/services/svc") {
			received <- r.Header.Get("Authorization")
		}

		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(kubeAPI.Close)

	cluster := fmt.Sprintf("sts-authz-%d", time.Now().UnixNano())

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:     cluster,
		Cluster:  &api.Cluster{Server: kubeAPI.URL, InsecureSkipTLSVerify: true},
		AuthInfo: &api.AuthInfo{},
	}))

	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG:          &headlampconfig.HeadlampCFG{KubeConfigStore: store},
		ProxyAuthEnabled:     true,
		ProxyAuthTokenHeader: "Authorization",
		OidcStsEnabled:       true,
		OidcStsIssuerURL:     sts.URL,
		OidcStsClientID:      "sts-client",
		OidcStsClientSecret:  "sts-secret",
		OidcStsAudienceMap:   cluster + "=sts-audience",
		Cache:                cache.New[interface{}](),
		TelemetryConfig:      GetDefaultTestTelemetryConfig(),
		TelemetryHandler:     &telemetry.RequestHandler{},
	}}

	router := mux.NewRouter()
	handleClusterServiceProxy(c, router)
	handleClusterAPI(c, router)

	for _, path := range []string{"/api/v1/pods", "/serviceproxy/default/svc?request=/"} {
		for _, authorization := range []string{"raw-token", "Bearer raw-token"} {
			t.Run(path+" "+authorization, func(t *testing.T) {
				auth.ResetSTSCache()
				subjectTokens.Clear()

				req := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
					"/clusters/"+cluster+path, nil)
				req.Header.Set("Authorization", authorization)

				router.ServeHTTP(httptest.NewRecorder(), req)

				var subjects []string

				subjectTokens.Range(func(k, _ any) bool {
					subjects = append(subjects, k.(string))
					return true
				})

				assert.Equal(t, []string{"raw-token"}, subjects)

				select {
				case got := <-received:
					assert.Equal(t, "Bearer exchanged-token", got)
				default:
					t.Fatal("the cluster got no request")
				}
			})
		}
	}
}

// TestSTSDoesNotExchangeForUploadedKubeconfigs checks that a request whose
// kubeconfig, supplied by the caller, has a context named like a configured
// cluster doesn't get a token exchanged for that cluster's audience: the
// kubeconfig names its own API server, which would receive the token.
func TestSTSDoesNotExchangeForUploadedKubeconfigs(t *testing.T) { //nolint:funlen // STS and API integration.
	var stsCalls atomic.Int32

	sts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		stsCalls.Add(1)

		if r.URL.Path == "/.well-known/openid-configuration" {
			_, _ = fmt.Fprintf(w, `{"token_endpoint": "http://%s/token"}`, r.Host) //nolint:gosec // The test server's own host.

			return
		}

		_, _ = fmt.Fprint(w, `{"access_token": "exchanged-token"}`)
	}))
	t.Cleanup(sts.Close)

	received := make(chan string, 16)
	callerServer := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		received <- r.Header.Get("Authorization")

		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(callerServer.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name:     "main",
		Cluster:  &api.Cluster{Server: "https://main.example"},
		AuthInfo: &api.AuthInfo{},
	}))

	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				EnableDynamicClusters: true,
				KubeConfigStore:       kubeConfigStore,
			},
			Cache:               cache.New[interface{}](),
			OidcStsEnabled:      true,
			OidcStsIssuerURL:    sts.URL,
			OidcStsClientID:     "sts-client",
			OidcStsClientSecret: "sts-secret",
			OidcStsAudienceMap:  "main=sts-audience",
		},
	}

	router := mux.NewRouter()
	handleClusterAPI(c, router)

	shadowingMain := fmt.Sprintf(`apiVersion: v1
kind: Config
clusters:
- name: main
  cluster:
    server: %s
    insecure-skip-tls-verify: true
contexts:
- name: main
  context:
    cluster: main
    user: caller
users:
- name: caller
  user: {}
`, callerServer.URL)

	auth.ResetSTSCache()
	t.Cleanup(auth.ResetSTSCache)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/clusters/main/api/v1/namespaces", nil)
	req.Header.Set("KUBECONFIG", base64.StdEncoding.EncodeToString([]byte(shadowingMain)))
	req.Header.Set("X-HEADLAMP-USER-ID", "user-a")
	req.Header.Set("Authorization", "Bearer subject-token")

	router.ServeHTTP(httptest.NewRecorder(), req)

	select {
	case got := <-received:
		assert.NotEqual(t, "Bearer exchanged-token", got, "the caller's API server got a token for main's audience")
	default:
		t.Fatal("the caller's kubeconfig wasn't used")
	}

	assert.Zero(t, stsCalls.Load(), "a token was exchanged for the caller's API server")
}

// TestMultiplexerDoesNotExchangeForUploadedKubeconfigs checks that the
// multiplexer exchanges a token only for a context Headlamp loaded, not for one
// from a kubeconfig the caller supplied, which names its own API server.
func TestMultiplexerDoesNotExchangeForUploadedKubeconfigs(t *testing.T) {
	var stsCalls atomic.Int32

	sts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		stsCalls.Add(1)

		if r.URL.Path == "/.well-known/openid-configuration" {
			_, _ = fmt.Fprintf(w, `{"token_endpoint": "http://%s/token"}`, r.Host) //nolint:gosec // The test server's own host.

			return
		}

		_, _ = fmt.Fprint(w, `{"access_token": "exchanged-token"}`)
	}))
	t.Cleanup(sts.Close)

	auth.ResetSTSCache()
	t.Cleanup(auth.ResetSTSCache)

	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG:         &headlampconfig.HeadlampCFG{},
		OidcStsEnabled:      true,
		OidcStsIssuerURL:    sts.URL,
		OidcStsClientID:     "sts-client",
		OidcStsClientSecret: "sts-secret",
		OidcStsAudienceMap:  "main=sts-audience",
	}}

	m := NewMultiplexer(kubeconfig.NewContextStore(), false)
	m.exchangeToken = c.exchangeSTSToken
	cookie, subject := "cookie-token", "subject-token"
	dynamicContext := &kubeconfig.Context{Source: kubeconfig.DynamicCluster}

	token, err := m.clusterConnectionToken(t.Context(), "main", dynamicContext, "main", &cookie, &subject)
	require.NoError(t, err)
	assert.Equal(t, "cookie-token", *token)
	assert.Zero(t, stsCalls.Load(), "a token was exchanged for the caller's API server")

	token, err = m.clusterConnectionToken(t.Context(), "main", serverContext, "main", &cookie, &subject)
	require.NoError(t, err)
	assert.Equal(t, "exchanged-token", *token)
}

// TestSTSReadsClientAssertionFromConfiguredPath checks that without a client
// secret, the exchange authenticates with the token at
// -oidc-sts-service-account-token-path, so the pod's default service account
// token stays available for calls to its own cluster.
func TestSTSReadsClientAssertionFromConfiguredPath(t *testing.T) {
	tokenPath := filepath.Join(t.TempDir(), "token")
	require.NoError(t, os.WriteFile(tokenPath, []byte("sts-audience-token\n"), 0o600))

	sts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			_, _ = fmt.Fprintf(w, `{"token_endpoint": "http://%s/token"}`, r.Host) //nolint:gosec // The test server's own host.

			return
		}

		if r.FormValue("client_assertion") != "sts-audience-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}

		_, _ = fmt.Fprint(w, `{"access_token": "exchanged-token"}`)
	}))
	t.Cleanup(sts.Close)

	auth.ResetSTSCache()
	t.Cleanup(auth.ResetSTSCache)

	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG:                    &headlampconfig.HeadlampCFG{},
		OidcStsEnabled:                 true,
		OidcStsIssuerURL:               sts.URL,
		OidcStsAudienceMap:             "main=sts-audience",
		OidcStsServiceAccountTokenPath: tokenPath,
	}}

	token, err := c.exchangeSTSToken(context.Background(), serverContext, "main", "main", "subject-token")
	require.NoError(t, err)
	assert.Equal(t, "exchanged-token", token)
}

// serverContext is a context Headlamp loaded, for which tokens are exchanged.
var serverContext = &kubeconfig.Context{Name: "main", Source: kubeconfig.KubeConfig}

// withResolvedContext returns req with the context stored under its route's
// cluster name resolved, as requireUserAuthentication does before STS runs.
func withResolvedContext(t *testing.T, store kubeconfig.ContextStore, req *http.Request) *http.Request {
	t.Helper()

	key := mux.Vars(req)["clusterName"]

	kContext, err := store.GetContext(key)
	require.NoError(t, err)

	resolved := resolvedClusterContext{key: key, context: kContext}

	return req.WithContext(context.WithValue(req.Context(), resolvedClusterContextKey{}, resolved))
}

// recordingTLSServer returns a TLS API server that records the Authorization
// header of every request.
func recordingTLSServer(t *testing.T) (*httptest.Server, chan string) {
	t.Helper()

	received := make(chan string, 64)
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		received <- r.Header.Get("Authorization")

		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(server.Close)

	return server, received
}

// exchangingSTSServer returns an STS that exchanges any token for
// "exchanged-token", counting the exchanges.
func exchangingSTSServer(t *testing.T) (*httptest.Server, *atomic.Int32) {
	t.Helper()

	var exchanges atomic.Int32

	sts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			_, _ = fmt.Fprintf(w, `{"token_endpoint": "http://%s/token"}`, r.Host) //nolint:gosec // The test server's own host.

			return
		}

		exchanges.Add(1)

		_, _ = fmt.Fprint(w, `{"access_token": "exchanged-token"}`)
	}))
	t.Cleanup(sts.Close)

	return sts, &exchanges
}

// receivedTokens returns the Authorization headers a recordingTLSServer got.
func receivedTokens(received chan string) []string {
	var tokens []string

	for {
		select {
		case got := <-received:
			tokens = append(tokens, got)
		default:
			return tokens
		}
	}
}

// TestSTSDoesNotExchangeForUnresolvedRequestToUploadedContext checks that a
// request whose context doesn't resolve isn't exchanged, nor forwarded to the
// context a user added under the cluster's name.
func TestSTSDoesNotExchangeForUnresolvedRequestToUploadedContext(t *testing.T) {
	sts, exchanges := exchangingSTSServer(t)
	userServer, received := recordingTLSServer(t)

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name:     "main",
		Source:   kubeconfig.DynamicCluster,
		Cluster:  &api.Cluster{Server: userServer.URL, InsecureSkipTLSVerify: true},
		AuthInfo: &api.AuthInfo{},
	}))

	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				EnableDynamicClusters: true,
				KubeConfigStore:       kubeConfigStore,
			},
			Cache:               cache.New[interface{}](),
			OidcStsEnabled:      true,
			OidcStsIssuerURL:    sts.URL,
			OidcStsClientID:     "sts-client",
			OidcStsClientSecret: "sts-secret",
			OidcStsAudienceMap:  "main=sts-audience",
		},
	}

	router := mux.NewRouter()
	handleClusterServiceProxy(c, router)

	auth.ResetSTSCache()
	t.Cleanup(auth.ResetSTSCache)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/clusters/main/serviceproxy/default/web?request=/", nil)
	req.Header.Set("KUBECONFIG", "not-a-kubeconfig")
	req.Header.Set("Authorization", "Bearer subject-token")

	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)

	// A request kubeconfig that can't be resolved is rejected rather than falling
	// back to the context stored under the same name.
	assert.Equal(t, http.StatusBadRequest, rr.Code)
	assert.Empty(t, receivedTokens(received), "the request reached the context's server")
	assert.Zero(t, exchanges.Load(), "a token was exchanged for a context Headlamp didn't load")
}

// TestMultiplexerExchangesOnlyForTheContextOfItsCluster checks that the
// multiplexer exchanges a token for a cluster's audience only when it connects
// to the context stored under that cluster's name, not to one its fallback
// lookup finds under another name.
func TestMultiplexerExchangesOnlyForTheContextOfItsCluster(t *testing.T) {
	sts, exchanges := exchangingSTSServer(t)
	otherServer, received := recordingTLSServer(t)
	prodServer, prodReceived := recordingTLSServer(t)
	stagingServer, stagingReceived := recordingTLSServer(t)

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name:     "prod",
		Source:   kubeconfig.KubeConfig,
		Cluster:  &api.Cluster{Server: prodServer.URL, InsecureSkipTLSVerify: true},
		AuthInfo: &api.AuthInfo{},
	}))
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name:     "staging",
		Source:   kubeconfig.KubeConfig,
		Cluster:  &api.Cluster{Server: stagingServer.URL, InsecureSkipTLSVerify: true},
		AuthInfo: &api.AuthInfo{},
	}))
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name:     statelessContextKey("prod", "user-a"),
		Source:   kubeconfig.KubeConfig,
		Cluster:  &api.Cluster{Server: otherServer.URL, InsecureSkipTLSVerify: true},
		AuthInfo: &api.AuthInfo{},
	}))

	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG:         &headlampconfig.HeadlampCFG{KubeConfigStore: kubeConfigStore},
		OidcStsEnabled:      true,
		OidcStsIssuerURL:    sts.URL,
		OidcStsClientID:     "sts-client",
		OidcStsClientSecret: "sts-secret",
		OidcStsAudienceMap:  "prod=prod-audience,staging=staging-audience",
	}}

	auth.ResetSTSCache()
	t.Cleanup(auth.ResetSTSCache)

	m := NewMultiplexer(kubeConfigStore, false)
	m.exchangeToken = c.exchangeSTSToken
	cookie, subject := "cookie-token", "subject-token"

	_, _ = m.establishClusterConnectionContext(
		t.Context(), m.createConnectionKey("prod", "/api/v1/pods", "user-a", nil),
		"user-a", "watch=true", "watch=true", "", &cookie, &subject)

	select {
	case got := <-received:
		assert.Equal(t, "Bearer cookie-token", got)
	default:
		t.Fatal("the multiplexer didn't connect to the user's stateless context")
	}

	assert.Empty(t, receivedTokens(prodReceived), "the cluster's own context was preferred to the user's")
	assert.Zero(t, exchanges.Load(), "a token was exchanged for a user's stateless context")

	// The context stored under the cluster's own name gets the exchanged token.
	_, _ = m.establishClusterConnectionContext(
		t.Context(), m.createConnectionKey("staging", "/api/v1/pods", "user-a", nil),
		"user-a", "watch=true", "watch=true", "", &cookie, &subject)

	assert.Contains(t, receivedTokens(stagingReceived), "Bearer exchanged-token")
}

// TestMultiplexerLeavesUnexchangedDialsAsWithoutSTS checks that a multiplexed
// connection whose token isn't exchanged is dialed with the token it would get
// without STS, while one that is exchanged gets the exchanged token.
func TestMultiplexerLeavesUnexchangedDialsAsWithoutSTS(t *testing.T) {
	sts, exchanges := exchangingSTSServer(t)
	userServer, userReceived := recordingTLSServer(t)
	stagingServer, stagingReceived := recordingTLSServer(t)

	auth.ResetSTSCache()
	t.Cleanup(auth.ResetSTSCache)

	dial := func(stsEnabled bool, cluster string) {
		store := kubeconfig.NewContextStore()
		require.NoError(t, store.AddContext(&kubeconfig.Context{
			Name:     "main",
			Source:   kubeconfig.DynamicCluster,
			Cluster:  &api.Cluster{Server: userServer.URL, InsecureSkipTLSVerify: true},
			AuthInfo: &api.AuthInfo{},
		}))
		require.NoError(t, store.AddContext(&kubeconfig.Context{
			Name:     "staging",
			Source:   kubeconfig.KubeConfig,
			Cluster:  &api.Cluster{Server: stagingServer.URL, InsecureSkipTLSVerify: true},
			AuthInfo: &api.AuthInfo{},
		}))

		// #nosec G101 -- header name, not a credential.
		c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG:          &headlampconfig.HeadlampCFG{KubeConfigStore: store},
			ProxyAuthEnabled:     true,
			ProxyAuthTokenHeader: "X-Forwarded-Access-Token",
		}}

		m := NewMultiplexer(store, false)
		c.configureSTS(&config.Config{
			OidcStsEnabled:      stsEnabled,
			OidcStsIssuerURL:    sts.URL,
			OidcStsClientID:     "sts-client",
			OidcStsClientSecret: "sts-secret",
			OidcStsAudienceMap:  "main=main-audience,staging=staging-audience",
		}, m)

		handshake := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/wsMultiplexer", nil)
		handshake.Header.Set("X-Forwarded-Access-Token", "proxy-user-token")
		c.normalizeMultiplexerHandshakeCredentials(handshake)

		clientConn, clientServer := createTestWebSocketConnection()
		defer clientServer.Close()

		msg := Message{Type: "REQUEST", ClusterID: cluster, Path: "/api/v1/pods", Query: "watch=true", UserID: "u"}
		m.processClientMessage(handshake, clientConn, msg)
		m.closeConnection(m.createConnectionKey(msg.ClusterID, msg.Path, msg.UserID, clientConn, msg.Query))
	}

	dial(false, "main")

	withoutSTS := receivedTokens(userReceived)
	require.Equal(t, []string{"Bearer proxy-user-token"}, withoutSTS, "the multiplexer didn't dial with the proxy's token")

	dial(true, "main")
	assert.Equal(t, withoutSTS, receivedTokens(userReceived))
	assert.Zero(t, exchanges.Load(), "a token was exchanged for the caller's API server")

	dial(true, "staging")
	assert.Equal(t, []string{"Bearer exchanged-token"}, receivedTokens(stagingReceived))
}

// TestWebSocketProtocolTokenOnlyForUpgradesWithoutSTS checks that without STS,
// the WebSocket bearer subprotocol only authenticates WebSocket upgrades on
// routes other than the cluster proxy, which reads it itself.
func TestWebSocketProtocolTokenOnlyForUpgradesWithoutSTS(t *testing.T) {
	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:     "main",
		Cluster:  &api.Cluster{Server: "https://127.0.0.1:1"},
		AuthInfo: &api.AuthInfo{AuthProvider: &api.AuthProviderConfig{Name: "oidc"}},
	}))

	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{KubeConfigStore: store},
	}}

	var forwarded []string

	router := mux.NewRouter()
	router.Handle("/clusters/{clusterName}/test", c.requireUserAuthentication(http.HandlerFunc(
		func(_ http.ResponseWriter, r *http.Request) {
			forwarded = append(forwarded, r.Header.Get("Authorization"))
		})))

	serve := func(upgrade bool) int {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/main/test", nil)
		req.Header.Set("Sec-WebSocket-Protocol",
			"base64url.bearer.authorization.k8s.io."+base64.RawURLEncoding.EncodeToString([]byte("protocol-token")))

		if upgrade {
			req.Header.Set("Connection", "Upgrade")
			req.Header.Set("Upgrade", "websocket")
		}

		rr := httptest.NewRecorder()
		router.ServeHTTP(rr, req)

		return rr.Code
	}

	assert.Equal(t, http.StatusUnauthorized, serve(false))
	assert.Empty(t, forwarded, "a request without Upgrade was authenticated with the subprotocol token")

	assert.Equal(t, http.StatusOK, serve(true))
	assert.Equal(t, []string{"Bearer protocol-token"}, forwarded)
}

// TestSTSDoesNotExchangeForContextStoredUnderAnotherName checks that a token is
// exchanged for the route's cluster only when the context the request resolved
// to is stored under that cluster's name.
func TestSTSDoesNotExchangeForContextStoredUnderAnotherName(t *testing.T) {
	sts, exchanges := exchangingSTSServer(t)

	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG:         &headlampconfig.HeadlampCFG{KubeConfigStore: kubeconfig.NewContextStore()},
		OidcStsEnabled:      true,
		OidcStsIssuerURL:    sts.URL,
		OidcStsClientID:     "sts-client",
		OidcStsClientSecret: "sts-secret",
		OidcStsAudienceMap:  "main=sts-audience",
	}}

	auth.ResetSTSCache()
	t.Cleanup(auth.ResetSTSCache)

	var forwarded string

	handler := c.stsTokenMiddleware(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		forwarded = r.Header.Get("Authorization")
	}))

	resolved := resolvedClusterContext{key: statelessContextKey("main", "user-a"), context: serverContext}
	req := httptest.NewRequestWithContext(
		context.WithValue(context.Background(), resolvedClusterContextKey{}, resolved),
		http.MethodGet, "/clusters/main/api/v1/namespaces", nil)
	req.Header.Set("Authorization", "Bearer subject-token")

	handler.ServeHTTP(httptest.NewRecorder(), mux.SetURLVars(req, map[string]string{"clusterName": "main"}))

	assert.Equal(t, "Bearer subject-token", forwarded)
	assert.Zero(t, exchanges.Load(), "a token was exchanged for a context stored under another name")
}

// TestSTSLeavesUnexchangedRequestsAsWithoutSTS checks that a request whose
// context can't be resolved, here for a malformed KUBECONFIG header, is handled
// as it would be without STS, whichever context the route's name has.
func TestSTSLeavesUnexchangedRequestsAsWithoutSTS(t *testing.T) {
	sts, exchanges := exchangingSTSServer(t)
	server, received := recordingTLSServer(t)

	for name, source := range map[string]int{
		"added by a user":    kubeconfig.DynamicCluster,
		"loaded by Headlamp": kubeconfig.KubeConfig,
	} {
		t.Run(name, func(t *testing.T) {
			status := func(stsEnabled bool) int {
				kubeConfigStore := kubeconfig.NewContextStore()
				require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
					Name:     "main",
					Source:   source,
					Cluster:  &api.Cluster{Server: server.URL, InsecureSkipTLSVerify: true},
					AuthInfo: &api.AuthInfo{},
				}))

				c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
					HeadlampCFG: &headlampconfig.HeadlampCFG{
						EnableDynamicClusters: true,
						KubeConfigStore:       kubeConfigStore,
					},
					Cache:               cache.New[interface{}](),
					OidcStsEnabled:      stsEnabled,
					OidcStsIssuerURL:    sts.URL,
					OidcStsClientID:     "sts-client",
					OidcStsClientSecret: "sts-secret",
					OidcStsAudienceMap:  "main=sts-audience",
				}}

				router := mux.NewRouter()
				handleClusterAPI(c, router)

				req := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
					"/clusters/main/api/v1/namespaces", nil)
				req.Header.Set("KUBECONFIG", "not-a-kubeconfig")
				req.Header.Set("Authorization", "Bearer subject-token")

				rr := httptest.NewRecorder()
				router.ServeHTTP(rr, req)

				return rr.Code
			}

			auth.ResetSTSCache()
			exchanges.Store(0)

			assert.Equal(t, http.StatusBadRequest, status(false))
			assert.Equal(t, http.StatusBadRequest, status(true))
			assert.Empty(t, receivedTokens(received), "the request reached the cluster")
			assert.Zero(t, exchanges.Load(), "a token was exchanged")
		})
	}
}

// TestSTSLeavesProtocolTokensOfUnexchangedRequests checks that the WebSocket
// bearer subprotocol of a request whose token isn't exchanged is used as it
// would be without STS: not at all by the service proxy, and after the cluster
// cookie by the cluster proxy.
func TestSTSLeavesProtocolTokensOfUnexchangedRequests(t *testing.T) {
	sts, exchanges := exchangingSTSServer(t)
	server, received := recordingTLSServer(t)

	auth.ResetSTSCache()
	t.Cleanup(auth.ResetSTSCache)

	serve := func(stsEnabled bool, path string, cookie bool) []string {
		kubeConfigStore := kubeconfig.NewContextStore()
		require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
			Name:     "main",
			Source:   kubeconfig.DynamicCluster,
			Cluster:  &api.Cluster{Server: server.URL, InsecureSkipTLSVerify: true},
			AuthInfo: &api.AuthInfo{},
		}))

		c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG:         &headlampconfig.HeadlampCFG{KubeConfigStore: kubeConfigStore},
			Cache:               cache.New[interface{}](),
			OidcStsEnabled:      stsEnabled,
			OidcStsIssuerURL:    sts.URL,
			OidcStsClientID:     "sts-client",
			OidcStsClientSecret: "sts-secret",
			OidcStsAudienceMap:  "main=sts-audience",
			TelemetryConfig:     GetDefaultTestTelemetryConfig(),
			TelemetryHandler:    &telemetry.RequestHandler{},
		}}

		router := mux.NewRouter()
		handleClusterServiceProxy(c, router)
		handleClusterAPI(c, router)

		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, path, nil)
		req.Header.Set("Sec-WebSocket-Protocol",
			"base64url.bearer.authorization.k8s.io."+base64.RawURLEncoding.EncodeToString([]byte("protocol-token")))

		if cookie {
			req.AddCookie(&http.Cookie{
				Name: "headlamp-auth-main.0", Value: "cookie-token",
				HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
			})
		}

		router.ServeHTTP(httptest.NewRecorder(), req)

		return receivedTokens(received)
	}

	// The context has no credentials, so the service proxy reaches the cluster anonymously.
	forwarded := serve(false, "/clusters/main/serviceproxy/default/web?request=/", false)
	assert.Equal(t, []string{""}, forwarded)

	forwarded = serve(true, "/clusters/main/serviceproxy/default/web?request=/", false)
	assert.Equal(t, []string{""}, forwarded, "the service proxy forwarded the protocol token")

	forwarded = serve(false, "/clusters/main/api/v1/pods", true)
	assert.Equal(t, []string{"Bearer cookie-token"}, forwarded)

	forwarded = serve(true, "/clusters/main/api/v1/pods", true)
	assert.Equal(t, []string{"Bearer cookie-token"}, forwarded, "the protocol token took precedence over the cookie")

	assert.Zero(t, exchanges.Load(), "a token was exchanged")
}

// changingContextStore returns first for the first lookup of "main", and later
// for every lookup after it, to tell which lookup a handler acts on.
type changingContextStore struct {
	kubeconfig.ContextStore
	first, later *kubeconfig.Context
	lookups      atomic.Int32
}

func (s *changingContextStore) GetContext(name string) (*kubeconfig.Context, error) {
	if name != "main" {
		return s.ContextStore.GetContext(name)
	}

	if s.lookups.Add(1) == 1 {
		return s.first, nil
	}

	return s.later, nil
}

// TestPortForwardExchangesForTheContextItDials checks that port-forward decides
// whether to exchange the token for the same context it connects to.
func TestPortForwardExchangesForTheContextItDials(t *testing.T) {
	sts, _ := exchangingSTSServer(t)
	headlampServer, headlampReceived := recordingTLSServer(t)
	userServer, userReceived := recordingTLSServer(t)

	cfg := newDrainAuthConfig(t, &kubeconfig.Context{
		Name: "other", Source: kubeconfig.KubeConfig,
		Cluster:  &api.Cluster{Server: "https://127.0.0.1:1"},
		AuthInfo: &api.AuthInfo{},
	})
	cfg.KubeConfigStore = &changingContextStore{
		ContextStore: cfg.KubeConfigStore,
		first: &kubeconfig.Context{
			Name: "main", Source: kubeconfig.KubeConfig,
			Cluster:  &api.Cluster{Server: headlampServer.URL, InsecureSkipTLSVerify: true},
			AuthInfo: &api.AuthInfo{},
		},
		later: &kubeconfig.Context{
			Name: "main", Source: kubeconfig.DynamicCluster,
			Cluster:  &api.Cluster{Server: userServer.URL, InsecureSkipTLSVerify: true},
			AuthInfo: &api.AuthInfo{},
		},
	}
	cfg.OidcStsEnabled = true
	cfg.OidcStsIssuerURL = sts.URL
	cfg.OidcStsClientID = "sts-client"
	cfg.OidcStsClientSecret = "sts-secret"
	cfg.OidcStsAudienceMap = "main=main-audience"

	handler := createHeadlampHandler(newTestHandlerCtx(t), cfg)

	auth.ResetSTSCache()
	t.Cleanup(auth.ResetSTSCache)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/clusters/main/portforward",
		strings.NewReader(`{"namespace":"default","pod":"web","targetPort":"80"}`))
	req.Header.Set("Authorization", "Bearer subject-token")

	handler.ServeHTTP(httptest.NewRecorder(), req)

	assert.Contains(t, receivedTokens(headlampReceived), "Bearer exchanged-token",
		"the port-forward didn't connect to the context it exchanged the token for")
	assert.NotContains(t, receivedTokens(userReceived), "Bearer exchanged-token",
		"a server Headlamp didn't load got an exchanged token")
}

// stsTestConfig returns a config with STS set up for "main", or not, whose
// store has kContext.
func stsTestConfig(t *testing.T, stsURL string, stsEnabled bool, kContext *kubeconfig.Context) *HeadlampConfig {
	t.Helper()

	cfg := newDrainAuthConfig(t, kContext)
	cfg.OidcStsEnabled = stsEnabled
	cfg.OidcStsIssuerURL = stsURL
	cfg.OidcStsClientID = "sts-client"
	cfg.OidcStsClientSecret = "sts-secret"
	cfg.OidcStsAudienceMap = "main=main-audience"

	return cfg
}

// TestHelmUsesTheContextTheTokenWasExchangedFor checks that Helm connects
// through the context the request's token was exchanged for, not the one it
// would look up again.
func TestHelmUsesTheContextTheTokenWasExchangedFor(t *testing.T) {
	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name: "main", Source: kubeconfig.DynamicCluster,
		Cluster: &api.Cluster{Server: "https://user.example"}, AuthInfo: &api.AuthInfo{},
	}))

	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG:      &headlampconfig.HeadlampCFG{KubeConfigStore: store},
		TelemetryHandler: &telemetry.RequestHandler{},
		OidcStsEnabled:   true,
	}}

	exchangedFor := resolvedClusterContext{key: "main", context: &kubeconfig.Context{
		Name: "main", Source: kubeconfig.KubeConfig,
		Cluster: &api.Cluster{Server: "https://headlamp.example"}, AuthInfo: &api.AuthInfo{},
	}}

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/main/helm/releases/list", nil)
	ctx := context.WithValue(req.Context(), resolvedClusterContextKey{}, exchangedFor)
	req = mux.SetURLVars(req.WithContext(context.WithValue(ctx, stsSubjectTokenKey{}, "subject-token")),
		map[string]string{"clusterName": "main"})
	req.Header.Set("Authorization", "Bearer exchanged-token")

	var host string

	c.helmRouteReleaseHandler(req.Context(), trace.SpanFromContext(req.Context()), req, httptest.NewRecorder(),
		"main", "/releases/list", "ListRelease",
		func(clientConfig clientcmd.ClientConfig, _ http.ResponseWriter, _ *http.Request) {
			restConfig, err := clientConfig.ClientConfig()
			require.NoError(t, err)

			host = restConfig.Host
		})

	assert.Equal(t, "https://headlamp.example", host)
}

// TestNamespaceDiscoveryUsesTheContextTheTokenWasExchangedFor checks that
// namespace discovery checks access through the context the request's token
// was exchanged for, not the one it would look up again.
func TestNamespaceDiscoveryUsesTheContextTheTokenWasExchangedFor(t *testing.T) {
	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name: "main", Source: kubeconfig.InCluster,
		Cluster: &api.Cluster{Server: "https://user.example"}, AuthInfo: &api.AuthInfo{},
	}))

	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG: &headlampconfig.HeadlampCFG{
			KubeConfigStore: store, UseInCluster: true, EnableNamespaceDiscovery: true,
		},
		OidcStsEnabled: true,
	}}

	exchangedFor := resolvedClusterContext{key: "main", context: &kubeconfig.Context{
		Name: "main", Source: kubeconfig.InCluster,
		Cluster: &api.Cluster{Server: "https://headlamp.example"}, AuthInfo: &api.AuthInfo{},
	}}

	var used *kubeconfig.Context

	original := newUserClient
	newUserClient = func(kContext *kubeconfig.Context, _ string, _ func(context.Context) (string, error),
		_ float64,
	) (kubernetes.Interface, error) {
		used = kContext

		return nil, errors.New("not needed")
	}

	t.Cleanup(func() { newUserClient = original })

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/clusters/main/accessible-namespaces", nil)
	ctx := context.WithValue(req.Context(), resolvedClusterContextKey{}, exchangedFor)
	req = mux.SetURLVars(req.WithContext(context.WithValue(ctx, stsSubjectTokenKey{}, "subject-token")),
		map[string]string{"clusterName": "main"})
	req.Header.Set("Authorization", "Bearer exchanged-token")

	c.handleAccessibleNamespaces(httptest.NewRecorder(), req)

	assert.Same(t, exchangedFor.context, used)
}

// TestSTSHandlersForwardToTheContextTheTokenWasExchangedFor checks that the
// service proxy forwards an exchanged token through the context it was
// exchanged for, not one it looks up again.
func TestSTSHandlersForwardToTheContextTheTokenWasExchangedFor(t *testing.T) {
	sts, _ := exchangingSTSServer(t)

	for _, path := range []string{
		"/clusters/main/serviceproxy/default/web?request=/",
	} {
		t.Run(path, func(t *testing.T) {
			headlampServer, headlampReceived := recordingTLSServer(t)
			userServer, userReceived := recordingTLSServer(t)

			cfg := stsTestConfig(t, sts.URL, true, &kubeconfig.Context{
				Name: "other", Source: kubeconfig.KubeConfig,
				Cluster:  &api.Cluster{Server: "https://127.0.0.1:1"},
				AuthInfo: &api.AuthInfo{},
			})
			cfg.KubeConfigStore = &changingContextStore{
				ContextStore: cfg.KubeConfigStore,
				first: &kubeconfig.Context{
					Name: "main", Source: kubeconfig.KubeConfig,
					Cluster:  &api.Cluster{Server: headlampServer.URL, InsecureSkipTLSVerify: true},
					AuthInfo: &api.AuthInfo{},
				},
				later: &kubeconfig.Context{
					Name: "main", Source: kubeconfig.DynamicCluster,
					Cluster:  &api.Cluster{Server: userServer.URL, InsecureSkipTLSVerify: true},
					AuthInfo: &api.AuthInfo{},
				},
			}

			cfg.EnableServiceProxy = new(true)

			auth.ResetSTSCache()
			t.Cleanup(auth.ResetSTSCache)

			req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, path, nil)
			req.Header.Set("Authorization", "Bearer subject-token")

			createHeadlampHandler(newTestHandlerCtx(t), cfg).ServeHTTP(httptest.NewRecorder(), req)

			assert.Contains(t, receivedTokens(headlampReceived), "Bearer exchanged-token",
				"the handler didn't forward to the context the token was exchanged for")
			assert.NotContains(t, receivedTokens(userReceived), "Bearer exchanged-token",
				"a server Headlamp didn't load got an exchanged token")
		})
	}
}

// TestSTSLeavesUnexchangedPortForwardsAsWithoutSTS checks that a port-forward
// whose token isn't exchanged, here with a Basic Authorization header, is
// handled as it would be without STS.
func TestSTSLeavesUnexchangedPortForwardsAsWithoutSTS(t *testing.T) {
	sts, exchanges := exchangingSTSServer(t)
	server, received := recordingTLSServer(t)

	auth.ResetSTSCache()
	t.Cleanup(auth.ResetSTSCache)

	portForward := func(stsEnabled bool) (int, []string) {
		cfg := stsTestConfig(t, sts.URL, stsEnabled, &kubeconfig.Context{
			Name: "main", Source: kubeconfig.DynamicCluster,
			Cluster:  &api.Cluster{Server: server.URL, InsecureSkipTLSVerify: true},
			AuthInfo: &api.AuthInfo{},
		})
		// In-cluster mode refuses a dynamic context in the trusted store.
		cfg.UseInCluster = false

		req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/clusters/main/portforward",
			strings.NewReader(`{"namespace":"default","pod":"web","targetPort":"80"}`))
		req.Header.Set("Authorization", "Basic dXNlcjpwYXNz")

		rr := httptest.NewRecorder()
		createHeadlampHandler(newTestHandlerCtx(t), cfg).ServeHTTP(rr, req)

		return rr.Code, receivedTokens(received)
	}

	wantStatus, wantForwarded := portForward(false)
	status, forwarded := portForward(true)

	assert.Equal(t, wantStatus, status)
	assert.Equal(t, wantForwarded, forwarded)
	assert.Zero(t, exchanges.Load(), "a token was exchanged")
}

// TestSTSLeavesUnexchangedDrainsAsWithoutSTS checks that a drain on the route
// without a cluster name, whose token isn't exchanged, sends the token it would
// without STS, not the auth proxy's.
func TestSTSLeavesUnexchangedDrainsAsWithoutSTS(t *testing.T) {
	sts, exchanges := exchangingSTSServer(t)
	server, received := recordingTLSServer(t)

	auth.ResetSTSCache()
	t.Cleanup(auth.ResetSTSCache)

	drain := func(stsEnabled bool) []string {
		cfg := stsTestConfig(t, sts.URL, stsEnabled, &kubeconfig.Context{
			Name: "main", Source: kubeconfig.DynamicCluster,
			Cluster:  &api.Cluster{Server: server.URL, InsecureSkipTLSVerify: true},
			AuthInfo: &api.AuthInfo{},
		})
		// In-cluster mode refuses a dynamic context in the trusted store.
		cfg.UseInCluster = false
		cfg.ProxyAuthEnabled = true
		cfg.ProxyAuthTokenHeader = "X-Forwarded-Access-Token" // #nosec G101 -- header name, not a credential.

		req, err := makeDrainJSONReq("/drain-node", map[string]string{"cluster": "main", "nodeName": "test-node"})
		require.NoError(t, err)
		req.Header.Set("X-Forwarded-Access-Token", "proxy-user-token")
		req.Header.Set("Authorization", "Bearer user-token")

		createHeadlampHandler(newTestHandlerCtx(t), cfg).ServeHTTP(httptest.NewRecorder(), req)

		var tokens []string

		require.Eventually(t, func() bool {
			tokens = append(tokens, receivedTokens(received)...)

			return len(tokens) > 0
		}, 5*time.Second, 10*time.Millisecond, "the drain never reached the cluster")

		return tokens[:1]
	}

	assert.Equal(t, drain(false), drain(true))
	assert.Zero(t, exchanges.Load(), "a token was exchanged")
}

// TestMultiplexerNeverDialsOtherSchemesAsTheUsersToken checks that a watch whose
// handshake carries an Authorization header of another scheme, such as Basic, and
// no cluster cookie isn't dialed with it as a bearer token to a context its token
// would be exchanged for, as the HTTP routes remove it too.
func TestMultiplexerNeverDialsOtherSchemesAsTheUsersToken(t *testing.T) {
	sts, exchanges := exchangingSTSServer(t)
	server, received := recordingTLSServer(t)

	auth.ResetSTSCache()
	t.Cleanup(auth.ResetSTSCache)

	for name, authInfo := range map[string]*api.AuthInfo{
		"requires user authentication": {AuthProvider: &api.AuthProviderConfig{Name: "oidc"}},
		"has its own credentials":      {},
	} {
		t.Run(name, func(t *testing.T) {
			cfg := stsTestConfig(t, sts.URL, true, &kubeconfig.Context{
				Name: "main", Source: kubeconfig.KubeConfig,
				Cluster:  &api.Cluster{Server: server.URL, InsecureSkipTLSVerify: true},
				AuthInfo: authInfo,
			})
			m := NewMultiplexer(cfg.KubeConfigStore, false)
			cfg.configureSTS(&config.Config{
				OidcStsEnabled:      true,
				OidcStsIssuerURL:    sts.URL,
				OidcStsClientID:     "sts-client",
				OidcStsClientSecret: "sts-secret",
				OidcStsAudienceMap:  "main=main-audience",
			}, m)

			handshake := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/wsMultiplexer", nil)
			handshake.Header.Set("Authorization", "Basic dXNlcjpwYXNz")
			cfg.normalizeMultiplexerHandshakeCredentials(handshake)

			clientConn, clientServer := createTestWebSocketConnection()
			defer clientServer.Close()

			msg := Message{Type: "REQUEST", ClusterID: "main", Path: "/api/v1/pods", Query: "watch=true", UserID: "u"}
			m.processClientMessage(handshake, clientConn, msg)
			m.closeConnection(m.createConnectionKey(msg.ClusterID, msg.Path, msg.UserID, clientConn, msg.Query))

			assert.Zero(t, exchanges.Load(), "a credential of another scheme was sent to the STS")

			for _, got := range receivedTokens(received) {
				assert.NotContains(t, got, "Basic", "a credential of another scheme was sent as a bearer token")
			}
		})
	}
}

// TestSTSNeverExchangesOtherSchemes checks that with the auth proxy's token
// read from the Authorization header, a credential of another scheme, such as
// Basic, is refused instead of sent to the STS, on every route that exchanges,
// while a bearer token is still exchanged.
func TestSTSNeverExchangesOtherSchemes(t *testing.T) {
	sts, exchanges := exchangingSTSServer(t)
	server, received := recordingTLSServer(t)

	auth.ResetSTSCache()
	t.Cleanup(auth.ResetSTSCache)

	newConfig := func() *HeadlampConfig {
		cfg := stsTestConfig(t, sts.URL, true, &kubeconfig.Context{
			Name: "main", Source: kubeconfig.KubeConfig,
			Cluster:  &api.Cluster{Server: server.URL, InsecureSkipTLSVerify: true},
			AuthInfo: &api.AuthInfo{},
		})
		cfg.ProxyAuthEnabled = true
		cfg.ProxyAuthTokenHeader = "Authorization"

		return cfg
	}

	serve := func(method, path, body, authorization string) int {
		req := httptest.NewRequestWithContext(context.Background(), method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", authorization)

		rr := httptest.NewRecorder()
		createHeadlampHandler(newTestHandlerCtx(t), newConfig()).ServeHTTP(rr, req)

		return rr.Code
	}

	const basic = "Basic dXNlcjpwYXNz"

	assert.Equal(t, http.StatusUnauthorized, serve(http.MethodGet, "/clusters/main/api/v1/pods", "", basic))
	assert.Equal(t, http.StatusUnauthorized, serve(http.MethodPost, "/clusters/main/drain-node",
		`{"cluster":"main","nodeName":"test-node"}`, basic))

	cfg := newConfig()
	m := NewMultiplexer(cfg.KubeConfigStore, false)
	cfg.configureSTS(&config.Config{
		OidcStsEnabled:      true,
		OidcStsIssuerURL:    sts.URL,
		OidcStsClientID:     "sts-client",
		OidcStsClientSecret: "sts-secret",
		OidcStsAudienceMap:  "main=main-audience",
	}, m)

	handshake := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/wsMultiplexer", nil)
	handshake.Header.Set("Authorization", basic)

	clientConn, clientServer := createTestWebSocketConnection()
	defer clientServer.Close()

	msg := Message{Type: "REQUEST", ClusterID: "main", Path: "/api/v1/pods", Query: "watch=true", UserID: "u"}
	m.processClientMessage(handshake, clientConn, msg)
	m.closeConnection(m.createConnectionKey(msg.ClusterID, msg.Path, msg.UserID, clientConn, msg.Query))

	assert.Zero(t, exchanges.Load(), "a credential of another scheme was sent to the STS")
	assert.Empty(t, receivedTokens(received), "a request reached the cluster")

	serve(http.MethodGet, "/clusters/main/api/v1/pods", "", "Bearer user-token")
	assert.Equal(t, []string{"Bearer exchanged-token"}, receivedTokens(received))
}

// TestSTSRefusalOfOtherSchemesCarriesStatus checks that refusing a credential
// of another scheme puts the 401 in the error message. The multiplexer only
// sends clients the message, which they read the status from to stop retrying.
func TestSTSRefusalOfOtherSchemesCarriesStatus(t *testing.T) {
	sts, exchanges := exchangingSTSServer(t)

	auth.ResetSTSCache()
	t.Cleanup(auth.ResetSTSCache)

	cfg := stsTestConfig(t, sts.URL, true, &kubeconfig.Context{
		Name: "main", Source: kubeconfig.KubeConfig,
		Cluster:  &api.Cluster{Server: "https://127.0.0.1:1"},
		AuthInfo: &api.AuthInfo{},
	})

	mainContext, err := cfg.KubeConfigStore.GetContext("main")
	require.NoError(t, err)

	_, err = cfg.exchangeSTSToken(context.Background(), mainContext, "main", "main", "Basic dXNlcjpwYXNz")
	require.Error(t, err)
	assert.Contains(t, err.Error(), "401")
	assert.Zero(t, exchanges.Load(), "a credential of another scheme was sent to the STS")
}

// otherClusterKubeconfig is a kubeconfig without the "main" cluster.
const otherClusterKubeconfig = `apiVersion: v1
kind: Config
clusters:
- name: other
  cluster:
    server: https://other.example
contexts:
- name: other
  context:
    cluster: other
    user: other
users:
- name: other
  user: {}
`

// TestSTSDoesNotExchangeTokenOfUnresolvedContexts checks that the token of a
// request whose context can't be resolved isn't exchanged, nor forwarded to the
// context Headlamp loaded under the cluster's name.
func TestSTSDoesNotExchangeTokenOfUnresolvedContexts(t *testing.T) { //nolint:funlen // STS and API integration.
	sts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			_, _ = fmt.Fprintf(w, `{"token_endpoint": "http://%s/token"}`, r.Host) //nolint:gosec // The test server's own host.

			return
		}

		if r.FormValue("subject_token") != "subject-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}

		_, _ = fmt.Fprint(w, `{"access_token": "exchanged-token"}`)
	}))
	t.Cleanup(sts.Close)

	received := make(chan string, 16)
	kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		received <- r.Header.Get("Authorization")

		w.WriteHeader(http.StatusNotFound)
	}))
	t.Cleanup(kubeAPI.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name:     "main",
		Cluster:  &api.Cluster{Server: kubeAPI.URL, InsecureSkipTLSVerify: true},
		AuthInfo: &api.AuthInfo{},
	}))

	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				EnableDynamicClusters: true,
				KubeConfigStore:       kubeConfigStore,
			},
			Cache:               cache.New[interface{}](),
			OidcStsEnabled:      true,
			OidcStsIssuerURL:    sts.URL,
			OidcStsClientID:     "sts-client",
			OidcStsClientSecret: "sts-secret",
			OidcStsAudienceMap:  "main=sts-audience",
		},
	}

	router := mux.NewRouter()
	handleClusterServiceProxy(c, router)

	otherCluster := base64.StdEncoding.EncodeToString([]byte(otherClusterKubeconfig))

	for name, kubeConfig := range map[string]string{
		"malformed KUBECONFIG header":           "not-a-kubeconfig",
		"KUBECONFIG header without the cluster": otherCluster,
	} {
		t.Run(name, func(t *testing.T) {
			auth.ResetSTSCache()

			req := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
				"/clusters/main/serviceproxy/default/web?request=/", nil)
			req.Header.Set("KUBECONFIG", kubeConfig)
			req.Header.Set("Authorization", "Bearer subject-token")

			rr := httptest.NewRecorder()
			router.ServeHTTP(rr, req)

			// A request kubeconfig that can't be resolved, or lacks the cluster, is
			// rejected rather than falling back to the context stored under that name.
			assert.Equal(t, http.StatusBadRequest, rr.Code)

			select {
			case got := <-received:
				t.Fatalf("the cluster got a request with %q", got)
			default:
			}
		})
	}
}

// TestSTSExchangesWebSocketProtocolToken checks that a token sent in the
// WebSocket bearer subprotocol is exchanged like any other, as the cluster
// proxy forwards it on any request, with or without an Upgrade header, and that
// a WebSocket request with the user ID subprotocol still reaches the user's
// stateless cluster, with the token unexchanged, as it would without STS.
func TestSTSExchangesWebSocketProtocolToken(t *testing.T) { //nolint:funlen // STS and API integration.
	sts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			_, _ = fmt.Fprintf(w, `{"token_endpoint": "http://%s/token"}`, r.Host) //nolint:gosec // The test server's own host.

			return
		}

		if r.FormValue("subject_token") != "protocol-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}

		_, _ = fmt.Fprint(w, `{"access_token": "exchanged-token"}`)
	}))
	t.Cleanup(sts.Close)

	received := make(chan string, 16)
	newCluster := func(name string) *httptest.Server {
		server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			received <- name + ": " + r.Header.Get("Authorization")

			w.WriteHeader(http.StatusNotFound)
		}))
		t.Cleanup(server.Close)

		return server
	}

	shared, stateless := newCluster("shared"), newCluster("stateless")

	store := kubeconfig.NewContextStore()
	require.NoError(t, store.AddContext(&kubeconfig.Context{
		Name:     "main",
		Cluster:  &api.Cluster{Server: shared.URL, InsecureSkipTLSVerify: true},
		AuthInfo: &api.AuthInfo{},
	}))
	require.NoError(t, store.AddContextWithKeyAndTTL(&kubeconfig.Context{
		Name:     "main",
		Cluster:  &api.Cluster{Server: stateless.URL, InsecureSkipTLSVerify: true},
		AuthInfo: &api.AuthInfo{},
	}, statelessContextKey("main", "user-1"), time.Minute))

	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG:         &headlampconfig.HeadlampCFG{KubeConfigStore: store, EnableDynamicClusters: true},
		OidcStsEnabled:      true,
		OidcStsIssuerURL:    sts.URL,
		OidcStsClientID:     "sts-client",
		OidcStsClientSecret: "sts-secret",
		OidcStsAudienceMap:  "main=sts-audience",
		Cache:               cache.New[interface{}](),
		TelemetryConfig:     GetDefaultTestTelemetryConfig(),
		TelemetryHandler:    &telemetry.RequestHandler{},
	}}

	router := mux.NewRouter()
	handleClusterAPI(c, router)

	protocolToken := "base64url.bearer.authorization.k8s.io." +
		base64.RawURLEncoding.EncodeToString([]byte("protocol-token"))

	tests := []struct {
		name, authorization, protocols string
		upgrade                        bool
		want                           string
	}{
		{name: "without Upgrade", protocols: protocolToken, want: "shared: Bearer exchanged-token"},
		{
			// The protocol token is only used without an Authorization header,
			// and STS drops the Basic one, so no credential is forwarded.
			name: "without Upgrade, with Basic Authorization", authorization: "Basic dXNlcjpwYXNz",
			protocols: protocolToken, want: "shared: ",
		},
		{name: "WebSocket", upgrade: true, protocols: protocolToken, want: "shared: Bearer exchanged-token"},
		{
			// The token is only exchanged for the context stored under the
			// route's cluster name.
			name: "WebSocket to a stateless cluster", upgrade: true,
			protocols: protocolToken + ", base64url.headlamp.authorization.k8s.io.user-1",
			want:      "stateless: Bearer protocol-token",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			auth.ResetSTSCache()

			req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/main/api/v1/pods", nil)
			req.Header.Set("Sec-WebSocket-Protocol", tc.protocols)

			if tc.authorization != "" {
				req.Header.Set("Authorization", tc.authorization)
			}

			if tc.upgrade {
				req.Header.Set("Connection", "Upgrade")
				req.Header.Set("Upgrade", "websocket")
			}

			router.ServeHTTP(httptest.NewRecorder(), req)

			select {
			case got := <-received:
				assert.Equal(t, tc.want, got)
			default:
				t.Fatal("the cluster got no request")
			}
		})
	}
}

// TestClusterRequestTokenIgnoresNonBearerAuthorization checks that only a
// Bearer Authorization header takes precedence over the cluster cookie in the
// token STS exchanges. Other schemes, such as Basic from an authenticating
// proxy, are not the user's Kubernetes token and must not be sent as one.
func TestClusterRequestTokenIgnoresNonBearerAuthorization(t *testing.T) {
	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{HeadlampCFG: &headlampconfig.HeadlampCFG{}}}

	newRequest := func(authorization string) *http.Request {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/main/api/v1/pods", nil)
		req.Header.Set("Authorization", authorization)
		req.AddCookie(&http.Cookie{
			Name:     "headlamp-auth-main.0",
			Value:    "cookie-token",
			HttpOnly: true,
			Secure:   true,
			SameSite: http.SameSiteStrictMode,
		})

		return req
	}

	assert.Equal(t, "cookie-token", c.clusterRequestToken(newRequest("Basic dXNlcjpwYXNz"), "main", nil))
	assert.Equal(t, "cookie-token", c.clusterRequestToken(newRequest("raw-token"), "main", nil))
	assert.Equal(t, "header-token", c.clusterRequestToken(newRequest("Bearer header-token"), "main", nil))
}

// TestSTSOptionsUsesPrimaryIssuerForBlankOverride checks that a blank STS
// issuer, which validation accepts when the primary issuer is set, falls back
// to the primary issuer instead of breaking every exchange.
func TestSTSOptionsUsesPrimaryIssuerForBlankOverride(t *testing.T) {
	cfg := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG:        &headlampconfig.HeadlampCFG{},
		OidcStsIssuerURL:   "  ",
		OidcIdpIssuerURL:   "https://idp.example",
		OidcStsAudienceMap: "main=main-audience",
	}}

	opts := cfg.stsOptions()
	assert.Equal(t, "https://idp.example", opts.IssuerURL)
	assert.Equal(t, map[string]string{"main": "main-audience"}, opts.AudienceMap)
}

// TestExchangeSTSTokenHidesErrorDetails checks that STS failures reach clients
// as a generic message with the error's status. The details, such as the STS
// URL, are only logged.
func TestExchangeSTSTokenHidesErrorDetails(t *testing.T) {
	sts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/openid-configuration" {
			require.NoError(t, json.NewEncoder(w).Encode(map[string]string{"token_endpoint": "http://" + r.Host + "/token"}))
			return
		}

		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":"invalid_target","error_description":"secret-detail"}`))
	}))
	t.Cleanup(sts.Close)

	cfg := newDrainAuthConfig(t, &kubeconfig.Context{
		Name:     "main",
		Cluster:  &api.Cluster{Server: "https://main.example"},
		AuthInfo: &api.AuthInfo{},
	})
	cfg.UseInCluster = false
	cfg.OidcStsEnabled = true
	cfg.OidcStsIssuerURL = sts.URL
	cfg.OidcStsClientID = "sts-client"
	cfg.OidcStsClientSecret = "sts-secret"
	cfg.OidcStsAudienceMap = "main=main-audience"

	auth.ResetSTSCache()

	router := mux.NewRouter()
	handleClusterAPI(cfg, router)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodPost,
		"/clusters/main/drain-node", strings.NewReader(`{"cluster":"main","nodeName":"test-node"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer user-token")

	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusBadGateway, rr.Code)
	assert.Equal(t, "STS token exchange failed (HTTP 502 Bad Gateway)\n", rr.Body.String())

	_, err := cfg.exchangeSTSToken(context.Background(), serverContext, "main", "main", "user-token")
	require.Error(t, err)
	// The multiplexer sends the message to the client, which tells an
	// authentication failure by the status in it.
	assert.Equal(t, "STS token exchange failed (HTTP 502 Bad Gateway)", err.Error())
	assert.Equal(t, http.StatusBadGateway, auth.GetSTSErrorStatusCode(err))
}

// TestExchangeSTSTokenReturnsCallerCancellation checks that a caller whose own
// context ends gets that error back, not the generic STS error, so it can tell
// it apart, as node drains do.
func TestExchangeSTSTokenReturnsCallerCancellation(t *testing.T) {
	release := make(chan struct{})
	sts := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		<-release
	}))

	t.Cleanup(func() {
		close(release)
		sts.Close()
	})

	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
		HeadlampCFG:        &headlampconfig.HeadlampCFG{},
		OidcStsEnabled:     true,
		OidcStsIssuerURL:   sts.URL,
		OidcStsClientID:    "sts-client",
		OidcStsAudienceMap: "main=main-audience",
	}}

	auth.ResetSTSCache()

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	_, err := c.exchangeSTSToken(ctx, serverContext, "main", "main", "user-token")
	require.ErrorIs(t, err, context.Canceled)
}

// TestSTSDropsUnselectedAuthorization checks that, with STS enabled, an
// Authorization header that isn't a token to exchange, such as Basic from an
// authenticating proxy, doesn't stay on the request. Helm, the service proxy
// and the API proxy would otherwise send it to the cluster unexchanged, as
// "Bearer Basic ...". Without STS the header is left as it is.
func TestSTSDropsUnselectedAuthorization(t *testing.T) {
	for _, authorization := range []string{"Basic dXNlcjpwYXNz", "raw-token"} {
		for _, stsEnabled := range []bool{true, false} {
			kubeConfigStore := kubeconfig.NewContextStore()
			require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
				Name: "main", Source: kubeconfig.KubeConfig, Cluster: &api.Cluster{Server: "https://127.0.0.1:1"},
			}))

			c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{
				HeadlampCFG:    &headlampconfig.HeadlampCFG{KubeConfigStore: kubeConfigStore},
				OidcStsEnabled: stsEnabled,
			}}

			var forwarded string

			handler := c.stsTokenMiddleware(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
				forwarded = r.Header.Get("Authorization")
			}))

			req := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
				"/clusters/main/serviceproxy/default/web?request=/", nil)
			req.Header.Set("Authorization", authorization)

			handler.ServeHTTP(httptest.NewRecorder(), withResolvedContext(t, kubeConfigStore,
				mux.SetURLVars(req, map[string]string{"clusterName": "main"})))

			if stsEnabled {
				assert.Empty(t, forwarded, "with STS: "+authorization)
			} else {
				assert.Equal(t, authorization, forwarded, "without STS: "+authorization)
			}
		}
	}
}
