# logbrew

<p align="center">
  <img src="https://raw.githubusercontent.com/LogBrewCo/sdk/main/assets/brand/logbrew-logo-transparent-512.png" alt="LogBrew logo" width="96" height="96">
</p>

Public Go SDK for creating LogBrew event batches, validating them locally, and flushing them through a transport.

- Documentation: [Go guide](https://docs.logbrew.co/guides/go)
- Website: [logbrew.co](https://logbrew.co)
- Package: [pkg.go.dev](https://pkg.go.dev/github.com/LogBrewCo/sdk/go/logbrew)
- AI coding agents & MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability) | [Docs home](https://docs.logbrew.co/introduction)

## Install

The module requires Go 1.26.0 or newer. LogBrew Go modules support the Go
releases that still get security fixes, currently Go 1.26 and 1.27. If an
existing application's `go.mod` declares an older Go version, review its
compiler and deployment support policy and upgrade intentionally before
installing LogBrew. Automated setup must not silently raise an application's Go
version.

```bash
go get github.com/LogBrewCo/sdk/go/logbrew@latest
```

The explicit `@latest` query keeps copied setup snippets on the current public
module release. Run the same command to upgrade an existing requirement before
debugging an endpoint or transport failure.

Set `LOGBREW_SERVER_API_KEY` to a project-scoped server ingest key before
starting the app.

If you are automating setup, follow the same safe path as a person. Do not ask a
person to paste an ingest key, and do not treat a missing environment variable
as a reason to stop setup. First run `logbrew status --json`. When it reports
approved authentication, create a temporary project and key with the commands
below, continue without a dashboard handoff, and confirm authenticated
readback. Only stop for account authentication when the status command reports
that no approved authentication is available.

## Create a Project and Confirm Hosted Delivery

Use LogBrew CLI 0.1.32 or newer with approved account authentication to create
the project. This requires no dashboard sign-in. The destination key file must
not already exist. The CLI creates it with owner-only permissions and never
prints the one-time key or its file path. The shell flow below targets macOS
and Linux; the CLI stops before creating a project when it cannot confirm
owner-only storage for the one-time key.

```bash
logbrew status --json
install -d -m 700 "$HOME/.logbrew"

project_result="$(
  logbrew projects create go-service \
    --runtime go \
    --environment development \
    --ingest-key-file "$HOME/.logbrew/go-service.ingest" \
    --json
)"
export LOGBREW_PROJECT_ID="$(jq -er '.project.id' <<<"$project_result")"
unset project_result
export LOGBREW_SERVER_API_KEY="$(< "$HOME/.logbrew/go-service.ingest")"
```

Send one safe application-owned log through the hosted HTTP transport. The client reports itself as `logbrew-go` with the module version your build resolved; set `Config.SDKName` and `Config.SDKVersion` only to override that.

```go
package main

import (
  "fmt"
  "time"

  "github.com/LogBrewCo/sdk/go/logbrew"
)

func main() {
  transport, err := logbrew.NewHTTPTransport(logbrew.HTTPTransportConfig{})
  must(err)
  // An empty Config.APIKey reads LOGBREW_SERVER_API_KEY.
  client, err := logbrew.NewClient(logbrew.Config{})
  must(err)

  must(client.Log("evt_go_first_event", time.Now().UTC().Format(time.RFC3339Nano), logbrew.LogAttributes{
    Message: "go first event",
    Level:   "info",
    Logger:  "go-service",
  }))
  response, err := client.Shutdown(transport)
  must(err)
  fmt.Printf("hosted delivery accepted: %d\n", response.StatusCode)
}

func must(err error) {
  if err != nil {
    panic(err)
  }
}
```

Run the app, then check setup and read the same project through the
authenticated CLI session:

```bash
logbrew doctor --project "$LOGBREW_PROJECT_ID" --json
logbrew read logs --project "$LOGBREW_PROJECT_ID" \
  --search "go first event" \
  --since 1h \
  --json
```

A successful ingest response confirms submission. The authenticated read
confirms that the event is indexed for the same project. If you no longer need
the temporary project, archive it and remove its revoked one-time key file:

```bash
unset LOGBREW_SERVER_API_KEY
logbrew projects archive "$LOGBREW_PROJECT_ID" --yes --json
rm -f "$HOME/.logbrew/go-service.ingest"
unset LOGBREW_PROJECT_ID
```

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

## Local Preview Example

```go
package main

import (
  "encoding/json"
  "fmt"
  "os"
  "time"

  "github.com/LogBrewCo/sdk/go/logbrew"
)

func main() {
  client, err := logbrew.NewClient(logbrew.Config{
    APIKey:               "LOGBREW_API_KEY",
    DisableRuntimeContext: true, // Omit runtime context to keep this preview short.
  })
  if err != nil {
    panic(err)
  }

  now := func() string { return time.Now().UTC().Format(time.RFC3339Nano) }
  must(client.Release("evt_release_001", now(), logbrew.ReleaseAttributes{
    Version: "1.2.3",
    Commit:  "abc123def456",
    Notes:   "Public release marker",
  }))
  must(client.Environment("evt_environment_001", now(), logbrew.EnvironmentAttributes{
    Name:   "production",
    Region: "global",
  }))
  must(client.Issue("evt_issue_001", now(), logbrew.IssueAttributes{
    Title:   "Checkout timeout",
    Level:   "error",
    Message: "Request timed out after retry budget",
  }))
  must(client.Log("evt_log_001", now(), logbrew.LogAttributes{
    Message: "worker started",
    Level:   "info",
    Logger:  "job-runner",
  }))
  duration := 12.5
  must(client.Span("evt_span_001", now(), logbrew.SpanAttributes{
    Name:       "GET /health",
    TraceID:    "trace_001",
    SpanID:     "span_001",
    Status:     "ok",
    DurationMs: &duration,
  }))
  must(client.Action("evt_action_001", now(), logbrew.ActionAttributes{
    Name:   "deploy",
    Status: "success",
  }))

  payload, err := client.PreviewJSON()
  must(err)
  fmt.Println(payload)

  response, err := client.Shutdown(logbrew.AlwaysAcceptTransport())
  must(err)
  _ = json.NewEncoder(os.Stderr).Encode(map[string]any{
    "ok": true,
    "status": response.StatusCode,
    "attempts": response.Attempts,
    "events": 6,
  })
}

func must(err error) {
  if err != nil {
    panic(err)
  }
}
```

This example intentionally uses the in-memory `AlwaysAcceptTransport`. It makes
no network request and never proves hosted delivery or event visibility. Use a
clearly fake placeholder like `LOGBREW_API_KEY` only in local examples. Call
`Flush` or `Shutdown` to send queued events through a transport, and use
`PreviewJSON` when you want a stable local JSON preview before sending anything.
For production delivery and authenticated readback, use the hosted flow above.

## Shared Telemetry Context

`Config.Context` adds one versioned, typed context to every event. Event-level
`Context` fields merge on top: resource sections and tags merge by field, while
an event trace, session, or subject replaces the corresponding client section.
Inputs are validated and detached before queueing, so later caller mutation
cannot rewrite evidence that was already accepted. Use
`ValidateTelemetryContext` to preflight one value or `MergeTelemetryContexts`
to apply the client/event rules without queueing an event.

```go
client, err := logbrew.NewClient(logbrew.Config{
  APIKey: "LOGBREW_API_KEY",
  Context: &logbrew.TelemetryContext{
    SchemaVersion: 1,
    Resource: &logbrew.TelemetryResource{
      Service:    &logbrew.TelemetryNamedVersion{Name: "checkout-service", Version: "1.2.3"},
      Deployment: &logbrew.TelemetryDeployment{Environment: "production", Release: "checkout@1.2.3"},
      Application: &logbrew.TelemetryApplication{
        Name: "checkout-api", Version: "1.2.3", Build: "20260803.1",
      },
    },
    Tags: map[string]string{"region": "eu", "plan": "team"},
  },
})
must(err)

sampled := true
requestContext := &logbrew.TelemetryContext{
  SchemaVersion: 1,
  Trace: &logbrew.TelemetryTraceContext{
    TraceID: "4bf92f3577b34da6a3ce929d0e0e4736",
    SpanID:  "00f067aa0ba902b7",
    Sampled: &sampled,
  },
  Session: &logbrew.TelemetrySessionContext{ID: "session_01"},
  Subject: &logbrew.TelemetrySubjectContext{ID: "user_42", Kind: "user"},
  Tags:    map[string]string{"operation": "checkout"},
}
must(client.Log("evt_checkout", time.Now().UTC().Format(time.RFC3339Nano), logbrew.LogAttributes{
  Message: "checkout started",
  Level:   "info",
  Context: requestContext,
}))
```

By default the core client adds only `runtime` (`go` plus `runtime.Version()`),
the compiled OS family, and the compiled architecture beneath explicit caller
context. Set `DisableRuntimeContext: true` to disable those defaults without
dropping explicit context. The runtime probe does not inspect process
environment, machine names, network addresses, local account names, startup
arguments, working directories, files, cloud metadata, or application
configuration.

Session and subject IDs are app-owned opaque correlation values. Do not put
names, email addresses, authentication material, network addresses, or other
direct PII in them. Tags are capped at 32 low-cardinality string dimensions.
Every context string and ID is bounded, control characters are rejected, W3C
IDs are normalized, all-zero IDs are rejected, and empty resource sections
fail before queueing.

## Structured Issue Diagnostics

`IssueAttributes` accepts a typed exception identity, mechanism/handled state,
up to 32 structured frames, and up to 64 application-owned breadcrumbs. This
keeps issue details useful without embedding a raw Go stack string or an error
value:

```go
inApp := true
now := time.Now().UTC().Format(time.RFC3339Nano)
must(client.Issue("evt_checkout_failure", now, logbrew.IssueAttributes{
  Title:   "Checkout failed",
  Level:   "error",
  Message: "Inventory did not accept the reservation",
  Exception: &logbrew.IssueException{
    Type: "InventoryError",
    Mechanism: &logbrew.IssueExceptionMechanism{
      Type:    "checkout.reserve",
      Handled: true,
    },
  },
  StackFrames: []logbrew.IssueStackFrame{{
    Filename: "checkout.go",
    Line:     84,
    Column:   1,
    Function: "reserveInventory",
    Module:   "example.com/store/checkout",
    InApp:    &inApp,
  }},
  Breadcrumbs: []logbrew.IssueBreadcrumb{{
    Timestamp: now,
    Type:      "http",
    Category:  "inventory.request",
    Level:     "warning",
    Message:   "Inventory request completed",
    Data:      map[string]any{"status_code": 503, "attempt": 2},
  }},
  Evidence: &logbrew.IssueDiagnosticEvidence{
    LikelyRootCause: "The inventory provider exhausted its retry budget.",
    LikelyFixArea: &logbrew.IssueLikelyFixArea{
      File: "internal/inventory/reservation.go",
      Line: 84,
    },
    Impact: &logbrew.IssueImpactEvidence{
      FailedAction:       "checkout.submit",
      UserVisibleOutcome: "The order was not confirmed.",
    },
    RedactedFields: []string{"provider.message"},
  },
}))
```

Breadcrumbs are explicit and request-local; the core client does not keep a
process-global breadcrumb ring that could mix concurrent users or requests.
Attach oldest-to-newest history and set `BreadcrumbsTruncated` when older
entries were intentionally omitted. Data is limited to eight flat finite
primitive fields, and caller-owned slices/maps are detached before queueing.

`Evidence` carries only explicit application knowledge; the SDK does not infer
a root cause from errors or stack frames. LogBrew keeps the reported hypothesis
and likely fix area separate from observed runtime facts, while field-state
lists preserve missing, redacted, and truncated evidence for API, CLI,
dashboard, and agent consumers. Use repository-relative paths and do not place
authentication material, request bodies, personal data, or raw user input in
these fields. See the shared [issue evidence contract](../../README.md#diagnostic-evidence).

`CaptureIssueStackFrames()` snapshots the current goroutine in newest-first
order with basename-only filenames and bounded function/module identities. Call
it at the failure boundary (including inside a recovery defer) when the current
call stack is meaningful. It never captures source lines, locals, panic/error
values, or raw stack text. Explicit frames receive the same validation and
absolute filenames are reduced to basenames before queueing.

`CreateIssueExceptionChain()` follows standard `Unwrap() error` and
`Unwrap() []error` relationships without formatting either value. It emits a
bounded parent-first cause or aggregate graph, records redacted/missing message
and stack states, detects cycles, and validates entry zero against the legacy
exception and frames. Panic, Gin, and `net/http` helpers use this same contract
instead of emitting a weaker wrapper-only shape. See the shared
[exception-chain contract](../../README.md#exception-chains).

## High-Load Behavior

`NewClient` keeps the in-memory event queue bounded to 1,000 events by default. Set `Config.MaxQueueSize` when your service needs a larger or smaller local buffer. When the queue is full, LogBrew drops new events instead of blocking app logging or discarding already-buffered release/environment/request context. A crash report (an issue with level `fatal` or `critical`) is the exception: it removes the oldest queued event that is not a crash report and is not in a request being sent or retried, and reports it with reason `evicted_for_fatal`. When no such event exists, the crash report is dropped like any other event. Use `DroppedEvents()` for a local counter and `OnEventDropped` for an advisory callback:

```go
client, err := logbrew.NewClient(logbrew.Config{
  APIKey:       "LOGBREW_API_KEY",
  MaxRetries:   1,
  MaxQueueSize: 1000,
  OnEventDropped: func(drop logbrew.EventDrop) {
    fmt.Printf("dropped %s %s after %d total drops\n", drop.EventType, drop.EventID, drop.DroppedEvents)
  },
})
must(err)
```

`EventDrop` contains only `eventId`, `eventType`, `reason`, and the cumulative dropped count; it never includes event attributes, payloads, API keys, headers, or transport details. The advisory callback is panic-safe and cannot interrupt capture. `Flush` and `Shutdown` still preserve accepted events across retryable transport failures, and `DroppedEvents()` is not reset by a successful flush.

LogBrew sees these drops too. The next request body carries the per-reason counts since the last accepted report, such as `"client_report":{"report_id":"5f0c6a1e9b2d4c7a8e3f1b6d0a9c2e4f","dropped_events":{"queue_overflow":3}}`. The counts keep one `report_id` until a `2xx` response acknowledges a request that carried them, including a retry after a restart with persistent delivery, and LogBrew counts every resend of one report ID once. Drops recorded while a request is in flight wait for the next report. A report never sends a request of its own, is left out when nothing was dropped, lists at most 16 reasons, and caps each count at 1,000,000,000. With persistent delivery, counts not yet in a request survive a crash or restart inside the encrypted queue state: the client saves at once for a new drop reason and at most once a second during a drop burst, and again at shutdown. Unreadable saved counts are ignored, and a failed save never fails capture. Otherwise counts live in memory only, so they are lost when the process restarts. Saved counts add one field to the encrypted queue state while they exist; an earlier SDK version refuses such a store with `persistence_integrity_error` without changing it, and opens it again once the counts are reported.

## Automatic Delivery

Keep the existing manual behavior by using `NewClient`. To let a client own delivery, use `NewAutomaticClient` with one app-scoped transport:

```go
transport, err := logbrew.NewHTTPTransport(logbrew.HTTPTransportConfig{})
must(err)

client, err := logbrew.NewAutomaticClient(logbrew.Config{
  APIKey: "LOGBREW_API_KEY",
}, logbrew.AutomaticDeliveryConfig{
  Transport: transport,
})
must(err)
defer func() {
  _, _ = client.Shutdown(nil)
}()
```

Automatic delivery starts lazily after the first accepted event. It flushes every second or at 100 queued events by default, whichever happens first, so a single event is readable in about a second while bursts still share one request, while reusing the same bounded queue and serialized flush path. Override `FlushInterval` and `FlushThreshold` when needed. Retryable failures preserve one immutable failed prefix. Without a server directive, automatic delivery uses the existing immediate retry budget before capped equal-jitter scheduling from 100 milliseconds to five seconds. Later captures remain queued separately. For `408` and `5xx` responses, the standard HTTP transport honors one unambiguous RFC `Retry-After` delta-seconds or IMF-fixdate value without bypassing the client backoff floor, and clamps it to `RetryMaxDelay`. Malformed, duplicate, unsupported, or past values use the jittered client fallback instead of an immediate retry. A `429` with a `Retry-After` delay (seconds or HTTP date) or `code: "rate_limited"` in its body waits that long, from 1 second to 1 hour plus up to 10 percent jitter, then resends the same batch on its own; `RetryMaxDelay` does not shorten it. Authentication (`401`/`403`), quota (`402`, or `429` with `code: "usage_limit_exceeded"` or neither signal), and other non-retryable responses pause automatic delivery without dropping the queue. A paused delivery resends the same batch on its own as a probe: the first probe waits up to `RetryMaxDelay`, each failed probe doubles the wait up to 5 minutes (or `RetryMaxDelay` when it is longer), and the first accepted probe resumes normal delivery. Until then, `DeliveryHealth` reports the `paused` state and the reason in `LastOutcome`. A persistence pause waits for `ResumeDelivery`. Call `ResumeDelivery` to resume at once after you correct the cause.

`DeliveryHealth()` returns only fixed lifecycle state, queue/drop counts, in-flight/coalesced state, bounded backoff source/outcome/delay fields, and counters. Backoff diagnostics distinguish the selected client or server delay and invalid server directives, but never retain the header value or clock input. The snapshot never contains event content or identifiers, API keys, endpoints, headers, paths, hosts, response text, or arbitrary metadata. `Shutdown(nil)` stops scheduling and drains through the owned transport. If that final send fails, queued work remains available for a later explicit `Shutdown(nil)` retry, while new captures stay rejected. The client installs no signal, process, or exit hooks; the application remains responsible for calling shutdown and for configuring an HTTP timeout appropriate to its runtime. Go does not run deferred calls when `SIGTERM` or `Ctrl+C` ends the process, so a long-running service should catch them with `signal.NotifyContext`, stop its `http.Server` with `Shutdown`, then call `client.Shutdown(nil)`. The [Gin guide](gin/README.md#request-middleware) shows the full pattern.

### Encrypted restart persistence

`NewPersistentAutomaticClient` is an opt-in extension of the same automatic client. It durably encrypts the existing queue before capture returns, recovers events oldest first after restart, and stores the exact failed request prefix so a retry after restart uses byte-identical request data. Ordinary `NewClient` and `NewAutomaticClient` behavior remains memory-only.

```go
// Load the same 32-byte key from your application's secure configuration on every
// restart. Do not generate a new key for an existing directory.
persistenceKey := loadApplicationPersistenceKey()

client, err := logbrew.NewPersistentAutomaticClient(logbrew.Config{
  APIKey:       "LOGBREW_API_KEY",
  MaxQueueSize: 1000,
}, logbrew.AutomaticDeliveryConfig{
  Transport: transport,
}, logbrew.PersistentDeliveryConfig{
  Directory:      "/var/lib/checkout-api/logbrew",
  EncryptionKey:  persistenceKey,
  MaxStoredBytes: 4 * 1024 * 1024,
})
must(err)
```

Persistence uses standard-library AES-256-GCM with a fresh nonce for every rewrite. The 32-byte key stays caller-owned and is never persisted or logged. Event count remains bounded by `Config.MaxQueueSize`; serialized event bytes default to 4 MiB and can be configured up to 16 MiB. A crash report at either limit removes the oldest stored events that are not crash reports and are not in a request being sent or retried, in the same encrypted write that stores it, and only when that makes room; each removed event is reported with reason `evicted_for_fatal`. Queue state, failed request bytes, event IDs, and the SDK identity inside a frozen request are authenticated, encrypted, and bound to the dedicated store's ownership marker. Outside that ciphertext, only fixed filenames, the content-free ownership marker, and a content-free transaction digest remain visible. API keys, transport authentication values, endpoints, headers, PIDs, hosts, and configured paths are not stored.

The configured directory is canonicalized to a dedicated leaf and must support verifiable owner-only POSIX modes, regular-file identity, single-link checks, advisory exclusive locking, file sync, and directory sync. Unsupported filesystems fail with `persistence_unsupported`; there is no plaintext or weak-permission fallback. Symlinked store leaves, unexpected files, unsafe links, unauthenticated corruption, the wrong key, concurrent ownership, inherited post-fork ownership, and file replacement while a process owns the store fail closed before delivery. A clean `Shutdown(nil)` releases ownership. The client adds no process hooks, shutdown hooks, or extra delivery queue.

Event content remains application-controlled sensitive data even when encrypted. Keep the directory private, protect and rotate the key using an app-owned migration, and use a different dedicated directory per logical client. `PurgePersistentDelivery` is an explicit destructive recovery operation: it acquires exclusive ownership, rejects unknown paths, removes only recognized persistence files, resets the content-free ownership marker, and synchronizes the directory. It accepts any valid 32-byte key value because purge must remain possible after the old key is lost.

An accepted prefix is removed from restart recovery only after its replacement queue snapshot and parent directory are durable. A crash after the remote service accepts a request but before that local acknowledgement completes can still resend the encrypted prefix after restart; transports and event processing should therefore remain idempotent. No local design can atomically commit a remote response and a filesystem update.

A save that fails with `persistence_io_error` (for example, a full disk, a short write, or a file the SDK cannot create) fails only that operation, and persistent delivery continues. Before the error returns, the SDK completes or discards the interrupted write, so the stored files stay consistent. A capture that returns this error is not stored. Automatic delivery retries a failed request save with its normal backoff and does not pause. If LogBrew accepts a request but the SDK cannot save that result, the next flush saves it and does not send the request again. If the SDK cannot confirm whether an interrupted write completed, it returns `persistence_commit_error` and stops persistent delivery until the next restart, where recovery completes the write. Integrity, ownership, and key failures also stop persistent delivery.

The app and its local filesystem owner remain inside the trust boundary. Without an external monotonic authority, the SDK cannot distinguish restoration of an entire older but internally valid persistence directory from a normal restart. Protect or back up the directory as one unit, and purge it if owner-driven rollback is suspected.

## First Useful Telemetry

For a production Go service, the first useful LogBrew payload is usually a release marker, environment marker, one service log, one product action, one network milestone, one request duration metric, and one W3C-linked request span. That gives developers and AI assistants enough context to answer "what changed?", "where did this happen?", "what did the user do?", "which API call mattered?", and "which trace links the signals?" without installing a large instrumentation stack.

```bash
go run ./examples/first_useful_telemetry
```

The example uses a fake API key, emits a local `PreviewJSON` payload, and then flushes to `AlwaysAcceptTransport`. It keeps the SDK dependency-free, app-owned, and explicit: no global `net/http` patching, no request or response payload capture, no arbitrary header capture, and no query or hash text in route metadata. Use `NewHTTPTransport` only when you are ready to send to the hosted LogBrew intake.

## Support Ticket Drafts

Use `CreateSupportTicketDraft` to build the JSON body for a LogBrew support ticket. The helper validates the source and category, normalizes W3C trace IDs, redacts diagnostics, and returns a `SupportTicketDraft`. It sends nothing.

```go
draft, err := logbrew.CreateSupportTicketDraft(logbrew.SupportTicketDraftInput{
  Source:      "sdk",
  Category:    "ingest_failure",
  Title:       "Telemetry flush failed",
  Description: "Flush returned usage_limit_exceeded",
  ProjectID:   "proj_123",
  Environment: "production",
  Runtime:     "go1.26",
  Framework:   "net/http",
  SDKPackage:  "github.com/LogBrewCo/sdk/go/logbrew",
  SDKVersion:  "0.2.7",
  Release:     "checkout@1.2.3",
  TraceID:     "4bf92f3577b34da6a3ce929d0e0e4736",
  EventID:     "evt_checkout_flush",
  Diagnostics: map[string]any{
    "attemptCount": 2,
    "endpoint":    "https://api.example/ingest?debug=true",
    "localPath":   "<local-app-path>",
  },
})
if err != nil {
  panic(err)
}
_ = draft
```

Diagnostics are bounded to JSON-like values. Auth-like keys, cookies, tokens, URL origins, local paths, unsupported objects, and raw error messages are redacted or omitted before the draft is returned. To open the ticket, send it to `POST /api/support/tickets` or run `logbrew support create`. See [Report a problem](https://docs.logbrew.co/guides/report-a-problem).

## Metrics

Use `Metric` for explicit, application-owned measurements. LogBrew validates the metric name, kind, value, unit, temporality, and optional metadata before queueing the event:

```go
must(client.Metric("evt_metric_queue_depth", time.Now().UTC().Format(time.RFC3339Nano), logbrew.MetricAttributes{
  Name:        "queue.depth",
  Description: "Number of items waiting in the checkout queue.",
  Kind:        "gauge",
  Value:       42,
  Unit:        "{items}",
  Temporality: "instant",
  Metadata:    map[string]any{"service": "worker"},
}))
```

Supported metric kinds are `counter`, `gauge`, and `histogram`. Counters and histograms require `delta` or `cumulative` temporality and non-negative values; gauges require `instant` temporality and may be negative. An optional `Description` gives people and investigation tools the stable meaning of the measurement. Keep it generic, single-line, between 1 and 1,024 Unicode scalar values, and free of identifiers, personal data, or changing values. It is not a query dimension. Keep metadata low-cardinality and primitive. This SDK does not automatically collect runtime or framework metrics yet.

## Trace Context

Use the dependency-free W3C helpers when a Go service needs to continue incoming distributed trace context without taking an OpenTelemetry dependency:

```go
traceparent := "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
context, err := logbrew.ParseTraceparent(traceparent)
if err != nil {
  panic(err)
}

duration := 8.5
attributes, err := logbrew.SpanAttributesFromTraceparent(logbrew.TraceparentSpanInput{
  Traceparent: traceparent,
  Name:        "GET /health",
  SpanID:      "b7ad6b7169203331",
  Status:      "ok",
  DurationMs:  &duration,
  Metadata: map[string]any{
    "framework": "net/http",
    "sampled":   context.Sampled,
  },
})
if err != nil {
  panic(err)
}

must(client.Span("evt_request_span", time.Now().UTC().Format(time.RFC3339Nano), attributes))
outgoing, err := logbrew.CreateTraceparent(context.TraceID, attributes.SpanID, context.TraceFlags)
if err != nil {
  panic(err)
}
fmt.Println(outgoing)
```

`ParseTraceparent` validates W3C shape, rejects forbidden version `ff`, rejects all-zero trace/span IDs, normalizes IDs to lowercase, and exposes the sampled flag. `SpanAttributesFromTraceparent` returns LogBrew span attributes with `TraceID` from the incoming trace and `ParentSpanID` from the incoming parent span, while copying only primitive metadata values. `CreateTraceparent` emits a normalized outgoing `traceparent` from explicit IDs and defaults empty flags to sampled `01`.

For request-local correlation, use `NewTraceContext` and attach it with `ContextWithLogBrewTrace`. `LogBrewTraceFromContext` returns the active request trace. Prefer `LogContext`, `IssueContext`, `ActionContext`, and `MetricContext` for direct capture. They read the trace from the supplied Go context, attach it as first-class shared context, and retain primitive trace metadata for older readers. The existing `LogAttributesWithTrace`, `IssueAttributesWithTrace`, `ActionAttributesWithTrace`, and `MetricAttributesWithTrace` helpers remain available when an integration must prepare attributes before capture:

```go
trace, err := logbrew.NewTraceContext(logbrew.TraceContextInput{
  Traceparent: r.Header.Get("traceparent"),
})
if err != nil {
  // Treat malformed incoming propagation as non-fatal in request handlers.
  trace, err = logbrew.NewTraceContext(logbrew.TraceContextInput{})
}
if err != nil {
  panic(err)
}
r = r.WithContext(logbrew.ContextWithLogBrewTrace(r.Context(), trace))

must(client.LogContext(r.Context(), "evt_handler_log", time.Now().UTC().Format(time.RFC3339Nano), logbrew.LogAttributes{
  Message: "checkout handler reached",
  Level:   "info",
  Logger:  "checkout-service",
}))
```

When the supplied context has no LogBrew trace, these methods preserve the direct capture behavior and do not manufacture a causal link. The standard HTTP, Gin, OpenTelemetry, and worker integrations attach a real request, dependency, or job trace before application code runs.

## Request User and Breadcrumbs

The `net/http` handler, the Gin middleware, and the Asynq middleware give each request or job its own scope on the Go context. Set the user in that scope after your app knows who sent the request:

```go
mux.HandleFunc("POST /checkout", func(w http.ResponseWriter, r *http.Request) {
  if _, err := logbrew.SetLogBrewUser(r.Context(), logbrew.TelemetrySubjectContext{ID: "user_123", Kind: "user"}); err != nil {
    // The ID or kind is not valid. Telemetry continues without a user.
  }
  logger.InfoContext(r.Context(), "checkout started")
})
```

Use an opaque ID from your app, never an email address or a name. `Kind` is `user` or `anonymous`. The request span and every issue, log, and metric that the request sends after the call carry the user. Outside a scope, `SetLogBrewUser` does nothing and returns `false`, so the user of one request never reaches another request. To give your own middleware, worker, or command a scope, wrap its context with `ContextWithLogBrewScope`. Use `SpanAttributesWithUser` when you build spans yourself.

Each record that the slog handler writes inside a scope also becomes a breadcrumb. The breadcrumb keeps the level, the logger name, and the message, with control characters replaced and at most 512 characters. It does not keep the record attributes. An issue from the same request or job carries the newest 64 breadcrumbs and sets `breadcrumbsTruncated` when older ones were dropped. `IssueContext` and `IssueAttributesWithTrace` add the breadcrumbs when your issue has none.

## Campaign Attribution

The `net/http` handler and the Gin middleware record where each visit came from. They call `SetLogBrewRequestSource`, which reads `utm_source`, `utm_medium`, and `utm_campaign` from the request URL and the host name of the `Referer` header, if that site is not your own. These values become the `utm_source`, `utm_medium`, `utm_campaign`, and `referrer_domain` tags on the request span and on every issue, log, and metric of that request. It reads no other query value and no referrer path, and it skips values longer than 100 characters. Tags you set on an event win over these.

LogBrew analytics reads them as the `tag.utm_source` and `tag.referrer_domain` properties, so you can compare sign-ups by campaign or referring site.

## OpenTelemetry Bridge

If your Go app already installs OpenTelemetry, add the optional bridge module instead of changing the base SDK install:

```bash
go get github.com/LogBrewCo/sdk/go/logbrew/otel@latest
```

```go
import (
  logbrewotel "github.com/LogBrewCo/sdk/go/logbrew/otel"
  sdktrace "go.opentelemetry.io/otel/sdk/trace"
)

exporter, err := logbrewotel.NewSpanExporter(client, logbrewotel.SpanExporterConfig{
  EventIDPrefix: "checkout_otel",
  Metadata:      map[string]any{"service": "checkout-api"},
})
if err != nil {
  panic(err)
}
provider := sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(sdktrace.NewSimpleSpanProcessor(exporter)))
_ = provider
```

`TraceContextFromContext` and `TraceContextFromSpanContext` copy only valid OTel trace ID, span ID, and sampled flags into LogBrew child trace context. `NewSpanExporter` queues ended OTel spans as LogBrew span events with safe method/route/status, database, messaging, RPC, exception-type, span-kind, instrumentation-scope, and span-link summaries. A span that `RecordError` marked also sends one issue, with the user from the `user.id` attribute and breadcrumbs from the span events. `NewMetricExporter` sends OTel metrics. The bridge does not install global providers, retry, flush, or capture full URLs, headers, payloads, SQL statements, exception messages, baggage, tracestate, or raw propagation values. Keep using `client.Flush` or `client.Shutdown` with your app-owned transport. See the [OpenTelemetry bridge guide](./otel/README.md).

## Asynq Background Jobs

Install `github.com/LogBrewCo/sdk/go/logbrew/asynq@latest` for first-class
producer-to-worker trace propagation, enqueue/process spans, a duration
metric for each attempt, and terminal job issues plus unhandled panic evidence. The adapter preserves application-owned
Asynq options and headers while keeping task payloads, headers, and error
messages out of telemetry. See the [Asynq integration guide](./asynq/README.md).

## Gin Middleware

Gin applications can add the optional framework module without adding Gin to
the dependency-free core package:

```bash
go get github.com/LogBrewCo/sdk/go/logbrew/gin@latest
```

```go
import (
  logbrewgin "github.com/LogBrewCo/sdk/go/logbrew/gin"
  "github.com/gin-gonic/gin"
)

middleware, err := logbrewgin.NewMiddleware(logbrewgin.Config{
  Client:                   client,
  CaptureRequestMetrics:   true,
  CaptureServerErrorIssues: true,
  Metadata:                 map[string]any{"service": "checkout-api"},
})
if err != nil {
  panic(err)
}

router := gin.New()
router.Use(gin.Recovery(), middleware)
```

The middleware records matched Gin route templates, continues one valid W3C
`traceparent`, and makes the LogBrew trace available through the request
`context.Context`. It uses a fixed `<unmatched>` label instead of a concrete
404 path. Panics produce a generic type-only exception with mechanism/handled
state and bounded structured call frames, then are re-panicked so Gin's
existing recovery retains response ownership. Metrics and generic ordinary
5xx issues are opt-in. The adapter never captures bodies, concrete URLs, query
strings, hosts, IPs, user identity, cookies, authorization values, arbitrary
headers, raw propagation, error messages, panic values, raw stack text, source
lines, locals, or absolute frame paths, and it never owns transport or flush
behavior. See the [Gin module guide](gin/README.md) for the complete setup and
privacy contract.

`NewHTTPHandler` wraps an app-owned `net/http` handler, accepts exactly one valid W3C `traceparent`, creates one request span, optionally emits `http.server.duration`, and passes the active `TraceContext` to downstream code through `context.Context`. It uses the matched `http.ServeMux` pattern or an explicit `RouteTemplate`; when neither is available it records `/` instead of the raw request path. The outermost LogBrew wrapper owns nested instrumentation so the same request is emitted once. If the handler panics, LogBrew records one failed request span and one generic correlated issue with type-only exception identity, `net_http.middleware` mechanism, unhandled state, and bounded sanitized call frames, then re-panics with the original value. Ordinary 5xx responses remain span-only unless `NewHTTPHandlerWithOptions` receives `WithHTTPServerErrorIssues()`. `NewSlogHandler` wraps an app-owned `slog.Handler`, queues a LogBrew log, and adds `traceId` / `spanId` fields to the wrapped app log when the context contains a LogBrew trace:

```go
slogHandler, err := logbrew.NewSlogHandler(logbrew.SlogHandlerConfig{
  Client:  client,
  Wrapped: slog.NewJSONHandler(os.Stdout, nil),
  Logger:  "checkout-service",
})
if err != nil {
  panic(err)
}
logger := slog.New(slogHandler)

handler, err := logbrew.NewHTTPHandlerWithOptions(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
  logger.InfoContext(r.Context(), "checkout handler reached", slog.String("cartTier", "standard"))
  w.WriteHeader(http.StatusNoContent)
}), logbrew.HTTPHandlerConfig{
  Client:               client,
  RouteTemplate:        "/checkout/:cart_id",
  CaptureRequestMetric: true,
}, logbrew.WithHTTPServerErrorIssues())
if err != nil {
  panic(err)
}
http.Handle("/checkout/", handler)
```

The HTTP and slog helpers are dependency-free and explicit. The HTTP wrapper preserves cancellation/deadlines, `http.Flusher`, `http.Hijacker`, `http.Pusher`, `io.ReaderFrom`, and `http.ResponseController` unwrapping when the app writer supports them. It does not patch globals, add workers, buffer bodies, capture request or response bodies, capture arbitrary headers, capture panic messages or raw stack text, or use raw URLs, query strings, fragments, cookies, authentication values, IPs, user identity, hosts, or local paths. Structured panic frames contain basename, coordinates, bounded code identity, and an in-app flag only (true for your main module, false for the Go runtime, the standard library, LogBrew, and other dependencies), so LogBrew points at your code first; they exclude source, locals, values, and absolute paths. Custom or unknown HTTP methods are recorded as `OTHER`. Run `go run ./examples/http_trace_correlation` for a copyable local example where release, environment, slog, issue, request span, and request-duration metric events share the same W3C trace.

## Outbound `net/http` Client Spans

Use `NewHTTPClientTransport` when you want one outbound client span around app-owned `http.Client` calls:

```go
transport, err := logbrew.NewHTTPClientTransport(logbrew.HTTPClientTransportConfig{
  Client:        client,
  Base:          http.DefaultTransport,
  EventIDPrefix: "checkout_http",
  // Optional: finish successful spans when the response body reaches EOF or Close.
  // Always close response bodies in your app code.
  FinishSpanOnResponseBodyClose: true,
})
if err != nil {
  panic(err)
}

httpClient := &http.Client{Transport: transport}
request, err := http.NewRequestWithContext(
  r.Context(),
  http.MethodGet,
  "https://api.example.com/payments/123?coupon=summer",
  nil,
)
if err != nil {
  panic(err)
}
response, err := httpClient.Do(request)
```

The transport is an explicit app-owned wrapper; it never changes `http.DefaultTransport` or unrelated clients. A valid active LogBrew parent creates one child for each actual `RoundTrip`, and the request clone receives the matching W3C `traceparent`. With no valid parent, the original request goes directly to the selected transport without tracing work. Caller request headers and context remain unchanged, responses and errors keep their original identity, and capture failures are advisory. Direct duplicate registration returns the first wrapper; nested wrappers coalesce through the request context, and LogBrew delivery requests are excluded.

Place retry or redirect middleware outside this wrapper when each actual attempt should have its own child span. The fixed span metadata contains only method, normalized non-IP host when safe, status, duration, source, sampled state, real cancellation, and a bounded error class. It never stores scheme, port, path, query, fragment, full URL, headers, bodies or sizes, authentication material, cookies, baggage, tracestate, IP addresses, arbitrary metadata, error messages, stacks, or transport internals. `RouteTemplate`, `Metadata`, and `CapturePhaseTimings` remain in the config for source compatibility but are ignored and not retained. `FinishSpanOnResponseBodyClose` can defer capture while preserving body reads, writes, EOF, close, and errors. Run `go run ./examples/http_client_trace` for a local propagation and span-capture example.

## Dependency Spans

Use `DatabaseOperationWithLogBrewSpan`, `CacheOperationWithLogBrewSpan`, and `QueueOperationWithLogBrewSpan` around app-owned database, cache, or queue calls when you want request-to-dependency timing without driver monkeypatching:

```go
result, err := logbrew.DatabaseOperationWithLogBrewSpan(r.Context(), client, "select checkout", func(ctx context.Context) (string, error) {
  // Use ctx for your database call so logs inside the callback can share the child trace.
  return "order_123", nil
}, logbrew.DatabaseOperationConfig{
  System:            "postgresql",
  OperationKind:     "query",
  DatabaseName:      "orders",
  StatementTemplate: "SELECT * FROM orders WHERE id = ?",
  Metadata:          map[string]any{"service": "checkout"},
})
```

Each helper creates a child `TraceContext`, activates it for the callback, records one span, returns the original result, and re-raises the original error. If the callback panics, LogBrew records one failed span with type-only panic metadata, then re-panics with the original value. Metadata is primitive-only and intentionally drops SQL text, parameters, connection details, cache keys/values, commands, message bodies, broker URLs, headers, cookies, raw `traceparent` values, baggage, tracestate, panic messages, stacks, and auth-like fields. These helpers do not import or patch `database/sql`, Redis, Kafka, AMQP, or queue clients; future automatic coverage should live in explicit integration packages with separate dependency and privacy validation.

For app-owned queue clients, use `TraceparentSetter` to write exactly one outgoing W3C `traceparent`, `IncomingTraceparent` to continue one valid message trace while processing, and `LinkedTraceparents` or `SpanLinkSummary` values to summarize batch/fan-in relationships. Use `SpanLinkSummaryFromTraceparent` for message-carrier traceparents or `NewSpanLinkSummary` for explicit W3C trace/span IDs:

```go
headers := map[string]string{}
_, err = logbrew.QueueOperationWithLogBrewSpan(r.Context(), client, "publish checkout", func(ctx context.Context) (string, error) {
  // Send your Kafka/SQS/Pub/Sub/AMQP message here with headers["traceparent"].
  return "published", nil
}, logbrew.QueueOperationConfig{
  System:        "kafka",
  OperationKind: "publish",
  QueueName:     "checkout-events",
  TaskName:      "checkout.completed",
  TraceparentSetter: func(traceparent string) error {
    headers["traceparent"] = traceparent
    return nil
  },
})
if err != nil {
  panic(err)
}

messageCount := 2
_, err = logbrew.QueueOperationWithLogBrewSpan(context.Background(), client, "process checkout batch", func(ctx context.Context) (int, error) {
  // Logs emitted with ctx correlate to the message-processing child span.
  return 2, nil
}, logbrew.QueueOperationConfig{
  System:              "kafka",
  OperationKind:       "process",
  QueueName:           "checkout-events",
  MessageCount:        &messageCount,
  IncomingTraceparent: headers["traceparent"],
  LinkedTraceparents:  []string{headers["traceparent"]},
  LinkMetadata:        map[string]any{"relation": "batch_item"},
})
```

Malformed incoming or linked propagation is reported through `OnError` as a redacted diagnostic and skipped without interrupting app work. Span links are capped at eight and store only normalized trace ID, span ID, sampled flag, and primitive safe metadata.

For common `database/sql` calls, use `SQLQueryContextWithLogBrewSpan` and `SQLExecContextWithLogBrewSpan` with an app-owned `*sql.DB`, `*sql.Tx`, `*sql.Conn`, or prepared `*sql.Stmt`:

```go
rows, err := logbrew.SQLQueryContextWithLogBrewSpan(
  r.Context(),
  client,
  db,
  "lookup checkout order",
  "SELECT * FROM orders WHERE account_ref = ?",
  logbrew.DatabaseOperationConfig{
    System:       "postgresql",
    DatabaseName: "orders",
    Metadata:     map[string]any{"service": "checkout"},
  },
  accountRef,
)
_ = rows
_ = err
```

The SQL helpers keep the same explicit boundary as the generic database helper. LogBrew passes query text and args only to query-text runners such as `*sql.DB`, `*sql.Tx`, and `*sql.Conn`; prepared statement runners such as `*sql.Stmt` receive args only. The exported runner interfaces are `SQLQueryContextRunner`, `SQLExecContextRunner`, `SQLStatementQueryContextRunner`, and `SQLStatementExecContextRunner`. In both cases LogBrew activates a child trace for logs inside that call, records safe operation metadata, and captures `RowsAffected()` for successful exec results when the driver exposes it. It does not wrap or register drivers, does not alter app connection inputs, and does not capture query text, parameters, connection details, user names, result rows, exception messages, stacks, baggage, or tracestate. If you want a sanitized statement template in telemetry, pass your own placeholder-only `StatementTemplate`; LogBrew will not derive one from query text.

For transaction-level hierarchy, use `SQLTransactionWithLogBrewSpan` with an app-owned `*sql.DB` or `*sql.Conn`, then pass the callback context to SQL query/exec helpers so those child spans sit under the transaction span:

```go
result, err := logbrew.SQLTransactionWithLogBrewSpan(
  r.Context(),
  client,
  db,
  "checkout transaction",
  nil,
  func(txCtx context.Context, tx *sql.Tx) (string, error) {
    _, err := logbrew.SQLExecContextWithLogBrewSpan(
      txCtx,
      client,
      tx,
      "insert checkout order",
      "INSERT INTO orders(account_ref) VALUES (?)",
      logbrew.DatabaseOperationConfig{System: "postgresql", DatabaseName: "orders"},
      accountRef,
    )
    if err != nil {
      return "", err
    }
    return "committed", nil
  },
  logbrew.DatabaseOperationConfig{System: "postgresql", DatabaseName: "orders"},
)
_ = result
_ = err
```

The transaction helper begins through the app-owned `SQLBeginTxRunner`, commits when the callback succeeds, rolls back when the callback returns an error, rolls back before re-panicking when the callback panics, records a safe `dbTransactionOutcome`, and preserves the original callback, commit error, or panic. Rollback failures are reported through `OnError` with a redacted SDK diagnostic. It does not wrap drivers, register global SQL drivers, patch pools, capture SQL text, parameters, DSNs, connection details, result rows, exception messages, stacks, baggage, or tracestate.

## Agent-Readable Timelines

Use `CreateProductActionAttributes` and `CreateNetworkMilestoneAttributes` when your Go service already knows important product steps or API milestones. The helpers create normal `action` event attributes with primitive metadata that AI assistants can analyze across sessions without visual replay, global HTTP patching, payload capture, or header capture.

```go
context, err := logbrew.ParseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")
if err != nil {
  panic(err)
}

action, err := logbrew.CreateProductActionAttributes(logbrew.ProductActionInput{
  Name:          "checkout.started",
  SessionID:     "sess_checkout_123",
  TraceID:       context.TraceID,
  RouteTemplate: "/checkout/:step?email=user@example.com#pay",
  Screen:        "Checkout",
  Funnel:        "checkout",
  Step:          "started",
})
if err != nil {
  panic(err)
}
must(client.Action("evt_checkout_started", time.Now().UTC().Format(time.RFC3339Nano), action))

statusCode := 202
durationMs := 64.5
network, err := logbrew.CreateNetworkMilestoneAttributes(logbrew.NetworkMilestoneInput{
  RouteTemplate: "https://api.example.com/v1/payments/:id?debug=true#trace",
  Method:        "post",
  StatusCode:    &statusCode,
  DurationMs:    &durationMs,
  SessionID:     "sess_checkout_123",
  TraceID:       context.TraceID,
  Metadata:      map[string]any{"region": "global"},
})
if err != nil {
  panic(err)
}
must(client.Action("evt_payment_api", time.Now().UTC().Format(time.RFC3339Nano), network))
```

Route templates are stripped to path-only values before queueing, nested metadata is dropped, HTTP methods are normalized, and 4xx/5xx status codes default network milestone status to `failure`. The `examples/agent_timeline` package contains a focused preview of product and network milestones correlated by `sessionId` and W3C `traceId`; `examples/first_useful_telemetry` shows the same timeline signals alongside release, environment, log, metric, and span events; `examples/http_trace_correlation` shows request-local trace, slog, issue, request span, and duration metric correlation in a local `net/http` app.

## HTTP Delivery

Use `NewHTTPTransport` for real outbound delivery from server-side Go apps:

```go
transport, err := logbrew.NewHTTPTransport(logbrew.HTTPTransportConfig{
  Endpoint: logbrew.DefaultHTTPEndpoint,
  Headers: map[string]string{"x-logbrew-source": "go-worker"},
})
if err != nil {
  panic(err)
}

response, err := client.Flush(transport)
if err != nil {
  panic(err)
}
fmt.Println(response.StatusCode)
```

`HTTPTransport` uses Go's standard `net/http` client, posts JSON, passes the SDK key through the `authorization` header, supports custom endpoint/header/client/timeout settings, drains and closes response bodies, and maps client delivery failures into retryable `NetworkError(...)` values so `Client.Flush` can preserve queued events and retry. Inject a custom `*http.Client` when a service already owns proxy, TLS, or timeout settings.

The `examples` directory contains copyable snippets for creating a client, previewing queued JSON, sending through `HTTPTransport`, producing a first-useful telemetry payload, correlating `net/http` + `slog` signals, and using W3C trace propagation in your own Go service.
