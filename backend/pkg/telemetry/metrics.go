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

package telemetry

import (
	"bufio"
	"errors"
	"fmt"
	"net"
	"net/http"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
)

// Metrics represents a collection of standardized application metrics.
// It encapsulates various counters, gauges, and histograms for tracking
// application performance and behavior.
type Metrics struct {
	// RequestCounter tracks the total number of HTTP requests
	RequestCounter metric.Int64Counter
	// RequestDuration measures the distribution of HTTP request durations
	RequestDuration metric.Float64Histogram
	// ActiveRequestsGauge tracks the number of currently active HTTP requests
	ActiveRequestsGauge metric.Int64UpDownCounter
	// ClusterProxyRequests counts requests made through the cluster proxy
	ClusterProxyRequests metric.Int64Counter
	// PluginLoadCount tracks the number of plugin loads
	PluginLoadCount metric.Int64Counter
	// PluginDeleteCount tracks the number of plugin deletions
	PluginDeleteCount metric.Int64Counter
	// ErrorCounter counts application errors by category
	ErrorCounter metric.Int64Counter
	// KubeconfigRefreshCounter tracks the number of kubeconfig refresh operations
	KubeconfigRefreshCounter metric.Int64Counter
	// DynamicDestinationDenials counts dynamic cluster upstreams rejected by
	// the destination policy, by reason.
	DynamicDestinationDenials metric.Int64Counter
	// DynamicOwnerAuthFailures counts shared stateless requests whose owner
	// could not be authenticated, by reason.
	DynamicOwnerAuthFailures metric.Int64Counter

	cacheHits          metric.Int64Counter
	cacheMisses        metric.Int64Counter
	cacheStores        metric.Int64Counter
	cacheEvictions     metric.Int64Counter
	cacheInvalidations metric.Int64Counter
}

// NewMetrics creates and registers a set of common application metrics.
// It initializes metrics for HTTP request counting, duration tracking,
// active request monitoring, cluster proxy usage, plugin loading, and error counting.
// The returned metrics instance can be used throughout the application to record metrics data.
func NewMetrics() (*Metrics, error) {
	meter := otel.Meter("headlamp")

	metrics := &Metrics{}

	if err := initRequestMetrics(meter, metrics); err != nil {
		return nil, err
	}

	if err := initApplicationMetrics(meter, metrics); err != nil {
		return nil, err
	}

	if err := initCacheMetrics(meter, metrics); err != nil {
		return nil, err
	}

	return metrics, nil
}

// initRequestMetrics initializes HTTP request-related metrics.
func initRequestMetrics(meter metric.Meter, metrics *Metrics) error {
	var err error

	metrics.RequestCounter, err = meter.Int64Counter(
		"http.server.request_count",
		metric.WithDescription("Total number of HTTP requests"),
	)
	if err != nil {
		return err
	}

	metrics.RequestDuration, err = meter.Float64Histogram(
		"http.server.duration",
		metric.WithDescription("Duration of HTTP requests"),
		metric.WithUnit("ms"),
	)
	if err != nil {
		return err
	}

	metrics.ActiveRequestsGauge, err = meter.Int64UpDownCounter(
		"http.server.active_requests",
		metric.WithDescription("Number of active HTTP requests"),
	)
	if err != nil {
		return err
	}

	metrics.ClusterProxyRequests, err = meter.Int64Counter(
		"headlamp.cluster_proxy.requests",
		metric.WithDescription("Total number of cluster proxy requests"),
	)
	if err != nil {
		return err
	}

	return nil
}

// initApplicationMetrics initializes Headlamp-specific application metrics.
func initApplicationMetrics(meter metric.Meter, metrics *Metrics) error {
	var err error

	metrics.PluginLoadCount, err = meter.Int64Counter(
		"headlamp.plugin.load_count",
		metric.WithDescription("Number of plugin loads"),
	)
	if err != nil {
		return err
	}

	metrics.PluginDeleteCount, err = meter.Int64Counter(
		"headlamp.plugin.delete_count",
		metric.WithDescription("Number of plugin deletions"),
	)
	if err != nil {
		return err
	}

	metrics.ErrorCounter, err = meter.Int64Counter(
		"headlamp.errors",
		metric.WithDescription("Count of errors"),
	)
	if err != nil {
		return err
	}

	metrics.DynamicDestinationDenials, err = meter.Int64Counter(
		"headlamp.dynamic_cluster.destination_denials",
		metric.WithDescription("Dynamic cluster upstreams rejected by the destination policy"),
	)
	if err != nil {
		return err
	}

	metrics.DynamicOwnerAuthFailures, err = meter.Int64Counter(
		"headlamp.dynamic_cluster.owner_auth_failures",
		metric.WithDescription("Shared stateless requests whose owner could not be authenticated"),
	)
	if err != nil {
		return err
	}

	return nil
}

// initCacheMetrics registers counters for Kubernetes API responses only.
func initCacheMetrics(meter metric.Meter, metrics *Metrics) error {
	for _, counter := range []struct {
		target            *metric.Int64Counter
		name, description string
	}{
		{&metrics.cacheHits, "headlamp.cache.hit_count", "Cached Kubernetes responses served successfully"},
		{&metrics.cacheMisses, "headlamp.cache.miss_count", "Cache lookups forwarded to the Kubernetes API"},
		{&metrics.cacheStores, "headlamp.cache.store_count", "Kubernetes responses stored in the cache"},
		{&metrics.cacheEvictions, "headlamp.cache.eviction_count", "Kubernetes responses removed by TTL cleanup"},
		{&metrics.cacheInvalidations, "headlamp.cache.invalidation_count", "Watch events matching live cache entries"},
	} {
		instrument, err := meter.Int64Counter(counter.name, metric.WithDescription(counter.description))
		if err != nil {
			return err
		}

		*counter.target = instrument
	}

	return nil
}

// RequestCounterMiddleware creates HTTP middleware that tracks request metrics.
func (m *Metrics) RequestCounterMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m.ActiveRequestsGauge.Add(r.Context(), 1)

		wrapper := newResponseWriter(w, r.ProtoMajor)

		defer func() {
			attrs := []attribute.KeyValue{
				attribute.String("http.method", r.Method),
				attribute.String("http.target", r.URL.Path),
				attribute.Int("http.status_code", wrapper.statusCode),
			}

			if rec := recover(); rec != nil {
				wrapper.statusCode = http.StatusInternalServerError
				attrs[2] = attribute.Int("http.status_code", http.StatusInternalServerError)

				m.RequestCounter.Add(r.Context(), 1, metric.WithAttributes(attrs...))

				m.ActiveRequestsGauge.Add(r.Context(), -1)

				panic(rec)
			}

			m.RequestCounter.Add(r.Context(), 1, metric.WithAttributes(attrs...))

			m.ActiveRequestsGauge.Add(r.Context(), -1)
		}()

		next.ServeHTTP(wrapper, r)
	})
}

// responseWriter is a custom implementation of http.ResponseWriter that
// captures the status code of the response for metrics collection.
type responseWriter struct {
	http.ResponseWriter
	protoMajor int
	statusCode int
	committed  bool
}

// newResponseWriter creates a new responseWriter instance that wraps an existing http.ResponseWriter.
// A body write, flush or handler return implicitly selects http.StatusOK.
func newResponseWriter(w http.ResponseWriter, protoMajor int) *responseWriter {
	return &responseWriter{
		ResponseWriter: w,
		protoMajor:     protoMajor,
		statusCode:     http.StatusOK,
	}
}

// WriteHeader records only the first final status. Like net/http, treat 101 as
// final on HTTP/1 only. Other informational responses allow another header.
func (rw *responseWriter) WriteHeader(code int) {
	// Delegate first: net/http panics on an invalid code, which then isn't sent.
	rw.ResponseWriter.WriteHeader(code)

	isFinal := code >= http.StatusOK || (code == http.StatusSwitchingProtocols && rw.protoMajor == 1)
	if !rw.committed && isFinal {
		rw.statusCode = code
		rw.committed = true
	}
}

func (rw *responseWriter) Write(p []byte) (int, error) {
	rw.committed = true

	return rw.ResponseWriter.Write(p)
}

// FlushError keeps ResponseController flushes visible to metrics. A supported
// flush commits the header even if writing to the transport subsequently fails.
func (rw *responseWriter) FlushError() error {
	err := http.NewResponseController(rw.ResponseWriter).Flush()
	if !errors.Is(err, http.ErrNotSupported) {
		rw.committed = true
	}

	return err
}

// Hijack implements the http.Hijacker interface to support WebSocket connections.
// This method delegates to the underlying ResponseWriter's Hijacker implementation.
func (rw *responseWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hijacker, ok := rw.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, fmt.Errorf("responseWriter does not implement http.Hijacker")
	}

	return hijacker.Hijack()
}

// Unwrap returns the wrapped ResponseWriter so that http.ResponseController can
// reach its other optional interfaces.
func (rw *responseWriter) Unwrap() http.ResponseWriter {
	return rw.ResponseWriter
}
