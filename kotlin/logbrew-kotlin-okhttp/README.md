# LogBrew Kotlin OkHttp Integration

Optional Kotlin/JVM integration for apps that already use OkHttp and want one interceptor to create privacy-bounded outbound request spans.

- Documentation: [Kotlin guide](https://docs.logbrew.co/guides/kotlin)
- Website: [logbrew.co](https://logbrew.co)
- Package: [Maven Central (co.logbrew:logbrew-kotlin-okhttp)](https://central.sonatype.com/artifact/co.logbrew/logbrew-kotlin-okhttp)
- AI coding agents & MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability) | [Docs home](https://docs.logbrew.co/introduction)

Core Kotlin users do not need this package. Install it only where the app already owns an `OkHttpClient`.

## Install

Install from Maven Central with Gradle:

```kotlin
dependencies {
    implementation("co.logbrew:logbrew-kotlin-okhttp:0.2.7")
}
```

Or with Maven:

```xml
<dependency>
  <groupId>co.logbrew</groupId>
  <artifactId>logbrew-kotlin-okhttp</artifactId>
  <version>0.2.7</version>
</dependency>
```

The package depends on `co.logbrew:logbrew-kotlin:0.2.7` and OkHttp `5.5.1` (`com.squareup.okhttp3:okhttp-jvm`), so Maven and Gradle builds both get the OkHttp classes.

## Usage

```kotlin
import co.logbrew.sdk.HttpTransport
import co.logbrew.sdk.LogBrewClient
import co.logbrew.sdk.LogBrewTrace
import co.logbrew.sdk.TelemetryApplication
import co.logbrew.sdk.TelemetryContext
import co.logbrew.sdk.TelemetryResource
import co.logbrew.sdk.okhttp.LogBrewOkHttpCallbacks
import co.logbrew.sdk.okhttp.LogBrewOkHttpCallFactory
import co.logbrew.sdk.okhttp.LogBrewOkHttpInterceptor
import co.logbrew.sdk.okhttp.LogBrewOkHttpPhaseTimings
import co.logbrew.sdk.okhttp.LogBrewOkHttpRouteTemplates
import okhttp3.OkHttpClient
import okhttp3.Request

// A null apiKey reads LOGBREW_SERVER_API_KEY from the environment.
val client = LogBrewClient.create(
    apiKey = null,
    sdkName = "logbrew-kotlin",
    sdkVersion = "0.2.8",
    context = TelemetryContext(
        resource = TelemetryResource(
            application = TelemetryApplication(name = "checkout-android", version = "1.0.0"),
        ),
    ),
)

val okHttp =
    OkHttpClient
        .Builder()
        .addInterceptor(LogBrewOkHttpInterceptor(client))
        .eventListenerFactory(LogBrewOkHttpPhaseTimings.eventListenerFactory())
        .build()

LogBrewTrace.use(LogBrewTrace.continueOrCreate(incomingTraceparent)).use {
    val response =
        okHttp
            .newCall(
                LogBrewOkHttpRouteTemplates.tag(
                    Request.Builder().url("https://api.example.com/api/checkout?cart=123").build(),
                    "/api/checkout/{cart_id}",
                ),
            )
            .execute()

    response.close()
}

client.shutdown(HttpTransport())
```

`LogBrewOkHttpInterceptor` clones the immutable request, writes exactly one normalized `traceparent` header, runs `chain.proceed(...)` under the request child trace, captures response status or exception type without its potentially private description, records duration, and rethrows the original OkHttp failure.

Each call also adds an `http` breadcrumb with the method, route template, and status code, and sends an `http.client.duration` histogram metric in milliseconds with the same fields. When a call fails with an exception, the interceptor sends an issue with the exception type and stack frames, linked to the call's span, carrying the breadcrumbs of the calls before it. A call the app cancels sends no issue. The issue and breadcrumb leave out the exception message, which can hold private values.

The timestamp provider runs before `chain.proceed(...)`. Its result remains the span start time when capture waits for body completion; elapsed duration uses a monotonic clock.

The interceptor does not capture request or response bodies, arbitrary headers, full URLs, query strings, fragments, cookies, baggage, tracestate, visual replay, or RUM resources. Telemetry capture failures are reported to an optional `LogBrewOkHttpCaptureFailureHandler` and do not break the app-owned HTTP call.

When OkHttp returns a final response with a `priorResponse` chain, the interceptor adds bounded counts for `okhttp.priorResponseCount`, `okhttp.redirectCount`, and `okhttp.retryCount`. These help explain redirect/retry-heavy calls without recording prior response URLs, `Location` headers, arbitrary headers, bodies, query strings, fragments, trace headers, baggage, or tracestate.

`LogBrewOkHttpPhaseTimings.eventListenerFactory()` is optional. Add it when you want privacy-bounded request phase durations on the same request span, such as DNS, connect, request headers, and response headers. It records only bounded duration numbers and a boolean marker; it does not capture DNS names, IPs, proxies, protocols, TLS details, headers, bodies, URLs, query strings, fragments, redirects, baggage, or tracestate. If your app already owns an OkHttp `EventListener.Factory`, pass it to `eventListenerFactory(delegate)` so LogBrew wraps and preserves your listener.

When you also want the span duration and phase metadata to include response-body download/consumption, opt in to delayed completion:

```kotlin
val okHttp =
    OkHttpClient
        .Builder()
        .addInterceptor(LogBrewOkHttpInterceptor(client, finishSpanOnResponseBodyClose = true))
        .eventListenerFactory(LogBrewOkHttpPhaseTimings.eventListenerFactory())
        .build()
```

With `finishSpanOnResponseBodyClose = true`, LogBrew wraps only the returned `ResponseBody` and queues the span once the app reaches body EOF or closes the body. This can add `okhttp.responseBodyCompletion` and `okhttp.phase.responseBodyMs` to the same request span. The wrapper does not read, buffer, log, or alter body bytes. If the app never consumes or closes the body, the span remains unfinished, matching OkHttp's owned response lifecycle.

For asynchronous `enqueue(...)` calls, wrap the app-owned `OkHttpClient` as a `Call.Factory` when you want the active trace to survive OkHttp dispatcher threads. This lets the interceptor create the request child span under the trace that was active when `newCall(...)` was created and reactivates that trace for app callback code:

```kotlin
val tracedCalls = LogBrewOkHttpCallFactory(okHttp)

LogBrewTrace.use(LogBrewTrace.continueOrCreate(incomingTraceparent)).use {
    tracedCalls
        .newCall(Request.Builder().url("https://api.example.com/api/checkout").build())
        .enqueue(appCallback)
}
```

If your app already owns custom call creation and only needs callback scope, use `LogBrewOkHttpCallbacks.wrap(appCallback)` directly. `LogBrewOkHttpCallFactory` and `LogBrewOkHttpCallbacks.wrap(...)` do not create support tickets, patch OkHttp globally, capture callback payloads, or swallow callback exceptions.

Use a per-request route template when you know the endpoint pattern at call sites. This keeps span names low-cardinality even when one `OkHttpClient` talks to many endpoints:

```kotlin
val request =
    LogBrewOkHttpRouteTemplates.tag(
        Request.Builder().url("https://api.example.com/api/orders/ord_123?cart=123").build(),
        "/api/orders/{order_id}",
    )

okHttp.newCall(request).execute().close()
```

Use the interceptor `routeTemplate` only as a fallback for clients where every request has the same route pattern:

```kotlin
val okHttp =
    OkHttpClient
        .Builder()
        .addInterceptor(
            LogBrewOkHttpInterceptor(
                client = client,
                routeTemplate = "/api/checkout/{cart_id}",
            ),
        )
        .build()
```

For custom clients or `HttpURLConnection`, use the dependency-light helpers in `co.logbrew:logbrew-kotlin` instead of this OkHttp package.

## Check Setup with the LogBrew CLI

After your app sends events to LogBrew, check your project setup with the CLI:

```bash
logbrew doctor --project <project_id>
```
