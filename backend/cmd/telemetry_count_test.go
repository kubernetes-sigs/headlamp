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
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kubernetes-sigs/headlamp/backend/pkg/cache"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/kubeconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.opentelemetry.io/otel"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
	"k8s.io/client-go/tools/clientcmd"
	clientcmdapi "k8s.io/client-go/tools/clientcmd/api"
)

// newCountingHandler returns the Headlamp handler with telemetry enabled,
// serving a kubeconfig context "test" for a fake API server, and the reader
// of its metrics.
func newCountingHandler(t *testing.T) (http.Handler, *sdkmetric.ManualReader) {
	t.Helper()
	t.Setenv("HEADLAMP_BACKEND_TOKEN", "")

	reader := sdkmetric.NewManualReader()
	provider := sdkmetric.NewMeterProvider(sdkmetric.WithReader(reader))
	originalProvider := otel.GetMeterProvider()

	otel.SetMeterProvider(provider)
	t.Cleanup(func() {
		otel.SetMeterProvider(originalProvider)

		_ = provider.Shutdown(context.Background())
	})

	apiServer := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{}`))
	}))
	t.Cleanup(apiServer.Close)

	config := clientcmdapi.NewConfig()
	config.Clusters["test-cluster"] = &clientcmdapi.Cluster{Server: apiServer.URL, InsecureSkipTLSVerify: true}
	config.AuthInfos["test-user"] = &clientcmdapi.AuthInfo{Token: "token"}
	config.Contexts["test"] = &clientcmdapi.Context{Cluster: "test-cluster", AuthInfo: "test-user"}

	kubeConfigPath := filepath.Join(t.TempDir(), "kubeconfig")
	require.NoError(t, clientcmd.WriteToFile(*config, kubeConfigPath))

	store := kubeconfig.NewContextStore()
	require.NoError(t, kubeconfig.LoadAndStoreKubeConfigs(store, kubeConfigPath, kubeconfig.KubeConfig, nil))

	tel, err := telemetry.NewTelemetry(GetDefaultTestTelemetryConfig())
	require.NoError(t, err)

	metrics, err := telemetry.NewMetrics()
	require.NoError(t, err)

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	handler := createHeadlampHandler(ctx, &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			HeadlampCFG: &headlampconfig.HeadlampCFG{
				KubeConfigPath:        kubeConfigPath,
				KubeConfigDir:         t.TempDir(),
				PluginDir:             t.TempDir(),
				UserPluginDir:         t.TempDir(),
				KubeConfigStore:       store,
				EnableHelm:            true,
				EnableDynamicClusters: true,
				Telemetry:             tel,
				Metrics:               metrics,
			},
			Cache:            cache.New[interface{}](),
			TelemetryConfig:  GetDefaultTestTelemetryConfig(),
			TelemetryHandler: telemetry.NewRequestHandler(tel, metrics),
		},
	})

	return handler, reader
}

// requestCounts returns the request counts by method and cluster.
func requestCounts(t *testing.T, reader *sdkmetric.ManualReader) map[string]int64 {
	t.Helper()

	var data metricdata.ResourceMetrics
	require.NoError(t, reader.Collect(context.Background(), &data))

	counts := map[string]int64{}

	for _, scopeMetrics := range data.ScopeMetrics {
		for _, m := range scopeMetrics.Metrics {
			if m.Name != "http.server.request_count" {
				continue
			}

			sum, ok := m.Data.(metricdata.Sum[int64])
			require.True(t, ok)

			for _, point := range sum.DataPoints {
				method, _ := point.Attributes.Value("http.method")
				cluster, _ := point.Attributes.Value("cluster")
				counts[method.AsString()+" cluster="+cluster.AsString()] += point.Value
			}
		}
	}

	return counts
}

// TestEachRequestCountedOnceThroughHandlers sends a cluster API, a Helm and a
// cluster rename request through the Headlamp handler, and checks that each
// is counted exactly once, for its cluster.
func TestEachRequestCountedOnceThroughHandlers(t *testing.T) {
	handler, reader := newCountingHandler(t)

	requests := []*http.Request{
		httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/clusters/test/version", nil),
		httptest.NewRequestWithContext(context.Background(), http.MethodGet,
			"/clusters/test/helm/releases/list?namespace=default", nil),
		httptest.NewRequestWithContext(context.Background(), http.MethodPut, "/cluster/test",
			strings.NewReader(`{"newClusterName":"renamed","source":"kubeconfig"}`)),
	}
	requests[2].Header.Set("Content-Type", "application/json")

	for _, req := range requests {
		handler.ServeHTTP(httptest.NewRecorder(), req)
	}

	// The cluster API and Helm requests are GETs, and the rename a PUT.
	assert.Equal(t, map[string]int64{
		"GET cluster=test": 2,
		"PUT cluster=test": 1,
	}, requestCounts(t, reader))
}
