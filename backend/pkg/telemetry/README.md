# Telemetry Package

telemetry implementation for Headlamp backend providing distributed tracing, metrics collection, and monitoring capabilities.

## Architecture

The package is organized into three main components:

1. **Core Telemetry** (`telemetry.go`):

   - Configuration management
   - Trace provider setup
   - Resource creation

2. **Metrics** (`metrics.go`):

   - HTTP metrics middleware
   - Custom metric counters
   - Prometheus integration

3. **Tracing** (`tracing.go`):
   - Span management
   - Exporter configuration
   - Context propagation

## Kubernetes API response cache

The metrics endpoint exposes five counters without request or resource labels.
Use the rates of hits and misses to calculate the hit ratio. Requests that bypass
the cache, including failed authorization checks and unsynchronized watches,
do not contribute to either count.

| OpenTelemetry counter               | Increments for                                      |
| ----------------------------------- | --------------------------------------------------- |
| `headlamp.cache.hit_count`          | A cached response written successfully              |
| `headlamp.cache.miss_count`         | A lookup forwarded to the Kubernetes API            |
| `headlamp.cache.store_count`        | A successful cache write                            |
| `headlamp.cache.eviction_count`     | Each expired response removed by TTL cleanup        |
| `headlamp.cache.invalidation_count` | A watch event that finds live entries to invalidate |

## Run Monitoring Stack

```bash
make run-monitoring
```

## Stop Monitoring Stack

```bash
make stop-monitoring
```

## Run Jaeger

```bash
make run-jaeger
```

## Run Prometheus

```bash
make run-prometheus
```

## Testing

Run the test suite:

```bash
go test ./pkg/telemetry/...
```
