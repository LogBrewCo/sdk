# logbrew-sdk

<p align="center">
  <img src="https://raw.githubusercontent.com/LogBrewCo/sdk/main/assets/brand/logbrew-logo-transparent-512.png" alt="LogBrew logo" width="96" height="96">
</p>

LogBrew Python SDK for error tracking, structured logging, distributed tracing, metrics, product analytics, and OpenTelemetry.

- Documentation: [Python guide](https://docs.logbrew.co/guides/python-logging), [Django guide](https://docs.logbrew.co/guides/django), [FastAPI guide](https://docs.logbrew.co/guides/fastapi), [Docs home](https://docs.logbrew.co/introduction), [setup guide](https://docs.logbrew.co/guides/verify-setup)
- Website: [logbrew.co](https://logbrew.co) (generous free tier, no card needed)
- AI coding agents & MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability)
- Package: [PyPI (logbrew-sdk)](https://pypi.org/project/logbrew-sdk/)

## Install

```bash
python3 -m pip install logbrew-sdk
```

`logbrew-sdk` requires Python 3.10 or newer.

If the service uses a supported web framework, install its integration rather
than rebuilding request hooks around the core client:

| Framework | Install | Setup |
| --- | --- | --- |
| Flask | `python3 -m pip install logbrew-flask` | [`init_logbrew(app)` and hosted trace guide](https://docs.logbrew.co/guides/flask) |
| FastAPI | `python3 -m pip install logbrew-fastapi` | [FastAPI package guide](https://github.com/LogBrewCo/sdk/tree/main/python/logbrew_fastapi) |
| Django | `python3 -m pip install logbrew-django` | [Django package guide](https://github.com/LogBrewCo/sdk/tree/main/python/logbrew_django) |

Each framework integration installs a compatible `logbrew-sdk` dependency and
owns the framework request lifecycle. Use this core package directly for
workers, framework-neutral services, or explicit app-owned instrumentation.

The package includes `py.typed`, public type aliases such as `ReleaseAttributes`, `SpanAttributes`, `MetricAttributes`, `TelemetryContext`, and `TraceparentContext`, and copyable examples for wiring LogBrew into your Python service. Keep the real key out of source. When you pass no `api_key`, the client reads the `LOGBREW_SERVER_API_KEY` environment variable. Use `preview_json()` when you want to inspect queued JSON before sending. The client reports itself as `logbrew-sdk` with the installed package version; pass `sdk_name` and `sdk_version` only to override that.

## Example

```python
from datetime import datetime, timezone
import json
import sys

from logbrew_sdk import LogBrewClient, RecordingTransport

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)

client.release(
    "evt_release_001",
    datetime.now(timezone.utc).isoformat(),
    {
        "version": "1.2.3",
        "commit": "abc123def456",
        "notes": "Public release marker",
    },
)
client.environment(
    "evt_environment_001",
    datetime.now(timezone.utc).isoformat(),
    {"name": "production", "region": "global"},
)
client.issue(
    "evt_issue_001",
    datetime.now(timezone.utc).isoformat(),
    {
        "title": "Checkout timeout",
        "level": "error",
        "message": "Request timed out after retry budget",
    },
)
client.log(
    "evt_log_001",
    datetime.now(timezone.utc).isoformat(),
    {"message": "worker started", "level": "info", "logger": "job-runner"},
)
client.span(
    "evt_span_001",
    datetime.now(timezone.utc).isoformat(),
    {
        "name": "GET /health",
        "traceId": "trace_001",
        "spanId": "span_001",
        "status": "ok",
        "durationMs": 12.5,
    },
)
client.action(
    "evt_action_001",
    datetime.now(timezone.utc).isoformat(),
    {"name": "deploy", "status": "success"},
)

print(client.preview_json())

transport = RecordingTransport.always_accept()
response = client.shutdown(transport)
print(
    json.dumps(
        {"ok": True, "status": response.status_code, "attempts": response.attempts, "events": 6}
    ),
    file=sys.stderr,
)
```

Use a clearly fake placeholder like `LOGBREW_API_KEY` in examples. Call `flush()` or `shutdown()` to send queued events through a transport, and use `preview_json()` when you want a stable local JSON preview before sending anything.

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

If you already have a project read key, export it as `LOGBREW_TOKEN` and skip
the `keys create` step. A read key reads 1 project and cannot send telemetry.
Run `unset LOGBREW_TOKEN` when you finish.
[Read your events back](https://docs.logbrew.co/guides/verify-setup) covers key
kinds, empty results, and how to revoke the key.

## Shared Telemetry Context

Give issues, logs, spans, actions, metrics, releases, and environments the same bounded identity and correlation data with the versioned `context` option. Python framework clients reuse the core client, so framework-generated and app-created events share one resource, deployment, session, subject, trace, and tag vocabulary.

Every client also reads three LogBrew variables: `LOGBREW_SERVICE_NAME` becomes `resource.service.name`, `LOGBREW_ENVIRONMENT` becomes `resource.deployment.environment`, and `LOGBREW_RELEASE` becomes `resource.deployment.release`. Explicit `context` fields win one by one. Blank values, values over 256 characters, and values with control characters are ignored.

```python
from datetime import datetime, timezone

from logbrew_sdk import LogBrewClient, TelemetryContext

shared_context: TelemetryContext = {
    "schemaVersion": 1,
    "resource": {
        "service": {"name": "checkout-worker", "version": "1.4.0"},
        "deployment": {
            "environment": "production",
            "release": "worker@1.4.0",
        },
        "framework": {"name": "celery", "version": "5.6"},
    },
    "session": {"id": "session_01"},
    "subject": {"id": "subject_01", "kind": "anonymous"},
    "tags": {"plan": "team", "region": "eu"},
}

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
    context=shared_context,
)

client.action(
    "evt_checkout_started",
    datetime.now(timezone.utc).isoformat(),
    {
        "name": "checkout.started",
        "status": "success",
        "context": {
            "schemaVersion": 1,
            "trace": {
                "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
                "spanId": "b7ad6b7169203331",
                "sampled": True,
            },
            "tags": {"funnel": "checkout"},
        },
    },
)
```

Client context is copied at creation and merged into every event. Event context can replace the current trace, session, or subject and can add or override individual resource fields and tags. Inputs are validated before queueing: unknown fields, all-zero trace identifiers, empty sections, oversized values, and more than 32 tags are rejected. The package exports `TelemetryContext` and its nested `Telemetry*` types for typed configuration.

By default, the core client adds only the Python implementation/version, operating-system name/release, and architecture beneath explicit caller context. It does not infer a user, service, application, session, location, or cloud identity, and it does not read application environment values. Set `capture_runtime_context=False` to disable these probes while preserving any explicit `context`:

```python
client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
    context={
        "schemaVersion": 1,
        "resource": {"service": {"name": "checkout-worker"}},
    },
    capture_runtime_context=False,
)
```

For span events, the span's required top-level `traceId`, `spanId`, and optional `parentSpanId` remain the canonical span identity. Shared `context.trace` correlates issues, logs, actions, metrics, releases, and environments that do not already carry a required span identity.

`subject.id` and `session.id` are app-owned correlation identifiers, not profile fields. Use opaque identifiers and never put names, email addresses, IP addresses, authentication values, free-form user input, or other personal data in context or tags. Capture only fields your application has deliberately approved, rotate anonymous identifiers according to your privacy policy, and keep tags low-cardinality.

## Issue Diagnostics

Use `create_issue_attributes_from_exception()` to attach structured exception identity and privacy-bounded traceback frames. The frame projection never sends traceback text, source code, local variables, or absolute paths:

```python
from datetime import datetime, timezone

from logbrew_sdk import IssueDiagnosticEvidence, create_issue_attributes_from_exception

evidence: IssueDiagnosticEvidence = {
    "likelyRootCause": "The payment provider exhausted its retry budget.",
    "likelyFixArea": {"file": "src/payments/gateway.py", "function": "charge_order", "line": 42},
    "impact": {
        "failedAction": "checkout.submit",
        "userVisibleOutcome": "The order was not confirmed.",
    },
    "redactedFields": ["provider.message"],
}

try:
    submit_checkout()
except CheckoutError as error:
    now = datetime.now(timezone.utc).isoformat()
    client.issue(
        "evt_checkout_failed",
        now,
        create_issue_attributes_from_exception(
            error,
            title="Checkout failed",
            mechanism="checkout.handler",
            handled=False,
            evidence=evidence,
            breadcrumbs=[
                {
                    "timestamp": now,
                    "category": "checkout.payment",
                    "level": "info",
                    "message": "Payment submission started",
                    "data": {"attempt": 2},
                }
            ],
        ),
    )
```

Structured frames are newest-first, capped at 32, and retain only a basename, line, column, and bounded function/module identity. The helper follows `__cause__`, unsuppressed `__context__`, and exception-group members into a bounded parent-first chain. Per-node frame and message availability is explicit, and cycles, unreadable accessors, or the eight-node cap set `truncated`. Set `include_stack_frames=False` when even that code identity is not appropriate. The default top-level issue message remains `str(error)` for compatibility and troubleshooting. Passing an explicitly redacted `message=` prevents the helper from reading any exception message, omits messages from every chain node, and marks each one `redacted`. Explicit breadcrumbs are oldest-to-newest, capped at 64, and accept at most eight flat primitive data fields per entry. Explicit breadcrumbs replace the automatic ones described below. FastAPI, Flask, Django, and Celery integrations reuse this same graph. See the shared [exception-chain contract](../../README.md#exception-chains).

`evidence` is explicit application knowledge, not an SDK inference. LogBrew labels `likelyRootCause` as a reported hypothesis and keeps `likelyFixArea` separate from observed frames. Field-state arrays preserve missing, redacted, and truncated evidence for API, CLI, dashboard, and agent consumers. Use repository-relative file paths and never put authentication material, request bodies, personal data, or raw user input in these fields. See the shared [issue evidence contract](../../README.md#diagnostic-evidence).

## Automatic Breadcrumbs

Every client records what led up to an error and attaches it to the next issue as ordered breadcrumbs:

- Standard-library `logging` records that pass their logger's level, as level, logger name, and message template. Arguments are never interpolated, so values passed to a logger, such as job arguments, stay out of breadcrumbs.
- Outbound requests through `http.client` (which backs `urllib`, `requests`, and `urllib3`), `httpx`, `httpx2`, and `aiohttp`, sync and async, as method, scheme, host, path, and status code. A request that fails before a response is an `error` breadcrumb. Query strings, fragments, user info, headers, and bodies are never recorded. LogBrew's own delivery requests are skipped.

Breadcrumbs recorded inside a request trace (framework middleware, or `use_logbrew_trace`) attach only to issues from that request. Breadcrumbs outside a request attach to issues outside a request, such as process crashes. Each scope keeps the newest 64 and marks the issue `breadcrumbsTruncated` when older ones were dropped. Add your own with `add_logbrew_breadcrumb({"category": "checkout", "message": "payment submitted"})`. Pass `breadcrumbs=False` to `LogBrewClient.create()` to keep that client's issues free of automatic breadcrumbs; the sources stay installed once any client turns them on.

## Request User (Frameworks and Traced Work)

Call `set_logbrew_user()` once you know who made the request, for example after authentication. Inside a framework request or `use_logbrew_trace()`, every later event of that trace carries `context.subject`:

```python
from logbrew_sdk import set_logbrew_user

set_logbrew_user(account.public_id)  # an opaque app-owned ID, not an email address or name
```

The ID stays with its own request trace, so it never reaches another request's events. Outside a request the call does nothing and returns `False`. Pass `kind="anonymous"` for visitors who have not signed in. IDs are 1 to 200 characters without control characters. LogBrew stores only the ID and kind; it never collects email addresses, names, or IP addresses for you.

## Campaign Attribution

The Django, Flask, and FastAPI integrations record where each visit came from. They call `set_logbrew_request_source()`, which reads `utm_source`, `utm_medium`, and `utm_campaign` from the request URL and the host name of the `Referer` header, if that site is not your own. These values become the `utm_source`, `utm_medium`, `utm_campaign`, and `referrer_domain` tags on the request span and on every issue and log of that request. The function reads no other query value and no referrer path, and it skips values longer than 100 characters. Tags you set in the client context or on an event win over these.

LogBrew analytics reads them as the `tag.utm_source` and `tag.referrer_domain` properties, so you can compare sign-ups by campaign or referring site.

## Process Crashes

Framework integrations report errors inside a request. To also report uncaught exceptions in scripts, workers, startup code, and background threads, install process error capture once:

```python
from logbrew_sdk import HttpTransport, LogBrewClient, install_process_error_capture

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
    transport=HttpTransport(),
)
install_process_error_capture(client)
```

It wraps `sys.excepthook` and `threading.excepthook`. Each crash becomes one unhandled issue with the exception type, structured frames, and chained causes from `create_issue_attributes_from_exception()`. A main-thread crash has level `critical` and mechanism `python.excepthook`. A thread crash has level `error` and mechanism `python.threading_excepthook`, because the process keeps running.

The previous hooks still run afterwards, so Python prints the traceback and exits as before. Before that, the SDK waits at most `flush_timeout_seconds` (default 2, maximum 30) for delivery. `KeyboardInterrupt` is not reported. `on_capture_error` receives capture or delivery failures and never changes the exit path. Only one capture can be installed per process; `uninstall()` puts the previous hooks back.

## Queue Pressure

`LogBrewClient` keeps a bounded in-memory queue so a transport outage or burst of logs cannot grow without limit. The default capacity is `10_000` events. Pass `max_queue_size` when a service needs a smaller or larger cap:

```python
client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
    max_queue_size=1000,
)
```

When the queue is full, LogBrew drops the new event and keeps existing queued context. A crash report (an issue with level `fatal` or `critical`) is the exception: it removes the oldest queued events that are not crash reports until it fits, so a burst of logs cannot push out the crash. It never removes events in a request body that is being sent or retried, and it removes nothing when that would not make room. This also applies to the persistent queue: the removed events are deleted from disk and the crash report is stored before capture returns, so it is still queued after a restart. Each drop has a reason: `queue_overflow` (event limit), `queue_bytes_overflow` (byte limit), `event_too_large` (one event cannot fit the queue or one request), or `evicted_for_fatal` (removed to make room for a crash report). Use `dropped_events()`, `dropped_events_by_reason()`, and the optional `on_event_dropped` callback for local diagnostics, then call `flush()` or `shutdown()` with your transport:

```python
client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
    on_event_dropped=lambda drop: print(drop.reason, drop.dropped_events),
)
if client.dropped_events() > 0:
    print({"pending": client.pending_events(), "dropped": client.dropped_events_by_reason()})
```

`EventDrop` holds only the event ID, event type, reason, and total drop count. The callback is advisory: LogBrew ignores its exceptions and skips nested drops it causes, so capture never fails because of it.

LogBrew sees these drops too. The next request body carries the per-reason counts since the last accepted report, such as `"client_report":{"report_id":"5f0c6a1e9b2d4c7a8e3f1b6d0a9c2e4f","dropped_events":{"queue_overflow":3}}`. The counts keep one `report_id` until a `2xx` response acknowledges a request that carried them, and LogBrew counts every resend of one report ID once, even when the resend carries different events. Drops recorded while a request is in flight wait for the next report. A report never sends a request of its own, is left out when nothing was dropped, lists at most 16 reasons, caps each count at 1,000,000,000, and fits inside `max_batch_bytes`. With `persistent_queue_directory`, counts not yet reported survive a crash or restart inside the encrypted queue store, and a report that was already sent keeps its `report_id`, so LogBrew still counts it once. The client saves at once for a new report or drop reason and at most once a second during a drop burst; unreadable saved counts are ignored, and a failed save never blocks capture. Without persistence, counts live in memory only and drops not yet reported are lost when the process restarts.

Queue size and drop counts do not reflect usage or billing. Run `logbrew usage` for those.

## Automatic Delivery

Pass an app-owned transport when you want the client to deliver retained events automatically. Automatic delivery starts lazily after the first accepted event, sends at 50 queued events or 1 second after the first queued event by default, so a single event is readable in about a second while bursts still share one request, and uses the same bounded queue and exact-prefix acknowledgement as explicit flushes:

```python
from datetime import datetime, timezone

from logbrew_sdk import HttpTransport, LogBrewClient

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
    transport=HttpTransport(),
)

client.log(
    "evt_worker_ready",
    datetime.now(timezone.utc).isoformat(),
    {"message": "worker ready", "level": "info", "logger": "checkout-api"},
)

health = client.delivery_health()
print({"state": health.lifecycle, "pending": health.pending_events})
client.shutdown()
```

Set `delivery_interval_seconds` and `delivery_queue_threshold` to tune the bounded wake policy. Set `automatic_delivery=False` to own a transport while keeping fully explicit delivery. A client created without a transport keeps the existing manual contract and still accepts `flush(transport)` and `shutdown(transport)`.

Only one daemon scheduler and one flush can be active for a client. Retryable network, 408, and server failures retain an immutable request prefix and use bounded jitter or a bounded `retry-after-ms` hint. A `429` with a `Retry-After` delay (seconds or HTTP date) or `code: "rate_limited"` waits that long, from 1 second to 1 hour plus up to 10 percent jitter, then resends the same batch on its own; health reports `retry_scheduled` meanwhile. Authentication, a `429` with `code: "usage_limit_exceeded"` or with neither signal, and other terminal responses pause automatic sends without dropping the queue. A paused delivery resends the same batch on its own as a probe every 150 to 300 seconds, and the first accepted probe resumes normal delivery; health reports `paused`, the pause class, and the time to the next probe in `retry_delay_ms`. A successful explicit `flush()` through the owned transport clears the pause at once. When the interpreter exits normally, an automatic-delivery client that was not shut down sends its pending events for at most 2 seconds, so an event captured just before exit is not lost. A forked child does not send its parent's queue. No signal, fork, or framework hook is installed; a hard kill or `os._exit()` skips the exit send, so call `shutdown()` at your graceful-shutdown boundary when you can.

`DeliveryHealthSnapshot` is immutable and contains only fixed lifecycle values, bounded counters, pending count/bytes, drop count, in-flight/coalesced state, pause class, and retry delay. It never contains event content or IDs, API keys, transport configuration, request/response data, status codes, exception text, or arbitrary metadata.

## First Useful Telemetry

For a new Python service, capture a small set of signals that explain what changed, where the service ran, what the user or job attempted, which outbound dependency mattered, how long it took, and how the request links to a distributed trace:

```python
from datetime import datetime, timezone
import logging

from logbrew_sdk import (
    LogBrewClient,
    LogBrewLoggingHandler,
    RecordingTransport,
    create_network_milestone_attributes,
    create_product_action_attributes,
    span_attributes_from_traceparent,
)

traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
trace_id = "4bf92f3577b34da6a3ce929d0e0e4736"
route_template = "/checkout/:cart_id"

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)
client.release(
    "evt_release_checkout_api",
    datetime.now(timezone.utc).isoformat(),
    {"version": "1.4.0", "commit": "abc123def456"},
)
client.environment(
    "evt_environment_checkout_api",
    datetime.now(timezone.utc).isoformat(),
    {"name": "production", "region": "us-east-1"},
)

logger = logging.getLogger("checkout-api")
logger.addHandler(LogBrewLoggingHandler(client, metadata={"service": "checkout-api"}))
logger.setLevel(logging.INFO)
logger.info("checkout request accepted", extra={"routeTemplate": route_template, "traceId": trace_id})

client.action(
    "evt_action_checkout_started",
    datetime.now(timezone.utc).isoformat(),
    create_product_action_attributes(
        {
            "name": "checkout started",
            "status": "running",
            "sessionId": "sess_checkout_123",
            "traceId": trace_id,
            "routeTemplate": route_template,
            "funnel": "checkout",
            "step": "payment",
        }
    ),
)
client.action(
    "evt_network_payment_authorized",
    datetime.now(timezone.utc).isoformat(),
    create_network_milestone_attributes(
        {
            "routeTemplate": "/payments/:payment_id",
            "method": "POST",
            "statusCode": 202,
            "durationMs": 43,
            "sessionId": "sess_checkout_123",
            "traceId": trace_id,
        }
    ),
)
client.metric(
    "evt_metric_checkout_duration",
    datetime.now(timezone.utc).isoformat(),
    {
        "name": "checkout.duration",
        "kind": "histogram",
        "value": 128,
        "unit": "ms",
        "temporality": "delta",
        "metadata": {"routeTemplate": route_template, "traceId": trace_id},
    },
)
client.span(
    "evt_span_checkout_request",
    datetime.now(timezone.utc).isoformat(),
    span_attributes_from_traceparent(
        traceparent,
        name="POST /checkout/:cart_id",
        span_id="b7ad6b7169203331",
        status="ok",
        duration_ms=17,
        metadata={"routeTemplate": route_template, "service": "checkout-api"},
    ),
)
client.shutdown(RecordingTransport.always_accept())
```

The packaged example prints a local JSON preview of this flow:

```bash
python -m logbrew_sdk.examples first-useful-telemetry
```

This path is intentionally app-owned. It uses Python's standard logging module, explicit W3C `traceparent` continuation, and explicit product, network, and metric helpers. It does not patch global HTTP clients, does not collect request or response bodies, does not capture arbitrary headers, and timeline helpers strip query strings and hashes from route templates.

## Support Ticket Drafts

Use `create_support_ticket_draft()` to build the body for a LogBrew support ticket. The helper validates the ticket fields, redacts diagnostics, and returns a dictionary. It sends nothing. To open the ticket, send it to `POST /api/support/tickets` or run `logbrew support create`. See [Report a problem](https://docs.logbrew.co/guides/report-a-problem).

```python
from logbrew_sdk import create_support_ticket_draft

draft = create_support_ticket_draft(
    source="sdk",
    category="sdk_install_failure",
    title="Python import fails after install",
    description="Wheel installs, but the app cannot import logbrew_sdk.",
    environment="production",
    runtime="python 3.13",
    framework="fastapi",
    sdk_package="logbrew-sdk",
    sdk_version="0.1.40",
    release="checkout-api@1.4.0",
    trace_id="4bf92f3577b34da6a3ce929d0e0e4736",
    diagnostics={
        "install_command": "python3 -m pip install logbrew-sdk",
        "endpoint": "https://api.example.com/v1/events?debug=true",
        "authorization": "Bearer hidden",
        "local_path": "/tmp/logbrew-example/service/app.py",
        "error": RuntimeError("private failure message"),
    },
)
```

The returned draft keeps only structured JSON-like diagnostics. Auth-like keys, cookies, tokens, URL origins, local paths, unsupported objects, and exception messages/stacks are redacted or omitted before the dictionary is returned.

## Metrics

Use `metric()` for explicit, application-owned measurements. LogBrew validates the metric name, kind, value, unit, temporality, and optional metadata before queueing the event:

```python
from datetime import datetime, timezone

from logbrew_sdk import LogBrewClient

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)

client.metric(
    "evt_metric_queue_depth",
    datetime.now(timezone.utc).isoformat(),
    {
        "name": "queue.depth",
        "description": "Number of items waiting in the checkout queue.",
        "kind": "gauge",
        "value": 42,
        "unit": "{items}",
        "temporality": "instant",
        "metadata": {"service": "worker"},
    },
)
```

Supported metric kinds are `counter`, `gauge`, and `histogram`. Counters and histograms require `delta` or `cumulative` temporality and non-negative values; gauges require `instant` temporality and may be negative. An optional `description` gives people and investigation tools the stable meaning of the measurement. Keep it generic, single-line, between 1 and 1,024 Unicode scalar values, and free of identifiers, personal data, or changing values. It is not a query dimension. Keep metadata low-cardinality and primitive. This SDK does not automatically collect runtime or framework metrics yet.

## Trace Context

Use the W3C helpers when a Python service needs to interoperate with distributed tracing headers:

```python
from logbrew_sdk import (
    create_logbrew_trace_context,
    create_traceparent_headers,
    parse_traceparent,
    span_attributes_from_trace_context,
    trace_metadata,
    use_logbrew_trace,
)

traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
context = parse_traceparent(traceparent)
trace = create_logbrew_trace_context(traceparent, span_id="b7ad6b7169203331")
attributes = span_attributes_from_trace_context(
    trace,
    name="GET /health",
    status="ok",
    duration_ms=12.5,
    metadata={"service": "checkout"},
)
headers = create_traceparent_headers(
    trace_id=attributes["traceId"],
    span_id=attributes["spanId"],
    trace_flags="01",
)
with use_logbrew_trace(trace):
    metadata = trace_metadata()
```

`parse_traceparent()` validates W3C shape, rejects all-zero trace/span IDs, normalizes IDs to lowercase, and exposes the sampled flag. `create_logbrew_trace_context()` creates the request-local `LogBrewTraceContext` used to correlate request spans, app-owned logs, issues, actions, metrics, and outgoing milestones with one safe set of IDs. `use_logbrew_trace()` makes that context available through `trace_metadata()` and `get_active_logbrew_trace()` during framework handler work, including async work that keeps Python `contextvars`. `create_traceparent_headers()` returns an explicit outbound carrier with only `traceparent` for app-owned HTTP clients. FastAPI and Django integrations use these helpers automatically for valid inbound `traceparent` headers and start a fresh W3C-shaped local trace when the header is missing or malformed. A fresh local trace is marked sampled, because the SDK records its spans, so its issues, logs, metrics, and outgoing `traceparent` headers carry `sampled: true`. A valid inbound header keeps its own sampled flag. The helpers do not patch HTTP clients or capture request payloads, headers, cookies, query strings, or the raw `traceparent` value.

If your app already installs OpenTelemetry, copy the active OTel parent into a LogBrew child context without adding an SDK dependency on OTel:

```python
from logbrew_sdk import (
    logbrew_trace_context_from_current_open_telemetry_span,
    span_attributes_from_trace_context,
    use_logbrew_trace,
)

trace = logbrew_trace_context_from_current_open_telemetry_span()
if trace is not None:
    with use_logbrew_trace(trace):
        attributes = span_attributes_from_trace_context(
            trace,
            name="checkout.otel_child",
            status="ok",
            metadata={"service": "checkout"},
        )
```

`logbrew_trace_context_from_current_open_telemetry_span()` returns `None` when OpenTelemetry is not installed or no valid current OTel span exists. It copies only the validated trace ID, parent span ID, and sampled flag into a fresh LogBrew child context. It does not install OTel, own exporters or processors, read attributes/events/links, ingest baggage or tracestate, serialize raw propagation metadata, patch clients, or capture payloads, headers, cookies, full URLs, query strings, or fragments.

If your app already owns an OpenTelemetry `TracerProvider`, register a LogBrew processor to convert ended `ReadableSpan` objects into queued LogBrew spans:

```python
from logbrew_sdk import HttpTransport, LogBrewClient, create_logbrew_open_telemetry_span_processor
from opentelemetry.sdk.trace import TracerProvider

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
    transport=HttpTransport(),
)
provider = TracerProvider()
provider.add_span_processor(
    create_logbrew_open_telemetry_span_processor(
        client=client,
        include_trace_summary=True,
        link_attribute_keys=["messaging.operation.name"],
        metadata={"service": "checkout"},
    )
)
# At process exit:
provider.shutdown()
client.shutdown()
```

If a framework accepts only an OpenTelemetry `SpanExporter`, use the exporter-compatible helper with your app-owned OTel processor:

```python
from logbrew_sdk import HttpTransport, LogBrewClient, create_logbrew_open_telemetry_span_exporter
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
    transport=HttpTransport(),
)
exporter = create_logbrew_open_telemetry_span_exporter(
    client=client,
    include_trace_summary=True,
    link_attribute_keys=["messaging.operation.name"],
    metadata={"service": "checkout"},
)
provider = TracerProvider()
provider.add_span_processor(BatchSpanProcessor(exporter))
# At process exit:
provider.shutdown()
client.shutdown()
```

The processor and exporter follow normal sampled-span behavior by default and can emit one synthetic `opentelemetry.trace:<root-name>` summary span on `force_flush()` or `shutdown()`. Detail spans copy a small safe allowlist such as service, environment, route, method, status code, span kind, instrumentation scope, dropped-count metadata, database, RPC, and messaging system names, type-only exception events, and up to eight span links. They keep both the current keys (`db.system.name`, `rpc.system.name`, `messaging.system.name`) and the older keys (`db.system`, `rpc.system`, `messaging.system`). Trace summaries include bounded exception event counts and type names so failed OTel traces stay searchable without sending exception messages or stacks. Link summaries retain only normalized trace ID, span ID, sampled state, and explicitly allowlisted primitive link metadata such as `messaging.operation.name`; sensitive keys such as message IDs, full URLs, headers, query strings, payloads, cookies, private auth values, DB statements, exception messages, and stacks stay blocked. Additional OTel attributes require explicit allowlists. These helpers do not add an OTel dependency to default LogBrew installs, own your provider/exporter pipeline, serialize baggage or tracestate, patch clients, or capture request/response bodies.

Span payloads may include up to eight privacy-bounded event summaries through `events` or helper-level `span_events`, and up to eight privacy-bounded `links` for batch, fan-in, retry, or queue relationships. Each event summary has a required `name`, optional timezone-aware `timestamp`, and primitive-only `metadata`; each link summary has W3C-shaped `traceId` and `spanId`, optional `sampled`, and primitive-only `metadata`. LogBrew drops nested objects and helper deny-listed key names so milestones and related-span links can improve trace timelines without sending payloads, headers, query parameters, cache keys, queue messages, exception messages, stack traces, or raw propagation data. Dependency helpers add one automatic type-only `exception` event when the wrapped operation fails.

## Outbound HTTP Client Spans

Use `urlopen_with_logbrew_span()` when you want one dependency-free outbound HTTP client span around an app-owned `urllib.request` call:

```python
from datetime import datetime, timezone
from urllib.request import Request

from logbrew_sdk import LogBrewClient, urlopen_with_logbrew_span

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)

response = urlopen_with_logbrew_span(
    Request("https://api.example.com/payments/123?coupon=summer", method="GET"),
    client=client,
    event_id="evt_payment_lookup",
    timestamp=datetime.now(timezone.utc).isoformat(),
    route_template="/payments/:payment_id",
    metadata={"service": "checkout-api"},
)
```

The helper clones the caller request, writes exactly one normalized W3C `traceparent`, runs the opener under a child `LogBrewTraceContext`, queues one span with method, query-free route, status, duration, primitive metadata, and type-only failure metadata, then returns the original response or re-raises the original HTTP/network error. Telemetry capture failures are reportable through `on_capture_error` and do not replace the app-owned HTTP result. It does not patch `urllib`, does not capture request or response payloads, and does not store headers, cookies, query strings, fragments, exception messages, baggage, tracestate, or raw propagation values.

For apps that use `requests`, use `requests_request_with_logbrew_span()` with your own `requests.Session` or request callable. LogBrew does not add `requests` as a dependency and does not monkeypatch the library:

```python
from datetime import datetime, timezone
import requests

from logbrew_sdk import LogBrewClient, requests_request_with_logbrew_span

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)
session = requests.Session()

response = requests_request_with_logbrew_span(
    "POST",
    "https://api.example.com/payments/123?coupon=summer",
    client=client,
    event_id="evt_payment_submit",
    timestamp=datetime.now(timezone.utc).isoformat(),
    session=session,
    timeout=3.5,
    headers={"x-caller": "checkout-api"},
    json={"amount": 42},
    route_template="/payments/:payment_id",
    metadata={"service": "checkout-api"},
)
```

The `requests` helper clones caller headers, replaces any caller-supplied `traceparent` with one normalized child header, runs the request under that child trace context, queues one sanitized dependency span, and returns the original `requests.Response` or re-raises the original exception. It records method, route template, status code, duration, sampled flag, primitive metadata, and type-only failure metadata. It does not capture payloads, response bodies, headers, cookies, full URLs, query strings, fragments, exception messages, baggage, tracestate, or raw propagation values.

If most calls go through one app-owned `requests.Session`, install reversible per-session instrumentation once instead of wrapping every call:

```python
import requests

from logbrew_sdk import LogBrewClient, instrument_requests_session_with_logbrew_spans

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)
session = requests.Session()
instrumentation = instrument_requests_session_with_logbrew_spans(
    session,
    client=client,
    route_template_resolver=lambda method, url: "/payments/:payment_id",
    metadata={"service": "checkout-api"},
)

response = session.post(
    "https://api.example.com/payments/123?coupon=summer",
    timeout=3.5,
    json={"amount": 42},
)
instrumentation.uninstall()
```

The session helper returns a `LogBrewRequestsSessionInstrumentation` handle. It wraps only the session instance you pass, returns the existing handle on duplicate install, restores the original `request` method with `uninstall()`, generates safe event IDs by default, and preserves the same traceparent injection, failure, and privacy behavior as `requests_request_with_logbrew_span()`. It does not patch the global `requests` module, create sessions, install dependencies, capture payloads, capture headers, capture full URLs or queries, or open support tickets.

For apps that use `httpx`, use `httpx_request_with_logbrew_span()` for sync calls or `async_httpx_request_with_logbrew_span()` for async calls. LogBrew does not add `httpx` as a dependency and does not patch `httpx.Client`, `httpx.AsyncClient`, or transports:

```python
from datetime import datetime, timezone
import httpx

from logbrew_sdk import (
    LogBrewClient,
    async_httpx_request_with_logbrew_span,
    httpx_request_with_logbrew_span,
)

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)

with httpx.Client() as session:
    response = httpx_request_with_logbrew_span(
        "POST",
        "https://api.example.com/payments/123?coupon=summer",
        client=client,
        event_id="evt_payment_submit",
        timestamp=datetime.now(timezone.utc).isoformat(),
        session=session,
        timeout=3.5,
        headers={"x-caller": "checkout-api"},
        json={"amount": 42},
        route_template="/payments/:payment_id",
        metadata={"service": "checkout-api"},
    )

async def submit_payment(async_session: httpx.AsyncClient) -> httpx.Response:
    return await async_httpx_request_with_logbrew_span(
        "POST",
        "https://api.example.com/payments/123?coupon=summer",
        client=client,
        event_id="evt_payment_submit_async",
        timestamp=datetime.now(timezone.utc).isoformat(),
        session=async_session,
        timeout=3.5,
        route_template="/payments/:payment_id",
        metadata={"service": "checkout-api"},
    )
```

The `httpx` helpers follow the same privacy and failure behavior as the `requests` helper: cloned caller headers, exactly one normalized child `traceparent`, active child trace context during the call or awaited call, sanitized dependency span capture, original response/error preservation, type-only failure metadata, and optional `on_capture_error` reporting for telemetry failures. They do not capture payloads, response bodies, headers, cookies, full URLs, query strings, fragments, exception messages, baggage, tracestate, or raw propagation values.

For shared app-owned `httpx.Client` or `httpx.AsyncClient` instances, use the reversible client instrumentation:

```python
import httpx

from logbrew_sdk import LogBrewClient, instrument_httpx_client_with_logbrew_spans

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)

with httpx.Client() as session:
    instrumentation = instrument_httpx_client_with_logbrew_spans(
        session,
        client=client,
        route_template_resolver=lambda method, url: "/payments/:payment_id",
        metadata={"service": "checkout-api"},
    )
    response = session.post(
        "https://api.example.com/payments/123?coupon=summer",
        timeout=3.5,
        json={"amount": 42},
    )
    instrumentation.uninstall()
```

The `httpx` helper returns a `LogBrewHttpxClientInstrumentation` handle. It wraps only the provided sync or async client instance, puts the original `request` method back with `uninstall()`, and keeps the same type-only failure metadata and sanitized route/status/duration span behavior as the explicit helpers. It does not patch `httpx.Client`, `httpx.AsyncClient`, transports, request hooks, response hooks, payloads, headers, full URLs, query strings, baggage, tracestate, or raw propagation metadata.

For apps that use `aiohttp`, use `aiohttp_request_with_logbrew_span()` for one explicit async request, or install reversible instrumentation on one app-owned `aiohttp.ClientSession`:

```python
import aiohttp

from logbrew_sdk import LogBrewClient, instrument_aiohttp_client_session_with_logbrew_spans

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)

async def submit_payment() -> int:
    async with aiohttp.ClientSession() as session:
        instrumentation = instrument_aiohttp_client_session_with_logbrew_spans(
            session,
            client=client,
            route_template_resolver=lambda method, url: "/payments/:payment_id",
            metadata={"service": "checkout-api"},
        )
        try:
            async with session.post(
                "https://api.example.com/payments/123?coupon=summer",
                timeout=3.5,
                json={"amount": 42},
            ) as response:
                return response.status
        finally:
            instrumentation.uninstall()
```

The `aiohttp` helpers add no `aiohttp` dependency to LogBrew. They write one normalized child `traceparent`, keep the child trace active during the awaited request, queue one sanitized dependency span, and return the original response or re-raise the original exception. `instrument_aiohttp_client_session_with_logbrew_spans()` returns a `LogBrewAiohttpClientSessionInstrumentation` handle. The handle wraps only the provided session instance, returns the existing handle on duplicate install, and puts the original `_request` coroutine back with `uninstall()`. It does not patch `aiohttp.ClientSession` globally, add `TraceConfig`, own sessions/connectors, capture payloads, response bodies, headers, cookies, full URLs, query strings, fragments, exception messages, baggage, tracestate, or raw propagation values.

For Requests, HTTPX, and aiohttp, `uninstall()` restores the original method only if LogBrew's wrapper is still installed. If your application replaces that method afterward, removal preserves the replacement. Uninstall and reinstall instrumentation to capture calls through the new method.

## Database Operation Spans

Use `database_operation_with_logbrew_span()` for sync database calls and `async_database_operation_with_logbrew_span()` for async calls when you want one app-owned DB span without installing or patching a database driver:

```python
from datetime import datetime, timezone

from logbrew_sdk import LogBrewClient, database_operation_with_logbrew_span

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)

result = database_operation_with_logbrew_span(
    "SELECT checkout_order",
    client=client,
    event_id="evt_checkout_db_query",
    timestamp=datetime.now(timezone.utc).isoformat(),
    operation=lambda: session.execute("SELECT * FROM checkout_order WHERE id = ?", [cart_id]),
    system="postgresql",
    db_name="checkout",
    statement_template="SELECT * FROM checkout_order WHERE id = ?",
    row_count_from_result=lambda rows: rows.rowcount,
    metadata={"service": "checkout-api"},
    span_events=[
        {"name": "db.cursor.ready", "metadata": {"poolSlot": 2}},
    ],
)
```

The helper activates a child `LogBrewTraceContext` while your callable runs, queues one span named from the DB system and operation, preserves the original result or exception, and reports telemetry capture failures through `on_capture_error` without replacing the database result. Metadata is intentionally bounded to primitive caller metadata, `dbSystem`, `dbOperation`, optional `dbName`, optional `statementTemplate`, optional non-negative `rowCount`, sampled state, optional bounded span events, and exception type. It does not monkeypatch SQLAlchemy or DB-API drivers, does not open support tickets, and does not capture SQL parameters, result rows, connection strings, network addresses, sensitive configuration values, payloads, baggage, tracestate, stack traces, or exception messages.

### DB-API Connection Spans

Use `connect_dbapi_connection_with_logbrew_spans()` when your app controls a Python DB-API connect callable and you want one sanitized connect span plus cursor execution spans. If your app already has an open connection, use `instrument_dbapi_connection_with_logbrew_spans()` to wrap only that connection:

```python
import sqlite3

from logbrew_sdk import LogBrewClient, connect_dbapi_connection_with_logbrew_spans

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)

db = connect_dbapi_connection_with_logbrew_spans(
    sqlite3.connect,
    connect_args=(":memory:",),
    client=client,
    system="sqlite",
    db_name="checkout",
    trace_fetch_methods=True,
    metadata={"service": "checkout-api"},
)

cursor = db.cursor()
cursor.execute("SELECT id FROM checkout_order WHERE id = ?", (order_id,))
rows = cursor.fetchall()

raw_connection = db.uninstall()
```

The helper traces the caller-supplied connect callable, then keeps connection ownership with your app, wraps cursors returned by `cursor()`, and supports `execute(...)`, `executemany(...)`, `callproc(...)`, transaction `commit()` and `rollback()`, plus common connection shortcut `execute(...)` and `executemany(...)` calls. Fetch spans for `fetchone()`, `fetchmany(...)`, and `fetchall()` are opt-in through `trace_fetch_methods=True` because high-volume row-reading loops can be noisy. The wrapper derives only the connect, SQL verb, fetch, transaction, or procedure label, records `framework=dbapi`, `dbMethod`, optional caller `dbName`, optional non-negative row count, active child trace IDs, sampled state, and type-only errors. It does not patch DB-API modules, driver classes, or connect functions, and does not capture connect arguments, SQL text, bind values, result rows, connection URLs, network addresses, user names, baggage, tracestate, stack traces, or exception messages. Call `uninstall()` to stop future spans and get the original connection back.

### SQLAlchemy Engine Spans

Use `instrument_sqlalchemy_engine_with_logbrew_spans()` when your app already uses SQLAlchemy and you want one safe span per cursor execution from a caller-owned engine:

```python
from sqlalchemy import create_engine, text

from logbrew_sdk import LogBrewClient, instrument_sqlalchemy_engine_with_logbrew_spans

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)
engine = create_engine("sqlite:///:memory:")

instrumentation = instrument_sqlalchemy_engine_with_logbrew_spans(
    engine,
    client=client,
    db_name="checkout",
    metadata={"service": "checkout-api"},
)

with engine.begin() as connection:
    connection.execute(text("SELECT 1"))

instrumentation.uninstall()
```

The helper imports SQLAlchemy only when you opt in, attaches listeners only to the engine you pass, returns the existing instrumentation on duplicate calls, activates a child trace while SQLAlchemy executes the statement, and removes listeners with `uninstall()`. For async SQLAlchemy engines, pass the owned `async_engine.sync_engine`. Captured metadata is bounded to primitive caller metadata, `framework=sqlalchemy`, `dbSystem`, `dbOperation`, optional `dbName`, optional non-negative `rowCount`, sampled state, and exception type. It does not patch global SQLAlchemy factories, wrap sessions, capture raw SQL, SQL parameters, connection URLs, hosts, usernames, result rows, baggage, tracestate, stack traces, or exception messages.

## Cache Operation Spans

Use `cache_operation_with_logbrew_span()` for sync cache calls and `async_cache_operation_with_logbrew_span()` for async calls when you want one app-owned cache span without installing or patching Redis, memcached, Django cache, or Flask cache clients:

```python
from datetime import datetime, timezone

from logbrew_sdk import LogBrewClient, cache_operation_with_logbrew_span

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)

profile = cache_operation_with_logbrew_span(
    "GET profile",
    client=client,
    event_id="evt_checkout_profile_cache_get",
    timestamp=datetime.now(timezone.utc).isoformat(),
    operation=lambda: redis_client.get(profile_cache_key),
    system="redis",
    cache_name="profiles",
    cache_hit=True,
    item_count=1,
    metadata={"service": "checkout-api"},
    span_events=[
        {"name": "cache.lookup", "metadata": {"cacheTier": "primary"}},
    ],
)
```

The helper activates a child `LogBrewTraceContext` while your callable runs, queues one span named from the cache system and operation, preserves the original result or exception, and reports telemetry capture failures through `on_capture_error` without replacing the cache result. Metadata is intentionally bounded to primitive caller metadata, `cacheSystem`, `cacheOperation`, optional `cacheName`, optional hit state, optional non-negative item size/count, sampled state, optional bounded span events, and exception type. It drops key-like metadata fields and does not monkeypatch cache clients, open support tickets, capture cache keys, values, commands, payloads, headers, cookies, network addresses, baggage, tracestate, stack traces, or exception messages.

### Django Cache Spans

Use `instrument_django_cache_with_logbrew_spans()` when your app already owns a Django cache object and you want one span per supported cache method on that object:

```python
from django.core.cache import cache

from logbrew_sdk import LogBrewClient, instrument_django_cache_with_logbrew_spans

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)

instrumentation = instrument_django_cache_with_logbrew_spans(
    cache,
    client=client,
    cache_name="profiles",
    metadata={"service": "checkout-api"},
)

cache.set(profile_cache_key, profile, timeout=60)
profile = cache.get(profile_cache_key)
instrumentation.uninstall()
```

The helper returns a `LogBrewDjangoCacheInstrumentation` handle, does not add Django as a LogBrew dependency, and does not patch Django globally. It wraps only the cache object you pass, returns the existing instrumentation on duplicate calls, activates a child trace around supported `get`, `get_many`, `set`, `set_many`, `add`, `delete`, `delete_many`, and `clear` calls, derives hit state and item count/size when safely knowable, and puts the original methods back with `uninstall()`. It does not read Django settings, capture cache keys, values, timeout/version arguments, backend locations, hosts, ports, arbitrary command text, response payloads, baggage, tracestate, stack traces, or exception messages.

### Flask-Caching Spans

Use `instrument_flask_cache_with_logbrew_spans()` when your app already owns a Flask-Caching `Cache` object and you want one span per supported cache method on that object:

```python
from flask import Flask
from flask_caching import Cache

from logbrew_sdk import LogBrewClient, instrument_flask_cache_with_logbrew_spans

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)

app = Flask(__name__)
app.config["CACHE_TYPE"] = "SimpleCache"
cache = Cache(app)
instrumentation = instrument_flask_cache_with_logbrew_spans(
    cache,
    client=client,
    cache_name="profiles",
    metadata={"service": "checkout-api"},
)

cache.set(profile_cache_key, profile, timeout=60)
profile = cache.get(profile_cache_key)
instrumentation.uninstall()
```

The helper returns a `LogBrewFlaskCacheInstrumentation` handle, does not add Flask or Flask-Caching as LogBrew dependencies, and does not patch Flask-Caching globally. It wraps only the cache object you pass, returns the existing instrumentation on duplicate calls, activates a child trace around supported `get`, `get_many`, `set`, `set_many`, `add`, `delete`, `delete_many`, and `clear` calls, derives hit state and item count/size when safely knowable, and puts the original methods back with `uninstall()`. It does not capture cache keys, values, timeout arguments, key prefixes, backend locations, hosts, ports, arbitrary command text, response payloads, baggage, tracestate, stack traces, or exception messages.

### Pymemcache Client Spans

Use `instrument_pymemcache_client_with_logbrew_spans()` when your app already owns a `pymemcache` style client and you want safe spans for calls made through that one object:

```python
from pymemcache.client.base import Client

from logbrew_sdk import LogBrewClient, instrument_pymemcache_client_with_logbrew_spans

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)
cache_client = Client(("localhost", 11211))

instrumentation = instrument_pymemcache_client_with_logbrew_spans(
    cache_client,
    client=client,
    cache_name="profiles",
    metadata={"service": "checkout-api"},
)

profile = cache_client.get(profile_cache_key, default=None)
cache_client.set(profile_cache_key, profile, expire=60)
instrumentation.uninstall()
```

The helper returns a `LogBrewPymemcacheInstrumentation` handle, does not add `pymemcache` as a LogBrew dependency, and does not patch pymemcache classes globally. It wraps only the client object you pass, returns the existing instrumentation on duplicate calls, activates a child trace around supported `get`, `get_many`, `get_multi`, `gets`, `gets_many`, `set`, `set_many`, `set_multi`, `add`, `replace`, `append`, `prepend`, `cas`, `delete`, `delete_many`, `incr`, `decr`, `touch`, `stats`, `version`, `flush_all`, and `quit` calls, derives hit state and item count/size when safely knowable, and puts the original methods back with `uninstall()`. It does not capture cache keys, values, expiration or noreply arguments, backend locations, hosts, ports, arbitrary command text, response payloads, baggage, tracestate, stack traces, or exception messages.

### Redis Client Spans

Use `instrument_redis_client_with_logbrew_spans()` when your app already owns a `redis-py` style client and you want safe spans for calls that go through that one client's `execute_command` method:

```python
import redis

from logbrew_sdk import LogBrewClient, instrument_redis_client_with_logbrew_spans

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)
redis_client = redis.Redis.from_url("redis://localhost:6379/0")

instrumentation = instrument_redis_client_with_logbrew_spans(
    redis_client,
    client=client,
    cache_name="profiles",
    trace_pipelines=True,  # opt in when Redis pipeline execute timing matters
    metadata={"service": "checkout-api"},
)

profile = redis_client.get(profile_cache_key)
pipeline_results = redis_client.pipeline().get(profile_cache_key).set(profile_cache_key, "fresh").execute()
instrumentation.uninstall()
```

The helper does not add `redis` as a LogBrew dependency and does not patch Redis classes globally. It wraps only the client instance you pass, returns the existing instrumentation on duplicate calls, activates a child trace during sync or async `execute_command` work, derives command name, read/write/delete kind, cache hit, result count, and byte size when safely knowable from the result, and reinstates the original method with `uninstall()`. With `trace_pipelines=True`, it also wraps pipelines returned by that client instance and records one sanitized `redis PIPELINE` span around `execute()`, including only pipeline length and capped operation names such as `GET,SET`. It does not capture Redis keys, values, command arguments, pipeline arguments, connection URLs, network endpoints, ports, usernames, arbitrary command text, response payloads, baggage, tracestate, stack traces, or exception messages.

## Queue Operation Spans

Use `queue_operation_with_logbrew_span()` for sync queue calls and `async_queue_operation_with_logbrew_span()` for async calls when you want one app-owned publish/process span without installing or patching Celery, RQ, Dramatiq, or broker clients:

```python
from datetime import datetime, timezone

from logbrew_sdk import LogBrewClient, queue_operation_with_logbrew_span

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)

queued = queue_operation_with_logbrew_span(
    "publish checkout.email",
    client=client,
    event_id="evt_checkout_email_publish",
    timestamp=datetime.now(timezone.utc).isoformat(),
    operation=lambda: celery_task.apply_async(args=[order_id]),
    system="celery",
    operation_kind="publish",
    queue_name="email",
    task_name="checkout.email",
    message_count=1,
    metadata={"service": "checkout-worker"},
    span_events=[
        {"name": "queue.publish.confirmed", "metadata": {"brokerPartition": 4}},
    ],
)
```

The helper activates a child `LogBrewTraceContext` while your callable runs, queues one span named from the queue system and operation, preserves the original result or exception, and reports telemetry capture failures through `on_capture_error` without replacing the queue result. Publish-like kinds (`enqueue`, `publish`, `send`), `receive`, and process-like kinds (`consume`, `perform`, `process`) also produce stable `queue.publish`, `queue.receive`, or `queue.process` trace operations; custom kinds keep their queue metadata without inventing a trace operation. Metadata is intentionally bounded to primitive caller metadata, `queueSystem`, `queueOperation`, optional operation kind, optional queue/task names, optional non-negative message count/attempt, sampled state, optional bounded span events, and exception type. It drops message-like metadata fields and does not monkeypatch queue frameworks, write broker metadata, open support tickets, capture job arguments, message bodies, headers, cookies, broker URLs, baggage, tracestate, stack traces, or exception messages.

### Automatic RQ spans

Install the RQ extra to connect enqueue and worker execution automatically:

```bash
pip install "logbrew-sdk[rq]"
```

Instrument each producer queue instance before enqueueing jobs:

```python
from logbrew_sdk import HttpTransport, LogBrewClient, instrument_rq_queue_with_logbrew_spans

producer = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
    transport=HttpTransport(),
)
queue_instrumentation = instrument_rq_queue_with_logbrew_spans(
    queue,
    client=producer,
    metadata={"service": "checkout-api"},
)
queue.enqueue(checkout_email_task, order_id)
producer.shutdown()
```

Instrument each worker instance before `work()`. The factory must create a fresh client and transport inside the job process; never return a producer or parent-process client.

```python
from logbrew_sdk import (
    HttpTransport,
    LogBrewClient,
    instrument_rq_worker_processes_with_logbrew,
)

def worker_client():
    return LogBrewClient.create(
        api_key="LOGBREW_API_KEY",
        transport=HttpTransport(),
        automatic_delivery=False,
    )

worker_instrumentation = instrument_rq_worker_processes_with_logbrew(
    worker,
    client_factory=worker_client,
    logger_names=["checkout.jobs"],
    metadata={"service": "checkout-worker"},
)
worker.work()
```

This creates one `queue.publish` span and one linked `queue.process` span per attempt. Logs from the explicitly named application loggers inherit the worker span. A terminal unhandled failure adds one linked issue with exception type and bounded structured stack frames; retried attempts stay spans rather than duplicate issues. The SDK stores only its reserved W3C trace carrier and enqueue time in RQ job metadata; it does not capture arguments, keyword arguments, job IDs, results, descriptions, exception messages, or raw traceback text. Capture failures are fail-open. Installation is instance-scoped, idempotent, and reversible with `uninstall()` after work drains.

`Queue`, the default fork-based `Worker`, and `SimpleWorker` are supported on RQ 2.x. `SpawnWorker` is not instrumented because RQ recreates it in a separate interpreter; use `Worker` or `SimpleWorker` instead.

For caller-owned or unsupported worker flows, use `rq_operation_with_logbrew_span()` to derive safe `func_name` and `origin` metadata without installing RQ or patching classes globally:

```python
from datetime import datetime, timezone

from logbrew_sdk import LogBrewClient, rq_operation_with_logbrew_span

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)

job = queue.create_job(checkout_email_task, args=[order_id])
queued = rq_operation_with_logbrew_span(
    client=client,
    event_id="evt_checkout_email_rq_publish",
    timestamp=datetime.now(timezone.utc).isoformat(),
    job=job,
    operation=lambda: queue.enqueue_job(job),
    operation_kind="publish",
    metadata={"service": "checkout-worker"},
)
```

The manual helper records one `rq` queue span using explicit caller control. It reads only string-like `job.func_name` and `job.origin` by default, lets you override queue/task names, accepts the same bounded `span_events` option as the generic queue helper, and avoids job args, kwargs, descriptions, broker metadata writes, global worker patching, baggage, and tracestate.

### Automatic Dramatiq spans

Install the Dramatiq extra, then instrument each broker instance in the process that owns it:

```bash
pip install "logbrew-sdk[dramatiq]"
```

```python
import dramatiq
from dramatiq.brokers.redis import RedisBroker

from logbrew_sdk import (
    HttpTransport,
    LogBrewClient,
    instrument_dramatiq_broker_with_logbrew_spans,
)

broker = RedisBroker()
dramatiq.set_broker(broker)
client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
    transport=HttpTransport(),
)
instrumentation = instrument_dramatiq_broker_with_logbrew_spans(
    broker,
    client=client,
    logger_names=["checkout.jobs"],
    metadata={"service": "checkout-worker"},
)
# Call client.shutdown() at graceful process shutdown to drain pending events.
```

Call the helper in producer and worker processes with the client owned by that process. Each initial enqueue creates one `queue.publish` span. Each worker attempt creates one `queue.process` span; delayed retries continue from the preceding attempt without adding a second publish span. Logs from the explicitly selected application loggers inherit the worker span. A terminal unhandled failure creates one linked issue with the exception type and bounded structured frames. Explicit `dramatiq.Retry` and exceptions declared through the actor's `throws` option remain span-only.

The instrumentation stores only a reserved bounded W3C trace carrier and enqueue time in message options. It never reads or records actor arguments, keyword arguments, results, message IDs, broker URLs, exception messages, or raw traceback text. Capture failures are fail-open. Installation is broker-scoped, idempotent, and reversible with `uninstall()` after active work drains. The integration supports Dramatiq 2.x and respects the broker's existing `Retries` middleware when deciding whether a failure is terminal.

### Automatic ARQ spans

Install the ARQ extra and instrument the exact producer pool and worker instances your application owns:

```bash
pip install "logbrew-sdk[arq]"
```

```python
from logbrew_sdk import (
    instrument_arq_pool_with_logbrew_spans,
    instrument_arq_worker_with_logbrew_spans,
)

producer_instrumentation = instrument_arq_pool_with_logbrew_spans(
    redis_pool,
    client=producer_client,
)
worker_instrumentation = instrument_arq_worker_with_logbrew_spans(
    worker,
    client=worker_client,
    logger_names=["my_app.jobs"],
)
```

Install worker instrumentation after `create_worker(...)`, once every function is registered. Configure the producer and worker separately when they run in different processes. Each enqueue creates one `queue.publish` span. Each instrumented task attempt creates one `queue.process` span, linked to the publish span when its producer carrier is readable. Application logs emitted through the selected logger names inherit the active worker trace. Unexpected task exceptions, including `JobExecutionFailed`, create one unhandled `arq.job` issue with bounded structured frames. `Retry` and `RetryJob` remain span-only while the worker permits retries; with `retry_jobs=False`, they create terminal issues. Intentional cancellation remains span-only.

Failed jobs that never reach a task also produce a span and a linked issue. This includes unknown functions, expired or unreadable jobs, exhausted attempts, and exceptions escaping the start hook. Their metadata contains `queueFailureStage: before_execution`; duration measures the observed pre-execution work, not task execution. Task name, attempt, and queue wait are included only when available. Capture works even when ARQ result retention is disabled. A pre-start abort produces only an error span. The adapter preserves application codecs and ARQ result bytes and does not duplicate evidence when ARQ retries result serialization. Missing producer context creates an independent trace, never a link inferred from another active request.

For a cancelled task, LogBrew waits for the worker's outcome before finalizing its span. It observes ARQ's typed worker exception through a passive logging filter, without copying log messages or arguments, changing logger levels, or suppressing output. Result serialization provides a second observation path. A confirmed timeout creates a `TimeoutError` issue and error span, with the cancellation cause and available task frames. Ordinary cancellation remains span-only. The task span is finalized before the first configured post-job hook, or when `run_job` exits if no such hook runs. Metadata records `queueCancellationOutcome: observed` when the worker outcome is available. If neither path provides an outcome, for example when worker errors are disabled and result retention is off, it records `queueCancellationOutcome: unavailable` and the observed `CancelledError`; it does not invent a timeout cause. LogBrew never changes ARQ retention or retry settings to obtain evidence.

The carrier is an internal `_logbrew_trace` key in ARQ's serialized job dictionary. LogBrew calls the configured job serializer and deserializer, or ARQ's pickle defaults when neither is set. Custom codecs such as JSON must preserve that additional dictionary key for producer/worker correlation. If a serializer rejects the carrier, LogBrew reports the failure through `on_capture_error` and retries serialization with the original dictionary so the job can still run. A codec that drops or rejects the carrier cannot provide a producer link; the worker starts its own trace. Serialization callbacks must be side-effect-free because this fallback can call them twice. The SDK never records job IDs, arguments, keyword arguments, results, exception messages, Redis addresses, or raw tracebacks.

Configured `on_job_end` and `after_job_end` hooks each create a separate span with `queueHook` identifying the callback. These spans follow the task trace when it is available, otherwise the known producer context. Selected application logs inside a hook link to that hook's span. A hook exception creates an `arq.hook` issue with its own source frames, `hookState: failure`, and `queueFailureStage: after_execution`, without relabeling the task result as failed. ARQ does not retry exceptions escaping these hooks, so even `Retry` and `RetryJob` produce hook issues. Hook cancellation remains span-only. The adapter preserves callback return values, exceptions, ordering, and result storage. Register hooks before installing instrumentation. After replacing a hook, uninstall and reinstall instrumentation to capture the replacement.

Both instrumentation objects are idempotent per instance and provide `uninstall()`. Removal is rejected while an enqueue or job is running. Enqueue cancellation records an error span with its exception type and preserves the original cancellation.

### Automatic Celery spans

Install the same Python package with its Celery extra when you want producer and worker spans without wrapping each task call:

```bash
pip install "logbrew-sdk[celery]"
```

```python
from celery import Celery

from logbrew_sdk import (
    HttpTransport,
    LogBrewClient,
    instrument_celery_app_with_logbrew_spans,
)

app = Celery("checkout")
client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)
transport = HttpTransport()

celery_instrumentation = instrument_celery_app_with_logbrew_spans(
    app,
    client=client,
    metadata={"service": "checkout-worker"},
)

# Existing delay(), apply_async(), and app.send_task() calls keep their behavior.
send_receipt.delay(order_id)

# Flush on your normal batch/graceful-shutdown path, after worker tasks drain.
celery_instrumentation.uninstall()
client.shutdown(transport)
```

The integration wraps only the supplied app instance's `send_task` method and filters worker signal callbacks to tasks owned by that exact app. Duplicate installation returns the existing handle, and `uninstall()` puts the original app method back and removes only LogBrew's receivers. Uninstall fails clearly while owned tasks are still running so an active task trace is never silently detached.

For a prefork worker, register child-process ownership in the module Celery imports before the pool starts:

```python
from celery import Celery

from logbrew_sdk import (
    HttpTransport,
    LogBrewClient,
    instrument_celery_worker_processes_with_logbrew,
)

worker_app = Celery("checkout-worker")

worker_lifecycle = instrument_celery_worker_processes_with_logbrew(
    worker_app,
    client_factory=lambda: LogBrewClient.create(
        api_key="LOGBREW_API_KEY",
        max_retries=2,
    ),
    transport_factory=HttpTransport,
    metadata={"service": "checkout-worker"},
)
```

For crash-safe worker delivery, install the optional crypto provider with `pip install "logbrew-sdk[celery,persistence]"`, then opt in to one encrypted local queue per Celery pool slot. Create a dedicated owner-only root before the worker starts, load a 32-byte key from your application's key-management service, and derive the slot inside `client_factory`, after Celery has forked the child:

```python
import os
from pathlib import Path

from logbrew_sdk import celery_worker_persistent_queue_directory

queue_root = Path(os.environ["LOGBREW_QUEUE_ROOT"]).resolve()
queue_root.mkdir(mode=0o700, parents=True, exist_ok=True)


def create_worker_client() -> LogBrewClient:
    persistence_key = bytes.fromhex(os.environ["LOGBREW_PERSISTENCE_KEY_HEX"])
    return LogBrewClient.create(
        max_retries=2,
        persistent_queue_directory=celery_worker_persistent_queue_directory(queue_root),
        persistent_queue_encryption_key=persistence_key,
    )
```

Persistence is disabled by default, so memory-only clients do not load the optional crypto package. Encrypted persistence requires a supported POSIX filesystem with owner and link metadata. It uses AES-256-GCM with a unique nonce per write and authenticates the queue schema, SDK identity, sequence, compact event bytes, stable local record ID, accepted prefix, and admitted high-water mark. Missing sole, interior, or trailing records, a wrong key, tamper, unsafe permissions, hard links, replacement, or concurrent ownership fail closed with content-free errors.

The caller owns the encryption key lifecycle. LogBrew never writes or logs the key and has no silent plaintext fallback or built-in key rotation. Keep the same key until a queue is drained or explicitly purged; rotating it while encrypted records remain makes that queue intentionally unreadable. Existing unencrypted queue directories are rejected. Drain and remove those directories with the build that created them before enabling encrypted persistence.

Compatibility between SDK versions: the encrypted queue state gains saved drop counts (`logbrew-sdk` 0.1.24 and later) and, after a crash report evicts older events, a queued-event count only while they exist. A drained queue returns to the original state shape. Versions 0.1.23 and earlier refuse a queue that holds either with `persistence_integrity_error`, without changing it or losing queued events; the queue opens again after a current version drains it. Current versions ignore and keep optional state that a later version adds, and still reject a state that lacks a required field.

Completed admission stores encrypted compact event JSON before returning, and replacement children for the same Celery slot replay the oldest records first. The database never retains plaintext event content, API keys, endpoints, headers, process IDs, machine identity, worker names, or local paths. Filesystem observers can still see the queue directory, encrypted file size, row count, and write timing, so keep the root on app-owned protected storage and include it in your data-retention policy.

The default bounds are 10,000 events, 4 MiB of compact event JSON, 100 events per request, and 256 KiB per request. Override them with `max_queue_size`, `max_queue_bytes`, `max_batch_events`, and `max_batch_bytes`. New records are dropped when either queue bound is full; a record that cannot fit one request is also dropped. `dropped_events()`, `dropped_events_by_reason()`, `pending_events()`, and `pending_event_bytes()` expose local pressure without reading event content. `flush()` and `shutdown()` acknowledge only accepted prefixes, reuse an identical body for retries, and leave failed or later records for the next owner. `TransportResponse.batches` and `accepted_events` report aggregate progress when one flush requires multiple requests.

Use `recover_pending_events()` to revalidate authenticated state explicitly and `purge_pending_events()` only for an explicit local data-deletion action. Both fail while delivery or shutdown is active. The `events` property remains available for compatibility but returns a detached decrypted snapshot; mutating it never changes the queue. A hard exit cannot run Python finalizers, so durability comes from each completed admission transaction, not from `atexit` or a terminal signal callback. Delivery remains at least once: the service should use stable public event IDs to make a replay harmless.

The factories run once in each worker child after fork, and only when Celery's current worker app is the supplied app, so the parent never shares a client, queue, transport, or connection state with its children. On graceful `worker_process_shutdown`, LogBrew first removes that child's task receivers and then sends its retained queue through the child-owned transport. Duplicate init/shutdown signals are idempotent, active tasks defer delivery instead of losing their spans, and configured client retries reuse the exact serialized batch. Signal-path failures are reduced to generic `on_capture_error` notifications and never replace Celery task results.

Use a separate producer-owned Celery app with `instrument_celery_app_with_logbrew_spans()` when the producer and prefork worker run in different processes. Direct app instrumentation and worker-process lifecycle ownership cannot be mixed on the same app instance. Without `persistent_queue_directory`, delivery is limited to retries that complete during graceful Celery process shutdown. Billiard exits prefork children without running Python `atexit`; enable the persistent queue when committed events must survive an exhausted retry, hard kill, or native process crash.

Each brokered task gets a producer span and a worker span connected by one W3C `traceparent`. The worker span keeps its trace active during task code and records bounded task name, routing key, zero-based retry attempt, task state, queue wait, duration, sampled state, and exception type. An unexpected final task failure also records exactly one `error` issue correlated to that worker span with first-class exception type, `celery.task` mechanism, and unhandled state. Retry attempts, non-failure control states, and exception types declared through Celery's `task.throws` remain span-only so expected control flow does not create issue noise. Failure issue titles and messages contain only the bounded task name and exception type.

The integration copies caller headers before adding `traceparent` and `logbrew-enqueued-at-ms`, so the caller's mapping is unchanged. It never captures or serializes task IDs, arguments, keyword arguments, results, message bodies, existing headers, broker URLs, exchanges, worker machine names, exception messages, stack traces, baggage, or tracestate. Instrumentation and telemetry-capture failures are reported through `on_capture_error` and do not replace Celery results or exceptions. Under queue pressure, an unexpected-failure issue is admitted before its worker span so the actionable signal has priority; all events still follow `LogBrewClient.max_queue_size`. Inspect `dropped_events()` and flush in bounded batches instead of deriving hosted usage locally.

Use the explicit helper below instead when you need per-call opt-in control, eager-mode producer spans, or custom instrumentation around a queue operation that does not pass through this app's `send_task` method.

For Celery tasks, use `celery_operation_with_logbrew_span()` when you want safe task and queue metadata without registering Celery signals or patching `apply_async`. To connect producer and worker spans, create an explicit W3C carrier with `create_celery_trace_headers()` and pass it to your own `apply_async(...)` call:

```python
from datetime import datetime, timezone

from logbrew_sdk import (
    LogBrewClient,
    celery_operation_with_logbrew_span,
    create_celery_trace_headers,
)

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)

queued = celery_operation_with_logbrew_span(
    client=client,
    event_id="evt_checkout_receipt_celery_publish",
    timestamp=datetime.now(timezone.utc).isoformat(),
    task=send_receipt_task,
    operation=lambda: send_receipt_task.apply_async(
        args=[order_id],
        headers=create_celery_trace_headers(),
    ),
    operation_kind="publish",
    queue_name="receipts",
    metadata={"service": "checkout-worker"},
)
```

On the worker side, pass the task object as usual. If `task.request.headers` contains a valid `traceparent`, the helper uses it as the upstream parent for the processing span. You can also extract the parent yourself with `logbrew_trace_context_from_celery_headers(task.request.headers)` and pass it as `trace=...` when you need explicit control.

The Celery helper reads only string-like `task.name`, an optional routing key from `task.request.delivery_info`, and a valid W3C `traceparent` from app-owned task headers. `create_celery_trace_headers()` writes only one `traceparent` key; it does not write baggage, tracestate, arbitrary headers, task args, kwargs, broker URLs, or payload data. The helper still avoids signal registration, global patching, hidden header mutation, task IDs, request-header capture, exception messages, and stack traces.

## Agent-Readable Timelines

Use `create_product_action_attributes()` and `create_network_milestone_attributes()` when your service already knows important product steps or API milestones. The helpers create normal `action` event attributes with primitive metadata that AI assistants can analyze across sessions without visual replay, global HTTP patching, payload capture, or header capture.

```python
from datetime import datetime, timezone

from logbrew_sdk import (
    LogBrewClient,
    create_network_milestone_attributes,
    create_product_action_attributes,
)

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)

client.action(
    "evt_checkout_submit",
    datetime.now(timezone.utc).isoformat(),
    create_product_action_attributes(
        {
            "name": "checkout.submit",
            "status": "running",
            "sessionId": "sess_123",
            "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
            "routeTemplate": "/checkout/:step",
            "funnel": "checkout",
            "step": "submit",
            "metadata": {"service": "checkout"},
        }
    ),
)
client.action(
    "evt_payment_api",
    datetime.now(timezone.utc).isoformat(),
    create_network_milestone_attributes(
        {
            "routeTemplate": "/payments/:id",
            "method": "POST",
            "statusCode": 202,
            "durationMs": 94,
            "sessionId": "sess_123",
            "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
            "metadata": {"service": "checkout"},
        }
    ),
)
```

Timeline helpers keep only primitive metadata, strip query strings and hashes from route templates, normalize HTTP methods, infer failed network milestones from status codes `400` and above, and serialize through the existing `action` event type. Keep metadata low-cardinality, such as `sessionId`, `traceId`, `routeTemplate`, `method`, `statusCode`, `durationMs`, `screen`, `funnel`, and `step`.

The packaged `agent-timeline` example shows a two-event checkout timeline with explicit `traceparent` propagation and sanitized product/network metadata:

```bash
python -m logbrew_sdk.examples agent-timeline
```

## HTTP Delivery

Use `HttpTransport` for real outbound delivery from server-side Python apps:

```python
from datetime import datetime, timezone

from logbrew_sdk import HttpTransport, LogBrewClient

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)
transport = HttpTransport(
    endpoint="https://api.logbrew.co/v1/events",
    headers={"x-logbrew-source": "python-worker"},
)

client.log(
    "evt_worker_started",
    datetime.now(timezone.utc).isoformat(),
    {"message": "worker started", "level": "info", "logger": "worker"},
)
client.flush(transport)
```

`HttpTransport` uses Python's standard-library HTTP stack, posts JSON, and passes the SDK key through the `authorization` header. It authenticates HTTPS peers with the native operating-system trust store plus Certifi's Mozilla CA bundle; TLS peer and server-name validation remain enabled. Installed packages send `logbrew-sdk-python/<package-version>` as the HTTP `User-Agent`; source-only runs without package metadata send `logbrew-sdk-python`. Set a `User-Agent` entry in `headers` to override this identity. The transport supports custom endpoint/header/timeout settings and maps connection failures into retryable `TransportError.network(...)` failures so `LogBrewClient.flush()` can preserve queued events and retry.

## Standard Logging

Use `LogBrewLoggingHandler` when an application already uses Python's standard `logging` module:

```python
import logging

from logbrew_sdk import LogBrewClient, LogBrewLoggingHandler, RecordingTransport

client = LogBrewClient.create(
    api_key="LOGBREW_API_KEY",
)
transport = RecordingTransport.always_accept()
handler = LogBrewLoggingHandler(
    client,
    transport,
    flush_on_emit=True,
    metadata={"service": "checkout"},
)

logger = logging.getLogger("checkout.worker")
logger.addHandler(handler)
logger.setLevel(logging.INFO)

logger.info("worker started", extra={"order_id": "ord_123"})
```

The handler does not change global logging configuration. It maps standard logging levels into canonical LogBrew severities (`info`, `warning`, `error`, `critical`), keeps the logger name, captures primitive `extra={...}` values as metadata, and records source file name, function, line, thread, and process names without sending the full source path by default. Python `DEBUG` records are captured as `info` and `CRITICAL` records as `critical`; the original Python level name and number remain available in metadata. Exception type and message are captured when `exc_info` is present; full exception text is opt-in with `include_exception_text=True`.

## Check delivery with the LogBrew CLI

After your app sends events to LogBrew, check your CLI session and project setup with:

```bash
logbrew doctor --project <project_id>
```

See the [setup guide](https://docs.logbrew.co/guides/verify-setup) for reading events back with a project read key and checking empty results.
