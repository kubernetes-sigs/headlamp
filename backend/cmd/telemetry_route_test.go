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
	"testing"
	"time"

	"github.com/gorilla/mux"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/headlampconfig"
	"github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.opentelemetry.io/otel"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
)

// TestRecordRequestCompletionLabelsRouteTemplate checks that the request
// duration histogram is labeled by the matched route's template, not by the
// request path, even after the handler rewrites the path.
func TestRecordRequestCompletionLabelsRouteTemplate(t *testing.T) {
	reader := sdkmetric.NewManualReader()
	provider := sdkmetric.NewMeterProvider(sdkmetric.WithReader(reader))
	originalProvider := otel.GetMeterProvider()

	otel.SetMeterProvider(provider)
	t.Cleanup(func() {
		otel.SetMeterProvider(originalProvider)

		_ = provider.Shutdown(context.Background())
	})

	metrics, err := telemetry.NewMetrics()
	require.NoError(t, err)

	c := &HeadlampConfig{
		HeadlampConfig: &headlampconfig.HeadlampConfig{
			TelemetryHandler: telemetry.NewRequestHandler(nil, metrics),
		},
	}

	router := mux.NewRouter()
	router.PathPrefix("/clusters/{clusterName}/{api:.*}").HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		// Like the cluster proxy, strip the prefix before handling the request.
		r.URL.Path = mux.Vars(r)["api"]

		recordRequestCompletion(c, r.Context(), start, r)
	})

	for _, path := range []string{
		"/clusters/minikube/api/v1/namespaces/default/pods/web-1",
		"/clusters/minikube/api/v1/namespaces/default/pods/web-2",
	} {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, path, nil)
		router.ServeHTTP(httptest.NewRecorder(), req)
	}

	points := durationPoints(t, reader)
	require.Len(t, points, 1, "both requests should share one series")
	assert.Equal(t, uint64(2), points[0].Count)

	route, found := points[0].Attributes.Value("http.route")
	require.True(t, found, "the duration should carry http.route")
	assert.Equal(t, "/clusters/{clusterName}/{api:.*}", route.AsString())

	_, found = points[0].Attributes.Value("http.path")
	assert.False(t, found, "the duration should not carry http.path")
}

// durationPoints collects the data points of the request duration histogram.
func durationPoints(t *testing.T, reader *sdkmetric.ManualReader) []metricdata.HistogramDataPoint[float64] {
	t.Helper()

	var data metricdata.ResourceMetrics
	require.NoError(t, reader.Collect(context.Background(), &data))

	var points []metricdata.HistogramDataPoint[float64]

	for _, scopeMetrics := range data.ScopeMetrics {
		for _, m := range scopeMetrics.Metrics {
			if m.Name != "http.server.duration" {
				continue
			}

			histogram, ok := m.Data.(metricdata.Histogram[float64])
			require.True(t, ok)

			points = append(points, histogram.DataPoints...)
		}
	}

	return points
}
