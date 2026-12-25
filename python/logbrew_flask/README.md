# logbrew-flask

Flask integration for LogBrew error tracking, WSGI request tracing, exception capture, structured logs, and metrics.

- Documentation: [Flask guide](https://docs.logbrew.co/guides/flask), [Docs home](https://docs.logbrew.co/introduction), [setup guide](https://docs.logbrew.co/guides/verify-setup)
- Website: [logbrew.co](https://logbrew.co) (generous free tier, no card needed)
- AI coding agents & MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability)
- Package: [PyPI (logbrew-flask)](https://pypi.org/project/logbrew-flask/)
- AI coding agents & MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability) | [Docs home](https://docs.logbrew.co/introduction)

```bash
python3 -m pip install logbrew-sdk logbrew-flask
```

`logbrew-flask` requires Python 3.10 or newer.

The package is typed, ships `py.typed`, depends on the core `logbrew-sdk`, and keeps Flask as a normal framework dependency instead of monkeypatching Flask globally.

Use a project-scoped server ingest key in `LOGBREW_SERVER_API_KEY`. The
framework initializer also reads `LOGBREW_SERVICE_NAME`,
`LOGBREW_ENVIRONMENT`, and `LOGBREW_RELEASE` when they are present.

```python
from flask import Flask
from logbrew_flask import init_logbrew

app = Flask(__name__)
logbrew = init_logbrew(app)
client = logbrew.client


@app.get("/health")
def health() -> dict[str, bool]:
    return {"ok": True}
```

## Confirm The Hosted Trace

A local `200` response or a `RecordingTransport` receipt confirms that the Flask
integration created telemetry. It does not confirm that LogBrew accepted,
stored, and indexed the event. Use the public CLI for end-to-end confirmation.

First confirm that the CLI has account access. If it reports that it is not
authenticated, a human must complete `logbrew login` before the account read:

```bash
logbrew status --json
logbrew projects --json
```

Use a project-scoped **server ingest key** in the Flask process; never use the
CLI account session for ingestion. The CLI can create an owner-only key file
without printing the one-time key:

```bash
install -d -m 700 "$HOME/.logbrew"
logbrew projects keys create '<project_id>' \
  --kind server \
  --label "Flask server" \
  --ingest-key-file "$HOME/.logbrew/flask-app.ingest" \
  --json

export LOGBREW_SERVER_API_KEY="$(tr -d '\r\n' < "$HOME/.logbrew/flask-app.ingest")"
export LOGBREW_SERVICE_NAME="flask-app"
export LOGBREW_ENVIRONMENT="production"
export LOGBREW_RELEASE="flask-app@1.0.0"
```

Run one real request, then read the same project and deployment scope. Explain
one returned trace to confirm that the hosted investigation can use the
captured evidence:

```bash
logbrew read traces \
  --project '<project_id>' \
  --service flask-app \
  --environment production \
  --release flask-app@1.0.0 \
  --since 1h \
  --json

logbrew explain trace '<trace_id>' --json
```

The complete first-event flow, including new-project creation, correlated logs,
exceptions, metrics, shutdown hooks, and recovery, is in the
[Flask setup guide](https://docs.logbrew.co/guides/flask).

The initializer owns an HTTP transport and sends on a background worker, so a
telemetry request does not block the Flask response. The first accepted event
wakes delivery immediately. When the Python process exits normally, the
client sends any events still queued, for at most 2 seconds. Call
`logbrew.client.shutdown()` from your graceful worker-shutdown hook when you
have one. Repeated
`init_logbrew(app)` calls return the same app extension and do not install
duplicate hooks.

Use `add_logbrew_middleware()` when the application already owns a
`LogBrewClient`. Pass a transport for response-path flushing, or give the
client an owned transport and set `flush_on_response=False` for automatic
background delivery.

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

## What It Captures

The middleware records one request span for each captured response. It can also record request duration metrics and exception issues.

Request spans use the Flask route template, such as `GET /orders/<int:order_id>`, for low-noise grouping. Span metadata includes `routeTemplate`. Concrete request paths are not emitted, and unmatched routes use the fixed `<unmatched>` label. Valid inbound W3C `traceparent` headers are continued with a fresh child span id.

Handlers can call `get_active_logbrew_trace()` or use `LogBrewLoggingHandler`; logs emitted during the request share the active request trace and span.

```python
from logbrew_flask import get_active_logbrew_trace


@app.get("/orders/<int:order_id>")
def order_detail(order_id: int) -> dict[str, str | None]:
    trace = get_active_logbrew_trace()
    return {"traceId": trace.trace_id if trace else None}
```

Set `capture_request_metrics=True` to emit an explicit `http.server.duration` histogram for each request. Each generated metric carries the stable description `Duration of one completed server request.` so its purpose remains clear in investigations. Apps can pass `span_id_factory` when deterministic child span ids are useful for controlled diagnostics; production apps usually let LogBrew generate span ids.

## Outbound HTTP Child Spans

When a handler calls another service, use the core Python HTTP helpers inside the Flask request. They automatically reuse the active Flask request trace, create a child span, and inject one W3C `traceparent` header whose span id matches the emitted outbound span.

```python
from logbrew_sdk import requests_request_with_logbrew_span


@app.post("/checkout/<order_id>")
def checkout(order_id: str) -> dict[str, bool]:
    response = requests_request_with_logbrew_span(
        "POST",
        "https://payments.example.com/payments/authorize",
        client=client,
        event_id="evt_checkout_payment",
        route_template="/payments/authorize",
    )
    return {"accepted": response.status_code == 202}
```

The helper does not patch `requests` globally. It records method, low-cardinality route template, status code, trace id, span id, and parent span id. It does not capture full URLs, query strings, request bodies, response bodies, arbitrary headers, cookies, baggage, or tracestate.

## Database, Cache, And Queue Child Spans

Use the core dependency helpers inside a Flask handler to connect database, cache, and queue work to the active request trace.

```python
from logbrew_sdk import (
    cache_operation_with_logbrew_span,
    database_operation_with_logbrew_span,
    queue_operation_with_logbrew_span,
)


@app.post("/checkout/<order_id>")
def checkout(order_id: str) -> dict[str, bool]:
    inventory = database_operation_with_logbrew_span(
        "SELECT inventory",
        client=client,
        operation=lambda: database.execute("SELECT quantity FROM inventory WHERE sku = ?", ("sku_123",)).fetchone(),
        system="sqlite",
        statement_template="SELECT inventory WHERE sku = ?",
    )
    cached_inventory = cache_operation_with_logbrew_span(
        "GET inventory",
        client=client,
        operation=lambda: cache["sku_123"],
        system="memory-cache",
        cache_name="inventory-cache",
        cache_hit=True,
    )
    published = queue_operation_with_logbrew_span(
        "PUBLISH checkout.completed",
        client=client,
        operation=lambda: queue.append("checkout.completed") or len(queue),
        system="memory-queue",
        operation_kind="publish",
        queue_name="checkout-events",
        task_name="checkout.completed",
    )
    return {"ok": inventory is not None and cached_inventory > 0 and published == 1}
```

Run `python -m logbrew_flask.examples dependency-spans` to see a request span with database, cache, and queue child spans under the same trace. These helpers record operation names, systems, status, trace ids, span ids, parent span ids, and primitive metadata. They do not capture SQL bind values, result payloads, queue message payloads, cache values, arbitrary headers, baggage, or tracestate.

## Request User

Call `set_logbrew_user()` once you know who made the request, for example after authentication. Every later event of that request, including the request span and any issue, carries `context.subject`:

```python
from logbrew_sdk import set_logbrew_user

set_logbrew_user(account.public_id)  # an opaque app-owned ID, not an email address or name
```

The ID stays with its own request trace, so it never reaches another request's events. Outside a request the call does nothing and returns `False`. Pass `kind="anonymous"` for visitors who have not signed in. IDs are 1 to 200 characters without control characters. LogBrew stores only the ID and kind; it never collects email addresses, names, or IP addresses for you.

## Campaign Attribution

The middleware records where each visit came from. It reads `utm_source`, `utm_medium`, and `utm_campaign` from the request URL and the host name of the `Referer` header, if that site is not your own. These values become the `utm_source`, `utm_medium`, `utm_campaign`, and `referrer_domain` tags on the request span and on every issue and log of that request. It reads no other query value and no referrer path, and it skips values longer than 100 characters. Tags you set on an event win over these.

LogBrew analytics reads them as the `tag.utm_source` and `tag.referrer_domain` properties, so you can compare sign-ups by campaign or referring site.

## Privacy Defaults

LogBrew does not capture concrete request paths, request bodies, response bodies, cookies, arbitrary headers, query strings, raw `traceparent` values, baggage, or tracestate. Exception issues include first-class exception type, `flask.middleware` mechanism, unhandled state, and up to 32 sanitized newest-first traceback frames. The frame projection contains basename and bounded code identity only; it omits raw traceback text, source code, local variables, and absolute paths. Automatic capture never reads or sends exception messages: the issue uses the fixed summary `Unhandled exception`, and every exception-chain node is marked `redacted`.

## Delivery Failures

By default, transport failures do not break the Flask response path. Set `raise_flush_errors=True` only when your app wants delivery failures to surface as request errors in controlled diagnostics.

## Tradeoff

Other tools, including OpenTelemetry instrumentation, provide broader automatic Flask, outbound HTTP, and dependency instrumentation, including global patching and deeper view/template/client hooks. LogBrew starts with explicit app-owned Flask and dependency helpers because that keeps setup reversible, simple to reason about, and safer for privacy-sensitive services.

## Check delivery with the LogBrew CLI

After your app sends events to LogBrew, check your CLI session and project setup with:

```bash
logbrew doctor --project <project_id>
```

See the [setup guide](https://docs.logbrew.co/guides/verify-setup) for reading events back with a project read key and checking empty results.
