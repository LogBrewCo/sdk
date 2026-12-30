# logbrew/gin

Gin request telemetry for the public LogBrew Go SDK.

- Documentation: [Gin guide](https://docs.logbrew.co/guides/gin), [Go guide](https://docs.logbrew.co/guides/go)
- Website: [logbrew.co](https://logbrew.co)
- Package: [pkg.go.dev](https://pkg.go.dev/github.com/LogBrewCo/sdk/go/logbrew/gin)
- AI coding agents & MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability) | [Docs home](https://docs.logbrew.co/introduction)

This optional module stays thin over the core SDK. It adds Gin middleware and
request-context ergonomics while the application keeps ownership of client
configuration, delivery, retry, flush, shutdown, and Gin recovery.

## Install

The module requires Go 1.26.0 or newer:

```bash
go get github.com/LogBrewCo/sdk/go/logbrew/gin@latest
```

## Request Middleware

Create the app-owned LogBrew client and transport first, then install the
middleware after Gin's recovery middleware:

```go
package main

import (
  "context"
  "errors"
  "fmt"
  "net/http"
  "os"
  "os/signal"
  "syscall"
  "time"

  "github.com/LogBrewCo/sdk/go/logbrew"
  logbrewgin "github.com/LogBrewCo/sdk/go/logbrew/gin"
  "github.com/gin-gonic/gin"
)

func main() {
  ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
  defer stop()

  transport, err := logbrew.NewHTTPTransport(logbrew.HTTPTransportConfig{})
  must(err)
  client, err := logbrew.NewAutomaticClient(logbrew.Config{
    APIKey: os.Getenv("LOGBREW_SERVER_API_KEY"),
  }, logbrew.AutomaticDeliveryConfig{
    Transport: transport,
  })
  must(err)

  middleware, err := logbrewgin.NewMiddleware(logbrewgin.Config{
    Client:                   client,
    CaptureRequestMetrics:   true,
    CaptureServerErrorIssues: true,
    Metadata: map[string]any{
      "service":     "checkout-api",
      "environment": "production",
    },
  })
  must(err)

  router := gin.New()
  router.Use(gin.Recovery(), middleware)
  router.GET("/checkout/:cart_id", func(c *gin.Context) {
    now := time.Now().UTC()
    must(client.Log(fmt.Sprintf("evt_checkout_received_%d", now.UnixNano()), now.Format(time.RFC3339Nano),
      logbrew.LogAttributesWithTrace(c.Request.Context(), logbrew.LogAttributes{
        Message: "checkout request received",
        Level:   "info",
        Logger:  "checkout-api",
      }),
    ))
    c.Status(204)
  })

  server := &http.Server{Addr: ":8080", Handler: router}
  go func() {
    if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
      panic(err)
    }
  }()

  <-ctx.Done()
  stop()
  shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
  defer cancel()
  serverErr := server.Shutdown(shutdownCtx)
  _, err = client.Shutdown(nil)
  must(errors.Join(serverErr, err))
}

func must(err error) {
  if err != nil {
    panic(err)
  }
}
```

Most hosts and container platforms stop a service with `SIGTERM`. Go does not
run deferred calls when a signal ends the process, so a `defer
client.Shutdown(nil)` around `router.Run` never runs and events still queued
at that moment are lost. The example catches `SIGTERM` and `Ctrl+C`, lets
in-flight requests finish with `http.Server.Shutdown`, then sends the
remaining events with `client.Shutdown(nil)`.

`gin.Default()` already installs Gin recovery before application-added
middleware, so use `router.Use(middleware)` with that constructor. With
`gin.New()`, install `gin.Recovery()` before the LogBrew middleware as shown.
LogBrew records the failed span and a generic type-only exception with the
`gin.recovery` mechanism, unhandled state, and bounded structured call frames.
It then re-panics so Gin's existing recovery keeps ownership of the response
and logging behavior.

The middleware always captures one request span. Duration metrics and generic
issues for ordinary 5xx responses are opt-in. Panics observed by the middleware
always produce a generic issue. `Filter` can exclude health checks or other
app-selected requests:

```go
middleware, err := logbrewgin.NewMiddleware(logbrewgin.Config{
  Client: client,
  Filter: func(c *gin.Context) bool {
    return c.FullPath() != "/health"
  },
})
```

Inside a downstream handler, use either `logbrewgin.TraceFromContext(c)` or
`logbrew.LogBrewTraceFromContext(c.Request.Context())`. App-owned logs and
issues join the request trace directly through `client.LogContext(...)` and
`client.IssueContext(...)`. The core `*AttributesWithTrace` helpers remain for
integrations that prepare attributes before capture.

The middleware gives each request its own scope. Call
`logbrew.SetLogBrewUser(c.Request.Context(), logbrew.TelemetrySubjectContext{ID: "user_123", Kind: "user"})`
after your app knows the user, and the request span, issue, and metric carry
that opaque ID. Records that the core slog handler writes with
`c.Request.Context()` become breadcrumbs on the request's issue.

The middleware also records where each visit came from. It calls
`logbrew.SetLogBrewRequestSource`, which reads `utm_source`, `utm_medium`, and
`utm_campaign` from the request URL and the host name of the `Referer` header,
if that site is not your own. These values become the `utm_source`,
`utm_medium`, `utm_campaign`, and `referrer_domain` tags on the request span
and on every issue, log, and metric of that request. It reads no other query
value and no referrer path, and it skips values longer than 100 characters.

## Delivery and Hosted Readback

The middleware only queues events. It never creates a transport, sends on the
request path, flushes, starts its own worker, or installs process hooks. Use
`NewAutomaticClient` as above or call `Flush` / `Shutdown` through the core SDK.

Follow the core [Go hosted-delivery guide](../README.md#create-a-project-and-confirm-hosted-delivery)
to create a project and server ingest key without a dashboard handoff, then
confirm the request telemetry through authenticated CLI readback.

## Read Events Back

A successful send shows that LogBrew accepted the request. It does not show
that you can read the event. After your app sends one event, read it
back with a project read key:

```bash
logbrew projects keys create "<project_id>" --kind read \
  --ingest-key-file "$HOME/.logbrew/setup-check.read" --json
export LOGBREW_TOKEN="$(< "$HOME/.logbrew/setup-check.read")"
logbrew read logs --since 1h --json
logbrew issues --since 1h --json
```

A read key reads 1 project and cannot send telemetry. Run `unset LOGBREW_TOKEN`
when you finish. [Read your events back](https://docs.logbrew.co/guides/verify-setup)
covers key kinds, empty results, and how to revoke the key.

To check your project setup and CLI connection before or after sending events, run:

```bash
logbrew doctor --project <project_id>
```

## Privacy Boundary

Automatic Gin telemetry keeps the framework name, normalized standard method,
matched route template, status code/class, duration, W3C trace IDs, sampled
flag, bounded Gin error count, and type-only panic metadata. Unmatched routes
use the fixed `<unmatched>` label instead of the concrete request path.

It does not capture request or response bodies, concrete URLs, query strings
other than the 3 campaign values, referrer paths, fragments, hosts, client IPs, user identity, cookies, authorization values,
arbitrary headers, raw `traceparent`, baggage, tracestate, error messages,
panic values, raw stack text, source lines, locals, or absolute frame paths.
Generated frames contain only basename, coordinates, bounded code identity, and an in-app flag that marks your main module's frames.
Custom metadata accepts primitive low-cardinality values and drops keys that
suggest authentication material, payloads, URLs, headers, queries, or raw
propagation.
