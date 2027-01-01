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
	"context"
	"net/http"
	"time"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/metric"
	"go.opentelemetry.io/otel/trace"
)

// RequestHandler encapsulates telemetry functionality for HTTP requests.
type RequestHandler struct {
	telemetry *Telemetry
	metrics   *Metrics
}

// NewRequestHandler creates a new RequestHandler instance.
func NewRequestHandler(t *Telemetry, m *Metrics) *RequestHandler {
	return &RequestHandler{
		telemetry: t,
		metrics:   m,
	}
}

// RecordEvent records a telemetry event with optional attributes.
func (h *RequestHandler) RecordEvent(span trace.Span, msg string, attrs ...attribute.KeyValue) {
	if h == nil {
		return
	}

	if h.telemetry != nil && span != nil {
		if len(attrs) > 0 {
			span.AddEvent(msg, trace.WithAttributes(attrs...))
		} else {
			span.AddEvent(msg)
		}
	}
}

// RecordError records an error event in telemetry.
func (h *RequestHandler) RecordError(span trace.Span, err error, msg string) {
	if h == nil {
		return
	}

	if h.telemetry != nil && span != nil {
		span.AddEvent(msg)
		span.RecordError(err)
		span.SetStatus(codes.Error, msg)
	}
}

// RecordDuration records request duration metrics.
func (h *RequestHandler) RecordDuration(ctx context.Context, start time.Time, attrs ...attribute.KeyValue) {
	if h == nil {
		return
	}

	if h.metrics != nil {
		duration := float64(time.Since(start).Milliseconds())
		h.metrics.RequestDuration.Record(ctx, duration, metric.WithAttributes(attrs...))
	}
}

// RecordErrorCount increments error counter metrics.
func (h *RequestHandler) RecordErrorCount(ctx context.Context, attrs ...attribute.KeyValue) {
	if h == nil {
		return
	}

	if h.metrics != nil {
		h.metrics.ErrorCounter.Add(ctx, 1, metric.WithAttributes(attrs...))
	}
}

// RecordClusterProxyRequestsCount increments cluster-proxy request counter metrics.
func (h *RequestHandler) RecordClusterProxyRequestsCount(ctx context.Context, attrs ...attribute.KeyValue) {
	if h == nil {
		return
	}

	if h.metrics != nil {
		h.metrics.ClusterProxyRequests.Add(ctx, 1, metric.WithAttributes(attrs...))
	}
}

// RecordRequestCount increments request counter metrics with HTTP request details.
// It automatically adds method and path attributes from the request along with any additional attributes provided.
func (h *RequestHandler) RecordRequestCount(ctx context.Context, r *http.Request, attrs ...attribute.KeyValue) {
	if h == nil {
		return
	}

	if h.metrics != nil && h.telemetry != nil {
		h.metrics.RequestCounter.Add(ctx, 1, metric.WithAttributes(append(attrs,
			attribute.String("http.method", r.Method),
			attribute.String("http.path", r.URL.Path),
		)...))
	}
}

// RecordCacheHit counts a successfully served response.
func (h *RequestHandler) RecordCacheHit(ctx context.Context) {
	if h != nil && h.metrics != nil && h.metrics.cacheHits != nil {
		h.metrics.cacheHits.Add(ctx, 1)
	}
}

// RecordCacheMiss counts a lookup that fell through to the API server.
func (h *RequestHandler) RecordCacheMiss(ctx context.Context) {
	if h != nil && h.metrics != nil && h.metrics.cacheMisses != nil {
		h.metrics.cacheMisses.Add(ctx, 1)
	}
}

// RecordCacheStore counts a successful response cache write.
func (h *RequestHandler) RecordCacheStore(ctx context.Context) {
	if h != nil && h.metrics != nil && h.metrics.cacheStores != nil {
		h.metrics.cacheStores.Add(ctx, 1)
	}
}

// RecordCacheEviction counts a response removed by TTL cleanup.
func (h *RequestHandler) RecordCacheEviction(ctx context.Context) {
	if h != nil && h.metrics != nil && h.metrics.cacheEvictions != nil {
		h.metrics.cacheEvictions.Add(ctx, 1)
	}
}

// RecordCacheInvalidation counts a watch event that matched live cache entries.
func (h *RequestHandler) RecordCacheInvalidation(ctx context.Context) {
	if h != nil && h.metrics != nil && h.metrics.cacheInvalidations != nil {
		h.metrics.cacheInvalidations.Add(ctx, 1)
	}
}
