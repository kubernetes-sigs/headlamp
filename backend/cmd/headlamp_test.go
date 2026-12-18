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
	"bufio"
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
	"github.com/kubernetes-sigs/headlamp/backend/internal/testutil"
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
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
	"k8s.io/client-go/tools/clientcmd"
	"k8s.io/client-go/tools/clientcmd/api"
)

const (
	minikubeName            = "minikube"
	testServiceAccountToken = "service-account-token"
	testOidcClientID        = "headlamp"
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

// applySetCookies replays a response's Set-Cookie headers onto req as a browser's cookie jar
// would: for each (name, path) pair, only the LAST Set-Cookie wins, and a cleared cookie (empty
// value) is dropped rather than replayed as a literal empty-valued cookie. Simply appending every
// Set-Cookie header in order (as Response.Cookies() returns them) would instead let an earlier
// clearing write -- for example ClearTokenCookie's internal call inside SetTokenCookie -- shadow
// the real value set right after it, since net/http returns the first matching cookie by name.
func applySetCookies(req *http.Request, resp *http.Response) {
	type key struct{ name, path string }

	latest := map[key]*http.Cookie{}

	for _, c := range resp.Cookies() {
		latest[key{c.Name, c.Path}] = c
	}

	for _, c := range latest {
		if c.Value == "" || c.MaxAge < 0 {
			continue
		}

		//nolint:gosec // Request cookie fixture; response security attributes do not apply.
		req.AddCookie(&http.Cookie{Name: c.Name, Value: c.Value})
	}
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
	req.Header.Set("Cookie", "headlamp-auth-"+auth.SanitizeClusterName("some-cluster")+".0=secret-cookie")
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

	c.drainNode(ctx, fakeClient, "test-node", "test-cluster", time.Time{})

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
	assert.Contains(t, status, "failed to evict")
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

	c.drainNode(ctx, fakeClient, "test-node", "test-cluster", time.Time{})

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

	config.drainNode(context.Background(), fakeClient, "test-node", "test-cluster", time.Time{})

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

	config.drainNode(context.Background(), fakeClient, "test-node", "test-cluster", time.Time{})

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

	config.drainNode(context.Background(), fakeClient, "test-node", "test-cluster", time.Time{})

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

	c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster", time.Time{})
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

	c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster", time.Time{})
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

	c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster", time.Time{})
	assert.Equal(t, "error: failed to evict 1 pod(s)", waitForDrainStatus(t, testCache, cacheKey))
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
		Name:     "headlamp-auth-" + auth.SanitizeClusterName(customCluster) + ".0",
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

	c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster", time.Time{})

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

	c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster", time.Time{})
	assert.Equal(t, "error: failed to evict 1 pod(s)", waitForDrainStatus(t, testCache, cacheKey))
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

	c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster", time.Time{})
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

	c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster", time.Time{})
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

	go c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster", time.Time{})

	<-blocking.entered

	joined := make(chan struct{})

	go func() {
		c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster", time.Time{})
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

	c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster", time.Time{})
	assert.Equal(t, "error: failed to evict 3 pod(s)", waitForDrainStatus(t, testCache, cacheKey))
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

	c.drainNode(ctx, fakeClient, "test-node", "test-cluster", time.Time{})

	item, err := testCache.Get(ctx, cacheKey)
	require.NoError(t, err, "a status must exist as soon as the drain is started")
	assert.Equal(t, drainStatusInProgress, item)

	assert.Never(t, func() bool {
		item, err := testCache.Get(ctx, cacheKey)

		return err != nil || item != drainStatusInProgress
	}, 150*time.Millisecond, 10*time.Millisecond, "the status must stay in progress while evictions are blocked")

	// let the drain finish, so that it is not still running when the timings are restored
	assert.Equal(t, "error: failed to evict 1 pod(s)", waitForDrainStatus(t, testCache, cacheKey))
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

	c.drainNode(ctx, fakeClient, "test-node", "test-cluster", time.Time{})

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

	c.drainNode(ctx, fakeClient, "test-node", "test-cluster", time.Time{})

	<-started

	c.drainNode(ctx, fakeClient, "test-node", "test-cluster", time.Time{})

	assert.Equal(t, int32(1), nodeReads.Load(), "a drain that is already running must not be started again")

	close(release)
	require.NoError(t, fakeClient.Tracker().Delete(
		corev1.SchemeGroupVersion.WithResource("pods"), "default", "pdb-pod"))

	assert.Equal(t, "success", waitForDrainStatus(t, testCache, cacheKey))

	// The guard is released when the drain ends.
	waitForDrainToEnd(t, c, cacheKey)

	c.drainNode(ctx, fakeClient, "test-node", "test-cluster", time.Time{})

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

//nolint:funlen // Test sets up kubeconfig, OIDC issuer, and asserts impersonated drain credentials
func TestHandleNodeDrainImpersonatesVerifiedUser(t *testing.T) {
	const (
		cluster  = "main"
		nodeName = "node-a"
	)

	tokenFile := writeTestTokenFile(t)

	type apiRequest struct {
		authorization string
		impersonated  string
	}

	requests := make(chan apiRequest, 3)
	kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case requests <- apiRequest{
			authorization: r.Header.Get("Authorization"),
			impersonated:  r.Header.Get("Impersonate-User"),
		}:
		default:
		}

		w.Header().Set("Content-Type", "application/json")

		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/nodes/"+nodeName:
			_ = json.NewEncoder(w).Encode(&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: nodeName}})
		case r.Method == http.MethodPut && r.URL.Path == "/api/v1/nodes/"+nodeName:
			_ = json.NewEncoder(w).Encode(&corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: nodeName}})
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/pods":
			_ = json.NewEncoder(w).Encode(&corev1.PodList{})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(kubeAPI.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	err := kubeConfigStore.AddContext(&kubeconfig.Context{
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

	issuer := testutil.NewFakeOIDCIssuer(t)
	cfg := newImpersonationTestConfig(kubeConfigStore, issuer.URL)

	token := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice@example.com",
	}))

	req, err := makeJSONReq(http.MethodPost, "/drain-node", struct {
		Cluster  string `json:"cluster"`
		NodeName string `json:"nodeName"`
	}{
		Cluster:  cluster,
		NodeName: nodeName,
	})
	require.NoError(t, err)
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-" + auth.SanitizeClusterName(cluster) + ".0",
		Value:    token,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	rr := httptest.NewRecorder()
	cfg.handleNodeDrain(rr, req)
	require.Equal(t, http.StatusOK, rr.Code)

	select {
	case got := <-requests:
		// The raw OIDC token never reaches the API server; the drain acts as the verified user.
		assert.Equal(t, "Bearer "+testServiceAccountToken, got.authorization)
		assert.Equal(t, "alice@example.com", got.impersonated)
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for drain request to reach Kubernetes API")
	}
}

func TestDrainNodeCancelledContextWritesInterruptedStatus(t *testing.T) {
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

	c.drainNode(ctx, fakeClient, "test-node", "test-cluster", time.Time{})

	require.Eventually(t, func() bool {
		_, err := testCache.Get(context.Background(), cacheKey)
		return err == nil
	}, time.Second, 10*time.Millisecond, "a cancelled drain must still report a status, not vanish silently")

	got, err := testCache.Get(context.Background(), cacheKey)
	require.NoError(t, err)
	assert.Equal(t, "error: node drain was canceled; node may be partially drained", got)
}

// TestDrainNode_RefusesExpiredImpersonation covers the gap TestDrainNodeCancelledContextWritesInterruptedStatus
// does not: an impersonated drain's verified identity can expire mid-operation even though the
// caller never cancelled anything -- the drain runs on Headlamp's own service account credential,
// which Kubernetes has no token to re-verify or expire on its own, so nothing else would ever stop
// it from cordoning the node and evicting its pods under a session that has already ended. Passing
// an already-past impersonationExpiry with an otherwise live ctx must still refuse before the node
// is ever touched, exactly as an already-cancelled ctx does.
func TestDrainNode_RefusesExpiredImpersonation(t *testing.T) {
	node := &corev1.Node{
		ObjectMeta: metav1.ObjectMeta{
			Name: "test-node",
		},
	}

	fakeClient := fake.NewClientset(node)

	testCache := cache.New[interface{}]()
	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			Cache: testCache,
		},
	}

	cacheKey := uuid.NewSHA1(uuid.Nil, []byte("test-node"+"\x00"+"test-cluster")).String()

	c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster", time.Now().Add(-time.Minute))

	// The initial in-progress status is always published synchronously, win or lose, so later
	// requests polling this drain's status find one instead of a 404; waiting for just any
	// status would race with that write and could observe it instead of the final one.
	require.Eventually(t, func() bool {
		status, err := testCache.Get(context.Background(), cacheKey)
		return err == nil && status != drainStatusInProgress
	}, time.Second, 10*time.Millisecond,
		"a drain refused for expired impersonation must still report a status, not leave the status endpoint 404 forever")

	got, err := testCache.Get(context.Background(), cacheKey)
	require.NoError(t, err)
	assert.Equal(t, "error: authorization expired before node drain finished; node may be partially drained", got)

	gotNode, err := fakeClient.CoreV1().Nodes().Get(context.Background(), "test-node", metav1.GetOptions{})
	require.NoError(t, err)
	assert.False(t, gotNode.Spec.Unschedulable, "the node must not be cordoned once impersonation has expired")
}

// TestDrainNodeReportsPartialDrainWhenDeadlinePassesMidOperation covers a gap the other
// expiry tests do not: TestDrainNode_RefusesExpiredImpersonation only passes a deadline that
// is already in the past before the drain starts at all. Here the deadline is still in the
// future when drainNodePods begins deleting pods, and passes partway through -- after pod-1's
// delete is issued but before the loop reaches pod-2 -- which is the far more realistic case a
// short-lived impersonated token actually produces in practice.
func TestDrainNodeReportsPartialDrainWhenDeadlinePassesMidOperation(t *testing.T) {
	// A managed owner reference is required: filterDrainPods now refuses to evict a pod that
	// declares no controller, the same unmanaged-pod safety check kubectl drain itself applies.
	pod1 := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "pod-1", Namespace: "default", OwnerReferences: managedOwnerRefs()},
		Spec:       corev1.PodSpec{NodeName: "test-node"},
	}
	pod2 := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{Name: "pod-2", Namespace: "default", OwnerReferences: managedOwnerRefs()},
		Spec:       corev1.PodSpec{NodeName: "test-node"},
	}
	node := &corev1.Node{ObjectMeta: metav1.ObjectMeta{Name: "test-node"}}

	fakeClient := fake.NewClientset(node, pod1, pod2)

	deadline := time.Now().Add(50 * time.Millisecond)

	// Delay pod-1's eviction just long enough for the deadline to pass before the loop reaches
	// pod-2. Draining goes through the Eviction API (see evictPod), not a plain delete, so this
	// must intercept the "create" pods/eviction subresource -- mirroring evictionRemovesPod --
	// rather than a "delete" action, which eviction never issues directly.
	fakeClient.PrependReactor("create", "pods", func(action k8stesting.Action) (bool, k8sruntime.Object, error) {
		eviction, ok := action.(k8stesting.CreateAction).GetObject().(*policyv1.Eviction)
		if action.GetSubresource() != "eviction" || !ok {
			return false, nil, nil
		}

		if eviction.Name == "pod-1" {
			time.Sleep(80 * time.Millisecond)
		}

		_ = fakeClient.Tracker().Delete(corev1.SchemeGroupVersion.WithResource("pods"), eviction.Namespace, eviction.Name)

		return true, nil, nil
	})

	testCache := cache.New[interface{}]()
	c := &HeadlampConfig{HeadlampConfig: &headlampconfig.HeadlampConfig{Cache: testCache}}

	cacheKey := uuid.NewSHA1(uuid.Nil, []byte("test-node"+"\x00"+"test-cluster")).String()

	c.drainNode(context.Background(), fakeClient, "test-node", "test-cluster", deadline)

	// Waiting for just any status would race with the in-progress status drainNode always
	// publishes synchronously before this background work even starts.
	require.Eventually(t, func() bool {
		status, err := testCache.Get(context.Background(), cacheKey)
		return err == nil && status != drainStatusInProgress
	}, time.Second, 10*time.Millisecond)

	got, err := testCache.Get(context.Background(), cacheKey)
	require.NoError(t, err)
	assert.Equal(t, "error: authorization expired before node drain finished; node may be partially drained", got)

	_, err = fakeClient.CoreV1().Pods("default").Get(context.Background(), "pod-1", metav1.GetOptions{})
	assert.Error(t, err, "pod-1's delete was issued before the deadline passed, so it should be gone")

	_, err = fakeClient.CoreV1().Pods("default").Get(context.Background(), "pod-2", metav1.GetOptions{})
	assert.NoError(t, err, "pod-2 must not be deleted once the deadline passed before the loop reached it")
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

	c.drainNode(ctx, fakeClient, "test-node", "test-cluster", time.Time{})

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
	cookieName := "headlamp-auth-" + auth.SanitizeClusterName(clusterName) + ".0"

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

// TestHelmRouteReleaseHandlerImpersonatesVerifiedUser checks that the Helm release handler's
// impersonation branch authenticates with the in-cluster service account token and carries the
// verified identity (not the raw OIDC token) in the generated client config. The existing
// service-account-token test above covers --unsafe-use-service-account-token, which is a
// different branch of the same handler; this covers --oidc-use-impersonation specifically.
//
//nolint:funlen // Test verifies Helm release handling with impersonated OIDC identity
func TestHelmRouteReleaseHandlerImpersonatesVerifiedUser(t *testing.T) {
	clusterName := "main"
	tokenFile := writeTestTokenFile(t)

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name:     clusterName,
		Cluster:  &api.Cluster{Server: "https://test-cluster.example.com"},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	}))

	issuer := testutil.NewFakeOIDCIssuer(t)
	c := newImpersonationTestConfig(kubeConfigStore, issuer.URL)

	token := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email":  "alice@example.com",
		"groups": []interface{}{"dev", "ops"},
	}))

	var (
		capturedAuthHeader        string
		capturedBearerToken       string
		capturedImpersonateUser   string
		capturedImpersonateGroups []string
	)

	handler := func(clientConfig clientcmd.ClientConfig, w http.ResponseWriter, r *http.Request) {
		capturedAuthHeader = r.Header.Get("Authorization")

		restConfig, restErr := clientConfig.ClientConfig()
		if restErr == nil && restConfig != nil {
			capturedBearerToken = restConfig.BearerToken
			capturedImpersonateUser = restConfig.Impersonate.UserName
			capturedImpersonateGroups = restConfig.Impersonate.Groups
		}

		w.WriteHeader(http.StatusOK)
	}

	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/helm/release/test", nil)
	require.NoError(t, err)
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-" + auth.SanitizeClusterName(clusterName) + ".0",
		Value:    token,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	w := httptest.NewRecorder()

	ctx, span := otel.GetTracerProvider().Tracer("test-tracer").Start(context.Background(), "test-span")
	defer span.End()

	c.helmRouteReleaseHandler(ctx, span, req, w, clusterName, "/helm/release/test", "test", handler)

	assert.Equal(t, http.StatusOK, w.Code)
	assert.Empty(t, capturedAuthHeader, "the raw OIDC token must not be forwarded")
	assert.Equal(t, testServiceAccountToken, capturedBearerToken)
	assert.Equal(t, "alice@example.com", capturedImpersonateUser)
	assert.ElementsMatch(t, []string{"dev", "ops", "system:authenticated"}, capturedImpersonateGroups)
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
		Name:     "headlamp-auth-" + auth.SanitizeClusterName(clusterName) + ".0",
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

// TestHelmRouteRepositoryHandler_UnknownClusterWithImpersonationDoesNotPanic locks in that an
// unknown cluster name is handled cleanly (the KubeConfigStore lookup error, not a panic) when
// --oidc-use-impersonation is set: resolveHelmContextAndUser's own helmContextForRequest call
// fails and reports 404 before impersonationForRequest is ever reached with a nil
// *kubeconfig.Context, so shouldUseImpersonationForContext's nil-safety is this test's backstop,
// not its primary path.
func TestHelmRouteRepositoryHandler_UnknownClusterWithImpersonationDoesNotPanic(t *testing.T) {
	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:         true,
				OidcUseImpersonation: true,
				KubeConfigStore:      kubeconfig.NewContextStore(),
			},
			OidcClientID:     testOidcClientID,
			OidcIdpIssuerURL: "https://example.com",
			Cache:            cache.New[interface{}](),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: &telemetry.RequestHandler{},
		},
	}

	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/helm/repositories", nil)
	require.NoError(t, err)

	w := httptest.NewRecorder()

	ctx, span := otel.GetTracerProvider().Tracer("test-tracer").Start(context.Background(), "test-span")
	defer span.End()

	handlerCalled := false
	handler := func(w http.ResponseWriter, _ *http.Request) {
		handlerCalled = true

		w.WriteHeader(http.StatusOK)
	}

	require.NotPanics(t, func() {
		c.helmRouteRepositoryHandler(ctx, span, req, w, "unknown-cluster", "/helm/repositories", "test", handler)
	})

	assert.Equal(t, http.StatusNotFound, w.Code)
	assert.False(t, handlerCalled, "the repository handler must not run for an unknown cluster")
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
		Name:     "headlamp-auth-" + auth.SanitizeClusterName("main") + ".0",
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
		Name:     "headlamp-auth-" + auth.SanitizeClusterName("main") + ".0",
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
		"headlamp-auth-"+auth.SanitizeClusterName("main")+".0=renewed-id-token;",
		"the refreshed token must also reach the browser")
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

// TestHelmRouteReleaseHandler_AttachesImpersonationToRequestContext locks in a fix for a gap
// where helmRouteReleaseHandler resolved the verified impersonation and applied it to the
// outgoing REST client (context.WithImpersonation, for Impersonate-User/Group headers) but
// never attached it to r's own context via kubeconfig.ContextWithImpersonation -- the one
// carrier pkg/helm's impersonationExpiryFromRequest reads from. install/upgrade/uninstall/
// rollback all run in a goroutine past this handler's own return, and that goroutine's own
// impersonationExpired guard (added specifically so one of those actions stops once the user's
// session has expired, exactly like drainNode's existing guard) silently did nothing: it always
// saw a zero Time and could never expire. Without this handler's own unit tests ever reaching
// this request/response boundary (they called the internal action functions directly, bypassing
// this handler entirely), that gap would have shipped invisibly.
func TestHelmRouteReleaseHandler_AttachesImpersonationToRequestContext(t *testing.T) {
	const cluster = "main"

	tokenFile := writeTestTokenFile(t)

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name:     cluster,
		Cluster:  &api.Cluster{Server: "https://" + cluster + ".example.com"},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	}))

	issuer := testutil.NewFakeOIDCIssuer(t)
	cfg := newImpersonationTestConfig(kubeConfigStore, issuer.URL)

	expiry := time.Now().Add(time.Hour).Truncate(time.Second)
	token := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email":  "alice@example.com",
		"groups": []interface{}{"dev"},
		"exp":    float64(expiry.Unix()),
	}))

	req := httptest.NewRequestWithContext(context.Background(), http.MethodDelete,
		"/clusters/"+cluster+"/helm/releases/uninstall", nil)
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-" + auth.SanitizeClusterName(cluster) + ".0",
		Value:    token,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	rr := httptest.NewRecorder()
	ctx, span := telemetry.CreateSpan(req.Context(), req, "test", "test")

	defer span.End()

	var (
		sawImpersonation bool
		gotExpiry        time.Time
	)

	cfg.helmRouteReleaseHandler(ctx, span, req, rr, cluster, "/releases/uninstall", "UninstallRelease",
		func(_ clientcmd.ClientConfig, _ http.ResponseWriter, r *http.Request) {
			imp, ok := kubeconfig.ImpersonationFromContext(r.Context())
			sawImpersonation = ok

			if ok {
				gotExpiry = imp.Expiry
			}
		})

	require.True(t, sawImpersonation,
		"helmRouteReleaseHandler must attach the verified impersonation to the request's context: "+
			"it is the only carrier pkg/helm's background install/upgrade/uninstall/rollback actions "+
			"can read an expiry from")
	assert.True(t, gotExpiry.Equal(expiry))
}

//nolint:funlen // Test sets up a fake API server, kubeconfig, and OIDC issuer end to end
func TestHandleClusterAPI_OIDCImpersonation(t *testing.T) {
	const cluster = "main"

	tokenFile := writeTestTokenFile(t)

	var receivedAuth, receivedUser string

	var receivedGroups []string

	kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedAuth = r.Header.Get("Authorization")
		receivedUser = r.Header.Get("Impersonate-User")
		receivedGroups = r.Header.Values("Impersonate-Group")

		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("OK"))
	}))
	t.Cleanup(kubeAPI.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	err := kubeConfigStore.AddContext(&kubeconfig.Context{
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

	issuer := testutil.NewFakeOIDCIssuer(t)
	cfg := newImpersonationTestConfig(kubeConfigStore, issuer.URL)

	token := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email":  "alice@example.com",
		"groups": []interface{}{"dev", "ops"},
	}))

	router := mux.NewRouter()
	handleClusterAPI(cfg, router)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/"+cluster+"/healthz", nil)
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-" + auth.SanitizeClusterName(cluster) + ".0",
		Value:    token,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})
	// A client-supplied impersonation header must never reach the API server.
	req.Header.Set("Impersonate-User", "system:admin")
	req.Header.Add("Impersonate-Group", "system:masters")

	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)
	// The real API server never sees the raw OIDC token: the connection authenticates as
	// Headlamp's own in-cluster service account token instead.
	assert.Equal(t, "Bearer "+testServiceAccountToken, receivedAuth)
	// Per-user identity is preserved via impersonation headers, derived from the verified
	// OIDC token's claims using the configured me-username-path/me-groups-path JMESPaths.
	assert.Equal(t, "alice@example.com", receivedUser)
	assert.ElementsMatch(t, []string{"dev", "ops", "system:authenticated"}, receivedGroups)
}

// TestImpersonationFailureHidesVerificationDetail locks in a fix for a gap where an
// identity-verification failure on these routes sent the raw underlying OIDC error
// (issuer/audience/claim detail, token-parsing errors) straight to the client instead of a
// generic "unauthorized". That detail is diagnostic information about the identity provider's
// configuration, useful for an operator reading the server log, not something an unverified
// caller needs to see.
func TestImpersonationFailureHidesVerificationDetail(t *testing.T) {
	const cluster = "main"

	tests := []struct {
		name   string
		method string
		path   string
	}{
		{
			name:   "service proxy",
			method: http.MethodGet,
			path:   "/clusters/" + cluster + "/serviceproxy/default/svc?request=/",
		},
		{
			name:   "port forward start",
			method: http.MethodPost,
			path:   "/clusters/" + cluster + "/portforward",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			tokenFile := writeTestTokenFile(t)

			kubeConfigStore := kubeconfig.NewContextStore()
			require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
				Name:     cluster,
				Cluster:  &api.Cluster{Server: "https://" + cluster + ".example.com"},
				AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
				Source:   kubeconfig.InCluster,
			}))

			issuer := testutil.NewFakeOIDCIssuer(t)
			cfg := newImpersonationTestConfig(kubeConfigStore, issuer.URL)
			cfg.EnableServiceProxy = new(true)

			handler := createHeadlampHandler(newTestHandlerCtx(t), cfg)

			req := httptest.NewRequestWithContext(context.Background(), tt.method, tt.path, nil)
			req.AddCookie(&http.Cookie{
				Name:     "headlamp-auth-" + auth.SanitizeClusterName(cluster) + ".0",
				Value:    "not-a-valid-jwt",
				HttpOnly: true,
				Secure:   true,
				SameSite: http.SameSiteStrictMode,
			})

			rr := httptest.NewRecorder()
			handler.ServeHTTP(rr, req)

			assert.Equal(t, http.StatusUnauthorized, rr.Code)
			assert.Equal(t, "unauthorized", strings.TrimSpace(rr.Body.String()))
		})
	}
}

// TestHandleClusterAPI_OIDCImpersonation_ProactiveRefreshThenImpersonate is an end-to-end check
// that the two layers production actually stacks -- auth.NewOIDCTokenRefreshMiddleware (wrapping
// the whole handler in serverHandler) and handleClusterAPI's own impersonation handling --
// interact correctly in a single request, not just in isolation from each other. Every other
// impersonation test here either exercises impersonationForRequest directly or drives
// handleClusterAPI with a token that is already valid for the whole request, so neither one
// alone would have caught a bug in how the two layers hand off: for example, the refresh
// middleware's own Set-Cookie/Authorization-header update not reaching the impersonation check
// that runs afterward in the same request.
//
// The cookie presented here is deliberately near its expiry (not already expired), so the
// proactive middleware -- not impersonationForRequest's own verify-failure fallback -- is what
// performs the refresh. The fake token endpoint returns a DIFFERENT identity than the one on the
// presented token, so a passing assertion on the refreshed identity reaching the fake API server
// can only mean the refreshed token, not the stale one, was what got impersonated.
//
//nolint:funlen // Test exercises proactive refresh middleware and impersonation together in one request
func TestHandleClusterAPI_OIDCImpersonation_ProactiveRefreshThenImpersonate(t *testing.T) {
	const cluster = "main"

	tokenFile := writeTestTokenFile(t)

	var receivedAuth, receivedUser string

	var receivedGroups []string

	kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedAuth = r.Header.Get("Authorization")
		receivedUser = r.Header.Get("Impersonate-User")
		receivedGroups = r.Header.Values("Impersonate-Group")

		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("OK"))
	}))
	t.Cleanup(kubeAPI.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	kContext := &kubeconfig.Context{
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
	}
	require.NoError(t, kubeConfigStore.AddContext(kContext))

	issuer := testutil.NewFakeOIDCIssuer(t)
	cfg := newImpersonationTestConfig(kubeConfigStore, issuer.URL)

	// Needed for the refresh middleware's own token exchange; impersonationForRequest's verifier
	// is built from cfg's own fields instead, so TestHandleClusterAPI_OIDCImpersonation above
	// never needed this (it never triggers a refresh).
	kContext.OidcConf = &kubeconfig.OidcConfig{ClientID: testOidcClientID, IdpIssuerURL: issuer.URL}

	staleToken := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice-old@example.com",
		"exp":   float64(time.Now().Add(time.Second).Unix()),
	}))
	refreshedToken := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email":  "alice-refreshed@example.com",
		"groups": []interface{}{"dev", "ops"},
	}))

	require.NoError(t, cfg.Cache.Set(context.Background(), "oidc-token-"+staleToken, "cached-refresh-token"))
	require.NoError(t, auth.CacheOIDCRefreshOwner(
		context.Background(), cfg.Cache, staleToken, testOidcClientID, issuer.URL,
	))

	issuer.TokenHandler = func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
			"access_token":  "new-access-token",
			"token_type":    "Bearer",
			"expires_in":    3600,
			"refresh_token": "new-refresh-token",
			"id_token":      refreshedToken,
		}))
	}

	router := mux.NewRouter()
	handleClusterAPI(cfg, router)

	// The same production wiring as serverHandler: the refresh middleware wraps the whole
	// handler tree, including handleClusterAPI's routes.
	handler := cfg.OIDCTokenRefreshMiddleware(router)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/"+cluster+"/healthz", nil)
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-" + auth.SanitizeClusterName(cluster) + ".0",
		Value:    staleToken,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	rr := httptest.NewRecorder()
	handler.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Equal(t, "Bearer "+testServiceAccountToken, receivedAuth)
	assert.Equal(t, "alice-refreshed@example.com", receivedUser,
		"the API server must be impersonated as the refreshed identity, not the stale one")
	assert.ElementsMatch(t, []string{"dev", "ops", "system:authenticated"}, receivedGroups)

	// The browser's cookie must also come away refreshed and deployment-scoped (impersonation
	// is in effect for this context), not just this one request's in-flight Authorization header.
	var cookie *http.Cookie

	for _, c := range rr.Result().Cookies() {
		if c.Name == "headlamp-auth-"+auth.SanitizeClusterName(cluster)+".0" {
			cookie = c
		}
	}

	require.NotNil(t, cookie, "expected a refreshed auth cookie")
	assert.Equal(t, refreshedToken, cookie.Value)
	assert.Equal(t, "/", cookie.Path)
}

func TestHandleClusterAPI_OIDCImpersonation_ForgedTokenRejected(t *testing.T) {
	const cluster = "main"

	tokenFile := writeTestTokenFile(t)

	kubeAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("the API server should not be contacted for a token that fails verification")
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(kubeAPI.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	err := kubeConfigStore.AddContext(&kubeconfig.Context{
		Name: cluster,
		KubeContext: &api.Context{
			Cluster:  cluster,
			AuthInfo: cluster,
		},
		Cluster:  &api.Cluster{Server: kubeAPI.URL},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	})
	require.NoError(t, err)

	issuer := testutil.NewFakeOIDCIssuer(t)
	attacker := testutil.NewFakeOIDCIssuer(t)
	cfg := newImpersonationTestConfig(kubeConfigStore, issuer.URL)

	// The attacker signs claims naming a privileged user with their own key.
	forged := attacker.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email":  "admin@example.com",
		"groups": []interface{}{"system:masters"},
	}))

	router := mux.NewRouter()
	handleClusterAPI(cfg, router)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/"+cluster+"/healthz", nil)
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-" + auth.SanitizeClusterName(cluster) + ".0",
		Value:    forged,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusUnauthorized, rr.Code)
}

// TestHandleClusterAPI_PlainPassthroughStripsClientImpersonationHeaders covers the third branch
// of clusterRequestHandler's switch: a context that uses neither Headlamp's own service account
// credential nor impersonation (UsesInClusterServiceAccountToken is false, so both
// shouldUseUnsafeServiceAccountTokenForContext and shouldUseImpersonationForContext are false),
// which forwards the caller's own proxy-auth/cookie token as the Bearer credential directly.
// impersonatingRoundTripper does nothing in this branch (no impersonation value is ever attached
// to the request's context here), so stripImpersonationHeaders is the only thing standing
// between a client-supplied Impersonate-* header and the API server; it must still run
// unconditionally, not just in the other two branches that go on to set their own.
func TestHandleClusterAPI_PlainPassthroughStripsClientImpersonationHeaders(t *testing.T) {
	const cluster = "main"

	var (
		receivedAuth   string
		receivedUser   string
		receivedGroups []string
	)

	kubeAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedAuth = r.Header.Get("Authorization")
		receivedUser = r.Header.Get("Impersonate-User")
		receivedGroups = r.Header.Values("Impersonate-Group")

		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("OK"))
	}))
	t.Cleanup(kubeAPI.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	err := kubeConfigStore.AddContext(&kubeconfig.Context{
		Name: cluster,
		KubeContext: &api.Context{
			Cluster:  cluster,
			AuthInfo: cluster,
		},
		Cluster:  &api.Cluster{Server: kubeAPI.URL},
		AuthInfo: &api.AuthInfo{Token: "plain-user-token"},
		// Not kubeconfig.InCluster, and no TokenFile: UsesInClusterServiceAccountToken is false,
		// so this context never qualifies for the service-account or impersonation branches,
		// regardless of the global --oidc-use-impersonation setting below.
		Source: kubeconfig.KubeConfig,
	})
	require.NoError(t, err)

	issuer := testutil.NewFakeOIDCIssuer(t)
	cfg := newImpersonationTestConfig(kubeConfigStore, issuer.URL)

	router := mux.NewRouter()
	handleClusterAPI(cfg, router)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/"+cluster+"/healthz", nil)
	// This branch forwards whatever is in the cookie directly, unverified -- that is the whole
	// point of the plain-passthrough path, so a trivial value is enough to exercise it.
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-" + auth.SanitizeClusterName(cluster) + ".0",
		Value:    "raw-cookie-token",
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})
	// A client-supplied impersonation header must never reach the API server, even on this
	// plain-passthrough path where the round tripper does nothing to protect against it.
	req.Header.Set("Impersonate-User", "system:admin")
	req.Header.Add("Impersonate-Group", "system:masters")

	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Equal(t, "Bearer raw-cookie-token", receivedAuth)
	assert.Empty(t, receivedUser, "client-supplied Impersonate-User must not reach the API server")
	assert.Empty(t, receivedGroups, "client-supplied Impersonate-Group must not reach the API server")
}

// TestHandleClusterAPI_OIDCImpersonation_ConnectionHeaderCannotStripIdentity checks that a
// client cannot defeat impersonation by naming the trusted Impersonate-* headers in its own
// Connection header. httputil.ReverseProxy removes any header a client names there before
// handing the request to its Transport; if that happened to our headers (set directly on the
// request, as setImpersonationHeaders used to), the API server would see no impersonation at
// all and treat the request as Headlamp's own service account instead of the verified user.
//
//nolint:funlen // Test covers both a plain request and a WebSocket upgrade in table-driven subtests
func TestHandleClusterAPI_OIDCImpersonation_ConnectionHeaderCannotStripIdentity(t *testing.T) {
	for _, tc := range []struct {
		name          string
		connection    string
		otherHeaders  map[string]string
		wantUpgradeNo bool
	}{
		{
			name:       "plain request",
			connection: "Impersonate-User, Impersonate-Group",
		},
		{
			name:       "websocket upgrade request",
			connection: "Upgrade, Impersonate-User, Impersonate-Group",
			otherHeaders: map[string]string{
				"Upgrade": "websocket",
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const cluster = "main"

			tokenFile := writeTestTokenFile(t)

			var receivedAuth, receivedUser string

			var receivedGroups []string

			kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				receivedAuth = r.Header.Get("Authorization")
				receivedUser = r.Header.Get("Impersonate-User")
				receivedGroups = r.Header.Values("Impersonate-Group")

				w.WriteHeader(http.StatusOK)
				_, _ = w.Write([]byte("OK"))
			}))
			t.Cleanup(kubeAPI.Close)

			kubeConfigStore := kubeconfig.NewContextStore()
			require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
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
			}))

			issuer := testutil.NewFakeOIDCIssuer(t)
			cfg := newImpersonationTestConfig(kubeConfigStore, issuer.URL)

			token := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
				"email":  "alice@example.com",
				"groups": []interface{}{"dev"},
			}))

			router := mux.NewRouter()
			handleClusterAPI(cfg, router)

			req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/"+cluster+"/healthz", nil)
			req.AddCookie(&http.Cookie{
				Name:     "headlamp-auth-" + auth.SanitizeClusterName(cluster) + ".0",
				Value:    token,
				HttpOnly: true,
				Secure:   true,
				SameSite: http.SameSiteStrictMode,
			})

			for name, value := range tc.otherHeaders {
				req.Header.Set(name, value)
			}
			// Names our own trusted headers as hop-by-hop, so a naive implementation that sets
			// them directly on the inbound request has them stripped before they reach the wire.
			req.Header.Set("Connection", tc.connection)

			rr := httptest.NewRecorder()
			router.ServeHTTP(rr, req)

			assert.Equal(t, http.StatusOK, rr.Code)
			assert.Equal(t, "Bearer "+testServiceAccountToken, receivedAuth)
			assert.Equal(t, "alice@example.com", receivedUser,
				"the Connection header must not strip the verified identity")
			assert.ElementsMatch(t, []string{"dev", "system:authenticated"}, receivedGroups)
		})
	}
}

// TestHandleClusterAPI_OIDCImpersonation_ExecSessionClosedOnExpiry locks in the fix for a gap in
// clusterRequestHandler: unlike every other long-lived impersonated session this feature added
// (multiplexer, port-forward, helm), a WebSocket-upgraded one -- kubectl exec or attach, proxied
// via httputil.ReverseProxy's hijack-and-pipe upgrade handling -- ran for the life of the
// underlying connection with no cutoff once the verified identity's expiry passed. Fixed by
// binding the request's context to a deadline at impersonation.Expiry: ReverseProxy's own
// handleUpgradeResponse already closes the hijacked backend connection once the request's
// context is cancelled (see golang.org/issue/35559), so nothing else needs to watch for it.
//
//nolint:funlen // Sets up a real hijacked connection end to end; splitting it would obscure the sequence
func TestHandleClusterAPI_OIDCImpersonation_ExecSessionClosedOnExpiry(t *testing.T) {
	const cluster = "main"

	tokenFile := writeTestTokenFile(t)

	// Simulates kubectl exec/attach's apiserver endpoint: accepts the upgrade, then holds the
	// connection open indefinitely, as a real exec session would for an interactive shell,
	// never closing it on its own -- so the test can tell whether the *client* side (Headlamp's
	// own proxy) is the one that eventually closes it.
	backendClosed := make(chan struct{})
	kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rc := http.NewResponseController(w)

		conn, _, err := rc.Hijack()
		require.NoError(t, err)

		defer func() { _ = conn.Close() }()

		_, err = conn.Write([]byte("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"))
		require.NoError(t, err)

		buf := make([]byte, 1)
		for {
			if _, err := conn.Read(buf); err != nil {
				close(backendClosed)
				return
			}
		}
	}))
	t.Cleanup(kubeAPI.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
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
	}))

	issuer := testutil.NewFakeOIDCIssuer(t)
	cfg := newImpersonationTestConfig(kubeConfigStore, issuer.URL)

	// exp has whole-second granularity (see impersonationTestClaims), so one second from now is
	// the smallest reliable margin for a short-lived token in this test.
	token := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email":  "alice@example.com",
		"groups": []interface{}{"dev"},
		"exp":    float64(time.Now().Add(time.Second).Unix()),
	}))

	router := mux.NewRouter()
	handleClusterAPI(cfg, router)

	headlamp := httptest.NewServer(router)
	t.Cleanup(headlamp.Close)

	headlampURL, err := url.Parse(headlamp.URL)
	require.NoError(t, err)

	var dialer net.Dialer

	conn, err := dialer.DialContext(context.Background(), "tcp", headlampURL.Host)
	require.NoError(t, err)
	t.Cleanup(func() { _ = conn.Close() })

	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/"+cluster+"/healthz", nil)
	require.NoError(t, err)

	req.Host = headlampURL.Host
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Connection", "Upgrade")
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-" + auth.SanitizeClusterName(cluster) + ".0",
		Value:    token,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})
	require.NoError(t, req.Write(conn))

	resp, err := http.ReadResponse(bufio.NewReader(conn), req)
	require.NoError(t, err)
	t.Cleanup(func() { _ = resp.Body.Close() })
	require.Equal(t, http.StatusSwitchingProtocols, resp.StatusCode)

	start := time.Now()

	// With the fix, Headlamp closes its side once the verified identity's expiry passes, which
	// closes the backend connection too (both ends of the hijacked pipe close together). Reading
	// until EOF measures how long the session actually stayed open.
	_, _ = io.Copy(io.Discard, conn)
	elapsed := time.Since(start)

	assert.Less(t, elapsed, 5*time.Second,
		"exec/attach session should be closed once the impersonated identity's expiry passes")

	select {
	case <-backendClosed:
	case <-time.After(5 * time.Second):
		t.Error("backend connection was never closed")
	}
}

// TestHandleClusterAPI_OIDCImpersonation_BearerOnlyToken checks that a request presenting its ID
// token only as an Authorization bearer header -- with no cookie and no proxy-auth header, as
// pkg/serviceproxy and the Helm routes already accept -- is still impersonated correctly.
func TestHandleClusterAPI_OIDCImpersonation_BearerOnlyToken(t *testing.T) {
	const cluster = "main"

	tokenFile := writeTestTokenFile(t)

	var receivedUser string

	kubeAPI := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedUser = r.Header.Get("Impersonate-User")

		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("OK"))
	}))
	t.Cleanup(kubeAPI.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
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
	}))

	issuer := testutil.NewFakeOIDCIssuer(t)
	cfg := newImpersonationTestConfig(kubeConfigStore, issuer.URL)

	token := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice@example.com",
	}))

	router := mux.NewRouter()
	handleClusterAPI(cfg, router)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/"+cluster+"/healthz", nil)
	// No cookie: the token is presented only as a bearer header.
	req.Header.Set("Authorization", "Bearer "+token)

	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Equal(t, "alice@example.com", receivedUser)
}

// TestHandleClusterAPI_OIDCImpersonation_InvalidBearerOnlyTokenRejected checks the bearer-only
// fallback also rejects a token that fails verification, rather than treating an unparsable or
// forged bearer value as if no token were presented at all.
func TestHandleClusterAPI_OIDCImpersonation_InvalidBearerOnlyTokenRejected(t *testing.T) {
	const cluster = "main"

	tokenFile := writeTestTokenFile(t)

	kubeAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("the API server should not be contacted for a token that fails verification")
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(kubeAPI.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name: cluster,
		KubeContext: &api.Context{
			Cluster:  cluster,
			AuthInfo: cluster,
		},
		Cluster:  &api.Cluster{Server: kubeAPI.URL},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	}))

	issuer := testutil.NewFakeOIDCIssuer(t)
	cfg := newImpersonationTestConfig(kubeConfigStore, issuer.URL)

	router := mux.NewRouter()
	handleClusterAPI(cfg, router)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/"+cluster+"/healthz", nil)
	req.Header.Set("Authorization", "Bearer not-a-jwt")

	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusUnauthorized, rr.Code)
}

// newImpersonationTestConfig returns a Headlamp config that impersonates OIDC users verified
// against the issuer at issuerURL.
// TestHandleClusterAPI_DoesNotLeakOtherClusterCookies checks that the raw Cookie header is
// stripped before a request reaches the upstream API server. Auth cookies are scoped to the
// whole deployment (see auth.GetCookiePath), not per cluster, so a browser attaches every
// cluster's auth cookie to every cluster's request; cluster A's API server must never see
// cluster B's raw token in the forwarded Cookie header.
func TestHandleClusterAPI_DoesNotLeakOtherClusterCookies(t *testing.T) {
	var receivedCookieHeader, receivedAuth string

	clusterAAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedCookieHeader = r.Header.Get("Cookie")
		receivedAuth = r.Header.Get("Authorization")

		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("OK"))
	}))
	t.Cleanup(clusterAAPI.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name:    "cluster-a",
		Cluster: &api.Cluster{Server: clusterAAPI.URL},
	}))
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name:    "cluster-b",
		Cluster: &api.Cluster{Server: "https://cluster-b.example.com"},
	}))

	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigStore: kubeConfigStore,
			},
			Cache:            cache.New[interface{}](),
			TelemetryHandler: &telemetry.RequestHandler{},
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
		},
	}

	router := mux.NewRouter()
	handleClusterAPI(cfg, router)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/cluster-a/healthz", nil)
	// A browser with cookies scoped to the deployment root attaches every cluster's auth
	// cookie to every cluster's request, not just the one being requested.
	req.AddCookie(&http.Cookie{
		Name: "headlamp-auth-" + auth.SanitizeClusterName("cluster-a") + ".0", Value: "cluster-a-token",
		HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
	})
	req.AddCookie(&http.Cookie{
		Name: "headlamp-auth-" + auth.SanitizeClusterName("cluster-b") + ".0", Value: "cluster-b-token",
		HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
	})

	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Equal(t, "Bearer cluster-a-token", receivedAuth)
	assert.Empty(t, receivedCookieHeader, "the raw Cookie header must never reach the upstream API server")
}

// TestHandleClusterAPI_ImpersonationDoesNotLeakCookies locks in the fix for an asymmetry: Cookie
// deletion used to live only in the non-impersonation branch's own inline call, so proving it
// also happened under impersonation depended on knowing clearRequestAuthorization deletes Cookie
// too, which is not obvious from its name. Cookie deletion is now unconditional, after the
// switch, so every branch is provably covered from one place regardless of which one ran.
func TestHandleClusterAPI_ImpersonationDoesNotLeakCookies(t *testing.T) {
	var receivedCookieHeader, receivedAuth string

	clusterAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		receivedCookieHeader = r.Header.Get("Cookie")
		receivedAuth = r.Header.Get("Authorization")

		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("OK"))
	}))
	t.Cleanup(clusterAPI.Close)

	tokenFile := writeTestTokenFile(t)
	clusterName := "cluster-a"

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name:     clusterName,
		Cluster:  &api.Cluster{Server: clusterAPI.URL},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	}))
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name:    "cluster-b",
		Cluster: &api.Cluster{Server: "https://cluster-b.example.com"},
	}))

	issuer := testutil.NewFakeOIDCIssuer(t)
	c := newImpersonationTestConfig(kubeConfigStore, issuer.URL)

	token := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice@example.com",
	}))

	router := mux.NewRouter()
	handleClusterAPI(c, router)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/"+clusterName+"/healthz", nil)
	// A browser with cookies scoped to the deployment root (as impersonation uses) attaches
	// every cluster's auth cookie to every cluster's request, not just the one being requested.
	req.AddCookie(&http.Cookie{
		Name: "headlamp-auth-" + auth.SanitizeClusterName(clusterName) + ".0", Value: token,
		HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
	})
	req.AddCookie(&http.Cookie{
		Name: "headlamp-auth-" + auth.SanitizeClusterName("cluster-b") + ".0", Value: "cluster-b-token",
		HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
	})

	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)
	assert.Empty(t, receivedCookieHeader,
		"the raw Cookie header must never reach the upstream API server under impersonation either")
	assert.Empty(t, receivedAuth, "the raw OIDC token must not be forwarded as Authorization under impersonation")
}

// TestHandleClusterAPI_ReissuesLegacyCookieAtDeploymentScope locks in the fix for a gap: a
// session that logged in before --oidc-use-impersonation was enabled on this deployment only
// has a cookie scoped to /clusters/<cluster>. An ordinary cluster request still finds and
// verifies that cookie successfully (a browser still attaches a narrow-scoped cookie to its own
// cluster-scoped subpath), so nothing else would prompt a fresh login that would otherwise
// reissue it at the wider, deployment-scoped path /wsMultiplexer and node-drain depend on --
// those routes would silently never work for that session. This checks that a successful
// impersonated cluster request reissues the cookie at the deployment-wide path once, not just
// leaving the narrow one in place or writing the token again on every subsequent request.
//
//nolint:funlen // Test sets up kubeconfig, OIDC issuer, and a legacy-scoped cookie to verify reissue
func TestHandleClusterAPI_ReissuesLegacyCookieAtDeploymentScope(t *testing.T) {
	clusterAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("OK"))
	}))
	t.Cleanup(clusterAPI.Close)

	tokenFile := writeTestTokenFile(t)
	clusterName := "cluster-a"

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name:     clusterName,
		Cluster:  &api.Cluster{Server: clusterAPI.URL},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	}))

	issuer := testutil.NewFakeOIDCIssuer(t)
	c := newImpersonationTestConfig(kubeConfigStore, issuer.URL)

	token := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice@example.com",
	}))

	router := mux.NewRouter()
	handleClusterAPI(c, router)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/"+clusterName+"/healthz", nil)
	// Only the legacy, narrow-scoped cookie a pre-impersonation login would have set -- no
	// deployment-wide one exists yet.
	req.AddCookie(&http.Cookie{
		Name: "headlamp-auth-" + auth.SanitizeClusterName(clusterName) + ".0", Value: token,
		HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
	})

	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)

	wantName := "headlamp-auth-" + auth.SanitizeClusterName(clusterName) + ".0"

	var sawDeploymentScopedReissue bool

	for _, cookie := range rr.Result().Cookies() {
		if cookie.Name == wantName && cookie.Path == "/" && cookie.Value == token {
			sawDeploymentScopedReissue = true
		}
	}

	assert.True(t, sawDeploymentScopedReissue,
		"a successful impersonated cluster request must reissue the cookie at the deployment-wide path too")

	nextRequest := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "/clusters/"+clusterName+"/healthz", nil)

	for _, cookie := range rr.Result().Cookies() {
		if cookie.MaxAge >= 0 {
			nextRequest.AddCookie(cookie)
		}
	}

	nextResponse := httptest.NewRecorder()
	router.ServeHTTP(nextResponse, nextRequest)
	assert.Equal(t, http.StatusOK, nextResponse.Code)
	assert.Empty(t, nextResponse.Result().Cookies(),
		"an already migrated session must not write another token-bearing Set-Cookie response")
}

// TestHandleClusterAPI_ReissuesLegacyCookieAtDeploymentScopeWithCacheEnabled is the same
// scenario as TestHandleClusterAPI_ReissuesLegacyCookieAtDeploymentScope, but with response
// caching enabled: CacheMiddleWare's own normalizeClusterCredentials call used to run
// unconditionally, before the impersonation bypass, destroying the cookie-vs-header distinction
// impersonationForRequest depends on to decide whether to migrate the cookie -- so the
// deployment-wide reissue silently stopped happening whenever caching was on.
func TestHandleClusterAPI_ReissuesLegacyCookieAtDeploymentScopeWithCacheEnabled(t *testing.T) {
	resetCacheMiddlewareTestState()
	t.Cleanup(resetCacheMiddlewareTestState)

	clusterAPI := newFakeK8sServer(t, true)

	tokenFile := writeTestTokenFile(t)
	clusterName := "cluster-a"

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name:     clusterName,
		Cluster:  &api.Cluster{Server: clusterAPI.URL},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	}))

	issuer := testutil.NewFakeOIDCIssuer(t)
	c := newImpersonationTestConfig(kubeConfigStore, issuer.URL)
	c.CacheEnabled = true

	token := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice@example.com",
	}))

	router := mux.NewRouter()
	handleClusterAPI(c, router)

	// A path recognized as a cacheable Kubernetes API path, unlike "/healthz" -- the bug only
	// manifests once a request actually reaches CacheMiddleWare's own credential handling.
	req := httptest.NewRequestWithContext(
		context.Background(), http.MethodGet, "/clusters/"+clusterName+"/api/v1/resource", nil)
	req.AddCookie(&http.Cookie{
		Name: "headlamp-auth-" + auth.SanitizeClusterName(clusterName) + ".0", Value: token,
		HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
	})

	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)

	wantName := "headlamp-auth-" + auth.SanitizeClusterName(clusterName) + ".0"

	var sawDeploymentScopedReissue bool

	for _, cookie := range rr.Result().Cookies() {
		if cookie.Name == wantName && cookie.Path == "/" && cookie.Value == token {
			sawDeploymentScopedReissue = true
		}
	}

	assert.True(t, sawDeploymentScopedReissue,
		"a successful impersonated cluster request must reissue the cookie at the "+
			"deployment-wide path even with caching enabled")
}

func TestHandleClusterAPI_RejectsUnstorableMigrationWithoutClearingCookie(t *testing.T) {
	clusterAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(clusterAPI.Close)

	tokenFile := writeTestTokenFile(t)
	clusterName := "cluster-a"
	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name:     clusterName,
		Cluster:  &api.Cluster{Server: clusterAPI.URL},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	}))

	issuer := testutil.NewFakeOIDCIssuer(t)
	c := newImpersonationTestConfig(kubeConfigStore, issuer.URL)
	token := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email":   "alice@example.com",
		"padding": strings.Repeat("a", 20000),
	}))
	require.Greater(t, len(token), 5*3800)

	router := mux.NewRouter()
	handleClusterAPI(c, router)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet,
		"/clusters/"+clusterName+"/healthz", nil)
	req.AddCookie(&http.Cookie{
		Name: "headlamp-auth-" + auth.SanitizeClusterName(clusterName) + ".0", Value: token,
		HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
	})

	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusUnauthorized, rr.Code,
		"an unstorable deployment-scoped cookie must fail the migration request")
	assert.Empty(t, rr.Result().Cookies(),
		"failed migration must leave the existing cookie untouched")
}

func newImpersonationTestConfig(kubeConfigStore kubeconfig.ContextStore, issuerURL string) *HeadlampConfig {
	return &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:         true,
				OidcUseImpersonation: true,
				KubeConfigStore:      kubeConfigStore,
			},
			OidcClientID:     testOidcClientID,
			OidcIdpIssuerURL: issuerURL,
			MeUsernamePaths:  "email",
			MeGroupsPaths:    "groups",
			Cache:            cache.New[interface{}](),
			TelemetryHandler: &telemetry.RequestHandler{},
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
		},
	}
}

// impersonationTestClaims returns valid ID token claims for the test issuer, merged with extra.
func impersonationTestClaims(issuerURL string, extra map[string]interface{}) map[string]interface{} {
	claims := map[string]interface{}{
		"iss": issuerURL,
		"aud": testOidcClientID,
		"sub": "alice",
		"iat": float64(time.Now().Unix()),
		"exp": float64(time.Now().Add(time.Hour).Unix()),
	}

	for key, value := range extra {
		claims[key] = value
	}

	return claims
}

// TestImpersonationForRequest_RefreshesExpiredToken locks in the fix for a gap flagged from two
// angles: a request whose carried ID token has expired is retried once against a freshly
// refreshed token before being rejected outright. This matters most for the WebSocket
// multiplexer, which calls impersonationForRequest (via resolveImpersonation) once per client
// message for a connection's entire lifetime, against the single *http.Request captured at the
// initial upgrade -- its Cookie header can never be updated after that, no matter how many
// other requests refresh the browser's actual cookie in the meantime. Without this fallback, a
// long-lived connection would reject every message from the moment its captured token expires,
// until a full reconnect happens to land after some unrelated request has refreshed the
// browser's cookie first.
//
//nolint:funlen // Test exercises expiry, refresh, and re-verification of the resulting token
func TestImpersonationForRequest_RefreshesExpiredToken(t *testing.T) {
	clusterName := "main"
	tokenFile := writeTestTokenFile(t)

	kubeConfigStore := kubeconfig.NewContextStore()
	kContext := &kubeconfig.Context{
		Name:     clusterName,
		Cluster:  &api.Cluster{Server: "https://test-cluster.example.com"},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	}
	require.NoError(t, kubeConfigStore.AddContext(kContext))

	issuer := testutil.NewFakeOIDCIssuer(t)
	c := newImpersonationTestConfig(kubeConfigStore, issuer.URL)

	// refreshedIDToken looks this up via kContext.OidcConfig(), separately from the verifier's
	// own issuer/client ID (set on c by newImpersonationTestConfig); both must point at the
	// same fake issuer for the refreshed token to verify.
	kContext.OidcConf = &kubeconfig.OidcConfig{ClientID: testOidcClientID, IdpIssuerURL: issuer.URL}

	expiredToken := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice-old@example.com",
		"exp":   float64(time.Now().Add(-time.Hour).Unix()),
	}))

	refreshedToken := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice@example.com",
	}))

	const cachedRefreshToken = "cached-refresh-token" //nolint:gosec // Test fixture constant, not a real credential

	// Mirrors auth.oidcKeyPrefix ("oidc-token-"), an unexported constant in the auth package:
	// this is the cache key GetNewToken looks up a token's refresh token under.
	require.NoError(t, c.Cache.Set(context.Background(), "oidc-token-"+expiredToken, cachedRefreshToken))
	require.NoError(t, auth.CacheOIDCRefreshOwner(
		context.Background(), c.Cache, expiredToken, testOidcClientID, issuer.URL,
	))

	var capturedGrantType, capturedRefreshToken string

	var tokenEndpointHits int32

	issuer.TokenHandler = func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&tokenEndpointHits, 1)

		require.NoError(t, r.ParseForm())
		capturedGrantType = r.PostForm.Get("grant_type")
		capturedRefreshToken = r.PostForm.Get("refresh_token")

		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
			"access_token":  "new-access-token",
			"token_type":    "Bearer",
			"expires_in":    3600,
			"refresh_token": "new-refresh-token",
			"id_token":      refreshedToken,
		}))
	}

	// Modeled on the WebSocket multiplexer's own call shape: a request carrying the token as a
	// cookie, not an Authorization header (see requestIDToken).
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/wsMultiplexer", nil)
	require.NoError(t, err)
	req.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-" + auth.SanitizeClusterName(clusterName) + ".0",
		Value:    expiredToken,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	identity, err := c.impersonationForRequest(nil, req, clusterName, kContext)
	require.NoError(t, err,
		"a request whose token expired must be retried against a refreshed token, not rejected outright")
	require.NotNil(t, identity)

	assert.Equal(t, "alice@example.com", identity.Username,
		"the resolved identity must come from the refreshed token, not the expired one")
	assert.Equal(t, "refresh_token", capturedGrantType)
	assert.Equal(t, cachedRefreshToken, capturedRefreshToken)
	assert.EqualValues(t, 1, atomic.LoadInt32(&tokenEndpointHits))

	// A second call against the SAME request -- modeling the multiplexer's next client
	// message on the same long-lived connection -- must not refresh again: the first call's
	// refreshed token must already be on req's own Authorization header for requestIDToken to
	// find, not just returned to its caller.
	identity, err = c.impersonationForRequest(nil, req, clusterName, kContext)
	require.NoError(t, err)
	require.NotNil(t, identity)
	assert.Equal(t, "alice@example.com", identity.Username)
	assert.EqualValues(t, 1, atomic.LoadInt32(&tokenEndpointHits),
		"a second call on the same request must reuse the refreshed token, not refresh again")
}

// TestImpersonationForRequest_ReissuesAlreadyDeploymentScopedCookieAfterRefresh locks in a gap
// distinct from the one above: a route that already has a response writer and whose cookie is
// already deployment-scoped (so the migration check alone would not fire) must still get the
// refreshed token written back to its cookie. Without this, a route like /drain-node -- which
// skips the proactive refresh middleware and reaches impersonationForRequest with an expired,
// already deployment-scoped cookie -- would verify and use the refreshed token for this one
// request but never persist it to the browser, leaving the browser to keep resending the stale
// token until the server-side cache backing the refresh eventually expires too.
//
//nolint:funlen // Sets up a deployment-scoped cookie, refreshes it, and verifies the replay.
func TestImpersonationForRequest_ReissuesAlreadyDeploymentScopedCookieAfterRefresh(t *testing.T) {
	clusterName := "main"
	tokenFile := writeTestTokenFile(t)

	kubeConfigStore := kubeconfig.NewContextStore()
	kContext := &kubeconfig.Context{
		Name:     clusterName,
		Cluster:  &api.Cluster{Server: "https://test-cluster.example.com"},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	}
	require.NoError(t, kubeConfigStore.AddContext(kContext))

	issuer := testutil.NewFakeOIDCIssuer(t)
	c := newImpersonationTestConfig(kubeConfigStore, issuer.URL)
	kContext.OidcConf = &kubeconfig.OidcConfig{ClientID: testOidcClientID, IdpIssuerURL: issuer.URL}

	expiredToken := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice-old@example.com",
		"exp":   float64(time.Now().Add(-time.Hour).Unix()),
	}))

	refreshedToken := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice@example.com",
	}))

	require.NoError(t, c.Cache.Set(context.Background(), "oidc-token-"+expiredToken, "cached-refresh-token"))
	require.NoError(t, auth.CacheOIDCRefreshOwner(
		context.Background(), c.Cache, expiredToken, testOidcClientID, issuer.URL,
	))

	issuer.TokenHandler = func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
			"access_token":  "new-access-token",
			"token_type":    "Bearer",
			"expires_in":    3600,
			"refresh_token": "new-refresh-token",
			"id_token":      refreshedToken,
		}))
	}

	// Establish an already deployment-scoped cookie carrying the expired token, the same as a
	// session this package itself already migrated on an earlier request.
	setupRR := httptest.NewRecorder()
	setupReq := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/", nil)
	require.NoError(t, auth.SetTokenCookie(setupRR, setupReq, clusterName, expiredToken, "", 3600, true))

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/drain-node", nil)
	applySetCookies(req, setupRR.Result())

	require.True(t, auth.IsDeploymentScopedTokenCookie(req, clusterName),
		"test setup must start from an already deployment-scoped cookie")

	rr := httptest.NewRecorder()
	identity, err := c.impersonationForRequest(rr, req, clusterName, kContext)
	require.NoError(t, err)
	require.NotNil(t, identity)
	assert.Equal(t, "alice@example.com", identity.Username)

	replayReq := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/", nil)
	applySetCookies(replayReq, rr.Result())

	persistedToken, err := auth.GetTokenFromCookie(replayReq, clusterName)
	require.NoError(t, err)
	assert.Equal(t, refreshedToken, persistedToken,
		"an already deployment-scoped cookie must be reissued with the refreshed token, "+
			"not left carrying the expired one")
}

// TestHandleClusterAPI_ProxyAuthTokenNeverBecomesCookie locks in the fix for a security gap:
// a token that arrived via the trusted identity-aware-proxy header must never be turned into a
// persistent Headlamp cookie. docs/installation/in-cluster/identity-aware-proxy.md states
// "Backend does not maintain any persistent session, it relies on the headers injected" --
// reissuing a cookie for it would let a caller authenticate on a later request even without the
// trusted header present at all, contradicting that header-only trust model.
func TestHandleClusterAPI_ProxyAuthTokenNeverBecomesCookie(t *testing.T) {
	const proxyAuthTokenHeader = "X-Auth-Token" //nolint:gosec // Test fixture header name, not a real credential

	clusterAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("OK"))
	}))
	t.Cleanup(clusterAPI.Close)

	tokenFile := writeTestTokenFile(t)
	clusterName := "cluster-a"

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name:     clusterName,
		Cluster:  &api.Cluster{Server: clusterAPI.URL},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	}))

	issuer := testutil.NewFakeOIDCIssuer(t)
	c := newImpersonationTestConfig(kubeConfigStore, issuer.URL)
	c.ProxyAuthEnabled = true
	c.ProxyAuthTokenHeader = proxyAuthTokenHeader

	token := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice@example.com",
	}))

	router := mux.NewRouter()
	handleClusterAPI(c, router)

	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/"+clusterName+"/healthz", nil)
	req.Header.Set(proxyAuthTokenHeader, token)

	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)

	for _, cookie := range rr.Result().Cookies() {
		assert.NotContains(t, cookie.Name, "headlamp-auth-",
			"a proxy-auth-sourced token must never be turned into a Headlamp session cookie")
	}
}

// TestImpersonationForRequest_PersistsRefreshToProxyAuthHeader locks in a follow-up fix to the
// one above: persistTokenOnRequest caches a refreshed token under a cluster-scoped header
// (refreshedIDTokenHeaderPrefix+clusterName) that requestIDToken checks first, regardless of
// which header or cookie the original (now-expired) token came in on -- rather than overwriting
// that original source's own header or a cluster-agnostic Authorization header. The latter
// would be wrong for two independent reasons: it would never be found by a request whose
// original token came in via the proxy-auth header (requestIDToken never reaches Authorization
// for such a request), and -- the reason the cache is cluster-scoped at all -- a WebSocket
// multiplexer shares one *http.Request across every cluster it multiplexes (see
// HandleClientWebSocket), so a cluster-agnostic header would leak one cluster's refreshed token
// into a later message's identity resolution for a different cluster on the same connection.
//
//nolint:funlen // Test verifies a refreshed token is both used and persisted for a proxy-auth caller
func TestImpersonationForRequest_PersistsRefreshToProxyAuthHeader(t *testing.T) {
	const proxyAuthTokenHeader = "X-Auth-Token" //nolint:gosec // Test fixture header name, not a real credential

	clusterName := "main"
	tokenFile := writeTestTokenFile(t)

	kubeConfigStore := kubeconfig.NewContextStore()
	kContext := &kubeconfig.Context{
		Name:     clusterName,
		Cluster:  &api.Cluster{Server: "https://test-cluster.example.com"},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	}
	require.NoError(t, kubeConfigStore.AddContext(kContext))

	issuer := testutil.NewFakeOIDCIssuer(t)
	c := newImpersonationTestConfig(kubeConfigStore, issuer.URL)
	c.ProxyAuthEnabled = true
	c.ProxyAuthTokenHeader = proxyAuthTokenHeader

	kContext.OidcConf = &kubeconfig.OidcConfig{ClientID: testOidcClientID, IdpIssuerURL: issuer.URL}

	expiredToken := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice-old@example.com",
		"exp":   float64(time.Now().Add(-time.Hour).Unix()),
	}))

	refreshedToken := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice@example.com",
	}))

	const cachedRefreshToken = "cached-refresh-token" //nolint:gosec // Test fixture constant, not a real credential

	require.NoError(t, c.Cache.Set(context.Background(), "oidc-token-"+expiredToken, cachedRefreshToken))
	require.NoError(t, auth.CacheOIDCRefreshOwner(
		context.Background(), c.Cache, expiredToken, testOidcClientID, issuer.URL,
	))

	var tokenEndpointHits int32

	issuer.TokenHandler = func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&tokenEndpointHits, 1)

		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
			"access_token":  "new-access-token",
			"token_type":    "Bearer",
			"expires_in":    3600,
			"refresh_token": "new-refresh-token",
			"id_token":      refreshedToken,
		}))
	}

	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/wsMultiplexer", nil)
	require.NoError(t, err)
	req.Header.Set(proxyAuthTokenHeader, expiredToken)

	identity, err := c.impersonationForRequest(nil, req, clusterName, kContext)
	require.NoError(t, err)
	require.NotNil(t, identity)
	assert.Equal(t, "alice@example.com", identity.Username)

	assert.Equal(t, expiredToken, req.Header.Get(proxyAuthTokenHeader),
		"the original proxy-auth header must be left untouched -- it is a trusted-proxy-injected "+
			"header, not something this package should overwrite in place")
	assert.Empty(t, req.Header.Get("Authorization"),
		"Authorization must not be set when this request's token came in via the proxy-auth header")
	assert.NotEmpty(t, req.Header.Get(refreshedIDTokenHeaderPrefix+clusterName),
		"the refreshed token must be cached under the cluster-scoped header requestIDToken checks first")

	identity, err = c.impersonationForRequest(nil, req, clusterName, kContext)
	require.NoError(t, err)
	require.NotNil(t, identity)
	assert.EqualValues(t, 1, atomic.LoadInt32(&tokenEndpointHits),
		"a second call on the same request must reuse the refreshed token, not refresh again")
}

// TestImpersonationForRequest_RefreshDoesNotLeakAcrossClusters locks in the fix for the actual
// cross-cluster leak TestImpersonationForRequest_PersistsRefreshToProxyAuthHeader's unit-level
// assertions describe: a WebSocket multiplexer connection shares one *http.Request across every
// cluster it multiplexes (see HandleClientWebSocket), so persisting a refreshed token under a
// cluster-agnostic name would make cluster-A's refreshed token resolve cluster-B's identity on
// a later message for the same connection, even though cluster-B's own cookie was never touched.
//
//nolint:funlen // Test sets up two clusters, a fake OIDC issuer, and a shared multiplexer-style request
func TestImpersonationForRequest_RefreshDoesNotLeakAcrossClusters(t *testing.T) {
	tokenFileA := writeTestTokenFile(t)
	tokenFileB := writeTestTokenFile(t)

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name: "cluster-a", Cluster: &api.Cluster{Server: "https://cluster-a.example.com"},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFileA}, Source: kubeconfig.InCluster,
	}))
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name: "cluster-b", Cluster: &api.Cluster{Server: "https://cluster-b.example.com"},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFileB}, Source: kubeconfig.InCluster,
	}))

	issuer := testutil.NewFakeOIDCIssuer(t)
	c := newImpersonationTestConfig(kubeConfigStore, issuer.URL)
	kContextA, err := kubeConfigStore.GetContext("cluster-a")
	require.NoError(t, err)

	kContextA.OidcConf = &kubeconfig.OidcConfig{ClientID: testOidcClientID, IdpIssuerURL: issuer.URL}

	kContextB, err := kubeConfigStore.GetContext("cluster-b")
	require.NoError(t, err)

	kContextB.OidcConf = &kubeconfig.OidcConfig{ClientID: testOidcClientID, IdpIssuerURL: issuer.URL}

	// cluster-a's token is expired and will be refreshed; cluster-b's token is already valid
	// and must never need a refresh -- so the only way its identity could come back wrong is by
	// picking up cluster-a's refreshed token instead of its own cookie.
	expiredTokenA := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice@example.com", "exp": float64(time.Now().Add(-time.Hour).Unix()),
	}))
	refreshedTokenA := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice@example.com",
	}))
	validTokenB := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "bob@example.com",
	}))

	require.NoError(t, c.Cache.Set(context.Background(), "oidc-token-"+expiredTokenA, "cached-refresh-token"))
	require.NoError(t, auth.CacheOIDCRefreshOwner(
		context.Background(), c.Cache, expiredTokenA, testOidcClientID, issuer.URL,
	))

	issuer.TokenHandler = func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
			"access_token": "new-access-token", "token_type": "Bearer", "expires_in": 3600,
			"refresh_token": "new-refresh-token", "id_token": refreshedTokenA,
		}))
	}

	// One *http.Request, as HandleClientWebSocket captures at upgrade and reuses for every
	// client message regardless of msg.ClusterID.
	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/wsMultiplexer", nil)
	req.AddCookie(&http.Cookie{
		Name: "headlamp-auth-" + auth.SanitizeClusterName("cluster-a") + ".0", Value: expiredTokenA,
		HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
	})
	req.AddCookie(&http.Cookie{
		Name: "headlamp-auth-" + auth.SanitizeClusterName("cluster-b") + ".0", Value: validTokenB,
		HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
	})

	// Message 1: cluster-a, whose token is expired and gets reactively refreshed.
	identityA, err := c.impersonationForRequest(nil, req, "cluster-a", kContextA)
	require.NoError(t, err)
	require.NotNil(t, identityA)
	assert.Equal(t, "alice@example.com", identityA.Username)

	// Message 2 on the SAME req: cluster-b must resolve as bob, not alice.
	identityB, err := c.impersonationForRequest(nil, req, "cluster-b", kContextB)
	require.NoError(t, err)
	require.NotNil(t, identityB)
	assert.Equal(t, "bob@example.com", identityB.Username,
		"cluster-b's identity must come from its own cookie, not cluster-a's refreshed token "+
			"cached on the request they share")
}

// TestImpersonationForRequest_ReusesLatestKnownGoodToken locks in a fix for a gap in the
// reactive refresh fallback itself: it used to always perform its own refresh-token exchange,
// consuming (and for a provider that rotates refresh tokens, permanently invalidating) the
// cached refresh token, with no way to update the browser's own cookie to the result. A second,
// independent request presenting that same stale cookie -- a different *http.Request, as a
// reconnect or an unrelated HTTP request would be, unlike the same-request reuse
// TestImpersonationForRequest_RefreshesExpiredToken already covers -- must reuse the token a
// first request's reactive refresh already obtained, instead of attempting its own exchange
// against an already-consumed refresh token.
//
//nolint:funlen // Test verifies the latest-known-good token cache across multiple requests
func TestImpersonationForRequest_ReusesLatestKnownGoodToken(t *testing.T) {
	clusterName := "main"
	tokenFile := writeTestTokenFile(t)

	kubeConfigStore := kubeconfig.NewContextStore()
	kContext := &kubeconfig.Context{
		Name:     clusterName,
		Cluster:  &api.Cluster{Server: "https://test-cluster.example.com"},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	}
	require.NoError(t, kubeConfigStore.AddContext(kContext))

	issuer := testutil.NewFakeOIDCIssuer(t)
	c := newImpersonationTestConfig(kubeConfigStore, issuer.URL)

	kContext.OidcConf = &kubeconfig.OidcConfig{ClientID: testOidcClientID, IdpIssuerURL: issuer.URL}

	expiredToken := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice-old@example.com",
		"exp":   float64(time.Now().Add(-time.Hour).Unix()),
	}))

	refreshedToken := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice@example.com",
	}))

	const cachedRefreshToken = "cached-refresh-token" //nolint:gosec // Test fixture constant, not a real credential

	require.NoError(t, c.Cache.Set(context.Background(), "oidc-token-"+expiredToken, cachedRefreshToken))
	require.NoError(t, auth.CacheOIDCRefreshOwner(
		context.Background(), c.Cache, expiredToken, testOidcClientID, issuer.URL,
	))

	var tokenEndpointHits int32

	issuer.TokenHandler = func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&tokenEndpointHits, 1)

		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
			"access_token":  "new-access-token",
			"token_type":    "Bearer",
			"expires_in":    3600,
			"refresh_token": "new-refresh-token",
			"id_token":      refreshedToken,
		}))
	}

	newStaleRequest := func() *http.Request {
		req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/wsMultiplexer", nil)
		require.NoError(t, err)
		req.AddCookie(&http.Cookie{
			Name:     "headlamp-auth-" + auth.SanitizeClusterName(clusterName) + ".0",
			Value:    expiredToken,
			HttpOnly: true,
			Secure:   true,
			SameSite: http.SameSiteStrictMode,
		})

		return req
	}

	// First request: a fresh *http.Request carrying the expired cookie, modeling the first
	// multiplexer message that discovers the need to refresh.
	identity, err := c.impersonationForRequest(nil, newStaleRequest(), clusterName, kContext)
	require.NoError(t, err)
	require.NotNil(t, identity)
	assert.EqualValues(t, 1, atomic.LoadInt32(&tokenEndpointHits))

	// Second request: a SEPARATE *http.Request still carrying the SAME stale cookie, as a
	// reconnect or an unrelated HTTP request the browser's cookie jar has not yet been updated
	// for would present. It must reuse the first request's refreshed token rather than
	// attempting its own exchange.
	identity, err = c.impersonationForRequest(nil, newStaleRequest(), clusterName, kContext)
	require.NoError(t, err)
	require.NotNil(t, identity)
	assert.Equal(t, "alice@example.com", identity.Username)
	assert.EqualValues(t, 1, atomic.LoadInt32(&tokenEndpointHits),
		"a second, independent request with the same stale cookie must reuse the already-refreshed token")
}

// TestImpersonationForRequest_LatestTokenCacheIsPerSession locks in the fix for a critical
// cross-user authentication bypass in the "latest known-good token" cache introduced above: it
// used to be keyed only by cluster, so once alice's token was refreshed, bob's request -- a
// completely different, unrelated stale token for the SAME cluster, failing verification for
// any reason at all (expired, malformed, forged; failing verification is not evidence of who
// presented it) -- would find alice's still-valid refreshed token in that shared entry and be
// resolved AS alice. Keying the cache by the exact stale token presented (see
// auth.LatestIDTokenCacheKey) closes this: bob's lookup, keyed by his own token, can never match
// an entry written for alice's.
//
//nolint:funlen // Test verifies the latest-known-good token cache does not leak across sessions
func TestImpersonationForRequest_LatestTokenCacheIsPerSession(t *testing.T) {
	clusterName := "main"
	tokenFile := writeTestTokenFile(t)

	kubeConfigStore := kubeconfig.NewContextStore()
	kContext := &kubeconfig.Context{
		Name:     clusterName,
		Cluster:  &api.Cluster{Server: "https://test-cluster.example.com"},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	}
	require.NoError(t, kubeConfigStore.AddContext(kContext))

	issuer := testutil.NewFakeOIDCIssuer(t)
	c := newImpersonationTestConfig(kubeConfigStore, issuer.URL)

	kContext.OidcConf = &kubeconfig.OidcConfig{ClientID: testOidcClientID, IdpIssuerURL: issuer.URL}

	// Alice's session: an expired token with a cached refresh token, successfully refreshed.
	aliceExpiredToken := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice-old@example.com",
		"exp":   float64(time.Now().Add(-time.Hour).Unix()),
	}))
	aliceRefreshedToken := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice@example.com",
	}))

	require.NoError(t, c.Cache.Set(context.Background(), "oidc-token-"+aliceExpiredToken, "alice-refresh-token"))
	require.NoError(t, auth.CacheOIDCRefreshOwner(
		context.Background(), c.Cache, aliceExpiredToken, testOidcClientID, issuer.URL,
	))

	issuer.TokenHandler = func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
			"access_token":  "new-access-token",
			"token_type":    "Bearer",
			"expires_in":    3600,
			"refresh_token": "new-refresh-token",
			"id_token":      aliceRefreshedToken,
		}))
	}

	aliceReq, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/wsMultiplexer", nil)
	require.NoError(t, err)
	aliceReq.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-" + auth.SanitizeClusterName(clusterName) + ".0",
		Value:    aliceExpiredToken,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	identity, err := c.impersonationForRequest(nil, aliceReq, clusterName, kContext)
	require.NoError(t, err)
	require.NotNil(t, identity)
	require.Equal(t, "alice@example.com", identity.Username)

	// Bob's session: a different, unrelated stale token for the same cluster, with no cached
	// refresh token of its own at all (simulating any failed-verification case -- expired with
	// no session, malformed, or forged).
	bobBadToken := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "bob@example.com",
		"exp":   float64(time.Now().Add(-time.Hour).Unix()),
	}))

	bobReq, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/wsMultiplexer", nil)
	require.NoError(t, err)
	bobReq.AddCookie(&http.Cookie{
		Name:     "headlamp-auth-" + auth.SanitizeClusterName(clusterName) + ".0",
		Value:    bobBadToken,
		HttpOnly: true,
		Secure:   true,
		SameSite: http.SameSiteStrictMode,
	})

	identity, err = c.impersonationForRequest(nil, bobReq, clusterName, kContext)
	require.Error(t, err,
		"bob's request must not be silently resolved as alice just because alice's token was recently refreshed")
	assert.Nil(t, identity)
}

// TestImpersonationForRequest_CoalescesConcurrentRefreshes locks in the fix for a check-then-act
// race: the "latest known-good token" cache check and the refresh-token exchange used to be
// sequential with no synchronization between callers, so concurrent callers presenting the same
// stale token -- an HTTP request and a WebSocket message, or two sockets -- could all miss the
// cache check at once and each perform their own exchange. For a provider that rotates refresh
// tokens, every exchange after the first to finish would fail outright (using a refresh token
// the first already consumed); for one with reuse detection, two uses of the same refresh token
// can be read as token theft and revoke the entire token family, turning a benign race into a
// forced re-login. This launches many goroutines presenting the same stale token concurrently,
// holding the fake issuer's token endpoint open until all of them have started so the race
// window is actually exercised (not just avoided by scheduling luck), and confirms only one
// exchange happens.
//
//nolint:funlen // Test drives concurrent goroutines to verify singleflight coalescing
func TestImpersonationForRequest_CoalescesConcurrentRefreshes(t *testing.T) {
	const concurrentCallers = 10

	clusterName := "main"
	tokenFile := writeTestTokenFile(t)

	kubeConfigStore := kubeconfig.NewContextStore()
	kContext := &kubeconfig.Context{
		Name:     clusterName,
		Cluster:  &api.Cluster{Server: "https://test-cluster.example.com"},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	}
	require.NoError(t, kubeConfigStore.AddContext(kContext))

	issuer := testutil.NewFakeOIDCIssuer(t)
	c := newImpersonationTestConfig(kubeConfigStore, issuer.URL)

	kContext.OidcConf = &kubeconfig.OidcConfig{ClientID: testOidcClientID, IdpIssuerURL: issuer.URL}

	expiredToken := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice-old@example.com",
		"exp":   float64(time.Now().Add(-time.Hour).Unix()),
	}))

	refreshedToken := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice@example.com",
	}))

	const cachedRefreshToken = "cached-refresh-token" //nolint:gosec // Test fixture constant, not a real credential

	require.NoError(t, c.Cache.Set(context.Background(), "oidc-token-"+expiredToken, cachedRefreshToken))
	require.NoError(t, auth.CacheOIDCRefreshOwner(
		context.Background(), c.Cache, expiredToken, testOidcClientID, issuer.URL,
	))

	var (
		tokenEndpointHits int32
		arrived           int32
		release           = make(chan struct{})
	)

	issuer.TokenHandler = func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&tokenEndpointHits, 1)

		// Held open until every caller below has started, so whichever one becomes the
		// singleflight leader is still in flight while all the others attempt to join it --
		// proving coalescing, not just that no two calls happened to overlap by luck.
		<-release

		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
			"access_token":  "new-access-token",
			"token_type":    "Bearer",
			"expires_in":    3600,
			"refresh_token": "new-refresh-token",
			"id_token":      refreshedToken,
		}))
	}

	var wg sync.WaitGroup

	identities := make([]string, concurrentCallers)
	errs := make([]error, concurrentCallers)

	for i := 0; i < concurrentCallers; i++ {
		wg.Add(1)

		go func(i int) {
			defer wg.Done()

			req, reqErr := http.NewRequestWithContext(context.Background(), http.MethodGet, "/wsMultiplexer", nil)
			if reqErr != nil {
				errs[i] = reqErr
				return
			}

			req.AddCookie(&http.Cookie{
				Name:     "headlamp-auth-" + auth.SanitizeClusterName(clusterName) + ".0",
				Value:    expiredToken,
				HttpOnly: true,
				Secure:   true,
				SameSite: http.SameSiteStrictMode,
			})

			if atomic.AddInt32(&arrived, 1) == concurrentCallers {
				close(release)
			}

			identity, err := c.impersonationForRequest(nil, req, clusterName, kContext)
			errs[i] = err

			if identity != nil {
				identities[i] = identity.Username
			}
		}(i)
	}

	wg.Wait()

	for i := 0; i < concurrentCallers; i++ {
		require.NoError(t, errs[i])
		assert.Equal(t, "alice@example.com", identities[i])
	}

	assert.EqualValues(t, 1, atomic.LoadInt32(&tokenEndpointHits),
		"concurrent callers presenting the same stale token must coalesce into a single refresh-token exchange")
}

// TestImpersonationForRequest_DefaultUsernameDoesNotCollideOnDisplayName locks in the fix for a
// privilege-boundary bug: when --me-username-path is left at its default
// (config.DefaultMeUsernamePath, "preferred_username,upn,username,name"), impersonation used to
// inherit that chain as-is for resolving the Kubernetes username to impersonate. Its final
// fallback, the `name` claim, is a display label OIDC does not require to be unique -- two
// different users can have identical display names -- so two different people, authenticated as
// two different OIDC subjects, could both resolve to the same Kubernetes username and inherit
// identical RBAC. The fix substitutes config.DefaultImpersonationUsernamePath, which ends in
// `join('#', [iss, sub])` (the OIDC subject claim, which IS guaranteed unique per issuer)
// instead of `name`, whenever the operator left the shared /me flag unconfigured.
//
//nolint:funlen // Test compares default and display-name username paths across two requests
func TestImpersonationForRequest_DefaultUsernameDoesNotCollideOnDisplayName(t *testing.T) {
	clusterName := "main"
	tokenFile := writeTestTokenFile(t)

	kubeConfigStore := kubeconfig.NewContextStore()
	kContext := &kubeconfig.Context{
		Name:     clusterName,
		Cluster:  &api.Cluster{Server: "https://test-cluster.example.com"},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	}
	require.NoError(t, kubeConfigStore.AddContext(kContext))

	issuer := testutil.NewFakeOIDCIssuer(t)

	// Mirrors newImpersonationTestConfig, except MeUsernamePaths is left at its real-world
	// default instead of an explicit override: cmd/server.go always populates this field from
	// config.ApplyMeDefaults, so an operator who never passed --me-username-path reaches
	// impersonationSettings with exactly config.DefaultMeUsernamePath here, never "".
	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:         true,
				OidcUseImpersonation: true,
				KubeConfigStore:      kubeConfigStore,
			},
			OidcClientID:     testOidcClientID,
			OidcIdpIssuerURL: issuer.URL,
			MeUsernamePaths:  config.DefaultMeUsernamePath,
			MeGroupsPaths:    config.DefaultMeGroupsPath,
			Cache:            cache.New[interface{}](),
			TelemetryHandler: &telemetry.RequestHandler{},
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
		},
	}

	kContext.OidcConf = &kubeconfig.OidcConfig{ClientID: testOidcClientID, IdpIssuerURL: issuer.URL}

	// Neither token carries preferred_username, upn, or username -- only the shared display
	// name and each token's own distinct, unique sub -- so the chain falls all the way through
	// to the final entry in each case.
	aliceToken := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"sub":  "alice-subject-id",
		"name": "John Smith",
	}))
	bobToken := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"sub":  "bob-subject-id",
		"name": "John Smith",
	}))

	aliceReq, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/wsMultiplexer", nil)
	require.NoError(t, err)
	aliceReq.AddCookie(&http.Cookie{
		Name: "headlamp-auth-" + auth.SanitizeClusterName(clusterName) + ".0", Value: aliceToken,
		HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
	})

	bobReq, err := http.NewRequestWithContext(context.Background(), http.MethodGet, "/wsMultiplexer", nil)
	require.NoError(t, err)
	bobReq.AddCookie(&http.Cookie{
		Name: "headlamp-auth-" + auth.SanitizeClusterName(clusterName) + ".0", Value: bobToken,
		HttpOnly: true, Secure: true, SameSite: http.SameSiteStrictMode,
	})

	aliceIdentity, err := c.impersonationForRequest(nil, aliceReq, clusterName, kContext)
	require.NoError(t, err)
	require.NotNil(t, aliceIdentity)

	bobIdentity, err := c.impersonationForRequest(nil, bobReq, clusterName, kContext)
	require.NoError(t, err)
	require.NotNil(t, bobIdentity)

	assert.NotEqual(t, aliceIdentity.Username, bobIdentity.Username,
		"two different users sharing a display name must not be impersonated as the same Kubernetes user")
	assert.Equal(t, issuer.URL+"#alice-subject-id", aliceIdentity.Username)
	assert.Equal(t, issuer.URL+"#bob-subject-id", bobIdentity.Username)
}

// TestOIDCTokenRefresh_CoalescesAcrossProactiveAndReactivePaths locks in the fix for a gap left
// by TestImpersonationForRequest_CoalescesConcurrentRefreshes's own singleflight.Group: that fix
// only coalesced concurrent callers that both went through latestOrRefreshedIDToken (the
// multiplexer's reactive refresh). NewOIDCTokenRefreshMiddleware's proactive refresh -- triggered
// by an ordinary /clusters/... HTTP request -- called RefreshAndCacheNewToken directly, with no
// coordination at all against the reactive path. A browser's expired cookie used concurrently by
// an HTTP request and a WebSocket message could therefore still exchange the same rotating
// refresh token twice: exactly the race the earlier fix intended to prevent, just reachable
// through a second, uncoordinated code path. The fix moves the actual coalescing down into
// auth.RefreshAndCacheNewToken itself (see its doc comment) and has both
// c.OIDCTokenRefreshMiddleware and c.refreshedIDToken (reached via latestOrRefreshedIDToken)
// pass the SAME *singleflight.Group, c.tokenRefreshGroup, so neither path can race the other for
// the same stale token. This launches one goroutine down each path, both presenting the exact
// same stale token, and asserts only one token-endpoint exchange happens across the two.
//
//nolint:funlen // Test drives both the proactive middleware and reactive refresh path concurrently
func TestOIDCTokenRefresh_CoalescesAcrossProactiveAndReactivePaths(t *testing.T) {
	clusterName := "main"
	tokenFile := writeTestTokenFile(t)

	kubeConfigStore := kubeconfig.NewContextStore()
	kContext := &kubeconfig.Context{
		Name:     clusterName,
		Cluster:  &api.Cluster{Server: "https://test-cluster.example.com"},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	}
	require.NoError(t, kubeConfigStore.AddContext(kContext))

	issuer := testutil.NewFakeOIDCIssuer(t)
	c := newImpersonationTestConfig(kubeConfigStore, issuer.URL)

	kContext.OidcConf = &kubeconfig.OidcConfig{ClientID: testOidcClientID, IdpIssuerURL: issuer.URL}

	staleToken := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice-old@example.com",
		"exp":   float64(time.Now().Add(-time.Hour).Unix()),
	}))
	refreshedToken := issuer.Sign(t, impersonationTestClaims(issuer.URL, map[string]interface{}{
		"email": "alice@example.com",
	}))

	require.NoError(t, c.Cache.Set(context.Background(), "oidc-token-"+staleToken, "cached-refresh-token"))
	require.NoError(t, auth.CacheOIDCRefreshOwner(
		context.Background(), c.Cache, staleToken, testOidcClientID, issuer.URL,
	))

	var tokenEndpointHits int32

	issuer.TokenHandler = func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&tokenEndpointHits, 1)

		// A fixed delay, not a start-of-goroutine handshake: on a slow or heavily loaded
		// scheduler (CI's QEMU-emulated architecture builds can be this slow), both callers
		// merely having STARTED is not enough to guarantee they overlap at the actual
		// singleflight.Group.Do call -- one can run to completion, including this handler
		// returning, before the other is even scheduled to reach it, which is correct,
		// non-overlapping singleflight behavior rather than a coalescing failure. This sleep
		// gives a concurrently launched caller for the same stale token generous wall-clock
		// room to also reach group.Do and join this in-flight call, so the test's result
		// reflects coalescing rather than scheduling luck.
		time.Sleep(300 * time.Millisecond)

		w.Header().Set("Content-Type", "application/json")
		require.NoError(t, json.NewEncoder(w).Encode(map[string]any{
			"access_token":  "new-access-token",
			"token_type":    "Bearer",
			"expires_in":    3600,
			"refresh_token": "new-refresh-token",
			"id_token":      refreshedToken,
		}))
	}

	var wg sync.WaitGroup

	wg.Add(2)

	// The reactive path: refreshedIDToken is latestOrRefreshedIDToken's own exchange
	// primitive -- what the multiplexer's reactive refresh bottoms out in once its cache check
	// (a separate, already-covered optimization; see
	// TestImpersonationForRequest_ReusesLatestKnownGoodToken) misses. Calling it directly here,
	// rather than through impersonationForRequest's full verify-then-fallback flow, isolates
	// the exchange-level race this fix closes from that cache's own opportunistic reuse, which
	// would otherwise let whichever path finishes first hide the race by writing
	// LatestIDTokenCacheKey before the other path ever reaches its own exchange attempt.
	go func() {
		defer wg.Done()

		refreshed, err := c.refreshedIDToken(context.Background(), kContext, staleToken)
		assert.NoError(t, err)
		assert.Equal(t, refreshedToken, refreshed)
	}()

	// The proactive path: an ordinary cluster HTTP request through the token-refresh
	// middleware, carrying the exact same stale cookie.
	go func() {
		defer wg.Done()

		req := httptest.NewRequestWithContext(
			context.Background(), http.MethodGet, "/clusters/"+clusterName+"/api/v1/nodes", nil)
		req.AddCookie(&http.Cookie{
			Name:     "headlamp-auth-" + auth.SanitizeClusterName(clusterName) + ".0",
			Value:    staleToken,
			HttpOnly: true,
			Secure:   true,
			SameSite: http.SameSiteStrictMode,
		})

		rec := httptest.NewRecorder()

		handler := c.OIDCTokenRefreshMiddleware(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
		handler.ServeHTTP(rec, req)
	}()

	wg.Wait()

	assert.EqualValues(t, 1, atomic.LoadInt32(&tokenEndpointHits),
		"the proactive middleware refresh and the reactive multiplexer refresh must coalesce "+
			"into a single exchange for the same stale token")
}

// TestHandleSetToken_RejectsOversizedTokenWithError locks in the fix for a gap in how this
// handler used SetTokenCookie: a storage failure (such as an oversized token -- see
// TestSetTokenCookie_RejectsOversizedToken) must be reported to the caller as an error, not
// answered with the same 200 OK as success. Before this fix, SetTokenCookie had no return value
// at all, so this handler always wrote 200 regardless of whether anything was actually stored.
func TestHandleSetToken_RejectsOversizedTokenWithError(t *testing.T) {
	tokenFile := writeTestTokenFile(t)

	kubeConfigStore := kubeconfig.NewContextStore()
	require.NoError(t, kubeConfigStore.AddContext(&kubeconfig.Context{
		Name:     "main",
		Cluster:  &api.Cluster{Server: "https://test-cluster.example.com"},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	}))

	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:         true,
				OidcUseImpersonation: true,
				KubeConfigStore:      kubeConfigStore,
			},
			Cache: cache.New[interface{}](),
		},
	}

	// The maxTokenChunks cap is only enforced when useDeploymentScope applies (see
	// SetTokenCookie): this context must actually need it for the rejection below to exercise
	// anything, matching how a real impersonated deployment would hit this.
	oversizedToken := strings.Repeat("a", 20000)

	body, err := json.Marshal(map[string]string{"token": oversizedToken})
	require.NoError(t, err)

	req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, "/token/main", bytes.NewReader(body))
	require.NoError(t, err)

	req = mux.SetURLVars(req, map[string]string{"clusterName": "main"})

	rr := httptest.NewRecorder()
	c.handleSetToken(rr, req)

	assert.Equal(t, http.StatusRequestEntityTooLarge, rr.Code,
		"a storage failure must not be answered with the same status as success")

	for _, cookie := range rr.Result().Cookies() {
		if cookie.Value != "" {
			t.Errorf("expected no real cookie to be set for a rejected token, got %q=%q", cookie.Name, cookie.Value)
		}
	}
}

func TestHandleClusterAPI_OIDCImpersonation_NoTokenRejected(t *testing.T) {
	const cluster = "main"

	tokenFile := writeTestTokenFile(t)

	kubeAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("the API server should not be contacted when no identity could be resolved")
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(kubeAPI.Close)

	kubeConfigStore := kubeconfig.NewContextStore()
	err := kubeConfigStore.AddContext(&kubeconfig.Context{
		Name: cluster,
		KubeContext: &api.Context{
			Cluster:  cluster,
			AuthInfo: cluster,
		},
		Cluster:  &api.Cluster{Server: kubeAPI.URL},
		AuthInfo: &api.AuthInfo{TokenFile: tokenFile},
		Source:   kubeconfig.InCluster,
	})
	require.NoError(t, err)

	cfg := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				UseInCluster:         true,
				OidcUseImpersonation: true,
				KubeConfigStore:      kubeConfigStore,
			},
			MeUsernamePaths:  "email",
			MeGroupsPaths:    "groups",
			Cache:            cache.New[interface{}](),
			TelemetryHandler: &telemetry.RequestHandler{},
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
		},
	}

	router := mux.NewRouter()
	handleClusterAPI(cfg, router)

	// No auth cookie/token presented at all.
	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/"+cluster+"/healthz", nil)

	rr := httptest.NewRecorder()
	router.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusUnauthorized, rr.Code)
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

	// ClearTokenCookie (see cookies.go) clears both the current, hash-suffixed name and the
	// pre-hash-suffix legacy name, at both the cluster and deployment scope paths, not just
	// the one legacy name/path this test cares about -- find it among the rest.
	var foundLegacyCookie, foundOwnerGenerationCookie bool

	for _, cookie := range rr.Result().Cookies() {
		if cookie.Name == "headlamp-auth-YWJj.0" && cookie.Path == "/clusters/~YWJj" {
			foundLegacyCookie = true
		}

		if cookie.Name == "headlamp-dynamic-owner-generation" {
			foundOwnerGenerationCookie = true
		}
	}

	assert.True(t, foundLegacyCookie, "expected the legacy, pre-hash-suffix cookie to be cleared")
	assert.True(t, foundOwnerGenerationCookie, "expected the dynamic-owner-generation cookie to be set")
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

			// ClearTokenCookie (see cookies.go) clears a floor of chunk indices at both the
			// cluster and deployment scope paths, not just the one real chunk this cluster
			// ever had, so the response carries more than a single Set-Cookie -- find the
			// specific clearing cookie this test cares about among them.
			wantName := "headlamp-auth-" + auth.SanitizeClusterName(cluster) + ".0"
			wantPath := "/clusters/" + cluster

			var foundChunkCookie, foundMultiplexerCookie, foundOwnerGenerationCookie bool

			for _, cookie := range rr.Result().Cookies() {
				if cookie.Name == wantName && cookie.Path == wantPath {
					foundChunkCookie = true

					assert.Equal(t, -1, cookie.MaxAge)
				}

				if cookie.Path == "/wsMultiplexer" {
					foundMultiplexerCookie = true
				}

				if cookie.Name == "headlamp-dynamic-owner-generation" {
					foundOwnerGenerationCookie = true
				}
			}

			assert.True(t, foundChunkCookie, "expected %q to be cleared at %q", wantName, wantPath)
			assert.True(t, foundMultiplexerCookie, "expected a multiplexer-scoped cookie to be cleared")
			assert.True(t, foundOwnerGenerationCookie, "expected the dynamic-owner-generation cookie to be set")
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
			Path:  auth.GetCookiePath(tc.baseURL, cluster, false),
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
					Name:     "headlamp-id-token-" + auth.SanitizeClusterName("main") + ".0",
					Value:    strings.Repeat("a", 2048),
					Secure:   true,
					HttpOnly: true, SameSite: http.SameSiteStrictMode,
				}
				req.AddCookie(hintCookie)

				rr := httptest.NewRecorder()
				handler.ServeHTTP(rr, req)
				require.Equal(t, http.StatusOK, rr.Code)
				// This response carries both the real ID token value (SetIDTokenCookie, sized
				// here like a realistic JWT) and ClearTokenCookie's own unconditional floor
				// clear (minClearedCookieChunks worth of chunk names, at both the
				// current-hash and legacy-unsuffixed name, plus chunk-count metadata and the
				// expiry cookie -- all at the cluster-scoped path, which a deployment-wide
				// route like this one is always blind to; the deployment-wide path itself is
				// skipped for each since nothing indicates a cookie could be there, see
				// ClearTokenCookie's doc comment in pkg/auth/cookies.go). That floor clears
				// something regardless of how fresh the login is, so this needs a larger
				// budget than the redirect-step response below, which never repeats it.
				assertResponseHeaderBudget(t, rr, 4300)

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
