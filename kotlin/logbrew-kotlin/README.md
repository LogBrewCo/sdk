# LogBrew Kotlin SDK

<p align="center">
  <img src="https://raw.githubusercontent.com/LogBrewCo/sdk/main/assets/brand/logbrew-logo-transparent-512.png" alt="LogBrew logo" width="96" height="96">
</p>

Public Kotlin/JVM SDK for building, validating, previewing, and flushing LogBrew event batches.

- Documentation: [Kotlin guide](https://docs.logbrew.co/guides/kotlin), [Android guide](https://docs.logbrew.co/guides/android)
- Website: [logbrew.co](https://logbrew.co)
- Package: [Maven Central (co.logbrew:logbrew-kotlin)](https://central.sonatype.com/artifact/co.logbrew/logbrew-kotlin)
- AI coding agents & MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability) | [Docs home](https://docs.logbrew.co/introduction)

The package is dependency-light, uses the Kotlin standard library only, and keeps Android helpers separate from the core JVM event builders.

## Install

For Maven or Gradle publishing, use the package coordinates:

```text
co.logbrew:logbrew-kotlin:0.2.7
```

Your app needs Kotlin 2.2 or later. The built-in Kotlin of Android Gradle Plugin 9.5 meets this, so an Android app needs no extra Kotlin plugin.

## Usage

```kotlin
import co.logbrew.sdk.AndroidLogPriority
import co.logbrew.sdk.HttpTransport
import co.logbrew.sdk.IssueAttributes
import co.logbrew.sdk.IssueBreadcrumb
import co.logbrew.sdk.IssueBreadcrumbLevel
import co.logbrew.sdk.LogAttributes
import co.logbrew.sdk.LogBrewAndroid
import co.logbrew.sdk.LogBrewClient
import co.logbrew.sdk.LogBrewTelemetry
import co.logbrew.sdk.LogBrewTrace
import co.logbrew.sdk.MetricAttributes
import co.logbrew.sdk.RecordingTransport
import co.logbrew.sdk.ReleaseAttributes
import co.logbrew.sdk.SpanLinkSummary
import co.logbrew.sdk.TelemetryContext
import co.logbrew.sdk.TelemetryDeployment
import co.logbrew.sdk.TelemetryNamedVersion
import co.logbrew.sdk.TelemetryResource
import co.logbrew.sdk.TelemetrySessionContext
import java.time.Instant

val client = LogBrewClient.create(
    apiKey = "LOGBREW_API_KEY",
    sdkName = "logbrew-kotlin",
    sdkVersion = "0.2.8",
    context = TelemetryContext(
        resource = TelemetryResource(
            service = TelemetryNamedVersion("my-kotlin-app", "1.0.0"),
        ),
    ),
)

client.release(
    id = "evt_release_001",
    timestamp = Instant.now().toString(),
    attributes = ReleaseAttributes.create("1.2.3").withCommit("abc123def456"),
)

client.metric(
    id = "evt_metric_001",
    timestamp = Instant.now().toString(),
    attributes = MetricAttributes
        .create("checkout.duration", "histogram", 120.0, "ms", "delta")
        .withDescription("Duration of one completed checkout operation.")
        .withMetadata(mapOf("route" to "/checkout")),
)

LogBrewAndroid.captureActivityStarted(
    client = client,
    id = "evt_activity_started_001",
    timestamp = Instant.now().toString(),
    activityName = "MainActivity",
)

LogBrewAndroid.captureAndroidLog(
    client = client,
    id = "evt_android_log_001",
    timestamp = Instant.now().toString(),
    priority = AndroidLogPriority.WARN,
    tag = "CheckoutActivity",
    message = "checkout slow",
    throwable = IllegalStateException("retry budget reached"),
)

LogBrewAndroid.captureThrowable(
    client = client,
    id = "evt_android_throwable_001",
    timestamp = Instant.now().toString(),
    throwable = IllegalStateException("payment failed"),
)

LogBrewAndroid.captureNetworkMilestone(
    client = client,
    id = "evt_android_network_001",
    timestamp = Instant.now().toString(),
    method = "POST",
    routeTemplate = "/api/checkout",
    statusCode = 503,
    durationMs = 42.5,
)

println(client.previewJson())
val response = client.flush(RecordingTransport.alwaysAccept())
```

Omit `apiKey` or pass `null` to read `LOGBREW_SERVER_API_KEY` from the environment. A key passed in code takes precedence over the environment variable. If neither is set, `create` throws an `SdkException` with code `configuration_error` whose message names `LOGBREW_SERVER_API_KEY`. The client trims leading and trailing spaces and line breaks from the key.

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

## Shared Investigation Context

Use `TelemetryContext` to give issues, logs, spans, metrics, actions, releases, and environments the same bounded service, deployment, runtime, framework, operating-system, device, application, trace, session, subject, and tag evidence. Configure stable defaults once on the client, then add a task/thread scope or a narrow event override:

```kotlin
val client = LogBrewClient.create(
    apiKey = "LOGBREW_API_KEY",
    sdkName = "logbrew-kotlin",
    sdkVersion = "0.2.8",
    context = TelemetryContext(
        resource = TelemetryResource(
            service = TelemetryNamedVersion("checkout", "2.4.0"),
            deployment = TelemetryDeployment(environment = "production", release = "2026.08.06"),
        ),
        tags = mapOf("region" to "eu"),
    ),
)

val session = TelemetryContext(session = TelemetrySessionContext("opaque-session-7"))
LogBrewTelemetry.withContext(session) {
    client.log(
        "evt_log_001",
        Instant.now().toString(),
        LogAttributes.create("checkout failed", "error"),
    )
}
```

For non-span signals, context merges in this order: conservative automatic Kotlin/JVM context, explicit client context, `LogBrewTelemetry` context, active `LogBrewTrace` correlation, and event context. Later layers win; resource fields and tags merge by field, while trace, session, and subject sections replace the earlier section. A span's own trace IDs are always authoritative over generic context. Pass `includeAutomaticContext = false` when defaults are not appropriate. Automatic context reads only Kotlin/JVM version, operating-system name/version, and architecture; application-owned session and subject identity must be explicit. On Android, the operating system is `Android` with the release as its version and the API level as its build (`15` and `API 35`), and the runtime version names ART in place of the JVM.

`LogBrewAndroid.createClient(...)` additionally supplies Android framework and application-name context. `AndroidContext.withDeviceModel(...)`, `withOsVersion(...)`, `withSessionId(...)`, and `withApplication(...)` promote those explicit values into typed context while retaining the existing compact Android metadata used by older readers.

## Campaign Attribution

Call `setVisitSource` with the link that opened the app. The client then reads `utm_source`, `utm_medium`, and `utm_campaign` from the link, and the host name of the referring web site, if that site is not the link's own. These values become the `utm_source`, `utm_medium`, `utm_campaign`, and `referrer_domain` tags on every later event. This is the app version of the landing page that the browser SDK reads.

```kotlin
class CheckoutActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        recordVisitSource()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        recordVisitSource()
    }

    private fun recordVisitSource() {
        val link = intent?.dataString ?: return
        client.setVisitSource(link, referrer?.toString())
    }
}
```

`intent.dataString` is the app link or deep link, and `Activity.getReferrer()` is the page or app that sent it. An `android-app://` referrer is not a web site, so it gives no `referrer_domain`. A start from the launcher has no link and changes nothing. Each call replaces the source of the previous link, so a link without campaign values clears it. From Java, call `client.setVisitSource(link)` or `client.setVisitSource(link, referrer)`.

Nothing else from the link or the referrer is read: no other query values, no path, no referrer path, and no value longer than 100 characters. Tags you set in a `TelemetryContext` win over these. When the tags of an event and the source together are more than 32, the event keeps only its own tags. The client records nothing until you call `setVisitSource`.

## Structured Issue Evidence

Create issue evidence directly from a caught exception and record the steps that preceded it:

```kotlin
client.addBreadcrumb(
    IssueBreadcrumb(
        timestamp = Instant.now().toString(),
        category = "navigation",
        type = "screen",
        level = IssueBreadcrumbLevel.INFO,
        message = "Checkout opened",
        data = mapOf("screen" to "Checkout"),
    ),
)

client.issue(
    id = "evt_issue_001",
    timestamp = Instant.now().toString(),
    attributes = IssueAttributes.fromThrowable(
        throwable = caught,
        mechanismType = "kotlin.exception",
        handled = true,
    ),
)
```

`IssueAttributes.fromThrowable(...)` emits exception type, capture mechanism, handled state, and up to 32 newest-first structured frames with filename, function, module, and positive coordinates. It follows JVM causes into a bounded parent-first exception chain, marks automatic messages redacted, and makes per-node stack absence and graph truncation explicit. It deliberately omits the exception message, raw stack text, locals, arguments, and absolute source paths. Pass the `message` argument only after the application has approved that text for telemetry. `LogBrewAndroid.captureThrowable(...)` uses the same safe default; `includeMessage = true` and `includeStackTrace = true` are separate explicit opt-ins. See the shared [exception-chain contract](../../README.md#exception-chains).

Use `IssueException`, `IssueExceptionMechanism`, `IssueExceptionChain`, `IssueExceptionChainEntry`, and `IssueStackFrame` directly when the application already owns normalized exception or source-map evidence instead of a JVM `Throwable`. The SDK skips a frame that has no line number, such as an R8 lambda in an ANR trace, and sends the issue with the other frames.

The client keeps at most 64 validated breadcrumbs in oldest-to-newest order. Older entries are evicted and the next issue carries `breadcrumbsTruncated = true`; call `clearBreadcrumbs()` at an application-owned privacy or session boundary. Breadcrumb data is limited to eight flat finite primitive fields.

Use `SpanLinkSummary` when a span has a real non-parent relationship to another trace or span:

```kotlin
val linked = SpanLinkSummary(
    traceId = "4bf92f3577b34da6a3ce929d0e0e4736",
    spanId = "00f067aa0ba902b7",
    sampled = true,
    metadata = mapOf("relation" to "batch.parent"),
)

val attributes = SpanAttributes
    .create("queue.consume", traceId, spanId, "ok")
    .withLink(linked)
```

Links require non-zero W3C trace/span IDs, accept finite primitive metadata, and are capped at eight entries per span.

## W3C Trace Correlation

Use `LogBrewTrace` when an Android or JVM operation should connect logs, issues, product actions, metrics, spans, and outbound requests under one W3C trace. The helper reads only an explicit `traceparent` string you pass in, creates a fresh local span ID when continuing a trace, and falls back to a local root trace when propagation is missing or malformed:

```kotlin
val trace = LogBrewTrace.continueOrCreate(incomingTraceparent)

LogBrewTrace.use(trace).use {
    client.log(
        id = "evt_log_001",
        timestamp = Instant.now().toString(),
        attributes = LogAttributes
            .create("checkout handler failed", "error")
            .withLogger("CheckoutActivity"),
    )

    client.issue(
        id = "evt_issue_001",
        timestamp = Instant.now().toString(),
        attributes = IssueAttributes.create("Checkout timeout", "error"),
    )

    client.span(
        id = "evt_span_001",
        timestamp = Instant.now().toString(),
        attributes = LogBrewTrace.spanAttributes(
            name = "POST /checkout/{cart_id}",
            status = "error",
            durationMs = 37.5,
        ),
    )

    val headers = LogBrewTrace.outgoingHeaders()
}
```

If your app already owns an OpenTelemetry `SpanContext`, copy only the stable W3C fields into LogBrew without adding an SDK dependency or exporter bridge:

```kotlin
val copiedOtelParent =
    LogBrewOpenTelemetrySpanContext.create(
        traceId = otelSpanContext.traceId,
        spanId = otelSpanContext.spanId,
        traceFlags = otelSpanContext.traceFlags.asHex(),
    )

val trace = copiedOtelParent?.let(LogBrewTrace::fromOpenTelemetrySpanContext)
    ?: LogBrewTrace.createTraceContext()
```

If your app already has `io.opentelemetry:opentelemetry-api` on its classpath, `LogBrewOpenTelemetry` can copy a live current span, an explicit `Span`, or a `Context` without making OpenTelemetry a LogBrew dependency:

```kotlin
val trace = LogBrewOpenTelemetry.traceContextFromCurrentSpan()
    ?: LogBrewTrace.createTraceContext()

val currentParent = LogBrewOpenTelemetry.spanContextFromCurrentSpan()
val spanParent = LogBrewOpenTelemetry.spanContextFromSpan(otelSpan)
val contextParent = LogBrewOpenTelemetry.spanContextFromContext(otelContext)
```

Those helpers return `null` when OpenTelemetry is absent, no valid span is active, or the object is not an OpenTelemetry span/context. They copy only trace ID, span ID, and trace flags, then create a fresh LogBrew child span. LogBrew does not read OTel attributes, tracestate, baggage, links, events, exporters, processors, payloads, or headers.

While a `LogBrewTraceScope` is active, `LogBrewClient` adds authoritative structured trace context to every signal and retains the compatible `traceId`, `spanId`, `parentSpanId`, `traceFlags`, and `traceSampled` metadata on issue, log, action, and metric events. `LogBrewAndroid.captureProductAction(...)`, `captureNetworkMilestone(...)`, `captureAndroidLog(...)`, and `captureThrowable(...)` receive the same correlation through the client. Trace metadata overwrites spoofed trace keys in app metadata, and the helper never captures raw propagation values, request bodies, response bodies, arbitrary headers, query strings, fragments, or visual replay. Use `LogBrewTrace.outgoingHeaders()` for app-owned HTTP clients when you want to forward only the normalized `traceparent` header.

If your app already uses `kotlinx-coroutines-core`, `LogBrewCoroutines` can create an optional coroutine context element that restores the active LogBrew trace whenever a coroutine resumes. The core LogBrew artifact does not depend on coroutines; the helper returns `null` when `kotlinx.coroutines.ThreadContextElement` is not on the app classpath:

```kotlin
val trace = LogBrewTrace.continueOrCreate(incomingTraceparent)
val traceElement = LogBrewCoroutines.traceContextElement(trace)
val telemetryElement = LogBrewCoroutines.telemetryContextElement(session)

withContext(
    Dispatchers.Default +
        (traceElement ?: EmptyCoroutineContext) +
        (telemetryElement ?: EmptyCoroutineContext),
) {
    client.log(
        "evt_coroutine_worker",
        Instant.now().toString(),
        LogAttributes.create("worker resumed with trace", "info"),
    )
}

LogBrewTrace.use(trace).use {
    val currentTraceElement = LogBrewCoroutines.currentTraceContextElement()
    // Pass currentTraceElement to launch, async, or withContext when work may hop threads.
}

LogBrewTelemetry.use(session).use {
    val currentContextElement = LogBrewCoroutines.currentTelemetryContextElement()
    // Pass currentContextElement when shared investigation context may hop threads.
}
```

`LogBrewCoroutines` restores only the immutable `LogBrewTraceContext` and `TelemetryContext` that you provide or that are currently active. It does not install coroutine dispatchers, create spans automatically, capture coroutine names, collect baggage/tracestate, or read coroutine-local payloads.

For app-owned Android or JVM request clients such as OkHttp or `HttpURLConnection`, use `LogBrewAndroid.startRequestSpan(...)` to create a child span and get exactly one `traceparent` header to attach to your request. Finish the span explicitly when the response or exception is available:

```kotlin
LogBrewTrace.use(trace).use {
    val requestSpan =
        LogBrewAndroid.startRequestSpan(
            method = "POST",
            routeTemplate = "/api/checkout",
            metadata = mapOf("funnel" to "checkout"),
        )

    requestSpan.applyHeadersTo { name, value ->
        okHttpRequestBuilder.header(name, value)
    }

    val response = requestSpan.withTrace {
        okHttpClient.newCall(okHttpRequestBuilder.build()).execute()
    }

    LogBrewAndroid.captureRequestSpan(
        client = client,
        id = "evt_request_001",
        timestamp = Instant.now().toString(),
        requestSpan = requestSpan,
        statusCode = response.code,
        durationMs = 42.5,
    )
}
```

For `HttpURLConnection`, `withHttpURLConnectionSpan(...)` applies the normalized `traceparent`, scopes the request block, captures the response status and duration, and reactivates the previous trace afterward:

```kotlin
val connection = URL("https://api.example.com/api/checkout?cart=123").openConnection() as HttpURLConnection

val body = LogBrewAndroid.withHttpURLConnectionSpan(
    client = client,
    id = "evt_http_url_connection_001",
    timestamp = Instant.now().toString(),
    connection = connection,
    routeTemplate = "/api/checkout",
) { tracedConnection ->
    tracedConnection.inputStream.bufferedReader().use { it.readText() }
}
```

If you use OkHttp or another request client, keep using `startRequestSpan(...)`, `applyHeadersTo(...)`, `withTrace { ... }`, and `captureRequestSpan(...)` around the app-owned request execution. The request helpers sanitize methods and route templates, strip query strings and fragments, record status, duration, and exception type, and overwrite spoofed trace metadata. They do not install an OkHttp interceptor, patch `HttpURLConnection`, capture exception descriptions or payloads, copy arbitrary headers, or send baggage/tracestate.

## Dependency Operation Spans

Use `LogBrewOperationTracing` when your app owns the database, cache, or queue call and wants one child span around the work without adding JDBC, Redis, Kafka, or Android framework dependencies to LogBrew:

```kotlin
val order = LogBrewOperationTracing.databaseOperation(
    client = client,
    operationName = "select checkout",
    config = DatabaseOperation(
        system = "postgresql",
        operationKind = "query",
        databaseName = "orders",
        statementTemplate = "SELECT * FROM orders WHERE id = ?",
        rowCount = 1,
        metadata = mapOf("component" to "checkout"),
        events = listOf(
            SpanEventSummary
                .create("db.pool.wait")
                .withMetadata(mapOf("phase" to "before_query")),
        ),
    ),
) {
    repository.loadOrder(orderId)
}
```

`databaseOperation`, `cacheOperation`, and `queueOperation` activate a fresh child `LogBrewTraceContext` while the callable runs, queue one span, preserve the original result or exception, and report telemetry capture failures through `onCaptureFailure` without replacing the app-owned operation result. Use `DatabaseOperation`, `CacheOperation`, and `QueueOperation` for low-cardinality system, operation kind, name, count, hit, `dbStatementTemplate`, primitive metadata fields, and optional `SpanEventSummary` entries. When an operation throws, LogBrew adds a type-only `exception` event and still rethrows the original error.

Each helper records the span timestamp before the callable starts and measures elapsed duration with a monotonic clock, including when the callable throws.

The helpers intentionally do not patch drivers or clients, open support tickets, inspect raw dependency statements or identifiers, capture payload-like values, copy arbitrary request metadata, collect network locations, add baggage, or send tracestate. Metadata keys that look like raw statements, parameters, identifiers, payloads, broker addresses, request metadata, browser state, access material, or resource locations are dropped before enqueue. Span events are capped to eight entries, automatic exception summaries share that cap, and event metadata accepts only primitive values; exception summaries include the exception type only, not messages or stacks.

## HTTP Delivery

Use `HttpTransport` when a JVM or Android app is ready to send queued batches to LogBrew. It posts JSON to the production intake by default, passes the SDK key through the `authorization` header, and supports custom endpoints, headers, and timeouts for local collectors or proxies:

```kotlin
val transport = HttpTransport(
    endpoint = "https://api.logbrew.co/v1/events",
    headers = mapOf("x-logbrew-source" to "checkout-android"),
    connectTimeoutMillis = 10_000,
    readTimeoutMillis = 10_000,
)

val response = client.flush(transport)
```

Keep personally sensitive values out of event messages and metadata before calling `flush(transport)`. Use `RecordingTransport.alwaysAccept()` when you want to inspect queued JSON before network delivery.

## Metrics

Use `metric(...)` when your application already owns a numeric measurement. LogBrew validates the metric name, kind, value, unit, temporality, and optional primitive metadata before queueing the event:

```kotlin
client.metric(
    id = "evt_metric_001",
    timestamp = Instant.now().toString(),
    attributes = MetricAttributes
        .create("queue.depth", "gauge", 42.0, "{items}", "instant")
        .withDescription("Number of items waiting in the checkout queue.")
        .withMetadata(mapOf("queue" to "checkout")),
)
```

An optional `withDescription(...)` gives people and investigation tools the stable meaning of the measurement. Keep it generic, single-line, between 1 and 1,024 Unicode scalar values, and free of identifiers, personal data, or changing values. It is not a query dimension. Use low-cardinality metadata such as route templates, queue names, feature names, or region names. Avoid raw URLs, user identifiers, stack traces, or high-cardinality labels.

## Android Crash and ANR Reporting

Call `LogBrewAndroid.installCrashReporting(...)` one time from `Application.onCreate`:

```kotlin
class ShopApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        val client = LogBrewAndroid.createClient(apiKey = "LOGBREW_API_KEY", appName = "shop-android")
        LogBrewAndroid.installCrashReporting(context = this, client = client)
    }
}
```

After that call, LogBrew reports these failures with no more code in your app:

- An uncaught exception. The SDK saves the crash to app storage with the events that are still in the queue. Then it calls the handler that was installed before, so Android and your other crash tools work as before. The issue has the mechanism `android.uncaught`, `handled: false`, the level `critical`, your breadcrumbs, and structured frames.
- An ANR, on Android 11 or later. The next launch reads `ApplicationExitInfo` and sends one issue with the mechanism `android.anr` and the frames of the main thread.
- A native crash, on Android 11 or later. The next launch sends one issue with the mechanism `android.native_crash`. It has no frames.

The next launch sends the stored reports on a background thread. The default transport is `HttpTransport()`. Pass `transport = ...` to set your own endpoint, headers, or timeouts.

- LogBrew reports each ANR and native crash one time. The SDK keeps the time of the last reported exit in app storage, and each issue ID comes from the time and process ID of the exit.
- An ANR or native crash keeps the context of the launch that it ended. An ANR before an app update shows the version that had the ANR.
- A report that LogBrew cannot send stays in app storage for a later launch. The store keeps the 16 newest reports. The SDK deletes a report only after the API accepts it or rejects it as invalid.
- When the API answers 429 with a readable `Retry-After` or `code: "rate_limited"`, the SDK waits and sends the same report again. The wait is the `Retry-After` delay, or a backoff that doubles from 1 second to 30 seconds, kept between 1 second and 1 hour, plus up to 10 percent jitter. A 429 with `code: "usage_limit_exceeded"`, or with neither value, keeps the reports for the next launch.
- The first launch with crash reporting reports no earlier ANRs or native crashes.
- The SDK does not send the exception message or the ANR description from Android.
- If the SDK cannot save a crash, the handler that was installed before still runs. When a flush is in progress, the crash waits at most 2 seconds for it.

If your app has its own crash handler, report the failure with `LogBrewAndroid.captureThrowable(..., handled = false)`.

## Android Product Timelines

Use `LogBrewAndroid.captureProductAction(...)` for product steps your Android app already understands, such as screen-level funnel steps, taps, retries, and submit decisions. Use `LogBrewAndroid.captureNetworkMilestone(...)` for important API milestones that should be correlated with the same screen, session, or trace:

```kotlin
val context =
    AndroidContext
        .create()
        .withActivityName("CheckoutActivity")
        .withScreenName("Checkout")
        .withSessionId("session_123")

LogBrewAndroid.captureProductAction(
    client = client,
    id = "evt_android_action_001",
    timestamp = Instant.now().toString(),
    name = "checkout.submit",
    context = context,
    metadata = mapOf("funnel" to "checkout", "step" to "submit"),
)

LogBrewAndroid.captureNetworkMilestone(
    client = client,
    id = "evt_android_network_001",
    timestamp = Instant.now().toString(),
    method = "POST",
    routeTemplate = "/api/checkout",
    statusCode = 503,
    durationMs = 42.5,
    context = context,
    metadata = mapOf("funnel" to "checkout", "traceId" to "trace_123"),
)
```

When your app already owns Activity, Fragment, Compose, or navigation lifecycle callbacks, create an explicit lifecycle tracker and call it from those callbacks. LogBrew records the previous state duration as a child span under the active trace and ignores duplicate same-state transitions:

```kotlin
val lifecycleTracker =
    LogBrewTrace.use(trace).use {
        LogBrewAndroid.createLifecycleTracker(
            initialState = "created",
            realtimeMs = 1_000.0,
            context = context,
            metadata = mapOf("phase" to "cold_start"),
        )
    }

lifecycleTracker.captureTransition(
    client = client,
    id = "evt_android_lifecycle_001",
    timestamp = Instant.now().toString(),
    nextState = "started",
    realtimeMs = 1_124.5,
)
```

`routeTemplate` is stripped of query strings and hashes before capture. Keep metadata primitive and low-cardinality: screen names, route templates, funnel names, lifecycle states, status codes, durations, session IDs, and trace IDs are appropriate. Do not send request bodies, response bodies, headers, user-entered form values, or full URLs with private query text. These helpers do not patch HTTP clients, install hidden `ActivityLifecycleCallbacks`, own navigation observers, or record visual replay.

## Examples

The `examples` directory contains copyable snippets for creating a client, sending through `HttpTransport`, capturing Android activity/product/API telemetry, and producing rich privacy-bounded issue and trace evidence. Run `make run-rich-investigation` to inspect the complete context, breadcrumb, exception, frame, and span-link payload.

## Behavior

- `previewJson()` returns the queued batch as pretty JSON.
- `LogBrewTrace` validates W3C `traceparent`, creates request/task-local-style scopes through `AutoCloseable`, adds active trace metadata to app-owned events, and creates outgoing `traceparent` headers without patching HTTP clients.
- `TelemetryContext` supplies one schema-v1 resource/correlation envelope to all seven signal types, and `LogBrewTelemetry` scopes deterministic task/thread context without global user state.
- `LogBrewOpenTelemetry` optionally copies trace ID, span ID, and trace flags from app-owned OpenTelemetry `Span`/`Context` objects when OpenTelemetry is already installed by the app; it returns `null` instead of installing exporters, processors, baggage, or tracestate support.
- `LogBrewCoroutines` optionally creates trace and telemetry-context `ThreadContextElement` bridges by reflection when `kotlinx-coroutines-core` is already installed by the app; it returns `null` instead of adding a coroutine dependency to LogBrew.
- `LogBrewAndroid.startRequestSpan()` and `captureRequestSpan()` create explicit outbound request child spans for app-owned OkHttp, `HttpURLConnection`, or other request clients with one normalized `traceparent` header and sanitized completion metadata. `AndroidRequestSpan.applyHeadersTo(...)` writes only that header through your request builder, `withTrace { ... }` scopes request-local telemetry under the child span, and `withHttpURLConnectionSpan(...)` handles the same pattern for app-owned `HttpURLConnection` calls.
- `LogBrewAndroid.createLifecycleTracker()` returns an `AndroidLifecycleTracker` for app-owned lifecycle callbacks; `captureTransition()` emits one `android.lifecycle:<previous>-><next>` span with previous-state duration, active trace correlation, primitive metadata, and same-state dedupe.
- `LogBrewOperationTracing` creates explicit database, cache, and queue child spans around app-owned callables without driver patching, Java agents, client dependencies, query/parameter capture, cache key/value capture, message-body capture, arbitrary header capture, baggage, or tracestate.
- `metric(...)` queues explicit, application-owned metric events with name, bounded description, kind, value, unit, temporality, and low-cardinality metadata validation.
- The queue holds at most 1,000 events and 4 MiB of encoded event JSON by default; set `maxQueueEvents` and `maxQueueBytes` in `LogBrewClient.create(...)` to change them. When a bound is full, LogBrew drops the new event and keeps queued ones. `droppedEvents()` counts drops, and the optional `onEventDropped` callback receives an `EventDrop` with the event ID, type, reason (`queue_overflow`, `queue_bytes_overflow`, or `event_too_large`), and total count. Callback exceptions never reach your code.
- `flush(transport)` sends queued events, retries retryable failures, and clears the queue only after a 2xx response.
- `shutdown(transport)` flushes queued events and rejects later writes.
- `HttpTransport` uses JDK `HttpURLConnection`, supports endpoint/header/connect-timeout/read-timeout settings, and maps request failures to retryable `TransportException.network(...)` failures. On a 429 it puts the `Retry-After` delay and the JSON `code` in `TransportResponse.retryAfter` and `TransportResponse.code`. It reads at most 4 KiB of that body, only to find `code`, and never keeps or logs it. A custom `requester` returns only a status, so its 429 keeps crash reports for the next launch.
- `RecordingTransport.alwaysAccept()` is useful when you want to inspect queued JSON before network delivery.
- `SdkException` exposes stable `code` and `detailMessage` values.
- `LogBrewAndroid` helpers capture activity lifecycle, screen views, Android `Log` priority-style messages, caught `Throwable`s, and logcat-style messages without importing Android classes.
- `LogBrewAndroid.installCrashReporting()` reports uncaught exceptions, and on Android 11 or later ANRs and native crashes, at the next launch. It calls the Android APIs by reflection, so the SDK has no Android dependency.
- `captureProductAction()` and `captureNetworkMilestone()` enqueue explicit Android `action` events for app-owned product and API milestones with primitive metadata, query/hash-free route templates, and no automatic HTTP patching.
- `captureAndroidLog()` accepts Android-compatible priority integers such as `AndroidLogPriority.WARN`, records the tag as the LogBrew logger, promotes explicit Android context, and records throwable type without message or stack text by default. `includeThrowableMessage` and `includeStackTrace` are explicit opt-ins.
- `IssueAttributes.fromThrowable()` and `captureThrowable()` emit typed exception/mechanism/handled/frame evidence while omitting exception descriptions and raw stack text by default; message and stack capture remain separate explicit opt-ins.
- `addBreadcrumb()` keeps the newest 64 validated steps and marks eviction; `clearBreadcrumbs()` resets the store at an app-owned privacy or session boundary.
- `SpanLinkSummary` adds up to eight validated W3C relationships to a span without copying baggage, headers, or linked payloads.
