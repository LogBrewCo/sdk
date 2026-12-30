# logbrew-django

<p align="center">
  <img src="https://raw.githubusercontent.com/LogBrewCo/sdk/main/assets/brand/logbrew-logo-transparent-512.png" alt="LogBrew logo" width="96" height="96">
</p>

Django integration for LogBrew error tracking, request tracing, 5xx view capture, structured logs, and duration metrics.

- Documentation: [Django guide](https://docs.logbrew.co/guides/django), [Docs home](https://docs.logbrew.co/introduction), [setup guide](https://docs.logbrew.co/guides/verify-setup)
- Website: [logbrew.co](https://logbrew.co) (generous free tier, no card needed)
- AI coding agents & MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability)
- Package: [PyPI (logbrew-django)](https://pypi.org/project/logbrew-django/)

## Install

```bash
python3 -m pip install logbrew-sdk logbrew-django
```

`logbrew-django` requires Python 3.10 or newer and supports `Django>=4.2.30,<7`, including Django 6.0 and 6.1.

The package is typed, ships `py.typed`, depends on the core `logbrew-sdk`, and keeps Django as a normal framework dependency instead of owning the user's project layout.

## Example

```python
# settings.py
MIDDLEWARE = [
    "logbrew_django.LogBrewDjangoMiddleware",
    *MIDDLEWARE,
]
```

```python
# app startup code, for example at the end of settings.py
import logging

from logbrew_django import configure_logbrew, get_active_logbrew_trace
from logbrew_sdk import HttpTransport, LogBrewClient, LogBrewLoggingHandler

client = LogBrewClient.create()
logger = logging.getLogger("checkout-api")
logger.setLevel(logging.INFO)
logger.addHandler(LogBrewLoggingHandler(client, metadata={"service": "checkout-api"}))
configure_logbrew(client=client, transport=HttpTransport(), service_name="checkout-api")
```

Put a project `server` ingest key in `LOGBREW_SERVER_API_KEY`, never in source.
`LogBrewClient.create()` reads it when you pass no `api_key`. Set
`LOGBREW_ENVIRONMENT` and `LOGBREW_RELEASE` (for example `checkout-api@1.4.0`)
in the app's environment; the client adds them to every event, so issues show
which deploy they belong to. The client reports the SDK's own name and version,
so leave out `sdk_name` and `sdk_version`. To keep events in memory instead of sending them, pass
`RecordingTransport.always_accept()` instead of `HttpTransport()`, and a fixed
`span_id_factory` for stable span ids.

`LogBrewDjangoMiddleware` records successful requests as span events, records unhandled view exceptions as issue plus error-span events, and flushes through the configured transport after each response. Exceptions that Django turns into 4xx responses (`Http404`, `PermissionDenied`, `BadRequest`, `SuspiciousOperation`, and `MultiPartParserError`) are client errors: their request span keeps the 4xx status and no issue is created. Exception issues include first-class exception type, `django.middleware` mechanism, unhandled state, and up to 32 sanitized newest-first traceback frames. The frame projection contains basename and bounded code identity only; it omits raw traceback text, source code, local variables, and absolute paths. Automatic capture never reads or sends exception messages: the issue uses the fixed summary `Unhandled exception`, and every exception-chain node is marked `redacted`. If no transport is provided, events stay queued on the core client so the project can flush them itself.

When an incoming request has a valid W3C `traceparent` header, request capture continues that trace by using the incoming `traceId` and parent span id while creating a fresh child span id. The same request-local trace is available from `get_active_logbrew_trace()` while your view runs, and `LogBrewLoggingHandler` automatically adds `traceId`, `spanId`, `parentSpanId`, and `sampled` metadata to standard-library logs emitted inside that context:

```python
def checkout_view(request):
    trace = get_active_logbrew_trace()
    logger.info("checkout request", extra={"traceId": trace.trace_id if trace else None})
    ...
```

Missing or malformed `traceparent` headers start a fresh W3C-shaped local trace so bad client headers do not break the project.

Request spans use the Django resolver route template, such as `GET /orders/<int:order_id>/`, for low-noise grouping. Regex routes from `re_path()` become readable templates: a named group becomes `<name>` and any other pattern becomes `<var>`, so Wagtail's page route `^((?:[\w\-]+/)*)$` is named `GET /<var>`. Span metadata includes `routeTemplate`; concrete dynamic paths are not emitted when a route template is available. The trace helper never exposes the raw header, request headers, body, cookies, query strings, or response body.

## Django settings

If you do not call `configure_logbrew(...)`, `LogBrewDjangoMiddleware` reads these options from `django.conf.settings`:

| Setting | Default | Description |
| --- | --- | --- |
| `LOGBREW_CLIENT` | `None` (required) | `LogBrewClient` instance used to queue spans, issues, and metrics. Raises `ImproperlyConfigured` when missing. |
| `LOGBREW_TRANSPORT` | `None` | Transport object with a callable `send` method. When `None`, events stay queued on the client. |
| `LOGBREW_CAPTURE_SUCCESSFUL_REQUESTS` | `True` | Record request spans for non-exception responses. |
| `LOGBREW_CAPTURE_REQUEST_METRICS` | `False` | Emit a request-duration histogram metric for each captured request. |
| `LOGBREW_CAPTURE_EXCEPTIONS` | `True` | Record unhandled view exceptions as issues and error spans. |
| `LOGBREW_FLUSH_ON_RESPONSE` | `True` | Flush queued events through the configured transport after each response. |
| `LOGBREW_RAISE_FLUSH_ERRORS` | `False` | Re-raise transport flush errors instead of isolating them from the HTTP response. |
| `LOGBREW_SERVICE_NAME` | `"django"` | Service name included in request and issue metadata. |
| `LOGBREW_REQUEST_METRIC_NAME` | `"http.server.duration"` | Metric name used when `LOGBREW_CAPTURE_REQUEST_METRICS` is `True`. |
| `LOGBREW_SPAN_ID_FACTORY` | `None` | Optional callable that returns span IDs for request spans. |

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

## Request User

Call `set_logbrew_user()` once you know who made the request, for example after authentication. Every later event of that request, including the request span and any issue, carries `context.subject`:

```python
from logbrew_sdk import set_logbrew_user

set_logbrew_user(account.public_id)  # an opaque app-owned ID, not an email address or name
```

The ID stays with its own request trace, so it never reaches another request's events. Outside a request the call does nothing and returns `False`. Pass `kind="anonymous"` for visitors who have not signed in. IDs are 1 to 200 characters without control characters. LogBrew stores only the ID and kind; it never collects email addresses, names, or IP addresses for you.

## Campaign Attribution

`LogBrewDjangoMiddleware` records where each visit came from. It reads `utm_source`, `utm_medium`, and `utm_campaign` from the request URL and the host name of the `Referer` header, if that site is not your own. These values become the `utm_source`, `utm_medium`, `utm_campaign`, and `referrer_domain` tags on the request span and on every issue and log of that request. It reads no other query value and no referrer path, and it skips values longer than 100 characters. Tags you set on an event win over these.

LogBrew analytics reads them as the `tag.utm_source` and `tag.referrer_domain` properties, so you can compare sign-ups by campaign or referring site.

## Outbound HTTP child spans

Django views can wrap a caller-owned HTTP request seam with `requests_request_with_logbrew_span(...)` to create an outbound child span under the active Django request trace and inject a normalized W3C `traceparent` header:

```python
from uuid import uuid4

from django.http import JsonResponse
from logbrew_sdk import requests_request_with_logbrew_span


def checkout_view(request, order_id):
    response = requests_request_with_logbrew_span(
        "POST",
        "https://payments.example.com/payments/authorize",
        client=client,
        event_id=f"evt_django_outbound_payment_{uuid4().hex}",
        request=fake_payment_request,
        route_template="/payments/authorize",
        metadata={"dependency": "payments", "operation": "authorize"},
    )
    return JsonResponse({"ok": response.status_code == 202, "orderId": order_id})
```

Run `python -m logbrew_django.examples outbound-http` to see the same local flow from an installed package. The example shows the outgoing `traceparent` span id matching the emitted outbound span id, and the outbound span's parent is the active Django request span. LogBrew does not globally patch `requests`, create sessions, capture request or response bodies, serialize headers, store full URLs, or keep query strings.

## Database, cache, and queue child spans

Django views can also wrap app-owned dependency work with the core Python helpers. The active Django request trace becomes the parent for each dependency span:

```python
from uuid import uuid4

from django.http import JsonResponse
from logbrew_sdk import (
    cache_operation_with_logbrew_span,
    database_operation_with_logbrew_span,
    queue_operation_with_logbrew_span,
)


def checkout_view(request, order_id):
    inventory = database_operation_with_logbrew_span(
        "SELECT inventory",
        client=client,
        event_id=f"evt_django_dependency_database_{uuid4().hex}",
        operation=select_inventory,
        system="sqlite",
        db_name="checkout",
        statement_template="SELECT inventory WHERE sku = ?",
        row_count=1,
    )
    cached_count = cache_operation_with_logbrew_span(
        "GET inventory",
        client=client,
        event_id=f"evt_django_dependency_cache_{uuid4().hex}",
        operation=read_inventory_cache,
        system="memory-cache",
        cache_name="inventory-cache",
        cache_hit=True,
    )
    queue_operation_with_logbrew_span(
        "PUBLISH checkout.completed",
        client=client,
        event_id=f"evt_django_dependency_queue_{uuid4().hex}",
        operation=publish_checkout_event,
        system="memory-queue",
        operation_kind="publish",
        queue_name="checkout-events",
        task_name="checkout.completed",
        message_count=1,
    )
    return JsonResponse({"ok": inventory is not None and cached_count >= 0, "orderId": order_id})
```

Run `python -m logbrew_django.examples dependency-spans` to see a local request span parenting SQLite, cache, and queue child spans from an installed package. LogBrew does not patch database drivers, cache clients, queue frameworks, or broker metadata globally, and the helpers avoid SQL values, cache keys/values, queue bodies, headers, baggage, and tracestate.

Request duration metrics are opt-in. Set `capture_request_metrics=True` to emit an explicit `http.server.duration` histogram for completed requests. Each generated metric carries the stable description `Duration of one completed server request.` so its purpose remains clear in investigations:

```python
configure_logbrew(
    client=client,
    transport=transport,
    capture_request_metrics=True,
)
```

The metric includes primitive, low-cardinality metadata: `framework`, `method`, `routeTemplate`, `statusCode`, and `statusCodeClass`. Query strings and URL hashes are omitted. Set `capture_successful_requests=False` with `capture_request_metrics=True` when you only want duration metrics and not successful request spans. Avoid user IDs, request payloads, headers, or free-form text in custom metric metadata.

By default, transport failures do not break the Django response path. Set `raise_flush_errors=True` only when your project wants delivery failures to surface as request errors.

Use a clearly fake placeholder like `LOGBREW_API_KEY` in examples.

## Check delivery with the LogBrew CLI

After your app sends events to LogBrew, check your CLI session and project setup with:

```bash
logbrew doctor --project <project_id>
```

See the [setup guide](https://docs.logbrew.co/guides/verify-setup) for reading events back with a project read key and checking empty results.
