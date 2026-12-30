# LogBrew Java SDK

<p align="center">
  <img src="https://raw.githubusercontent.com/LogBrewCo/sdk/main/assets/brand/logbrew-logo-transparent-512.png" alt="LogBrew logo" width="96" height="96">
</p>

Public Java SDK for building, validating, previewing, and flushing LogBrew event batches.

- Documentation: [Java guide](https://docs.logbrew.co/guides/java)
- Website: [logbrew.co](https://logbrew.co)
- Package: [Maven Central (co.logbrew:logbrew-sdk)](https://central.sonatype.com/artifact/co.logbrew/logbrew-sdk)
- AI coding agents & MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability) | [Docs home](https://docs.logbrew.co/introduction)

The core client, typed issue diagnostics, `HttpTransport`, request trace helpers, JDBC helpers, JMS-style message helpers, and `java.util.logging` handler have no required third-party dependencies and use only the JDK at runtime. Optional Logback, OpenTelemetry, Jakarta Servlet, Spring Boot/MVC, Spring HTTP clients, Spring Cache, Spring Kafka (whose `dependencyManagement` in `pom.xml` pins `lz4-java` and `snappy-java` for Kafka clients), and JDBC auto-configuration helpers integrate with app-owned dependencies when those libraries are already present.

## Install

Install from Maven Central:

```xml
<dependency>
  <groupId>co.logbrew</groupId>
  <artifactId>logbrew-sdk</artifactId>
  <version>0.1.19</version>
</dependency>
```

If you attach the optional Logback appender, also include Logback in your app:

```xml
<dependency>
  <groupId>ch.qos.logback</groupId>
  <artifactId>logback-classic</artifactId>
  <version>1.6.10</version>
</dependency>
```

If you copy live OpenTelemetry span context with `LogBrewOpenTelemetry`, include the OpenTelemetry API jars your app already uses:

```xml
<dependency>
  <groupId>io.opentelemetry</groupId>
  <artifactId>opentelemetry-api</artifactId>
  <version>1.69.1</version>
</dependency>
<dependency>
  <groupId>io.opentelemetry</groupId>
  <artifactId>opentelemetry-context</artifactId>
  <version>1.69.1</version>
</dependency>
<dependency>
  <groupId>io.opentelemetry</groupId>
  <artifactId>opentelemetry-common</artifactId>
  <version>1.69.1</version>
</dependency>
```

If you also register the optional LogBrew OpenTelemetry span exporter or processor, include the OpenTelemetry SDK trace jar your app-owned `SdkTracerProvider` already uses:

```xml
<dependency>
  <groupId>io.opentelemetry</groupId>
  <artifactId>opentelemetry-sdk-trace</artifactId>
  <version>1.69.1</version>
</dependency>
```

If you manually register `LogBrewServletFilter` in a Jakarta Servlet app, include the Servlet API already used by your runtime. Spring Boot servlet apps usually already get this and Spring MVC from `spring-boot-starter-web`; they can use `LogBrewSpringBootAutoConfiguration` and `LogBrewSpringBootExceptionAutoConfiguration` by exposing an app-owned `LogBrewClient` bean. Spring Boot apps with a `CacheManager` or `DataSource` bean can also use `LogBrewSpringBootCacheAutoConfiguration` and `LogBrewSpringBootJdbcAutoConfiguration` from the same package path; no extra starter or ingest-property client setup is required.

```xml
<dependency>
  <groupId>jakarta.servlet</groupId>
  <artifactId>jakarta.servlet-api</artifactId>
  <version>6.1.0</version>
  <scope>provided</scope>
</dependency>
```

If you register `LogBrewSpringKafkaTracing` manually, or enable `LogBrewSpringBootKafkaAutoConfiguration`, include the Spring Kafka and Kafka client jars your app already uses:

```xml
<dependency>
  <groupId>org.springframework.kafka</groupId>
  <artifactId>spring-kafka</artifactId>
  <version>4.2.1</version>
</dependency>
```

## Usage

```java
import co.logbrew.sdk.ActionAttributes;
import co.logbrew.sdk.LogBrewClient;
import co.logbrew.sdk.LogBrewClientOptions;
import co.logbrew.sdk.RecordingTransport;
import co.logbrew.sdk.ReleaseAttributes;
import co.logbrew.sdk.TelemetryContext;
import co.logbrew.sdk.TelemetryResource;
import co.logbrew.sdk.TransportResponse;
import java.time.Instant;

public final class App {
    public static void main(String[] args) {
        TelemetryContext serviceContext = TelemetryContext.builder()
            .resource(TelemetryResource.builder()
                .service("my-java-app", "1.0.0")
                .build())
            .build();
        LogBrewClient client = LogBrewClient.create(
            "LOGBREW_INGEST_KEY",
            "logbrew-java",
            "0.1.19",
            LogBrewClientOptions.builder().context(serviceContext).build()
        );
        client.release(
            "evt_release_001",
            Instant.now().toString(),
            ReleaseAttributes.create("1.2.3").commit("abc123def456")
        );
        client.action(
            "evt_action_001",
            Instant.now().toString(),
            ActionAttributes.create("deploy", "success")
        );

        System.out.println(client.previewJson());
        TransportResponse response = client.shutdown(RecordingTransport.alwaysAccept());
        System.err.println(response.statusCode());
    }
}
```

Pass `null` as the key to read `LOGBREW_SERVER_API_KEY` from the environment. A key that you pass in code wins over the variable. If neither is set, `create` throws an `SdkException` with the `configuration_error` code, and its message names `LOGBREW_SERVER_API_KEY`. The client removes spaces and line breaks from the start and end of the key, so a key file that ends with a line break works.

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

## First Useful Telemetry

For a production Java service, the first useful LogBrew payload is usually a release marker, environment marker, one service log, one product action, one network milestone, one request duration metric, and one W3C-linked request span. That gives developers and AI assistants enough context to answer "what changed?", "where did this happen?", "what did the user do?", "which API call mattered?", and "which trace links the signals?" without installing a Java agent or global HTTP instrumentation.

From this package source:

```bash
cd java/logbrew-java
make -C examples run-first-useful-telemetry
```

The example uses a fake key and `RecordingTransport` so you can inspect the JSON locally before enabling `HttpTransport` in your app. It strips query strings and fragments from route templates, keeps metadata primitive-only, and gives logs/actions/metrics/spans the same typed trace, session, and subject context. It does not capture request/response payloads, arbitrary headers, or full URLs.

## Shared Telemetry Context

`LogBrewClientOptions.context(...)` adds one versioned, typed context to every event. An event attribute's `context(...)` merges on top: resource sections and tags merge by field, while an event trace, session, or subject replaces the corresponding client section. Builders validate and detach inputs before queueing, so later caller mutation cannot rewrite accepted evidence.

```java
import co.logbrew.sdk.LogAttributes;
import co.logbrew.sdk.LogBrewClient;
import co.logbrew.sdk.LogBrewClientOptions;
import co.logbrew.sdk.TelemetryContext;
import co.logbrew.sdk.TelemetryResource;

TelemetryContext serviceContext = TelemetryContext.builder()
    .resource(TelemetryResource.builder()
        .service("checkout-service", "1.2.3")
        .deployment("production", "checkout@1.2.3")
        .application("checkout-api", "1.2.3", "20260803.1")
        .build())
    .tag("region", "eu")
    .tag("plan", "team")
    .build();

LogBrewClient client = LogBrewClient.create(
    "LOGBREW_INGEST_KEY",
    "logbrew-java",
    "0.1.19",
    LogBrewClientOptions.builder().context(serviceContext).build()
);

TelemetryContext requestContext = TelemetryContext.builder()
    .trace(
        "4bf92f3577b34da6a3ce929d0e0e4736",
        "00f067aa0ba902b7",
        null,
        Boolean.TRUE
    )
    .session("session_01")
    .subject("user_42", "user")
    .tag("operation", "checkout")
    .build();

client.log(
    "evt_checkout",
    Instant.now().toString(),
    LogAttributes.create("checkout started", "info").context(requestContext)
);
```

By default the core client adds only Java runtime name/version, OS family, and architecture beneath explicit caller context. Set `disableRuntimeContext(true)` to disable those defaults without dropping explicit context. Runtime defaults do not inspect process environment, machine names, network addresses, local account names, startup arguments, working directories, files, cloud metadata, or application configuration.

Session and subject IDs are app-owned opaque correlation values. Do not put names, email addresses, authentication material, network addresses, or other direct personal data in them. Tags are capped at 32 low-cardinality string dimensions. Every context string and ID is bounded, control characters are rejected, W3C IDs are normalized, all-zero IDs are rejected, and empty resource sections fail before queueing.

## Metrics

Use `metric` for explicit, application-owned measurements:

```java
import co.logbrew.sdk.MetricAttributes;
import java.time.Instant;
import java.util.Map;

client.metric(
    "evt_metric_queue_depth",
    Instant.now().toString(),
    MetricAttributes.create("queue.depth", "gauge", 42.0, "{items}", "instant")
        .description("Number of items waiting in the checkout queue.")
        .metadata(Map.of("service", "worker"))
);
```

Supported metric kinds are `counter`, `gauge`, and `histogram`. Counters and histograms require `delta` or `cumulative` temporality and non-negative values; gauges require `instant` temporality and may be negative. An optional `description(...)` gives people and investigation tools the stable meaning of the measurement. Keep it generic, single-line, between 1 and 1,024 Unicode scalar values, and free of identifiers, personal data, or changing values. It is not a query dimension. Keep metadata low-cardinality and primitive. This SDK does not automatically collect JVM, runtime, or framework metrics yet.

## Typed Issue Diagnostics

Use `IssueAttributes.fromThrowable(...)` for a privacy-bounded Java exception snapshot. The default mechanism is `java.exception` with `handled=true`; framework integrations supply their own mechanism and escape state.

```java
import co.logbrew.sdk.IssueAttributes;
import java.time.Instant;

try {
    checkoutService.submit();
} catch (IllegalStateException error) {
    client.issue(
        "evt_issue_checkout",
        Instant.now().toString(),
        IssueAttributes.fromThrowable(error)
    );
}
```

The automatic projection records the exception type plus at most 32 newest-first frames with basename, line, column, function, and module identity. It also walks `getCause()` and suppressed exceptions into a bounded parent-first graph, marks automatic messages redacted rather than copying them, and reports missing or truncated per-node stacks explicitly. Cycles and the eight-node cap set the graph's truncation receipt. It never records the exception message, raw stack text, source lines, local variables, or absolute paths. Add a display-safe issue message explicitly only when your application has approved it. See the shared [exception-chain contract](../../README.md#exception-chains).

For app-owned diagnostics, `IssueException`, `IssueExceptionMechanism`, `IssueExceptionChain`, `IssueExceptionChainEntry`, `IssueStackFrame`, and `IssueBreadcrumb` expose the same validated event contract. Frame lists are capped at 32. Breadcrumb lists are capped at 64 and replace the request's automatic breadcrumbs (see [Request User and Breadcrumbs](#request-user-and-breadcrumbs)); each breadcrumb accepts an RFC 3339 timestamp, stable category/type, normalized level, bounded message, and at most eight flat finite primitive data fields. Use `breadcrumbsTruncated(true)` when older entries were evicted before the snapshot.

## Product and Network Timelines

Use `ProductTimeline` when your Java service already knows important product steps or API milestones. The helpers create normal `action` events with primitive metadata that AI assistants can analyze across sessions without visual replay, HTTP client patching, request/response payload capture, or header capture.

```java
import co.logbrew.sdk.ProductTimeline;
import java.time.Instant;
import java.util.Map;

client.action(
    "evt_action_checkout_submit",
    Instant.now().toString(),
    ProductTimeline.productAction("checkout.submit")
        .routeTemplate("/checkout/:step")
        .sessionId("session_123")
        .traceId("trace_abc")
        .screen("Checkout")
        .funnel("checkout")
        .step("submit")
        .metadata(Map.of("cartTier", "gold"))
        .toActionAttributes()
);

client.action(
    "evt_network_payment",
    Instant.now().toString(),
    ProductTimeline.networkMilestone("https://api.example.com/v1/payments/:id?debug=sample")
        .method("POST")
        .statusCode(202)
        .durationMs(183.4)
        .sessionId("session_123")
        .traceId("trace_abc")
        .toActionAttributes()
);
```

## W3C Trace Context

Use `Traceparent` when a Java service needs to continue trace context from OpenTelemetry-compatible callers or pass a W3C `traceparent` value downstream without adding a tracing dependency:

```java
import co.logbrew.sdk.Traceparent;
import java.time.Instant;
import java.util.Map;

String incoming = "00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01";
Traceparent.Context context = Traceparent.parse(incoming);

client.span(
    "evt_span_checkout",
    Instant.now().toString(),
    Traceparent.spanAttributesFromTraceparent(
        incoming,
        Traceparent.SpanInput.create("POST /checkout/:cart_id", "b7ad6b7169203331", "ok")
            .durationMs(183.4)
            .metadata(Map.of("routeTemplate", "/checkout/:cart_id"))
    )
);

Map<String, String> headers = Traceparent.createHeaders(
    context.traceId(),
    "b7ad6b7169203331",
    context.traceFlags()
);
```

`Traceparent.parse(...)` validates the W3C shape, rejects forbidden version `ff`, rejects all-zero trace/span IDs, normalizes IDs to lowercase, and exposes the sampled flag. `Traceparent.spanAttributesFromTraceparent(...)` creates child span attributes with the incoming trace ID and parent span ID while preserving only primitive metadata. `Traceparent.createHeaders(...)` returns an explicit outbound carrier with only `traceparent`.

## OpenTelemetry Context

Use `LogBrewOpenTelemetry` when a Java app already has OpenTelemetry API context active and you want LogBrew logs, issues, spans, and metrics to correlate under that same trace:

```java
import co.logbrew.sdk.LogBrewOpenTelemetry;
import co.logbrew.sdk.LogBrewTraceContext;
import co.logbrew.sdk.SpanAttributes;
import io.opentelemetry.api.trace.Span;
import io.opentelemetry.context.Context;
import java.time.Instant;
import java.util.Map;
import java.util.Optional;

Optional<LogBrewTraceContext> maybeTrace =
    LogBrewOpenTelemetry.traceContextFromCurrentSpan("b7ad6b7169203331");

maybeTrace.ifPresent(trace -> client.span(
    "evt_span_otel_child",
    Instant.now().toString(),
    SpanAttributes.create("otel child operation", trace.traceId(), trace.spanId(), "ok")
        .parentSpanId(trace.parentSpanId())
        .metadata(trace.metadata())
        .context(trace.telemetryContext())
));

Map<String, String> downstreamHeaders = maybeTrace
    .map(LogBrewTraceContext::headers)
    .orElseGet(Map::of);

Optional<LogBrewTraceContext> fromExplicitContext =
    LogBrewOpenTelemetry.traceContextFromContext(Context.current());
Optional<LogBrewTraceContext> fromSpan =
    LogBrewOpenTelemetry.traceContextFromSpan(Span.current());
```

The context-copy helpers return `Optional.empty()` when no valid OpenTelemetry span is active. They copy only the valid trace ID, parent span ID, and sampled trace flags into a new LogBrew child context. They do not install an OpenTelemetry SDK, read attributes, copy baggage/tracestate, patch HTTP clients, or capture payloads, headers, SQL, URLs, exception messages, or stack traces.

When your app already owns an OpenTelemetry SDK provider and wants ended OTel spans queued into LogBrew, register the app-owned exporter or simple processor:

```java
import co.logbrew.sdk.LogBrewOpenTelemetrySdk;
import io.opentelemetry.sdk.trace.SdkTracerProvider;

SdkTracerProvider provider = SdkTracerProvider.builder()
    .addSpanProcessor(LogBrewOpenTelemetrySdk.spanProcessor(client))
    .build();
```

`LogBrewOpenTelemetrySdk.spanExporter(client)` and `LogBrewOpenTelemetrySdk.spanProcessor(client)` convert ended spans into normal LogBrew `span` events through the existing client queue. They preserve trace/span/parent IDs, status, duration, span kind, instrumentation scope, small event summaries, span links, and allowlisted primitive metadata such as HTTP method/route/status, database system/operation, messaging system/operation, RPC system/service/method, service name/version, and exception type. They read the database, RPC, and messaging system names from the current keys (`db.system.name`, `rpc.system.name`, `messaging.system.name`) and from the older keys (`db.system`, `rpc.system`, `messaging.system`). They intentionally omit baggage, tracestate, arbitrary resource attributes, full URLs, SQL statements, headers, payloads, exception messages, and stack traces. LogBrew does not set the global OTel provider, own exporters/processors beyond the object you register, or patch framework instrumentation.

## Request Trace Correlation

Use `LogBrewTraceContext`, `LogBrewTrace`, and `LogBrewHttpRequestTelemetry` when a Java service needs request-local trace continuity across spans, logs, issues, and explicit metrics. This is opt-in and app-owned: the SDK does not install a Java agent, patch servlet containers, patch HTTP clients, capture request/response payloads, capture headers, or change root logger configuration.

```java
import co.logbrew.sdk.IssueAttributes;
import co.logbrew.sdk.LogBrewHttpRequestTelemetry;
import co.logbrew.sdk.LogBrewTrace;
import co.logbrew.sdk.LogBrewTraceContext;
import java.time.Instant;
import java.util.Map;

String incoming = "00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01";
LogBrewTraceContext trace = LogBrewTraceContext.fromTraceparent(incoming, "b7ad6b7169203331");
LogBrewHttpRequestTelemetry request = LogBrewHttpRequestTelemetry.start(
    client,
    "POST",
    "/checkout/{cart_id}",
    trace,
    Map.of("service", "checkout-api")
);

LogBrewTrace.Scope scope = request.activate();
try {
    logger.warning("checkout handler saw a slow payment response");
    client.issue(
        "evt_issue_checkout_request",
        Instant.now().toString(),
        IssueAttributes.create("Checkout returned a server error", "error")
            .metadata(LogBrewTrace.metadataWithCurrentTrace(Map.of("stage", "handler")))
            .context(request.traceContext().telemetryContext())
    );
} finally {
    scope.close();
}

request.finishSpanAndMetric(
    "evt_span_checkout_request",
    "evt_metric_checkout_request_duration",
    Instant.now().toString(),
    502,
    183.4
);
Map<String, String> outgoingHeaders = request.outgoingHeaders();
```

`LogBrewTrace.activate(...)` reinstates the previous active trace when closed. The core client attaches that active trace to every non-span signal; explicit event trace context wins, while span identity remains canonical in the span itself. Use `LogBrewTrace.wrapCurrent(...)` when handing work to another thread or executor; plain Java threads do not inherit request trace state automatically. The request helper falls back to a local root trace when incoming propagation is missing or malformed, while `Traceparent.parse(...)` stays strict for explicit validation paths. `LogBrewJulHandler` and `LogBrewLogbackAppender` preserve app-owned logger handlers and primitive metadata. Framework-created request spans, request metrics, and escaped issues also carry the same typed context.

## Java HttpClient Spans

Use `LogBrewHttpClientTracing` around app-owned Java 11 `HttpClient` calls when you want outbound dependency spans without a Java agent or global HTTP patching:

```java
import co.logbrew.sdk.LogBrewHttpClientTracing;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.Map;

HttpClient http = HttpClient.newHttpClient();
HttpRequest outbound = HttpRequest.newBuilder(URI.create("https://api.example.com/orders/123"))
    .GET()
    .build();

HttpResponse<String> response = LogBrewHttpClientTracing.send(
    client,
    http,
    outbound,
    HttpResponse.BodyHandlers.ofString(),
    LogBrewHttpClientTracing.ClientRequest.create()
        .routeTemplate("/orders/{id}")
        .metadata(Map.of("service", "checkout-api"))
);
```

`send(...)` and `sendAsync(...)` copy the request, replace only one normalized W3C `traceparent` header, create a child span under the active `LogBrewTrace` when present, and record method, route template, status code, duration, sampled state, and type-only exception summaries. They preserve app-owned headers on the actual request but never put arbitrary headers, payloads, full URLs, query strings, baggage, tracestate, exception messages, or stack traces into LogBrew payloads. Pass a low-cardinality `routeTemplate(...)` when paths contain user IDs or order IDs; otherwise the helper falls back to the request path with query and fragment removed. Inside a request, each call also adds an `http.client` breadcrumb with the method, route template, and status code.

## Spring HTTP Client Spans

Spring apps can instrument only the clients they own. The same blocking interceptor works with
`RestClient` and `RestTemplate`, while `WebClient` uses a cold filter that creates a fresh child
span for every subscription:

```java
import co.logbrew.sdk.LogBrewSpringHttpTracing;
import co.logbrew.sdk.LogBrewSpringWebClientTracing;
import org.springframework.web.client.RestClient;
import org.springframework.web.reactive.function.client.WebClient;

RestClient blocking = RestClient.builder()
    .requestInterceptor(LogBrewSpringHttpTracing.restClientInterceptor(client))
    .build();

WebClient reactive = WebClient.builder()
    .filter(LogBrewSpringWebClientTracing.filter(client))
    .build();
```

The adapters inject exactly one W3C `traceparent`, preserve the original response, exception, empty
completion, or cancellation signal, and record method, normalized host, status, duration, sampled
state, and type-only failures. They never record paths, full URLs, query strings, arbitrary headers,
bodies, exception messages, baggage, or tracestate. A request predicate can skip health checks or
other app-selected traffic without modifying it; capture diagnostics stay advisory through
`onError(...)`. Inside a request, each call also adds an `http.client` breadcrumb with the method,
`scheme://host[:port]`, and status code, so the request's issues show the calls that led to them.

Spring Boot 4 apps only need their existing `LogBrewClient` bean. When the matching Spring client
classes are present, `LogBrewSpringBootHttpClientAutoConfiguration` instruments `RestClient.Builder`
and `RestTemplate` beans, and `LogBrewSpringBootWebClientAutoConfiguration` instruments
`WebClient.Builder` beans. Existing LogBrew interceptors and filters are not duplicated. Set
`logbrew.http-client.enabled=false` to disable both paths and keep all app-owned clients unchanged.

## Jakarta Servlet and Spring Requests

Spring Boot 3+/4+ apps only need to expose the `LogBrewClient` they already own. When Spring Boot, Jakarta Servlet, and that client bean are present, `LogBrewSpringBootAutoConfiguration` registers the servlet filter automatically. When Spring MVC is also present, `LogBrewSpringBootExceptionAutoConfiguration` registers a non-resolving controller exception observer:

```java
import co.logbrew.sdk.HttpTransport;
import co.logbrew.sdk.LogBrewClient;
import co.logbrew.sdk.LogBrewClientOptions;
import co.logbrew.sdk.TelemetryContext;
import co.logbrew.sdk.TelemetryResource;
import org.springframework.context.annotation.Bean;

@Bean
LogBrewClient logBrewClient() {
    return LogBrewClient.createAutomatic(
        null, // reads LOGBREW_SERVER_API_KEY
        "logbrew-java",
        "0.1.19",
        HttpTransport.builder().build(),
        LogBrewClientOptions.builder()
            .context(TelemetryContext.builder()
                .resource(TelemetryResource.builder().service("checkout-api", "1.0.0").build())
                .build())
            .build()
    );
}
```

The auto-configuration does not create clients from properties, load ingest config, patch servlet containers, or capture request bodies, cookies, full URLs, baggage, tracestate, or headers and query values other than the visit source (see [Campaign Attribution](#campaign-attribution)). Set `logbrew.servlet.enabled=false` to disable both request integrations, `logbrew.servlet.capture-exceptions=false` to keep request spans/metrics but disable controller exception issues, `logbrew.servlet.event-id-prefix` to change event IDs, `logbrew.servlet.order` to tune filter order, and `logbrew.servlet.user-from-principal=true` to send the signed-in user (see [Request User and Breadcrumbs](#request-user-and-breadcrumbs)).

For non-Boot Jakarta Servlet apps, register `LogBrewServletFilter` yourself. For Boot apps that want a fully custom registration, set `logbrew.servlet.enabled=false` before registering your own filter:

```java
import co.logbrew.sdk.LogBrewClient;
import co.logbrew.sdk.LogBrewServletFilter;
import java.util.Map;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.context.annotation.Bean;

@Bean
FilterRegistrationBean<LogBrewServletFilter> logbrewServletFilter(LogBrewClient client) {
    LogBrewServletFilter filter = new LogBrewServletFilter(
        client,
        "checkout_request",
        Map.of("service", "checkout-api")
    );
    FilterRegistrationBean<LogBrewServletFilter> registration = new FilterRegistrationBean<>(filter);
    registration.setOrder(1);
    return registration;
}
```

The filter reads only the incoming `traceparent` header, makes the request trace active while your handler/logger code runs, and emits one span plus one `http.server.duration` metric after the chain completes. Route naming prefers `LogBrewServletFilter.ROUTE_TEMPLATE_ATTRIBUTE`, then Spring's best-matching route attribute, then servlet path/request URI fallback for the legacy request span. An exception that escapes the filter also emits one correlated type-only issue with `jakarta_servlet.filter`, `handled=false`, and bounded basename-only frames before the original error is rethrown. When no low-cardinality route template is available, that issue uses `/` rather than the raw request path. A plain 500 response does not invent exception diagnostics.

Spring can resolve controller exceptions before they escape a servlet filter. `LogBrewSpringExceptionResolver` observes that earlier MVC boundary, records the same correlated typed issue with `spring.mvc.exception_resolver`, and returns `null` so the application's remaining resolvers keep normal control. The request marker shared with the filter prevents duplicate issues if an exception later escapes. Both paths omit exception messages, raw stack text, source code, local variables, bodies, arbitrary headers, cookies, full URLs, baggage, and tracestate.

## Request User and Breadcrumbs

Call `LogBrewTrace.setUser(...)` once you know who made the request, for example after authentication. Inside a servlet request, or any other active `LogBrewTrace` scope, every later log, issue, span, and metric of that request carries `context.subject`:

```java
import co.logbrew.sdk.LogBrewTrace;

LogBrewTrace.setUser(account.publicId()); // an opaque app-owned ID, not an email address or name
```

The ID stays with its own request, so it never reaches another request's events. Outside an active trace the call does nothing and returns `false`. Use `setUser(id, "anonymous")` for visitors who have not signed in. By default LogBrew stores only the ID you pass and its kind; it never collects email addresses, names, or IP addresses for you.

Apps that sign users in with Spring Security or with servlet container sign-in can let the servlet filter set the user. Set `logbrew.servlet.user-from-principal=true` in a Spring Boot app, or call `userFromPrincipal(true)` on a `LogBrewServletFilter` that you register yourself. The filter then sends the name of the request's signed-in principal (`HttpServletRequest#getUserPrincipal()`) as the user ID. Requests without a signed-in user get no user. The automatic filter runs after Spring Security, so it sees the user that Spring Security signed in. This option is off by default because a principal name is often an email address or a login name. Turn it on only when that name is an ID you can send. A `LogBrewTrace.setUser(...)` call later in the request replaces it.

Each request also keeps the breadcrumbs that led up to an error, and its issues carry them in order:

- Every record that `LogBrewLogbackAppender` or `LogBrewJulHandler` receives inside the request, as level, logger name, and message template. Arguments are never interpolated, so values passed to a logger stay out of breadcrumbs.
- Every call that an instrumented `RestClient`, `RestTemplate`, `WebClient`, or `LogBrewHttpClientTracing` makes inside the request, as an `http.client` breadcrumb with the method, URL, and status code. The Spring clients keep only `scheme://host[:port]` as the URL, and `LogBrewHttpClientTracing` keeps the route template. Paths, query strings, and user info stay out of the URL.
- Your own steps, added with `LogBrewTrace.addBreadcrumb(IssueBreadcrumb.create(timestamp, "checkout").message("payment submitted"))`.

A request keeps its newest 64 breadcrumbs and marks the issue `breadcrumbsTruncated` when older ones were dropped. Work handed to another thread with `LogBrewTrace.wrapCurrent(...)` shares the request's user and breadcrumbs. An issue that sets its own breadcrumbs keeps only those.

## Campaign Attribution

`LogBrewServletFilter` records where each visit came from. It reads `utm_source`, `utm_medium`, and `utm_campaign` from the request URL and the host name of the `Referer` header, if that site is not your own. These values become the `utm_source`, `utm_medium`, `utm_campaign`, and `referrer_domain` tags on the request span and metric and on every issue and log of that request. It reads no other query value and no referrer path, and it skips values longer than 100 characters. Tags you set on an event or the client win over these.

LogBrew analytics reads them as the `tag.utm_source` and `tag.referrer_domain` properties, so you can compare sign-ups by campaign or referring site. Outside the servlet filter, call `LogBrewTrace.setRequestSource(requestUrl, referer)` inside the request's active trace.

## Dependency Spans

Use `LogBrewOperationTracing` around app-owned database, cache, or queue calls when you want request-to-dependency timing without a Java agent, driver dependency, Redis/Kafka client dependency, or global patching:

```java
import co.logbrew.sdk.LogBrewOperationTracing;
import co.logbrew.sdk.SpanAttributes;
import co.logbrew.sdk.SpanEventSummary;
import co.logbrew.sdk.SpanLinkSummary;
import java.time.Instant;
import java.util.Map;

String orderId = LogBrewOperationTracing.databaseOperation(
    client,
    "select checkout",
    () -> "order_123",
    LogBrewOperationTracing.DatabaseOperation.create()
        .system("postgresql")
        .operationKind("query")
        .databaseName("orders")
        .statementTemplate("SELECT * FROM orders WHERE id = ?")
        .rowCount(1)
        .spanEvent(SpanEventSummary.create("db.rows").metadata(Map.of("rowCount", 1)))
        .metadata(Map.of("service", "checkout"))
);
```

For app-owned queue clients, pass a setter that writes exactly one W3C `traceparent` to the outgoing carrier, continue one incoming `traceparent` while processing, and add bounded links for batch receive/process spans:

```java
Map<String, String> messageHeaders = new java.util.LinkedHashMap<>();

LogBrewOperationTracing.queueOperation(
    client,
    "publish invoice",
    () -> {
        kafkaProducer.send(record);
        return null;
    },
    LogBrewOperationTracing.QueueOperation.create()
        .system("kafka")
        .operationKind("publish")
        .queueName("billing-events")
        .traceparentHeaderSetter(messageHeaders::put)
);

LogBrewOperationTracing.queueOperation(
    client,
    "process invoices",
    () -> {
        processBatch();
        return null;
    },
    LogBrewOperationTracing.QueueOperation.create()
        .system("kafka")
        .operationKind("process")
        .enqueuedAt(Instant.now())
        .incomingTraceparent(messageHeaders.get("traceparent"))
        .linkedMessageTraceparent(
            "00-33333333333333333333333333333333-4444444444444444-00",
            Map.of("partition", 2)
        )
        .linkedMessageTraceparent("00-55555555555555555555555555555555-6666666666666666-01")
);

client.span(
    "evt_span_queue_summary",
    Instant.now().toString(),
    SpanAttributes.create("manual queue summary", "77777777777777777777777777777777", "8888888888888888", "ok")
        .link(SpanLinkSummary.fromTraceparent("00-99999999999999999999999999999999-aaaaaaaaaaaaaaaa-01"))
);
```

The database, cache, and queue helpers create a child `LogBrewTraceContext`, activate it for the callback, record one span, return the original result, and rethrow the original operation error. Queue helpers normalize outgoing `traceparent` values, treat malformed incoming/linked propagation as non-fatal diagnostics via `onError(...)`, compute primitive `timeInQueueMs` from `enqueuedAt(...)` or accept an explicit broker latency through `timeInQueueMs(...)`, add safe OpenTelemetry-style messaging metadata such as `messaging.system`, `messaging.operation.name`, `messaging.operation.type`, `messaging.destination.name`, and `messaging.batch.message_count`, and cap span links at eight. Add `SpanEventSummary` values when a span needs small lifecycle markers such as row counts, enqueue checkpoints, or retry decisions. Events and links are capped, metadata is primitive-only, and failed dependency callbacks add an exception-type-only summary without exception messages or stack traces. Metadata is intentionally stripped of SQL text, parameters, connection details, hosts, cache keys/values, raw commands, payloads, message bodies, broker URLs, raw enqueue timestamps, arbitrary headers, cookies, and auth-like fields. These helpers do not import or patch Redis, Kafka, JMS, AMQP, or framework clients; automatic coverage should live in explicit integration packages with separate dependency and privacy validation.

For app-owned JMS or Jakarta Messaging code, use `LogBrewJmsTracing` around the message object you are already sending or processing. The helper uses reflection for `setStringProperty(String, String)` and `getStringProperty(String)`, so the base SDK does not add a `javax.jms` or `jakarta.jms` dependency:

```java
import co.logbrew.sdk.LogBrewJmsTracing;
import java.util.Map;

LogBrewJmsTracing.send(
    client,
    message,
    () -> {
        producer.send(message);
        return null;
    },
    LogBrewJmsTracing.ProducerConfig.create()
        .destinationName("billing-queue")
        .metadata(Map.of("service", "checkout-api"))
);

Object received = LogBrewJmsTracing.receive(
    client,
    () -> consumer.receive(500),
    LogBrewJmsTracing.ConsumerConfig.create()
        .destinationName("billing-queue")
        .messageCount(1)
);

LogBrewJmsTracing.process(
    client,
    received,
    () -> {
        handleMessage(received);
        return null;
    },
    LogBrewJmsTracing.ConsumerConfig.create()
        .destinationName("billing-queue")
        .timeInQueueMs(125.5)
);

LogBrewJmsTracing.processBatch(
    client,
    messages,
    () -> {
        handleBatch(messages);
        return null;
    },
    LogBrewJmsTracing.ConsumerConfig.create()
        .destinationName("billing-queue")
        .timeInQueueMs(250.5)
);
```

The JMS helper writes or reads only the `traceparent` string property, keeps the child trace active while app code runs, records `jms.produce`, `jms.receive`, `jms.process`, or `jms.process_batch` queue spans, emits the safe `messaging.*` metadata listed above, and treats property read/write failures or malformed batch propagation as non-fatal `onError(...)` diagnostics. `receive(...)` wraps the app-owned blocking or polling receive call and returns the original result; call `process(...)` after a message is returned when you want to continue incoming message trace context. `processBatch(...)` uses the first valid incoming message traceparent as the parent, links later valid message traceparents up to the shared span-link cap, and records the primitive batch `messageCount`. It does not create connections, patch sessions/producers/consumers/listeners, enumerate message properties, inspect destinations, capture message IDs, message bodies, payloads, arbitrary headers, broker addresses, raw propagation strings, baggage, tracestate, exception messages, or stack traces.

For Kafka producer code that already owns an `org.apache.kafka.clients.producer.Producer`, wrap it explicitly:

```java
import co.logbrew.sdk.LogBrewSpringKafkaTracing;
import java.util.Map;
import org.apache.kafka.clients.producer.Producer;

Producer<String, String> tracedProducer = LogBrewSpringKafkaTracing.producer(
    client,
    producer,
    LogBrewSpringKafkaTracing.ProducerConfig.<String, String>create()
        .eventIdPrefix("spring_kafka_produce")
        .metadata(Map.of("service", "checkout-api"))
);
```

For Spring Kafka producer factories, add the opt-in post-processor to your app-owned factory:

```java
import co.logbrew.sdk.LogBrewSpringKafkaTracing;
import org.springframework.kafka.core.DefaultKafkaProducerFactory;

producerFactory.addPostProcessor(
    LogBrewSpringKafkaTracing.producerPostProcessor(
        client,
        LogBrewSpringKafkaTracing.ProducerConfig.<String, String>create()
    )
);
```

The producer wrapper and post-processor replace only one W3C `traceparent`, keep a child trace active while the send and callback run, return the app-owned `Future`, propagate synchronous `Producer.send(...)` failures, and emit one `spring.kafka.produce:<topic>` span when the send callback runs. They preserve the original record by cloning headers before injection and do not capture keys, values, arbitrary headers, broker addresses, baggage, tracestate, exception messages, or stack traces.

For Spring Kafka producer code that already owns a `KafkaOperations`/`KafkaTemplate`, use `producerSend(...)` around the app-owned `ProducerRecord`:

```java
import co.logbrew.sdk.LogBrewSpringKafkaTracing;
import java.util.Map;
import org.apache.kafka.clients.producer.ProducerRecord;
import org.springframework.kafka.core.KafkaOperations;

ProducerRecord<String, String> record = new ProducerRecord<>("orders-events", orderId, payload);

LogBrewSpringKafkaTracing.producerSend(
    client,
    kafkaTemplate,
    record,
    LogBrewSpringKafkaTracing.ProducerConfig.<String, String>create()
        .eventIdPrefix("spring_kafka_produce")
        .metadata(Map.of("service", "checkout-api"))
);
```

The `KafkaOperations` helper clones record headers, replaces only one W3C `traceparent`, keeps a child trace active while Spring Kafka accepts the send, and emits one `spring.kafka.produce:<topic>` span when the returned future completes or Spring Kafka rejects the send synchronously. It preserves the original record, returns the app-owned or failed future, reports send failures with exception type only, and does not capture keys, values, arbitrary headers, broker addresses, baggage, tracestate, exception messages, or stack traces.

For Spring Kafka apps that already own a listener container factory, register `LogBrewSpringKafkaTracing` as an app-owned `RecordInterceptor`:

```java
import co.logbrew.sdk.LogBrewSpringKafkaTracing;
import java.util.Map;
import org.springframework.context.annotation.Bean;
import org.springframework.kafka.config.ConcurrentKafkaListenerContainerFactory;
import org.springframework.kafka.core.ConsumerFactory;
import org.springframework.kafka.listener.RecordInterceptor;

@Bean
RecordInterceptor<String, String> logbrewKafkaRecordInterceptor(LogBrewClient client) {
    return LogBrewSpringKafkaTracing.recordInterceptor(
        client,
        LogBrewSpringKafkaTracing.ConsumerConfig.<String, String>create()
            .eventIdPrefix("spring_kafka")
            .metadata(Map.of("service", "checkout-worker"))
    );
}

@Bean
ConcurrentKafkaListenerContainerFactory<String, String> kafkaListenerContainerFactory(
    ConsumerFactory<String, String> consumerFactory,
    RecordInterceptor<String, String> logbrewKafkaRecordInterceptor
) {
    ConcurrentKafkaListenerContainerFactory<String, String> factory =
        new ConcurrentKafkaListenerContainerFactory<>();
    factory.setConsumerFactory(consumerFactory);
    factory.setRecordInterceptor(logbrewKafkaRecordInterceptor);
    return factory;
}
```

The interceptor continues one incoming W3C `traceparent`, keeps the child trace active while listener code and LogBrew-aware loggers run, and emits one `spring.kafka.process:<topic>` span on success or failure. It records primitive framework, topic, sampled-state, duration, and non-negative `timeInQueueMs` from the Kafka record timestamp when available. It treats malformed propagation as a non-fatal diagnostic through `onError(...)`, preserves app-owned delegates, and clears active trace state during Spring Kafka lifecycle cleanup. It does not capture record keys, values, offsets, arbitrary headers, broker addresses, consumer group IDs, baggage, tracestate, exception messages, or stack traces.

Spring Boot apps can opt in to automatic app-owned Spring Kafka bean post-processing by exposing a `LogBrewClient` bean and setting `logbrew.kafka.enabled=true`. `LogBrewSpringBootKafkaAutoConfiguration` then adds LogBrew's producer post-processor to Spring Kafka producer factories and composes the record interceptor into listener container factories. It reuses the app-owned Spring Kafka beans, keeps producer and consumer tracing independently disableable with `logbrew.kafka.producer.enabled=false` or `logbrew.kafka.consumer.enabled=false`, and leaves Kafka tracing off when the explicit `logbrew.kafka.enabled=true` opt-in is absent. On Spring Kafka 3.x, a listener container factory that already has a record interceptor keeps that interceptor unchanged. To trace those listeners, pass your interceptor to `ConsumerConfig.delegate(...)` and set the LogBrew interceptor on the factory, as the example above shows.

```java
import co.logbrew.sdk.HttpTransport;
import co.logbrew.sdk.LogBrewClient;
import co.logbrew.sdk.LogBrewClientOptions;
import co.logbrew.sdk.TelemetryContext;
import co.logbrew.sdk.TelemetryResource;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
class LogBrewConfig {
    @Bean
    LogBrewClient logbrewClient() {
        return LogBrewClient.createAutomatic(
            null, // reads LOGBREW_SERVER_API_KEY
            "logbrew-java",
            "0.1.19",
            HttpTransport.builder().build(),
            LogBrewClientOptions.builder()
                .context(TelemetryContext.builder()
                    .resource(TelemetryResource.builder().service("checkout-api", "1.0.0").build())
                    .build())
                .build()
        );
    }
}
```

```properties
logbrew.kafka.enabled=true
logbrew.kafka.event-id-prefix=spring_kafka
```

The Spring Boot auto-configuration does not create ingest clients from properties, patch Kafka clients globally, replace payload handling, capture record keys, values, arbitrary headers, broker addresses, consumer group IDs, baggage, tracestate, exception messages, or stack traces.

For Spring Cache apps that already own a `CacheManager` or `Cache`, use `LogBrewSpringCacheTracing` when you want cache hit/write/delete spans under an active request or task trace:

```java
import co.logbrew.sdk.LogBrewSpringCacheTracing;
import org.springframework.cache.Cache;
import org.springframework.cache.CacheManager;

CacheManager tracedCacheManager = LogBrewSpringCacheTracing.instrumentCacheManager(
    cacheManager,
    client,
    LogBrewSpringCacheTracing.CacheConfig.create()
        .system("spring-cache")
        .eventIdPrefix("spring_cache")
);

Cache cache = tracedCacheManager.getCache("checkout-cache");
cache.put("cart-id", "value");
cache.get("cart-id");
cache.evictIfPresent("cart-id");
```

The wrapper delegates normal Spring Cache behavior, traces `get`, `retrieve`, `put`, `putIfAbsent`, `evict`, `evictIfPresent`, `clear`, and `invalidate`, and records only operation kind, cache system, cache name, hit/write booleans, sampled state, duration, and failure status; asynchronous completion failures also include a type-only exception summary. By default it requires an active `LogBrewTrace` so cache activity correlates with request spans without producing background root traces; set `traceWithoutActiveContext(true)` only when you intentionally want standalone cache spans. It does not capture cache keys, values, native cache objects, backend hosts, payloads, headers, baggage, tracestate, exception messages, stack traces, or Spring bean names.

For JDBC apps that already own a `java.sql.Connection` or `javax.sql.DataSource`, use `LogBrewJdbcTracing` when you want spans for statements created through those app-owned objects:

```java
import co.logbrew.sdk.LogBrewJdbcTracing;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.util.Map;
import javax.sql.DataSource;

DataSource tracedDataSource = LogBrewJdbcTracing.instrumentDataSource(
    dataSource,
    client,
    LogBrewJdbcTracing.ConnectionConfig.create()
        .system("postgresql")
        .databaseName("orders")
        .traceConnectionAcquisition(true)
        .metadata(Map.of("service", "checkout-api"))
);

Connection tracedConnectionFromPool = tracedDataSource.getConnection();

Connection tracedConnection = LogBrewJdbcTracing.instrumentConnection(
    connection,
    client,
    LogBrewJdbcTracing.ConnectionConfig.create()
        .system("postgresql")
        .databaseName("orders")
        .metadata(Map.of("service", "checkout-api"))
);

try (PreparedStatement statement = tracedConnection.prepareStatement(
    "SELECT * FROM orders WHERE id = ?"
)) {
    statement.setString(1, orderId);
    try (ResultSet result = statement.executeQuery()) {
        // Use result normally.
    }
}
```

The wrappers use only JDK JDBC interfaces and return the original JDBC results or exceptions. `instrumentDataSource(...)` delegates normal data-source behavior and wraps only connections returned by no-argument or two-argument `getConnection`. It stays statement-only by default; enable `traceConnectionAcquisition(true)` when you want one `jdbc:CONNECT` span for DataSource acquisition or pool-wait time. `instrumentConnection(...)` wraps `createStatement`, `prepareStatement`, and `prepareCall` results, emits one `jdbc:<VERB>` child span around `execute*` calls, records update counts when JDBC returns them, and can trace `commit()`/`rollback()` when `traceTransactions(true)` is set. LogBrew derives only the SQL verb locally, such as `SELECT` or `UPDATE`, after skipping leading SQL comments and quoted literals; it does not capture SQL text, bind values, result rows, connection URLs, driver metadata, network addresses, JDBC login argument values, arbitrary JDBC properties, baggage, tracestate, exception messages, or stack traces. It does not install a Java agent, register a driver, patch `DriverManager`, mutate SQL comments, or affect other data sources/connections.

Spring Boot JDBC apps can skip manual wrapping. When Spring Boot, `javax.sql.DataSource`, and an app-owned `LogBrewClient` bean are present, `LogBrewSpringBootJdbcAutoConfiguration` wraps initialized Spring `DataSource` beans through a bean post-processor and reuses the same `LogBrewJdbcTracing` privacy rules:

```properties
logbrew.jdbc.enabled=true
logbrew.jdbc.db-system=postgresql
logbrew.jdbc.db-name=orders
logbrew.jdbc.trace-connection-acquisition=false
logbrew.jdbc.trace-transactions=false
```

Set `logbrew.jdbc.enabled=false` to disable auto-wrapping. The auto-configuration skips scoped-target beans, already wrapped data sources, and Spring routing data sources; it does not create clients from properties, read connection metadata, record bean names, patch `DriverManager`, or capture SQL text, connection URLs, JDBC login arguments, baggage, or tracestate.

Spring Boot Cache apps can skip manual wrapping. When Spring Boot, Spring Cache, and an app-owned `LogBrewClient` bean are present, `LogBrewSpringBootCacheAutoConfiguration` wraps initialized Spring `CacheManager` beans through a bean post-processor and reuses the same `LogBrewSpringCacheTracing` privacy rules:

```properties
logbrew.cache.enabled=true
logbrew.cache.system=spring-cache
logbrew.cache.trace-without-active-context=false
```

Set `logbrew.cache.enabled=false` to disable auto-wrapping. The auto-configuration skips scoped-target beans and already wrapped cache managers; it does not create clients from properties, record bean names, inspect native cache objects, capture cache keys/values, or add baggage/tracestate propagation.

## Support Ticket Drafts

Use `SupportTicketDraft` to build the JSON body for a LogBrew support ticket. The helper validates the source and category, normalizes W3C trace IDs, redacts diagnostics, and returns a local draft:

```java
import co.logbrew.sdk.SupportTicketDraft;
import java.util.Map;

SupportTicketDraft draft = SupportTicketDraft.create(SupportTicketDraft.Input
    .create("sdk", "ingest_failure", "Telemetry flush failed", "Flush returned usage_limit_exceeded")
    .runtime("java 21")
    .framework("spring")
    .sdkPackage("co.logbrew:logbrew-sdk")
    .sdkVersion("0.1.19")
    .release("checkout@1.2.3")
    .traceId("4BF92F3577B34DA6A3CE929D0E0E4736")
    .diagnostics(Map.of(
        "attemptCount", 2,
        "apiKey", "lbw_ingest_hidden",
        "endpoint", "https://api.example/ingest?debug=true",
        "error", new IllegalStateException("contains local details")
    )));

System.out.println(draft.toJson());
```

The helper sends nothing. To open the ticket, send it to `POST /api/support/tickets` or run `logbrew support create`. See [Report a problem](https://docs.logbrew.co/guides/report-a-problem). Diagnostics are bounded to JSON-like values; auth values, cookies, tokens, local paths, URL origins, unsupported objects, and exception messages are redacted or omitted.

## HTTP Delivery

Use `HttpTransport` for real outbound delivery from server-side Java apps:

```java
import co.logbrew.sdk.HttpTransport;
import co.logbrew.sdk.LogAttributes;
import co.logbrew.sdk.LogBrewClient;
import co.logbrew.sdk.LogBrewClientOptions;
import co.logbrew.sdk.TelemetryContext;
import co.logbrew.sdk.TelemetryResource;
import co.logbrew.sdk.TransportResponse;
import java.time.Duration;
import java.time.Instant;
import java.util.Map;

LogBrewClient client = LogBrewClient.create(
    "LOGBREW_INGEST_KEY",
    "logbrew-java",
    "0.1.19",
    LogBrewClientOptions.builder()
        .context(TelemetryContext.builder()
            .resource(TelemetryResource.builder().service("checkout-api", "1.0.0").build())
            .build())
        .build()
);
client.log(
    "evt_log_001",
    Instant.now().toString(),
    LogAttributes.create("worker started", "info").logger("job-runner")
);

HttpTransport transport = HttpTransport.builder()
    .endpoint(HttpTransport.DEFAULT_ENDPOINT)
    .headers(Map.of("x-logbrew-source", "java-worker"))
    .timeout(Duration.ofSeconds(10))
    .build();

TransportResponse response = client.shutdown(transport);
System.err.println(response.statusCode());
```

`HttpTransport` uses Java 11's standard `java.net.http.HttpClient`, posts JSON, passes the SDK key through the `authorization` header, supports custom endpoint/header/client/timeout settings, discards response bodies, and maps client delivery failures into retryable `TransportException.network(...)` values so `LogBrewClient.flush(...)` can preserve queued events and retry. Inject a custom `HttpClient` when a service already owns proxy, TLS, timeout, executor, or transport settings.

### Bounded delivery

Use `DeliveryOptions` when a service needs explicit memory and request bounds:

```java
import co.logbrew.sdk.DeliveryOptions;
import co.logbrew.sdk.LogBrewClient;
import co.logbrew.sdk.LogBrewClientOptions;
import co.logbrew.sdk.TelemetryContext;
import co.logbrew.sdk.TelemetryResource;

DeliveryOptions delivery = DeliveryOptions.builder()
    .maxRetries(2)
    .maxQueueEvents(2_000)
    .maxQueueBytes(8L * 1024L * 1024L)
    .maxBatchEvents(100)
    .maxBatchBytes(512 * 1024)
    .onEventDropped(drop -> System.err.println(
        "dropped=" + drop.reason() + " bytes=" + drop.serializedBytes()))
    .build();

LogBrewClient client = LogBrewClient.create(
    "LOGBREW_INGEST_KEY",
    "logbrew-java",
    "0.1.19",
    LogBrewClientOptions.builder()
        .deliveryOptions(delivery)
        .context(TelemetryContext.builder()
            .resource(TelemetryResource.builder().service("checkout-api", "1.0.0").build())
            .build())
        .build()
);
```

Defaults retain at most 1,000 events and 4 MiB of serialized event JSON, then send requests containing at most 100 events and 512 KiB of UTF-8 JSON. Queue-byte accounting excludes the repeated SDK envelope and JSON collection separators; request-byte accounting includes the complete body. An event that cannot fit one bounded request is rejected before queueing. `pendingEvents()`, `pendingEventBytes()`, `droppedEvents()`, `droppedEventBytes()`, `TransportResponse.batches()`, `TransportResponse.acceptedEvents()`, and `EventDrop.serializedBytes()` expose numeric accounting without event messages, attributes, headers, URLs, or response bodies.

When the queue is full, new events are dropped with reason `queue_overflow`. A crash report (an issue with level `fatal` or `critical`) is the exception: it removes the oldest queued events that are not crash reports and that no flush, shutdown, or automatic delivery has already captured, and each removed event is reported with reason `evicted_for_fatal`. This also applies with encrypted restart persistence, where one crash report removes at most 32 older events. When that cannot make room, the crash report is dropped like any other event.

LogBrew sees these drops too. The next request body carries the per-reason counts since the last accepted report, such as `"client_report": {"report_id": "5f0c6a1e9b2d4c7a8e3f1b6d0a9c2e4f", "dropped_events": {"queue_overflow": 3}}`. The counts keep one `report_id` until a `2xx` response acknowledges a request that carried them, and LogBrew counts every resend of one report ID once, even when the resend carries different events. Drops recorded while a request is in flight wait for the next report. A report never sends a request of its own, is left out when nothing was dropped, caps each count at 1,000,000,000, and fits inside `maxBatchBytes`. `previewJson()` never includes it. Without a store, counts live in memory only, so drops not yet reported are lost when the process restarts; [encrypted restart delivery](#encrypted-restart-delivery) keeps them.

`flush(...)` freezes only the events present when that call starts, retries each serialized request without rebuilding it, and acknowledges each accepted prefix before moving to the next request. A failed request and all later work remain queued, including events captured while transport I/O is active. Concurrent flush and shutdown calls run serially without background workers; a transport callback that recursively calls flush or shutdown receives `reentrancy_error` instead of recursing. A failed shutdown leaves the client open with unaccepted work intact, while a successful shutdown rejects later writes.

Migration note: custom `Transport` implementations may now receive multiple sequential `send(...)` calls from one flush when queue contents exceed a request bound. Responses returned by `LogBrewClient` contain aggregate attempts, accepted batches, and accepted events. A direct two-argument `TransportResponse` reports one accepted batch only for a 2xx status and leaves `acceptedEvents()` at zero because the transport does not know the batch's event count. Delivery remains caller-driven by default and defaults to memory only: `LogBrewClient.create(...)` creates no timer or thread.

### Automatic delivery and health

Server processes that own a transport can explicitly opt into interval and queue-threshold delivery:

```java
import co.logbrew.sdk.AutomaticDeliveryOptions;
import co.logbrew.sdk.DeliveryHealth;
import co.logbrew.sdk.DeliveryOptions;
import co.logbrew.sdk.HttpTransport;
import co.logbrew.sdk.LogAttributes;
import co.logbrew.sdk.LogBrewClient;
import co.logbrew.sdk.LogBrewClientOptions;
import co.logbrew.sdk.TelemetryContext;
import co.logbrew.sdk.TelemetryResource;
import java.time.Duration;
import java.time.Instant;

LogBrewClient client = LogBrewClient.createAutomatic(
    "LOGBREW_INGEST_KEY",
    "logbrew-java",
    "0.1.19",
    HttpTransport.builder().build(),
    LogBrewClientOptions.builder()
        .deliveryOptions(DeliveryOptions.builder().build())
        .context(TelemetryContext.builder()
            .resource(TelemetryResource.builder().service("checkout-api", "1.0.0").build())
            .build())
        .build(),
    AutomaticDeliveryOptions.builder()
        .flushInterval(Duration.ofSeconds(1))
        .queueThreshold(100)
        .build()
);

client.log("evt_log_001", Instant.now().toString(), LogAttributes.create("started", "info"));
DeliveryHealth health = client.deliveryHealth();
client.shutdown();
```

An automatic client creates one lazy daemon scheduler only after work is queued. By default it sends 1 second after the first queued event or at 100 queued events, whichever comes first, so a single event is readable in about a second while bursts still share one request. Threshold and interval wakes reuse the same bounded queue, immutable request batching, accepted-prefix acknowledgement, encrypted store, and serialized flush path as the manual API. A wake that arrives during delivery is coalesced. Retryable 408, 5xx, or network exhaustion uses bounded equal-jitter delays. The built-in `HttpTransport` also accepts one strict `Retry-After` delta-seconds or IMF-fixdate value on retryable responses, clamps it to the configured maximum delay, and never lets it shorten the client safety delay. Missing, malformed, duplicate, ambiguous, or past guidance uses the equal-jitter fallback. Guidance on 401, validation, or other non-retryable responses is ignored. Custom transports do not receive or expose raw response headers.

A `429` response with `code: "usage_limit_exceeded"` in its JSON body pauses automatic sends and ignores any `Retry-After` value. Any other `429` with a readable `Retry-After` value (delta-seconds or an HTTP date; a past date counts as zero) or with `code: "rate_limited"` starts a timed wait instead: the client waits for the `Retry-After` delay, or its usual retry backoff when the header is missing, kept between 1 second and 1 hour plus up to 10 percent of random jitter, and capped at 1 hour. The failed batch stays first in the queue and is sent again unchanged when the wait ends, without any application call, while new events keep queueing within the usual limits. During the wait `deliveryHealth()` reports the `RETRYING` activity with the scheduled delay, not a pause. A `429` with neither pauses as before. `HttpTransport` reads at most 4 KiB of a `429` body only to find `code` and never keeps or reports it. A custom transport can request the same handling by returning `new TransportResponse(429, 1, retryAfter, code)`. `flush(transport)` still raises `transport_error` for any `429`.

Terminal outcomes, exhausted retry budgets, and process-ownership changes pause automatic sends without dropping queued work. When ingest caused the pause, the client sends the same batch again on its own as a probe: the first probe waits up to the max retry delay, each failed probe doubles the wait up to 5 minutes (or the max retry delay when it is longer), and the first accepted probe resumes normal delivery. Events captured during the pause wait for the probe and add no requests. During the pause `deliveryHealth()` reports the `PAUSED` activity, the pause reason, and the probe delay in `scheduledDelayMillis()`. A pause from a process-ownership change, a scheduler failure, or a failure inside the client before or after the send does not probe and waits for `resumeAutomaticDelivery()`. Call `resumeAutomaticDelivery()` to resume at once after the application corrects the cause; it cancels the pending probe. Recovery, restart, and shutdown clear active server guidance. `flush(transport)` and `shutdown(transport)` remain authoritative and cancel stale scheduled generations; `shutdown()` uses the owned transport, drains once, and terminates the scheduler.

`deliveryHealth()` returns one immutable, content-free `DeliveryHealth` snapshot with fixed lifecycle, activity, outcome, pause, drop, and retry-delay-source enums plus saturated queue, attempt, acceptance, failure, server-guidance, and scheduled-delay accounting. It never contains event IDs or content, API keys, endpoints, headers, raw clock values, filesystem paths, thread details, exception messages, response bodies, or free-form server text. The SDK installs no signal handler, shutdown hook, process hook, watcher, callback stream, or additional delivery queue.

### Encrypted restart delivery

Server processes on a POSIX filesystem can opt into authenticated restart persistence without changing their `Transport` or endpoint:

```java
import co.logbrew.sdk.DeliveryOptions;
import co.logbrew.sdk.EncryptedEventStore;
import co.logbrew.sdk.LogBrewClient;
import co.logbrew.sdk.LogBrewClientOptions;
import co.logbrew.sdk.TelemetryContext;
import co.logbrew.sdk.TelemetryResource;
import java.nio.file.Path;
import java.util.Arrays;

byte[] persistenceKey = loadPersistenceKey(); // 16, 24, or 32 bytes
try (EncryptedEventStore store = EncryptedEventStore.open(
    Path.of("/var/lib/checkout/logbrew"),
    persistenceKey
)) {
    LogBrewClient client = LogBrewClient.create(
        "LOGBREW_INGEST_KEY",
        "logbrew-java",
        "0.1.19",
        LogBrewClientOptions.builder()
            .deliveryOptions(DeliveryOptions.builder().encryptedEventStore(store).build())
            .context(TelemetryContext.builder()
                .resource(TelemetryResource.builder().service("checkout-api", "1.0.0").build())
                .build())
            .build()
    );

    client.recoverPersistedEvents();
    // Capture and flush normally. Admission is durable before the event enters memory.
    client.shutdown(transport);
} finally {
    Arrays.fill(persistenceKey, (byte) 0);
}
```

Persistence is disabled by default and adds no thread, timer, process hook, or dependency. The store encrypts canonical event bytes and stable event IDs with standard-library AES-GCM before memory admission, preserves the same count and UTF-8 byte bounds as the client, recovers contiguous records oldest first, and checkpoints only accepted prefixes. Each admission atomically advances an authenticated high-water boundary with its event record, so recovery rejects missing sole, interior, or trailing records instead of trusting a shorter queue. A crash report that evicts older events replaces their records with encrypted empty records in the same durable write that admits it, so after a restart the crash report is present, the evicted events are gone, and the record sequence still has no gaps. Retry bodies remain byte-identical after restart.

With a store, drop counts that LogBrew has not yet acknowledged survive a crash or restart, and a report that was already sent keeps its `report_id`, so LogBrew counts it once. The client saves them in an encrypted file next to the events: at once for a new report or drop reason, at most once a second during a drop burst, and again at shutdown. A failed save never blocks capture. Counts that cannot be read or are out of bounds are ignored and never stop recovery of queued events. The file holds reason codes, counts, and a random report ID only, and it is removed once a `2xx` response acknowledges them.

A store uses newer state only while it needs it: empty records from crash report eviction until their events are acknowledged, and the drop count file until its counts are acknowledged. A drained store has the shape that every earlier version opens. Earlier versions that find the newer state refuse to open the store with `persistence_layout_error` or `persistence_integrity_error`; they leave the files untouched and lose no queued events. Open the store with this version or later, or let it drain, and the earlier version opens it again. This version ignores trailing state that later versions may add to the drop count file. A failed shutdown leaves encrypted work available to the next process.

The caller owns the key and the store lifetime. Key bytes are copied only into process memory and are never written to the store. `recoverPersistedEvents()` or `purgePersistedEvents()` is required before capture. If a crash leaves a durable transaction intent, normal recovery fails closed; call `finalizePersistedTransactionAndRecover()` to authenticate its encrypted targets and digests, or explicitly purge. Only one process may own a store. Directory replacement, lock replacement, symbolic links, unknown files, record gaps, tampering, unsafe permissions, and ambiguous writes are rejected. Hard links are also rejected when the supported provider exposes `unix:nlink`.

An accepted prefix is authoritative as soon as its encrypted checkpoint is durable. If physical deletion of an acknowledged encrypted record fails afterward, that record may remain observable to the local filesystem owner until the next acknowledgement or explicit recovery retries deletion and synchronizes the directory. It is never re-exposed as pending telemetry; explicit recovery fails with `persistence_prune_error` when stale encrypted records cannot be removed safely.

The current implementation requires a filesystem that exposes atomic moves, stable file identity, directory syncing, link counts when available, and atomically created POSIX `0700` directories plus `0600` files. It returns `persistence_unsupported` instead of relying on umask or default ACLs when owner-only permissions cannot be proven. Encrypted filenames, file sizes, counts, and update timing remain observable to the local filesystem owner. There is no automatic key rotation, cross-host sharing, background upload, or `atexit` durability claim. See `examples/EncryptedRestartDelivery.java` for environment-driven key and directory setup.

## Standard Java Logging

For apps that already use `java.util.logging`, attach `LogBrewJulHandler` to the logger you own:

```java
import co.logbrew.sdk.LogBrewClient;
import co.logbrew.sdk.LogBrewClientOptions;
import co.logbrew.sdk.LogBrewJulHandler;
import co.logbrew.sdk.RecordingTransport;
import co.logbrew.sdk.TelemetryContext;
import co.logbrew.sdk.TelemetryResource;
import java.util.logging.Logger;

LogBrewClient client = LogBrewClient.create(
    "LOGBREW_INGEST_KEY",
    "logbrew-java",
    "0.1.19",
    LogBrewClientOptions.builder()
        .context(TelemetryContext.builder()
            .resource(TelemetryResource.builder().service("checkout-api", "1.0.0").build())
            .build())
        .build()
);
RecordingTransport transport = RecordingTransport.alwaysAccept();
LogBrewJulHandler handler = new LogBrewJulHandler(client, transport);

Logger logger = Logger.getLogger("checkout.worker");
logger.addHandler(handler);
logger.warning("cart queued");
logger.log(java.util.logging.Level.SEVERE, "checkout failed", new IllegalStateException("database unavailable"));
handler.flush();
```

The handler does not change the root logger, replace app-owned handlers, or require SLF4J/Logback/Log4j dependencies. It maps JUL levels into canonical LogBrew severities (`info`, `warning`, `error`, `critical`), captures the logger name, source class/method, thread id, sequence number, and exception type/message, and omits full stack-trace text unless `includeThrownStackTrace` is enabled in the constructor.

## SLF4J and Logback

For apps that already use SLF4J with Logback, attach `LogBrewLogbackAppender` to the Logback logger you own:

```java
import co.logbrew.sdk.LogBrewClient;
import co.logbrew.sdk.LogBrewClientOptions;
import co.logbrew.sdk.LogBrewLogbackAppender;
import co.logbrew.sdk.RecordingTransport;
import co.logbrew.sdk.TelemetryContext;
import co.logbrew.sdk.TelemetryResource;
import org.slf4j.LoggerFactory;
import org.slf4j.MDC;

LogBrewClient client = LogBrewClient.create(
    "LOGBREW_INGEST_KEY",
    "logbrew-java",
    "0.1.19",
    LogBrewClientOptions.builder()
        .context(TelemetryContext.builder()
            .resource(TelemetryResource.builder().service("checkout-api", "1.0.0").build())
            .build())
        .build()
);
RecordingTransport transport = RecordingTransport.alwaysAccept();
LogBrewLogbackAppender appender = new LogBrewLogbackAppender(client, transport, false);
appender.setName("LOGBREW");
appender.setEventIdPrefix("logback");
appender.start();

ch.qos.logback.classic.Logger logger =
    (ch.qos.logback.classic.Logger) LoggerFactory.getLogger("checkout.worker");
logger.addAppender(appender);
MDC.put("requestId", "req_123");
logger.atWarn().addKeyValue("cartId", 42).log("cart queued");
logger.error("checkout failed", new IllegalStateException("database unavailable"));
MDC.remove("requestId");
appender.stop();
```

The appender maps SLF4J/Logback levels into canonical LogBrew severities, captures the logger name, thread name, SLF4J markers, MDC values as `mdc.*`, fluent key/value pairs as `kv.*`, and exception type/message. Full stack-trace text is omitted unless `includeThrowableStackTrace` is enabled.

## Spring Boot

Spring Boot starters use Logback by default. Spring Boot resets Logback while the application starts, so it drops an appender that you attach before `SpringApplication.run(...)`. Attach `LogBrewLogbackAppender` from a bean instead. Spring creates beans after that reset, so the appender stays attached. Define the `LogBrewClient` bean once. The same bean also turns on the automatic servlet filter and JDBC data-source wrapping:

```java
import ch.qos.logback.classic.LoggerContext;
import co.logbrew.sdk.HttpTransport;
import co.logbrew.sdk.LogBrewClient;
import co.logbrew.sdk.LogBrewClientOptions;
import co.logbrew.sdk.LogBrewLogbackAppender;
import co.logbrew.sdk.TelemetryContext;
import co.logbrew.sdk.TelemetryResource;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

@Configuration
class LogBrewConfiguration {
    @Bean
    LogBrewClient logBrewClient() {
        return LogBrewClient.createAutomatic(
            null, // reads LOGBREW_SERVER_API_KEY
            "logbrew-java",
            "0.1.19",
            HttpTransport.builder().build(),
            LogBrewClientOptions.builder()
                .context(TelemetryContext.builder()
                    .resource(TelemetryResource.builder().service("checkout-api", "1.0.0").build())
                    .build())
                .build()
        );
    }

    @Bean
    LogBrewLogbackAppender logBrewLogbackAppender(LogBrewClient client) {
        LoggerContext context = (LoggerContext) LoggerFactory.getILoggerFactory();
        LogBrewLogbackAppender appender = new LogBrewLogbackAppender(client);
        appender.setContext(context);
        appender.setName("LOGBREW");
        appender.start();
        context.getLogger(Logger.ROOT_LOGGER_NAME).addAppender(appender);
        return appender;
    }
}
```

The appender sends each record through the client's automatic delivery. To send only your own logs, attach it to your package logger, for example `context.getLogger("com.example.checkout")`, instead of the root logger.

When the application context closes, Spring calls the client's `shutdown()`, which sends the queued events. If your code already called `shutdown()`, the second call sends nothing and does not fail.

## Examples

From `java/logbrew-java`:

The `examples` directory contains copyable snippets for creating a client, configuring bounded or encrypted restart delivery, producing a first useful telemetry payload, sending through `HttpTransport`, attaching `java.util.logging`, and configuring the optional Logback appender in your own Java service.

## Behavior

- `previewJson()` returns the queued batch as pretty JSON.
- `LogBrewClientOptions`, `TelemetryContext`, and `TelemetryResource` add bounded client/event resource, trace, session, subject, and tag context to every signal; safe Java runtime context is enabled by default and can be disabled explicitly.
- `LogBrewClient` keeps a bounded in-memory queue of 1,000 events and 4 MiB of serialized event JSON by default; use `DeliveryOptions` to tune count, byte, request, retry, and advisory drop bounds. When either queue bound is full, the newest event is dropped, content-free counters increment, and drop-callback failures do not interrupt application logging. The older `create(..., maxRetries, maxQueueSize, drop)` overload remains supported with the new default byte and request bounds.
- `EncryptedEventStore` adds explicit caller-owned AES-GCM restart persistence on supported POSIX filesystems without changing default memory delivery.
- `createAutomatic(...)` is an explicit transport-owned mode with one lazy scheduler; manual `create(...)` remains thread-free.
- `deliveryHealth()` exposes fixed content-free lifecycle, queue, retry-source, pause, acceptance, server-guidance, and drop accounting.
- `metric(...)` queues explicit, application-owned metric events with name, kind, value, unit, temporality, and low-cardinality metadata validation.
- `Traceparent` parses, creates, and derives span attributes from W3C `traceparent` values without adding OpenTelemetry or patching HTTP clients.
- `LogBrewOpenTelemetry` copies valid app-owned OpenTelemetry span context into LogBrew child trace context when only OpenTelemetry API jars are present; `LogBrewOpenTelemetrySdk` exposes an app-owned `spanExporter` or `spanProcessor` when the app also uses `opentelemetry-sdk-trace`.
- `LogBrewHttpClientTracing` wraps app-owned Java 11 `HttpClient.send(...)` and `sendAsync(...)` calls with one W3C `traceparent` and one privacy-bounded `http.client` span.
- `IssueAttributes.fromThrowable(...)` and the typed issue builders produce bounded exception identity, mechanism/handled state, structured frames, and caller-owned breadcrumbs without automatic exception messages or raw stacks.
- `LogBrewTrace.setUser(...)`, `LogBrewTrace.setRequestSource(...)`, and `LogBrewTrace.addBreadcrumb(...)` attach an opaque user, the visit source tags, and ordered breadcrumbs to the active request; Logback and JUL records inside the request become breadcrumbs as message templates.
- `LogBrewSpringHttpTracing` and `LogBrewSpringWebClientTracing` add privacy-bounded outbound spans to app-owned Spring HTTP clients without global hooks; Boot auto-configuration instruments matching builder/template beans once and honors `logbrew.http-client.enabled=false`.
- `LogBrewServletFilter` activates request-local trace context for Jakarta Servlet/Spring Boot handlers, emits one request span plus one duration metric, and records typed diagnostics only when an exception escapes.
- `LogBrewSpringBootAutoConfiguration` registers that filter only when Spring Boot, Jakarta Servlet, and an app-owned `LogBrewClient` bean are present.
- `LogBrewSpringExceptionResolver` observes controller exceptions without resolving them; `LogBrewSpringBootExceptionAutoConfiguration` registers it only when Spring MVC and an app-owned `LogBrewClient` bean are present.
- `LogBrewSpringCacheTracing` wraps app-owned Spring `CacheManager` or `Cache` objects with privacy-bounded cache hit/write spans under an active trace by default.
- `LogBrewSpringBootCacheAutoConfiguration` wraps app-owned Spring `CacheManager` beans when Spring Boot, Spring Cache, and an app-owned `LogBrewClient` bean are present.
- `LogBrewSpringBootJdbcAutoConfiguration` wraps app-owned Spring `DataSource` beans with privacy-bounded JDBC statement spans when Spring Boot, `DataSource`, and an app-owned `LogBrewClient` bean are present.
- `LogBrewOperationTracing` creates app-owned database, cache, and queue spans with bounded `SpanEventSummary` markers, without adding driver dependencies or automatic client patching.
- `LogBrewJmsTracing` traces app-owned JMS-style `send`, `receive`, `process`, and `processBatch` calls through app-owned callbacks and `setStringProperty` / `getStringProperty` without adding a JMS dependency or patching broker clients.
- `flush(transport)` sends a bounded start snapshot, retries immutable request bodies, acknowledges accepted prefixes, and retains failed or later work.
- `shutdown(transport)` serializes with active flushes, closes only after success, and reopens with unaccepted work after failure.
- `shutdown()` drains an automatic client through its owned transport and deterministically stops its scheduler.
- `shutdown()` and `shutdown(transport)` on a closed client send nothing and return an empty response, so a framework can close the client after your code did.
- `isClosed()` returns whether `shutdown(transport)` has closed the client.
- `HttpTransport` sends queued batches through dependency-free `java.net.http` delivery and applies strict bounded `Retry-After` guidance only to retryable automatic sends.
- `RecordingTransport.alwaysAccept()` is useful when you want to inspect queued JSON before network delivery.
- `LogBrewJulHandler` queues standard `java.util.logging` records without mutating global logging configuration.
- `LogBrewLogbackAppender` queues app-owned SLF4J/Logback records, including MDC and fluent key/value metadata, without changing global logger setup.
- `ProductTimeline` queues app-owned product and network action timelines without automatic visual replay, HTTP client patching, payload capture, or header capture.
- Spring Boot apps attach `LogBrewLogbackAppender` from an app-owned bean, after Spring Boot resets Logback during startup, while request tracing and JDBC data-source wrapping auto-register from the same app-owned client bean.
- `SdkException` exposes a stable `code()` and `detailMessage()` for user-facing failure handling.
