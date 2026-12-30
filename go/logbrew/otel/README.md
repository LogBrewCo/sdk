# logbrew/otel

Optional OpenTelemetry bridge for the LogBrew Go SDK.

- Documentation: [OpenTelemetry guide](https://docs.logbrew.co/guides/opentelemetry), [Go guide](https://docs.logbrew.co/guides/go)
- Website: [logbrew.co](https://logbrew.co)
- Package: [pkg.go.dev](https://pkg.go.dev/github.com/LogBrewCo/sdk/go/logbrew/otel)
- AI coding agents & MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability) | [Docs home](https://docs.logbrew.co/introduction)

Use this module only when your app already has OpenTelemetry Go installed and you want ended OTel spans, recorded errors, metrics, or active OTel contexts to correlate with LogBrew events.

## Install

The module requires Go 1.26.0 or newer:

```bash
go get github.com/LogBrewCo/sdk/go/logbrew/otel@latest
```

The base module stays separate:

```bash
go get github.com/LogBrewCo/sdk/go/logbrew@latest
```

## Span Exporter

```go
package main

import (
  "context"

  "github.com/LogBrewCo/sdk/go/logbrew"
  logbrewotel "github.com/LogBrewCo/sdk/go/logbrew/otel"
  sdktrace "go.opentelemetry.io/otel/sdk/trace"
)

func main() {
  // An empty APIKey reads LOGBREW_SERVER_API_KEY from the environment.
  client, err := logbrew.NewClient(logbrew.Config{})
  if err != nil {
    panic(err)
  }
  transport, err := logbrew.NewHTTPTransport(logbrew.HTTPTransportConfig{})
  if err != nil {
    panic(err)
  }

  exporter, err := logbrewotel.NewSpanExporter(client, logbrewotel.SpanExporterConfig{
    EventIDPrefix: "checkout_otel",
    Metadata:      map[string]any{"service": "checkout-api"},
  })
  if err != nil {
    panic(err)
  }

  provider := sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(sdktrace.NewSimpleSpanProcessor(exporter)))
  // Record spans with provider.Tracer("checkout-api"), then flush on shutdown:
  if err := provider.Shutdown(context.Background()); err != nil {
    panic(err)
  }
  if _, err := client.Shutdown(transport); err != nil {
    panic(err)
  }
}
```

`NewSpanExporter` queues ended OTel spans into the app-owned LogBrew client. It records a stable operation such as `http.server`, the OTel span kind, instrumentation scope, allowed protocol attributes, and a bounded code location when OTel supplies one. It does not create global providers, own delivery transports, retry, or flush. Keep using `client.Flush` or `client.Shutdown` with an app-owned LogBrew transport.

## Errors, Users, and Breadcrumbs

When `span.RecordError` adds an `exception` event to a span, the span exporter also sends one issue for that span. The issue uses the last `exception` event:

- The title is the span name followed by `failed`, and the exception type comes from `exception.type`. The mechanism is `opentelemetry.record_error`.
- Structured stack frames come from `exception.stacktrace`. OpenTelemetry Go writes that attribute only when you pass `trace.WithStackTrace(true)` to `RecordError`.
- The span events before the exception become breadcrumbs. Each one keeps the event name and time, but not the event attributes.
- The issue shares the trace ID and span ID of its span.

Set the OpenTelemetry `user.id` attribute (or the older `enduser.id`) on a span to an opaque ID from your app. The span and its issue then carry that user. Never use an email address or a name.

```go
ctx, span := tracer.Start(ctx, "POST /checkout", trace.WithAttributes(attribute.String("user.id", "user_123")))
defer span.End()
span.AddEvent("payment authorization started")
if err := charge(ctx); err != nil {
  span.RecordError(err, trace.WithStackTrace(true))
  span.SetStatus(codes.Error, "charge failed")
}
```

## Campaign Attribution

A server span can show where the visit came from. When a span of kind server has the `url.query` attribute or the `http.request.header.referer` attribute, the span exporter reads `utm_source`, `utm_medium`, and `utm_campaign` from `url.query` and the host name of the referrer, if it is not the `server.address` host. These values become the `utm_source`, `utm_medium`, `utm_campaign`, and `referrer_domain` tags on the span and its issue, with the same rules as the core SDK's `SetLogBrewRequestSource`: no other query value, no referrer path, and no value over 100 characters.

```go
ctx, span := tracer.Start(ctx, "GET /signup", trace.WithSpanKind(trace.SpanKindServer), trace.WithAttributes(
  attribute.String("server.address", r.Host),
  attribute.String("url.query", r.URL.RawQuery),
  attribute.StringSlice("http.request.header.referer", r.Header.Values("Referer")),
))
```

## Metric Exporter

```go
metricExporter, err := logbrewotel.NewMetricExporter(client, logbrewotel.MetricExporterConfig{EventIDPrefix: "checkout_otel"})
if err != nil {
  panic(err)
}
meterProvider := sdkmetric.NewMeterProvider(sdkmetric.WithReader(sdkmetric.NewPeriodicReader(metricExporter)))
defer meterProvider.Shutdown(context.Background())
```

`NewMetricExporter` maps each data point the same way LogBrew's OTLP intake does:

- A gauge, or a sum that is not monotonic, becomes a `gauge` metric.
- A monotonic sum becomes a `counter` metric.
- Each histogram point becomes a `<name>.count` counter and a `<name>.sum` counter. The exporter skips a negative sum.

The exporter asks for delta temporality, except for up-down counters, which stay cumulative. Point attributes pass through the same allow list as span attributes. Shut down the meter provider before `client.Shutdown`, so the last points are queued.

## Context Copy

```go
trace, ok, err := logbrewotel.TraceContextFromContext(ctx, "b7ad6b7169203331")
if err != nil {
  panic(err)
}
if ok {
  ctx = logbrew.ContextWithLogBrewTrace(ctx, trace)
}
```

The bridge copies only valid OTel trace ID, span ID, and sampled flags into LogBrew child trace context. Invalid or absent OTel context returns `ok=false` without interrupting app work.

## Privacy Boundary

The exporters keep method, route, status, database system/operation, messaging system/operation, RPC system/service/method, exception type, semantic operation, span kind, instrumentation scope, span-link summaries, code function and namespace, source line, and only the source filename. Issue stack frames keep the function, package, line, and only the file name. The exporters drop full source paths, full URLs, query strings other than the 3 campaign values, headers other than the referrer host, cookies, payloads, SQL statements, exception messages, raw stack text, span event attributes, baggage, tracestate, and raw propagation values. The exporter reads the database, RPC, and messaging system names from the current keys (`db.system.name`, `rpc.system.name`, `messaging.system.name`) and from the older keys (`db.system`, `rpc.system`, `messaging.system`).

## Check Setup with the LogBrew CLI

After your app sends events to LogBrew, check your project setup with the CLI:

```bash
logbrew doctor --project <project_id>
```
