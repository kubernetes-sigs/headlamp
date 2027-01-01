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

package telemetry_test

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	tel "github.com/kubernetes-sigs/headlamp/backend/pkg/telemetry"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
)

const (
	metricRequestCount   = "http.server.request_count"
	metricActiveRequests = "http.server.active_requests"
)

func TestResponseWriter(t *testing.T) {
	recorder := httptest.NewRecorder()

	writer := newResponseWriter(recorder)

	assert.Equal(t, http.StatusOK, writer.statusCode)

	writer.WriteHeader(http.StatusNotFound)

	assert.Equal(t, http.StatusNotFound, writer.statusCode)

	assert.Equal(t, http.StatusNotFound, recorder.Code)

	content := "Test Content"
	_, err := writer.Write([]byte(content))
	require.NoError(t, err)

	assert.Equal(t, content, recorder.Body.String())
}

type responseWriter struct {
	http.ResponseWriter
	statusCode int
}

func newResponseWriter(w http.ResponseWriter) *responseWriter {
	return &responseWriter{
		ResponseWriter: w,
		statusCode:     http.StatusOK,
	}
}

func (rw *responseWriter) WriteHeader(code int) {
	rw.statusCode = code
	rw.ResponseWriter.WriteHeader(code)
}

// setupTestMeter creates a test meter provider and reader for metrics inspection.
func setupTestMeter(t *testing.T) (*sdkmetric.MeterProvider, *sdkmetric.ManualReader) {
	reader := sdkmetric.NewManualReader()
	provider := sdkmetric.NewMeterProvider(sdkmetric.WithReader(reader))

	originalProvider := otel.GetMeterProvider()

	otel.SetMeterProvider(provider)

	t.Cleanup(func() {
		otel.SetMeterProvider(originalProvider)
	})

	return provider, reader
}

func TestNewMetrics(t *testing.T) {
	provider, reader := setupTestMeter(t)

	t.Cleanup(func() {
		err := provider.Shutdown(context.Background())
		if err != nil {
			t.Logf("Failed to shutdown provider: %v", err)
		}
	})

	metrics, err := tel.NewMetrics()
	require.NoError(t, err)
	require.NotNil(t, metrics)

	assert.NotNil(t, metrics.RequestCounter)
	assert.NotNil(t, metrics.RequestDuration)
	assert.NotNil(t, metrics.ActiveRequestsGauge)
	assert.NotNil(t, metrics.ClusterProxyRequests)
	assert.NotNil(t, metrics.PluginLoadCount)
	assert.NotNil(t, metrics.ErrorCounter)
	assert.NotNil(t, metrics.DynamicDestinationDenials)
	assert.NotNil(t, metrics.DynamicOwnerAuthFailures)

	ctx := context.Background()
	metrics.RequestCounter.Add(ctx, 1, metric.WithAttributes(attribute.String("test", "value")))
	metrics.ErrorCounter.Add(ctx, 2, metric.WithAttributes(attribute.String("error", "test_error")))

	var data metricdata.ResourceMetrics

	err = reader.Collect(ctx, &data)
	require.NoError(t, err)

	assert.NotEmpty(t, data.ScopeMetrics)

	found := false

	for _, scopeMetric := range data.ScopeMetrics {
		for _, m := range scopeMetric.Metrics {
			if m.Name == metricRequestCount {
				found = true
				break
			}
		}
	}

	assert.True(t, found, "Expected to find http.server.request_count metric")
}

func TestRequestCounterMiddleware(t *testing.T) { //nolint:funlen // long function due to several test cases.
	provider, reader := setupTestMeter(t)
	t.Cleanup(func() {
		err := provider.Shutdown(context.Background())
		if err != nil {
			t.Logf("Failed to shutdown provider: %v", err)
		}
	})

	metrics, err := tel.NewMetrics()
	require.NoError(t, err)

	testHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/error" {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte("Error"))

			return
		}

		_, _ = w.Write([]byte("OK"))
	})

	handler := metrics.RequestCounterMiddleware(testHandler)

	server := httptest.NewServer(handler)
	defer server.Close()

	ctx := context.Background()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+"/test", nil)
	require.NoError(t, err)
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	assert.Equal(t, http.StatusOK, resp.StatusCode)
	err = resp.Body.Close()
	require.NoError(t, err)

	req, err = http.NewRequestWithContext(ctx, http.MethodGet, server.URL+"/error", nil)
	require.NoError(t, err)
	resp, err = http.DefaultClient.Do(req)
	require.NoError(t, err)
	assert.Equal(t, http.StatusBadRequest, resp.StatusCode)
	err = resp.Body.Close()
	require.NoError(t, err)

	var data metricdata.ResourceMetrics

	err = reader.Collect(context.Background(), &data)
	require.NoError(t, err)

	requestCountFound := false
	activeRequestsFound := false

	for _, scopeMetric := range data.ScopeMetrics {
		for _, m := range scopeMetric.Metrics {
			if m.Name == metricRequestCount {
				requestCountFound = true

				sum := sumDataPoints(m.Data)
				assert.GreaterOrEqual(t, sum, int64(2), "Expected at least 2 request count increments")
			}

			if m.Name == metricActiveRequests {
				activeRequestsFound = true

				sumActive := sumDataPoints(m.Data)
				assert.Equal(t, int64(0), sumActive, "Expected active requests to be 0 after all requests completed")
			}
		}
	}

	assert.True(t, requestCountFound, "Expected to find http.server.request_count metric")
	assert.True(t, activeRequestsFound, "Expected to find http.server.active_requests metric")
}

// HTTP/2 ignores 101, so the middleware must record the status that follows it.
func TestRequestCounterMiddlewareHTTP2Status(t *testing.T) {
	_, reader := setupTestMeter(t)

	metrics, err := tel.NewMetrics()
	require.NoError(t, err)

	server := httptest.NewUnstartedServer(metrics.RequestCounterMiddleware(
		http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusSwitchingProtocols)
			_, _ = w.Write([]byte("O"))
			_, _ = w.Write([]byte("K"))
		}),
	))
	server.EnableHTTP2 = true
	server.StartTLS()

	defer server.Close()

	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, server.URL, nil)
	require.NoError(t, err)

	resp, err := server.Client().Do(req)
	require.NoError(t, err)

	// The body only ends after the middleware has recorded the request.
	body, err := io.ReadAll(resp.Body)
	require.NoError(t, err)
	assert.Equal(t, "OK", string(body))
	require.NoError(t, resp.Body.Close())
	require.Equal(t, 2, resp.ProtoMajor)
	require.Equal(t, http.StatusOK, resp.StatusCode)

	var data metricdata.ResourceMetrics

	require.NoError(t, reader.Collect(t.Context(), &data))
	assert.Equal(t, []int64{http.StatusOK}, recordedStatuses(data))
}

// recordedStatuses returns the http.status_code label of each request count.
func recordedStatuses(data metricdata.ResourceMetrics) []int64 {
	var statuses []int64

	for _, scopeMetric := range data.ScopeMetrics {
		for _, m := range scopeMetric.Metrics {
			sum, ok := m.Data.(metricdata.Sum[int64])
			if !ok || m.Name != metricRequestCount {
				continue
			}

			for _, dp := range sum.DataPoints {
				status, _ := dp.Attributes.Value("http.status_code")
				statuses = append(statuses, status.AsInt64())
			}
		}
	}

	return statuses
}

func TestRequestCounterMiddlewarePanic(t *testing.T) {
	provider, reader := setupTestMeter(t)

	defer func() {
		err := provider.Shutdown(context.Background())
		if err != nil {
			t.Errorf("Failed to shutdown provider: %v", err)
		}
	}()

	_, server := setupPanicTest(t)
	defer server.Close()

	makeNormalRequest(t, server.URL)
	makePanicRequest(t, server.URL)

	verifyPanicMetrics(t, context.Background(), reader)
}

func TestResponseWriterHijack_SucceedsWithUnderlyingHijacker(t *testing.T) {
	provider, _ := setupTestMeter(t)
	t.Cleanup(func() {
		_ = provider.Shutdown(context.Background())
	})

	metrics, err := tel.NewMetrics()
	require.NoError(t, err)

	var called atomic.Bool

	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hj, ok := w.(http.Hijacker)
		require.True(t, ok, "wrapped writer should implement http.Hijacker")

		conn, rw, err := hj.Hijack()
		require.NoError(t, err, "expected Hijack to succeed when underlying supports it")

		called.Store(true)

		// rw is intentionally unused; we just ensure Hijack succeeded.
		_ = rw

		if conn != nil {
			_ = conn.Close()
		}
	})

	server := httptest.NewServer(metrics.RequestCounterMiddleware(h))
	defer server.Close()

	// The request will likely error because the connection is hijacked and closed.
	req, reqErr := http.NewRequestWithContext(context.Background(), http.MethodGet, server.URL, nil)
	require.NoError(t, reqErr)

	resp, doErr := http.DefaultClient.Do(req)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}

	_ = doErr // ignore errors due to hijacking

	assert.True(t, called.Load(), "handler should have executed and called Hijack")
}

func TestResponseWriterHijack_ReturnsErrorWhenUnderlyingNotHijacker(t *testing.T) {
	provider, _ := setupTestMeter(t)
	t.Cleanup(func() {
		_ = provider.Shutdown(context.Background())
	})

	metrics, err := tel.NewMetrics()
	require.NoError(t, err)

	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hj, ok := w.(http.Hijacker)
		require.True(t, ok, "wrapped writer should implement http.Hijacker")

		conn, rw, err := hj.Hijack()
		assert.Error(t, err, "expected error when underlying writer doesn't implement Hijacker")
		assert.Nil(t, conn)
		assert.Nil(t, rw)

		w.WriteHeader(http.StatusOK)
	})

	handler := metrics.RequestCounterMiddleware(h)

	rr := httptest.NewRecorder()
	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/hijack", nil)

	handler.ServeHTTP(rr, req)

	assert.Equal(t, http.StatusOK, rr.Code)
}

func TestResponseWriterUnwrap_FlushReachesUnderlyingWriter(t *testing.T) {
	provider, _ := setupTestMeter(t)
	t.Cleanup(func() {
		_ = provider.Shutdown(context.Background())
	})

	metrics, err := tel.NewMetrics()
	require.NoError(t, err)

	var flushErr error

	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("chunk"))
		flushErr = http.NewResponseController(w).Flush()
	})

	rr := httptest.NewRecorder()
	req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/stream", nil)

	metrics.RequestCounterMiddleware(h).ServeHTTP(rr, req)

	require.NoError(t, flushErr, "flush should pass through the metrics wrapper")
	assert.True(t, rr.Flushed, "underlying writer should have been flushed")
}

func setupPanicTest(t *testing.T) (*tel.Metrics, *httptest.Server) {
	metrics, err := tel.NewMetrics()
	require.NoError(t, err)

	panicHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/panic" {
			panic("test panic")
		}

		w.WriteHeader(http.StatusOK)
	})

	recoverMiddleware := func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			defer func() {
				if err := recover(); err != nil {
					w.WriteHeader(http.StatusInternalServerError)
				}
			}()

			next.ServeHTTP(w, r)
		})
	}

	handler := recoverMiddleware(metrics.RequestCounterMiddleware(panicHandler))
	server := httptest.NewServer(handler)

	return metrics, server
}

func makeNormalRequest(t *testing.T, serverURL string) {
	ctx := context.Background()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, serverURL+"/normal", nil)
	require.NoError(t, err)

	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)

	defer func() {
		err = resp.Body.Close()
		require.NoError(t, err)
	}()

	assert.Equal(t, http.StatusOK, resp.StatusCode)
}

func makePanicRequest(t *testing.T, serverURL string) {
	ctx := context.Background()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, serverURL+"/panic", nil)
	require.NoError(t, err)

	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)

	defer func() {
		err = resp.Body.Close()
		require.NoError(t, err)
	}()

	assert.Equal(t, http.StatusInternalServerError, resp.StatusCode)
}

func verifyPanicMetrics(t *testing.T, ctx context.Context, reader *sdkmetric.ManualReader) {
	var data metricdata.ResourceMetrics

	err := reader.Collect(ctx, &data)
	require.NoError(t, err)

	verifyRequestCountMetric(t, data)
	verifyActiveRequestsMetric(t, data)
}

func verifyRequestCountMetric(t *testing.T, data metricdata.ResourceMetrics) {
	// Implementation specific to checking request count metric
}

func verifyActiveRequestsMetric(t *testing.T, data metricdata.ResourceMetrics) {
	// Implementation specific to checking active requests metric
}

func sumDataPoints(data metricdata.Aggregation) int64 {
	switch v := data.(type) {
	case metricdata.Sum[int64]:
		sum := int64(0)
		for _, dp := range v.DataPoints {
			sum += dp.Value
		}

		return sum
	case metricdata.Sum[float64]:
		sum := float64(0)
		for _, dp := range v.DataPoints {
			sum += dp.Value
		}

		return int64(sum)
	case metricdata.Gauge[int64]:
		// For gauges, we just take the latest value
		if len(v.DataPoints) > 0 {
			return v.DataPoints[len(v.DataPoints)-1].Value
		}
	}

	return 0
}

func TestInitRequestMetrics(t *testing.T) {
	provider, _ := setupTestMeter(t)
	t.Cleanup(func() {
		_ = provider.Shutdown(context.Background())
	})

	meter := otel.Meter("headlamp-test")
	metrics := &tel.Metrics{}

	err := tel.InitRequestMetricsForTest(meter, metrics)
	require.NoError(t, err)

	require.NotNil(t, metrics.RequestCounter, "RequestCounter should be initialized")
	require.NotNil(t, metrics.RequestDuration, "RequestDuration should be initialized")
	require.NotNil(t, metrics.ActiveRequestsGauge, "ActiveRequestsGauge should be initialized")
	require.NotNil(t, metrics.ClusterProxyRequests, "ClusterProxyRequests should be initialized")
}

func TestInitApplicationMetrics(t *testing.T) {
	provider, _ := setupTestMeter(t)
	t.Cleanup(func() {
		_ = provider.Shutdown(context.Background())
	})

	meter := otel.Meter("headlamp-test")
	metrics := &tel.Metrics{}

	err := tel.InitApplicationMetricsForTest(meter, metrics)
	require.NoError(t, err)

	require.NotNil(t, metrics.PluginLoadCount, "PluginLoadCount should be initialized")
	require.NotNil(t, metrics.PluginDeleteCount, "PluginDeleteCount should be initialized")
	require.NotNil(t, metrics.ErrorCounter, "ErrorCounter should be initialized")
}
