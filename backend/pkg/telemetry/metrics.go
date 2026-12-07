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
	"context"
	"fmt"
	"net"
	"net/http"

	"github.com/gorilla/mux"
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

// requestClusterKey is the context key of the cluster a handler sets for the
// request count with SetRequestCluster.
type requestClusterKey struct{}

// SetRequestCluster sets the cluster RequestCounterMiddleware counts the
// request for, for a route that names the cluster other than with
// {clusterName}, such as /cluster/{name}. It does nothing outside the
// middleware.
func SetRequestCluster(ctx context.Context, cluster string) {
	if requestCluster, ok := ctx.Value(requestClusterKey{}).(*string); ok {
		*requestCluster = cluster
	}
}

// RequestCounterMiddleware creates HTTP middleware that tracks request metrics.
func (m *Metrics) RequestCounterMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		m.ActiveRequestsGauge.Add(r.Context(), 1)

		requestCluster := new(string)
		r = r.WithContext(context.WithValue(r.Context(), requestClusterKey{}, requestCluster))

		wrapper := newResponseWriter(w)

		defer func() {
			attrs := []attribute.KeyValue{
				attribute.String("http.method", r.Method),
				attribute.String("http.target", r.URL.Path),
				attribute.Int("http.status_code", wrapper.statusCode),
			}

			// Cluster routes also carry the cluster name, so requests can be
			// counted per cluster. This middleware is the only place that counts
			// requests; handlers must not add to RequestCounter again.
			cluster := mux.Vars(r)["clusterName"]
			if cluster == "" {
				cluster = *requestCluster
			}

			if cluster != "" {
				attrs = append(attrs, attribute.String("cluster", cluster))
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
	statusCode int
}

// newResponseWriter creates a new responseWriter instance that wraps an existing http.ResponseWriter.
// The status code defaults to http.StatusOK (200) and is updated when WriteHeader is called.
func newResponseWriter(w http.ResponseWriter) *responseWriter {
	return &responseWriter{
		ResponseWriter: w,
		statusCode:     http.StatusOK,
	}
}

// WriteHeader overrides the http.ResponseWriter WriteHeader method to
// capture the response status code before delegating to the wrapped ResponseWriter.
// This method updates the internal statusCode field and then calls the wrapped ResponseWriter's WriteHeader method.
func (rw *responseWriter) WriteHeader(code int) {
	rw.statusCode = code
	rw.ResponseWriter.WriteHeader(code)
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
// reach its optional interfaces, such as http.Flusher.
func (rw *responseWriter) Unwrap() http.ResponseWriter {
	return rw.ResponseWriter
}
