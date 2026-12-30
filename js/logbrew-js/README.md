# @logbrew/sdk

<p align="center">
  <img src="https://raw.githubusercontent.com/LogBrewCo/sdk/main/assets/brand/logbrew-logo-transparent-512.png" alt="LogBrew logo" width="96" height="96">
</p>

Public JavaScript SDK for creating LogBrew event batches, validating them locally, and flushing them through a transport.

- Documentation: [JavaScript SDK guide](https://docs.logbrew.co/guides/sdk-ingestion), [Docs home](https://docs.logbrew.co/introduction)
- Website: [logbrew.co](https://logbrew.co) (generous free tier, no card needed)
- AI coding agents and MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability)
- Package: [npm (@logbrew/sdk)](https://www.npmjs.com/package/@logbrew/sdk)

## Install

```bash
npm install @logbrew/sdk
pnpm add @logbrew/sdk
```

The package supports both ESM `import` and CommonJS `require`.
The shipped package also includes `.d.ts` and `.d.cts` declarations so ESM and CommonJS TypeScript consumers can install it directly without a separate build step.
The package ships copyable examples under `node_modules/@logbrew/sdk/examples/`. Use the fake `LOGBREW_API_KEY` placeholder in docs, keep the real key in your app configuration, and call `previewJson()` when you want to inspect queued JSON before sending. Type declarations document payload shapes such as `ReleaseAttributes`, `SpanAttributes`, `MetricAttributes`, transport responses, SDK errors, lifecycle helpers, W3C trace helpers, support-ticket draft helpers, product timeline helpers, console capture, Pino destination, and Winston transport APIs.

After install, discover and run the packaged examples:

```bash
node node_modules/@logbrew/sdk/examples/index.mjs --list
node node_modules/@logbrew/sdk/examples/index.mjs agent-timeline
npm --prefix node_modules/@logbrew/sdk/examples run agent-timeline
```

For Vite apps, add the build-time release-artifact plugin to `vite.config.js`. It enables hidden source maps and function-name preservation when your config has not made either choice, injects matching Debug IDs after the build, strips embedded source text and local source prefixes, writes a privacy-bounded manifest, and can upload the prepared artifacts before the build completes:

```js
import { createLogBrewViteReleaseArtifactsPlugin } from "@logbrew/sdk/vite-release-artifacts";

export default {
  plugins: [
    createLogBrewViteReleaseArtifactsPlugin({
      release: "web@1.2.3",
      environment: "production",
      service: "checkout-web",
      projectId: "550e8400-e29b-41d4-a716-446655440000",
      minifiedPathPrefix: "https://cdn.example/assets",
      upload: {
        endpoint: "https://api.logbrew.co/api/release-artifacts",
        allowHostedUpload: true,
        maxRetries: 2
      }
    })
  ]
};
```

Set `LOGBREW_RELEASE_ARTIFACT_TOKEN` in the build environment to a dedicated release-artifact token. Use `tokenEnv` when your CI uses a different environment variable name, or `dryRun: true` to prepare the complete build output without a network request. The plugin runs only during Vite builds, keeps upload disabled when `upload` is omitted, and fails the build when preparation or upload cannot complete safely. It never uses normal SDK ingest keys or account/session API values. When your app chooses `build.minify` or multiple Rolldown outputs explicitly, configure `keepNames` for that build; otherwise captured stacks retain shortened function labels.

The package also ships the dependency-free `logbrew-release-artifacts` command for JavaScript source-map preparation and upload. Use it after your frontend build to inject matching Debug IDs, strip embedded source text by default, and create a privacy-bounded manifest that can be inspected before upload:

```bash
npx logbrew-release-artifacts prepare-js \
  --build-dir dist \
  --strip-sources-content \
  --strip-source-prefix "$PWD" \
  --write

npx logbrew-release-artifacts manifest-js \
  --build-dir dist \
  --project-id 550e8400-e29b-41d4-a716-446655440000 \
  --release web@1.2.3 \
  --environment production \
  --service checkout-web \
  --minified-path-prefix https://cdn.example/assets \
  > logbrew-release-artifacts.json

npx logbrew-release-artifacts symbolicate-js \
  --build-dir dist \
  --manifest logbrew-release-artifacts.json \
  --stack-frame "at checkout (https://cdn.example/assets/app.js:1:1)"

npx logbrew-release-artifacts symbolicate-js \
  --build-dir dist \
  --manifest logbrew-release-artifacts.json \
  --issue-event ./captured-logbrew-issue.json \
  --source-root "$PWD" \
  --context-lines 1

npx logbrew-release-artifacts upload-js \
  --build-dir dist \
  --manifest logbrew-release-artifacts.json \
  --endpoint http://127.0.0.1:4319/release-artifacts \
  --dry-run
```

The `symbolicate-js` command resolves either one generated stack frame or a captured LogBrew issue event with `attributes.metadata.releaseArtifactDebugId`, `releaseArtifactCodeFile`, `errorFrameLine`, and `errorFrameColumn` through the prepared manifest. Use it to catch bad path prefixes, mismatched release/environment/service values, embedded source content, and local source-path leaks before deploy. Add `--source-root` only when you want the local report to include bounded app-owned source context; the source lines stay in the local command output and are not added to runtime SDK events or upload payloads. The `upload-js` command revalidates the manifest and can post the manifest/minified/source-map parts to a local loopback intake. For a hosted release-artifact endpoint, opt in explicitly and keep the release-artifact auth value in an environment variable:

```bash
export LOGBREW_RELEASE_ARTIFACT_AUTH="<release-artifact-auth>"

npx logbrew-release-artifacts upload-js \
  --build-dir dist \
  --manifest logbrew-release-artifacts.json \
  --endpoint https://api.logbrew.co/api/release-artifacts \
  --token-env LOGBREW_RELEASE_ARTIFACT_AUTH \
  --allow-hosted
```

Non-loopback endpoints require `--allow-hosted`, a UUID `projectId` created by `manifest-js --project-id`, HTTPS, and no embedded auth values, query strings, or fragments. Local loopback preparation remains valid without a project ID. The upload command never uses normal SDK ingest keys or account/session API auth values. Issues show symbolicated frames after LogBrew processes the matching release artifacts.

When you capture a JavaScript error, use `createIssueAttributesFromError()` to keep error metadata structured and source-map-friendly without sending raw stack text by default. The helper also follows `Error.cause` and `AggregateError.errors` into a bounded parent-first exception graph. The issue keeps the error message only in its `message` field, with whitespace collapsed and at most 1024 characters, and never copies it into metadata. Automatic messages are marked redacted, every node reports whether frames were captured, truncated, or unavailable, and unsafe accessors, cycles, or the eight-node cap mark the graph truncated instead of inventing evidence. React, browser, Node, Next.js, and React Native helpers reuse this same core projection. See the shared [exception-chain contract](../../README.md#exception-chains). A bundle prepared by the Vite plugin registers its Debug ID automatically; use `debugIdMap` only for a different app-owned build flow:

```js
import { createIssueAttributesFromError, LogBrewClient } from "@logbrew/sdk";

const client = LogBrewClient.create({
  apiKey: "LOGBREW_API_KEY",
  sdkName: "logbrew-js",
  sdkVersion: "0.1.63",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-web", version: "1.0.0" }
    }
  }
});

try {
  checkout();
} catch (error) {
  client.issue(createIssueAttributesFromError(error, {
    release: "web@1.2.3",
    environment: "production",
    service: "checkout-web",
    runtime: "browser",
    fingerprint: "checkout-runtime-error",
    evidence: {
      likelyRootCause: "The payment provider exhausted its retry budget.",
      likelyFixArea: { file: "src/payments/gateway.js", function: "chargeOrder", line: 42 },
      impact: { failedAction: "checkout.submit", userVisibleOutcome: "The order was not confirmed." },
      capturedFields: ["provider.status", "retry.count"],
      redactedFields: ["provider.message"]
    },
    debugIdMap: {
      "https://cdn.example/assets/app.js": "11111111-2222-4333-8444-555555555555"
    },
    metadata: { routeTemplate: "/checkout" }
  }));
}
```

The helper records the error name/message, a typed exception with capture mechanism and handled state, and up to 32 ordered generated `stackFrames`, with query strings, hashes, and local absolute prefixes removed. Each frame carries filename, positive line/column, a conservatively parsed function name when the runtime provides one, and an optional matched Debug ID. Applications that create frames directly may also provide bounded `function`, `module`, and `inApp` identity. Existing first-frame metadata remains available for compatible grouping and tooling. The helper also emits an `issueGroupingKey` based on source, error type, and the sanitized first frame, plus an optional app-owned `issueFingerprint` when you pass a stable, safe, low-cardinality `fingerprint`. Nested `Error.cause` chains and `AggregateError.errors` are summarized as bounded cause counts, types, and sources without copying nested messages or stacks. Raw stack text is included only with `includeErrorStack: true`.

`evidence` is explicit application knowledge, not an SDK inference. LogBrew labels `likelyRootCause` as a reported hypothesis and keeps `likelyFixArea` separate from observed frames. Field-state arrays make missing, redacted, and truncated evidence visible to API, CLI, dashboard, and agent consumers. Keep identities low-cardinality, use repository-relative file paths, and never put credentials, request bodies, personal data, or raw user input in these fields.

Use `addBreadcrumb()` for explicit navigation, state, action, or network steps that should appear on later issues. The client keeps only the most recent 64 entries and marks an issue with `breadcrumbsTruncated: true` after older entries are evicted. `clearBreadcrumbs()` removes the current history.

Each `log()` call is also kept as a breadcrumb (category `log.<logger>`, or `log.app` without a logger, message capped at 512 characters, no metadata), so the next issue shows the log lines that led to it. A client from `@logbrew/node` keeps its own breadcrumbs for each request instead.

```js
client.addBreadcrumb({
  category: "checkout",
  type: "user",
  level: "info",
  message: "Submitted checkout",
  data: { attempt: 2 }
});
```

Breadcrumb timestamps default to the current time. Each entry accepts only fixed keys, a bounded message, and at most eight flat primitive data fields. Nested objects, arrays, invalid timestamps, control characters, and oversized values are rejected. Do not include authentication material, user-entered text, raw identifiers, full URLs, query strings, headers, or request/response bodies. Automatic breadcrumbs never copy log metadata, console arguments after the first one, DOM text, or network payloads.

## Shared Telemetry Context

Give issues, logs, spans, actions, metrics, releases, and environments the same bounded identity and correlation data with the versioned `context` option. The JavaScript framework clients accept the same option, so middleware-generated and app-created events share one resource, deployment, session, subject, trace, and tag vocabulary.

```js
const client = LogBrewClient.create({
  apiKey: "LOGBREW_API_KEY",
  sdkName: "logbrew-js",
  sdkVersion: "0.1.63",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-web", version: "1.0.0" },
      deployment: { environment: "production", release: "web@1.0.0" },
      runtime: { name: "browser" },
      framework: { name: "react", version: "19" }
    },
    session: { id: "session_01" },
    subject: { id: "subject_01", kind: "anonymous" },
    tags: { plan: "team", region: "eu" }
  }
});

client.action({
  name: "checkout.started",
  status: "success",
  context: {
    schemaVersion: 1,
    trace: {
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "b7ad6b7169203331",
      sampled: true
    },
    tags: { funnel: "checkout" }
  }
});
```

Client context is copied at creation and merged into every event. Event context can replace the current trace, session, or subject and can add or override individual resource fields and tags. Inputs are validated before queueing: unknown fields, all-zero trace identifiers, empty sections, oversized values, and more than 32 tags are rejected.

In a browser, `addBrowserAttributionContext(context, window)` returns the context with the visit source added as tags: `utm_source`, `utm_medium`, `utm_campaign`, and `googsrc` from the landing URL and `referrer_domain` from an outside referring site, kept for the tab session. `@logbrew/browser` and `@logbrew/react` call it for you.

`isAutomatedBrowser()` checks the current navigator for WebDriver, known bot or headless user agents, and client hint brands that identify automation or name no browser. Pass a navigator to check another window. The check runs locally. By default, `@logbrew/browser` and `@logbrew/next` skip page views and Web Vitals from automated browsers and still capture errors. Set `captureAutomatedBrowsers: true` for synthetic monitoring.

For span events, the span's required top-level `traceId`, `spanId`, and optional `parentSpanId` remain the canonical span identity. Shared `context.trace` is intended to correlate issues, logs, actions, metrics, releases, and environments that do not already carry a required span identity.

`subject.id` and `session.id` are app-owned correlation identifiers, not profile fields. Use opaque identifiers and never put names, email addresses, IP addresses, authentication values, free-form user input, or other personal data in context or tags. The SDK does not discover a user, device, location, session, or product interaction automatically. Capture only the fields your application has deliberately approved, rotate anonymous identifiers according to your privacy policy, and keep tags low-cardinality.

## Example

```js
import { LogBrewClient, RecordingTransport } from "@logbrew/sdk";

const client = LogBrewClient.create({
  apiKey: "LOGBREW_API_KEY",
  sdkName: "logbrew-js",
  sdkVersion: "0.1.63"
});

client.release({
  version: "1.2.3",
  commit: "abc123def456",
  notes: "Public release marker"
});
client.environment({
  name: "production",
  region: "global"
});
client.issue({
  title: "Checkout timeout",
  level: "error",
  message: "Request timed out after retry budget"
});
client.log({
  message: "worker started",
  level: "info",
  logger: "job-runner"
});
client.span({
  name: "GET /health",
  traceId: "trace_001",
  spanId: "span_001",
  status: "ok",
  durationMs: 12.5
});
client.action({
  name: "deploy",
  status: "success"
});

console.log(client.previewJson());

const transport = RecordingTransport.alwaysAccept();
const response = await client.shutdown(transport);
console.error(JSON.stringify({ ok: true, status: response.statusCode, attempts: response.attempts, events: 6 }));
```

`RecordingTransport.alwaysAccept()` keeps batches in memory for local previews and does not send HTTP requests. To deliver events to LogBrew, pass `createNodeFetchTransport()` from `@logbrew/node` on servers or `createFetchTransport()` from `@logbrew/browser` in browsers.

Each capture method (`release`, `environment`, `issue`, `log`, `span`, `action`, and `metric`) takes the event attributes alone. The SDK then adds the event ID (`evt_<type>_` and 32 random hex characters) and the current time. For a span, the time is the span start: the current time minus `durationMs`. To set the ID and the time yourself, for example when you import past events, give them first: `client.log("evt_log_001", new Date().toISOString(), attributes)`. The timestamp must include a timezone offset. All other argument shapes throw an `SdkError` with code `validation_error`.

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

## Explicit Metrics

Use `client.metric()` when application code already knows the measurement name, value, unit, and aggregation shape. Metrics are queued like other events and are not collected automatically.

```js
client.metric({
  name: "checkout.requests",
  description: "Number of checkout requests accepted by the application.",
  kind: "counter",
  value: 42,
  unit: "{request}",
  temporality: "delta",
  metadata: { service: "checkout" }
});
```

Metric `kind` must be `counter`, `gauge`, or `histogram`. Counters and histograms must be non-negative and use `delta` or `cumulative` temporality; gauges use `instant` temporality and may be negative. An optional `description` gives humans and investigation tools stable meaning for the measurement; keep it generic, single-line, between 1 and 1,024 Unicode characters, and free of identifiers, personal data, or changing values. It is not a query dimension. Keep metric metadata primitive and low-cardinality, such as service, region, or route template.

## W3C Trace Context

Use `parseTraceparent()`, `createTraceparent()`, and `spanAttributesFromTraceparent()` when a JavaScript service needs to continue trace context from OpenTelemetry-compatible services or pass a W3C `traceparent` value downstream.

```js
import {
  createTraceContextHeaders,
  createTraceparentHeaders,
  LogBrewClient,
  RecordingTransport,
  spanAttributesFromTraceparent
} from "@logbrew/sdk";

const client = LogBrewClient.create({
  apiKey: "LOGBREW_API_KEY",
  sdkName: "logbrew-js",
  sdkVersion: "0.1.63",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-api", version: "1.0.0" }
    }
  }
});

const incomingTraceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
const span = spanAttributesFromTraceparent(incomingTraceparent, {
  name: "POST /checkout",
  spanId: "b7ad6b7169203331",
  status: "ok",
  durationMs: 18.4,
  events: [{ name: "cache.lookup", metadata: { hit: false, system: "redis" } }],
  links: [{
    traceId: "11111111111111111111111111111111",
    spanId: "2222222222222222",
    sampled: true,
    metadata: { relation: "batch_item" }
  }],
  metadata: { service: "checkout" }
});
client.span(span);

await fetch("https://example.invalid/payments", {
  headers: createTraceparentHeaders({
    traceId: span.traceId,
    spanId: span.spanId,
    traceFlags: "01"
  })
});

await fetch("https://example.invalid/fulfillment", {
  headers: createTraceContextHeaders({
    traceId: span.traceId,
    spanId: span.spanId,
    traceFlags: "01",
    tracestate: [{ key: "rojo", value: "00f067aa0ba902b7" }],
    baggage: [{ key: "release", value: "checkout@1.2.3" }]
  })
});

await client.flush(RecordingTransport.alwaysAccept());
```

The helpers validate the W3C `version-traceId-parentSpanId-traceFlags` shape, reject all-zero trace/span ids, normalize valid ids to lowercase, expose the sampled flag from `traceFlags`, and keep span metadata primitive-only. Optional span `events` record up to eight low-cardinality milestones with optional timestamps and primitive metadata only. Optional span `links` record up to eight privacy-bounded references to related trace/span IDs for batch, fan-out, queue, or retry workflows. `createTraceparentHeaders()` returns an explicit outbound carrier with only `traceparent`. `parseTracestate()`, `createTracestate()`, `parseBaggage()`, `createBaggage()`, and `createTraceContextHeaders()` add opt-in W3C `tracestate` and `baggage` propagation with bounded entry counts and header sizes. The helpers do not install OpenTelemetry, patch HTTP clients, infer baggage/tracestate automatically, or capture payloads; use them when you need explicit interop in code you own.

If your app already installs OpenTelemetry JS, use `logbrewTraceContextFromCurrentOpenTelemetrySpan()` to copy the current active OTel span into a LogBrew child trace before recording logs, spans, or actions:

```js
import {
  LogBrewClient,
  logbrewTraceContextFromCurrentOpenTelemetrySpan
} from "@logbrew/sdk";

const client = LogBrewClient.create({
  apiKey: "LOGBREW_API_KEY",
  sdkName: "logbrew-js",
  sdkVersion: "0.1.63",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-web", version: "1.0.0" }
    }
  }
});

const trace = logbrewTraceContextFromCurrentOpenTelemetrySpan();
if (trace) {
  client.log({
    message: "checkout step rendered",
    level: "info",
    logger: "checkout",
    metadata: {
      release: "checkout@1.2.3",
      environment: "production",
      traceId: trace.traceId,
      spanId: trace.spanId,
      parentSpanId: trace.parentSpanId,
      sampled: trace.sampled
    }
  });
}
```

The OpenTelemetry helpers also accept explicit `spanContext` and `span` objects through `logbrewTraceContextFromOpenTelemetrySpanContext()` and `logbrewTraceContextFromOpenTelemetrySpan()`. They duck-type the public OTel shape, return `null` when OpenTelemetry is absent or invalid, create a fresh LogBrew child span ID by default, and copy only valid trace ID, parent span ID, and sampled state.

If your app already owns an OpenTelemetry provider, `createLogBrewOpenTelemetrySpanProcessor()` can convert ended OTel `ReadableSpan` objects into queued LogBrew spans without making LogBrew own your provider, exporter, or instrumentation setup:

```js
import { SpanKind } from "@opentelemetry/api";
import { TracerProvider } from "@opentelemetry/sdk-trace";
import {
  createLogBrewOpenTelemetrySpanProcessor,
  LogBrewClient,
  RecordingTransport
} from "@logbrew/sdk";

const client = LogBrewClient.create({
  apiKey: "LOGBREW_API_KEY",
  sdkName: "logbrew-js",
  sdkVersion: "0.1.63",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-api", version: "1.0.0" }
    }
  }
});
const processor = createLogBrewOpenTelemetrySpanProcessor({
  client,
  transport: RecordingTransport.alwaysAccept(),
  eventAttributeKeys: ["cache.hit"],
  includeTraceSummary: true,
  linkAttributeKeys: ["messaging.operation.name"],
  metadata: { release: "checkout@1.2.3", environment: "production" }
});
const provider = new TracerProvider({ spanProcessors: [processor] });
const tracer = provider.getTracer("checkout-api");

const span = tracer.startSpan("GET /orders/:id", {
  kind: SpanKind.CLIENT,
  attributes: {
    "http.request.method": "GET",
    "http.response.status_code": 200,
    "http.route": "/orders/:id"
  }
});
span.addEvent("cache.lookup", { "cache.hit": false });
span.end();

await processor.forceFlush();
```

If your OpenTelemetry setup already uses standard processors such as `SimpleSpanProcessor` or `BatchSpanProcessor`, use `createLogBrewOpenTelemetrySpanExporter()` instead:

```js
import { TracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import {
  createLogBrewOpenTelemetrySpanExporter,
  LogBrewClient,
  RecordingTransport
} from "@logbrew/sdk";

const client = LogBrewClient.create({
  apiKey: "LOGBREW_API_KEY",
  sdkName: "logbrew-js",
  sdkVersion: "0.1.63",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-api", version: "1.0.0" }
    }
  }
});
const exporter = createLogBrewOpenTelemetrySpanExporter({
  client,
  transport: RecordingTransport.alwaysAccept(),
  includeTraceSummary: true,
  metadata: { release: "checkout@1.2.3", environment: "production" }
});
const provider = new TracerProvider({
  spanProcessors: [new SimpleSpanProcessor({ exporter })]
});
```

These examples use `@opentelemetry/sdk-trace` 3. With `@opentelemetry/sdk-trace-base` 2, use `BasicTracerProvider` and `new SimpleSpanProcessor(exporter)`; the LogBrew processor and exporter work the same with both.

The OTel processor and exporter follow normal OTel sampled-span behavior by default and summarize up to eight span events and eight links. Set `includeTraceSummary: true` when you also want one synthetic `opentelemetry.trace:<root-name>` span per trace on processor `forceFlush()`/`shutdown()` or exporter `export()`/`forceFlush()`/`shutdown()`; the summary carries the trace ID, span count, error count, root span ID/name/kind, duration, and safe service/environment/route metadata so a batch reads like one request or transaction. They copy only a small safe default set such as service, environment, route, method, status code, span kind, instrumentation scope, exception type, exception event count, escaped exception count, dropped-count metadata, and database, RPC, and messaging system names. They keep both the current keys (`db.system.name`, `rpc.system.name`, `messaging.system.name`) and the older keys (`db.system`, `rpc.system`, `messaging.system`). Exception counts scan the readable span's events, while emitted exception type lists stay bounded. Escaped exception events on unset-status spans mark the LogBrew span as `error`; explicit OTel `OK` status stays `ok`. Additional event/link/span/resource attributes require explicit allowlists, and high-risk keys such as full URLs, headers, query strings, payloads, cookies, private auth values, DB statements, exception messages, and stacks stay blocked. Concurrent flush calls use one active send and one coalesced trailing drain: later spans leave the queue before their caller completes, while a failed active send consumes no extra retry budget. These helpers do not add an OpenTelemetry dependency, patch clients, own tracer providers, serialize baggage or tracestate, copy raw propagation headers, or capture request/response bodies.

LogBrew severity categories are `info`, `warning`, `error`, and `critical`. The JavaScript SDK accepts common runtime aliases such as `trace`, `debug`, `warn`, and `fatal` for compatibility, then serializes canonical values before queued events are sent. The shared mapping is documented in the [LogBrew severity contract](../../README.md#what-you-can-capture).

## Event Filtering

Use `eventFilter` when your app needs a last-mile privacy or sampling gate before events enter the in-memory queue. The filter receives a copy of the already validated event, so severity aliases are already canonical and mutations inside the callback do not alter queued payloads. Return `false` to drop an event; return `true` or nothing to keep it.

```js
const client = LogBrewClient.create({
  apiKey: "LOGBREW_API_KEY",
  sdkName: "logbrew-js",
  sdkVersion: "0.1.63",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-api", version: "1.0.0" }
    }
  },
  eventFilter(event) {
    if (event.type === "log" && event.attributes.level === "info") {
      return false;
    }
    return true;
  }
});
```

Prefer removing sensitive values at the source before calling LogBrew. `eventFilter` is intentionally drop-only: it avoids broad mutable event processing, global scopes, and hidden context that can make observability payloads harder to reason about.

## Automatic Delivery

When a client owns a `transport`, it automatically sends queued work 1 second after the first queued event or when 50 events are waiting, whichever happens first, so a single event is readable in about a second while bursts still share one request. The one-shot timer starts only after capture, later events do not restart it, is `unref()`'d on Node.js, and is cancelled by manual flush, purge, or shutdown. Automatic sends reuse the same serialized flush path, immutable retry body, accepted-prefix acknowledgement, and persistent queue as manual calls. They do not install process, signal, page, or exit hooks.

```js
const transport = RecordingTransport.alwaysAccept();
const client = LogBrewClient.create({
  apiKey: "LOGBREW_API_KEY",
  sdkName: "logbrew-js",
  sdkVersion: "0.1.63",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-api", version: "1.0.0" }
    }
  },
  transport,
  deliveryIntervalMs: 1000,
  deliveryQueueThreshold: 50
});

client.log({
  level: "info",
  message: "checkout ready"
});

const health = client.deliveryHealth();
console.log(JSON.stringify(health));
await client.shutdown();
```

Set `automaticDelivery: false` for explicit manual-only operation; the owned transport still lets you call `flush()` and `shutdown()` without passing it again. Lower-level clients without an owned transport remain manual and continue to accept `flush(transport)` and `shutdown(transport)`. Retryable automatic failures use equal-jitter exponential backoff capped at 60 seconds. A `429` that carries a `Retry-After` delay or `code: "rate_limited"` waits that long, from 1 second to 1 hour plus up to 10 percent jitter, then resends the same batch on its own. Authentication failures, a `429` with `code: "usage_limit_exceeded"` or with neither signal, and other non-retryable failures pause automatic sends while retaining the exact failed batch. A paused delivery resends the same batch on its own as a probe: the first probe waits 30 to 60 seconds, each failed probe doubles the wait up to 5 minutes, and the first accepted probe resumes normal delivery. During the pause, `deliveryHealth()` reports the `paused` state, the reason, and the probe wait in `retryDelayMs`, and new captures wait for the probe. A failed `eventStore` operation pauses without a probe. An explicit successful `flush()` with the owned transport clears any pause at once.

`deliveryHealth()` returns a frozen, JSON-serializable schema. It reports lifecycle and delivery states, memory or persistent storage, current and startup-hydrated queue counts/bytes, in-flight and coalesced work, client-lifetime accepted totals, fixed drop reasons, bounded retry state, transport status classes, and monotonic-within-client transition timestamps. Counters saturate instead of overflowing. The snapshot never includes event content or IDs, messages or attributes, authentication material, transport destinations or headers, filesystem paths, arbitrary metadata, numeric HTTP status, response text, or raw errors.

## Queue Bounds

`LogBrewClient` keeps a count-and-byte-bounded in-memory queue so heavy logging bursts cannot grow without limit before the next flush. The defaults are 1000 events and 4 MiB of compact serialized event data. `pendingEvents()` and `pendingBytes()` expose the retained amount without exposing event content.

```js
const client = LogBrewClient.create({
  apiKey: "LOGBREW_API_KEY",
  sdkName: "logbrew-js",
  sdkVersion: "0.1.63",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-api", version: "1.0.0" }
    }
  },
  maxQueueSize: 500,
  maxQueueBytes: 2 * 1024 * 1024,
  maxBatchEvents: 100,
  maxBatchBytes: 256 * 1024,
  onEventDropped(drop) {
    console.warn("LogBrew dropped telemetry", drop.reason, drop.eventType);
  }
});
```

When either queue limit is full, LogBrew drops the incoming event and keeps earlier context unchanged. `queue_overflow` means the event-count limit was reached, `queue_bytes_overflow` means the compact event-byte limit was reached, and `event_too_large` means one event could not fit a request body by itself.

A fatal crash report (an issue with `fatal` or `critical` level) is the exception. When it does not fit, LogBrew removes the oldest queued events that are not fatal until it fits, and counts each removed event as `evicted_for_fatal`. It never removes events in a batch that is being sent or retried, and it removes nothing if the fatal still cannot fit. So a full queue drops a fatal only when everything else in it is fatal or in a batch that is being sent; that fatal is counted as `queue_overflow` or `queue_bytes_overflow`. A fatal larger than one request body is still dropped as `event_too_large`. Drop callbacks are advisory and must not interrupt application logging. The default queue remains memory-only; automatic delivery reduces normal flush work, while the app still calls `shutdown()` at its owned graceful-lifecycle boundary.

LogBrew sees these drops too. The next request body carries the per-reason counts since the last accepted report, such as `"client_report":{"report_id":"5f0c6a1e9b2d4c7a8e3f1b6d0a9c2e4f","dropped_events":{"queue_overflow":3}}`. The counts keep one `report_id` until a `2xx` response acknowledges a request that carried them, and LogBrew counts every resend of one report ID once, even when the resend carries different events. Drops recorded while a request is in flight wait for the next report. A report never sends a request of its own, is left out when nothing was dropped, lists at most 16 reasons, caps each count at 1,000,000,000, and fits inside `maxBatchBytes`. Without an `eventStore`, counts live in memory and drops not yet reported are lost when the process restarts. A store that also provides synchronous `loadClientReport()` and `saveClientReport(state)` keeps them: the client saves at once for a new report or reason and at most once a second during a drop burst, and after a restart resends a pending report under its original `report_id`. The Node and React Native persistent queues and browser `persistOffline` do this for you.

Server runtimes can supply an explicit synchronous `eventStore` when they need restart recovery. The core loads and revalidates compact records during client creation, persists each accepted event before adding it to memory, persists an accepted prefix before removing it from memory, and closes the store only after successful shutdown. `purgePendingEvents()` clears both layers only while no flush or shutdown is queued or active. Implementations must provide synchronous `load`, `append`, `acknowledge`, `purge`, and `close` methods; use the encrypted `persistentQueue` adapter in `@logbrew/node` instead of writing a filesystem adapter from scratch. A store can also provide a synchronous `remove(indexes)` that deletes the records at those ascending `load()` positions. Fatal eviction needs it: a full queue on a store without `remove` drops the fatal as before.

Flush requests are also bounded. Core and Node default to 100 events and 256 KiB of exact UTF-8 JSON per request. The browser factory defaults to 64 KiB so its normal request body cannot exceed the existing keepalive transport ceiling. A flush sends one queue snapshot in order, splitting it on either limit. The response reports total `attempts` and acknowledged `batches`. Existing clients that only set `maxQueueSize` keep working; the byte and batch settings are additive and are also accepted by the Node and browser client factories.

## Flush Failures

`flush()` calls are serialized so concurrent callers cannot send the same queue prefix. Each call owns the events present when its turn starts. Events captured while its transport is awaiting remain queued for the next flush. On page exit, `@logbrew/browser` sends those later events at once in their own request, and no new batch starts until that request gets its answer. A 2xx response removes only that acknowledged prefix; if a later batch fails, the failed batch and every later event remain in their original order. Retries reuse the exact same request body.

A `401` transport response raises `SdkError` with code `unauthenticated`; a `429` response raises code `rate_limited` and includes `retryAfterMs` when the transport exposes a `Retry-After` delay. Transports can also return `errorCode` from the `429` body. A `429` with `retryAfterMs` or `errorCode: "rate_limited"` raises a retryable error and automatic delivery waits it out; `errorCode: "usage_limit_exceeded"` or a `429` with neither signal pauses automatic delivery and probes it on its own schedule, like a `401`. HTTP `408`, `5xx`, and retryable `TransportError` exhaustion retain the failed bytes and schedule bounded equal-jitter backoff. `maxRetries` is the number of immediate retries after the first attempt and must be a non-negative integer. `shutdown()` cancels automatic scheduling, ignores new events and breadcrumbs without an error while it drains once and after it closes, closes only after success, and reopens the intact unsent remainder after failure. LogBrew does not derive account usage locally, sleep inside transport retries, or drop queued events on rate limits.

## Support Ticket Drafts

Use `createSupportTicketDraft()` to build the JSON body for a LogBrew support ticket. The helper validates the source and category, converts JavaScript camelCase inputs to the ticket fields, and redacts token-like diagnostics before returning the object.

```js
import { createSupportTicketDraft } from "@logbrew/sdk";

const draft = createSupportTicketDraft({
  source: "sdk",
  category: "ingest_failure",
  title: "Telemetry flush failed",
  description: "Flush returned usage_limit_exceeded",
  projectId: "proj_123",
  environment: "production",
  runtime: "node@22",
  framework: "express",
  sdkPackage: "@logbrew/sdk",
  sdkVersion: "0.1.63",
  release: "checkout@1.2.3",
  traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
  eventId: "evt_checkout_flush",
  diagnostics: {
    attemptCount: 2,
    retryable: false,
    endpoint: "https://api.example/ingest?debug=true",
    apiKey: "redacted by helper"
  }
});

console.log(JSON.stringify(draft, null, 2));
```

The helper sends nothing. To open the ticket, send it to `POST /api/support/tickets` or run `logbrew support create`. See [Report a problem](https://docs.logbrew.co/guides/report-a-problem). Diagnostics are bounded to JSON-like values; auth values, cookies, tokens, local paths, URL origins, hidden payloads, and unsupported objects are redacted or omitted.

## Agent-Readable Timelines

Use `createProductActionAttributes()` and `createNetworkMilestoneAttributes()` when a service already knows important product steps or API milestones. The helpers create normal `action` event attributes with primitive metadata that can be analyzed across many sessions without visual replay, global HTTP patching, payload capture, or header capture.

```js
import {
  createNetworkMilestoneAttributes,
  createProductActionAttributes,
  LogBrewClient
} from "@logbrew/sdk";

const client = LogBrewClient.create({
  apiKey: "LOGBREW_API_KEY",
  sdkName: "logbrew-js",
  sdkVersion: "0.1.63",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-api", version: "1.0.0" }
    }
  }
});

client.action(createProductActionAttributes({
  name: "checkout.submit",
  status: "running",
  sessionId: "sess_123",
  traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
  routeTemplate: "/checkout/:step",
  funnel: "checkout",
  step: "submit",
  metadata: { service: "checkout" }
}));

client.action(createNetworkMilestoneAttributes({
  routeTemplate: "/payments/:id",
  method: "POST",
  statusCode: 202,
  durationMs: 94,
  sessionId: "sess_123",
  traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
  metadata: { service: "checkout" }
}));
```

Timeline helpers keep only primitive metadata, strip query strings and hashes from route templates, normalize HTTP methods, infer failed network milestones from status codes `400` and above, and serialize through the existing `action` event type. Product actions also carry the reserved version-1 `interaction` analytics classification; network milestones do not. Keep metadata low-cardinality, such as `sessionId`, `traceId`, `routeTemplate`, `method`, `statusCode`, `durationMs`, `screen`, `funnel`, and `step`.

`PRODUCT_ANALYTICS_SCHEMA_VERSION` and `PRODUCT_ANALYTICS_KINDS` expose the classification values supported by the installed package. The reserved analytics fields cannot be replaced through caller metadata. See the repository [product analytics capture contract](../../README.md#product-analytics-capture) before constructing those fields directly.

The packaged `agent-timeline` example shows a two-event checkout timeline that an AI assistant can inspect without session replay or payload capture. It combines product action metadata, network milestone metadata, explicit `traceparent` propagation, and a drop-only `eventFilter` that removes low-value info logs:

```bash
node node_modules/@logbrew/sdk/examples/index.mjs agent-timeline
node node_modules/@logbrew/sdk/examples/index.mjs agent-timeline:cjs
```

## Console Capture

If an app already uses `console.info()`, `console.warn()`, or `console.error()`, install explicit capture on the console object you own:

```js
import { installLogBrewConsoleCapture, LogBrewClient, RecordingTransport } from "@logbrew/sdk";

const client = LogBrewClient.create({
  apiKey: "LOGBREW_API_KEY",
  sdkName: "logbrew-js",
  sdkVersion: "0.1.63",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-web", version: "1.0.0" }
    }
  }
});
const transport = RecordingTransport.alwaysAccept();
const capture = installLogBrewConsoleCapture({
  client,
  console,
  transport,
  levels: ["warn", "error"],
  logger: "console",
  metadata: { service: "checkout" }
});

console.warn("cart queued", { orderId: 42 });
console.error("checkout failed", new Error("database unavailable"));
await capture.flush();
capture.uninstall();
```

Console capture is opt-in. It calls the original console method first, captures only the configured levels, returns `uninstall()` so apps can stop capture cleanly, and omits error stack text unless `includeErrorStack: true` is set.

Each captured call is also kept as an issue breadcrumb (category `console`, message capped at 512 characters), so the next issue shows the console calls that led to it. The breadcrumb keeps only the first argument when it is a string, or the error name, so values passed after a format string stay out of it. When browser breadcrumbs or `@logbrew/node` already record console calls for the client, console capture adds no second breadcrumb. Pass `breadcrumbs: false` to turn this off.

## Pino Destination

If a Node app already uses Pino, pass the dependency-free LogBrew destination as Pino's output stream:

```js
import pino from "pino";
import { createLogBrewPinoDestination, LogBrewClient, RecordingTransport } from "@logbrew/sdk";

const client = LogBrewClient.create({
  apiKey: "LOGBREW_API_KEY",
  sdkName: "logbrew-js",
  sdkVersion: "0.1.63",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-api", version: "1.0.0" }
    }
  }
});
const transport = RecordingTransport.alwaysAccept();
const destination = createLogBrewPinoDestination({
  client,
  transport,
  logger: "pino",
  metadata: { service: "checkout" }
});

const logger = pino(destination);
logger.warn({ orderId: 42 }, "checkout slow");
logger.error(new Error("payment failed"), "checkout failed");
await destination.flush();
```

The Pino adapter reads JSON log lines, maps Pino `trace`/`debug` to LogBrew `info`, `warn` to `warning`, `error` to `error`, and `fatal` to `critical`, captures safe primitive Pino fields as `context.*`, captures serialized error name/message, skips noisy runtime defaults, and omits stack text unless `includeErrorStack: true` is set. Credential, authorization, cookie, body, payload, query, raw-URL, propagation-header, local-path, and stack fields are excluded even when they are primitive. It does not patch Pino or replace application logger ownership. The log message itself is telemetry, so retain normal Pino redaction and keep secrets or user-entered text out of messages.

When the app also uses a LogBrew Node or framework request helper, pass `traceProvider: getActiveLogBrewTrace` from `@logbrew/node` to add the current active `traceId`, `spanId`, optional `parentSpanId`, and `sampled` flag to each captured log. The provider is called per record, invalid or missing contexts are ignored, and no raw propagation headers, request data, payloads, or stack traces are captured.

## Winston Transport

If a Node app already uses Winston, add the dependency-free LogBrew transport to the app-owned logger:

```js
import winston from "winston";
import { createLogBrewWinstonTransport, LogBrewClient, RecordingTransport } from "@logbrew/sdk";

const client = LogBrewClient.create({
  apiKey: "LOGBREW_API_KEY",
  sdkName: "logbrew-js",
  sdkVersion: "0.1.63",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-api", version: "1.0.0" }
    }
  }
});
const transport = RecordingTransport.alwaysAccept();
const logbrewTransport = createLogBrewWinstonTransport({
  client,
  transport,
  logger: "winston",
  metadata: { service: "checkout" }
});

const logger = winston.createLogger({
  level: "info",
  format: winston.format.combine(winston.format.errors({ stack: true }), winston.format.timestamp()),
  transports: [logbrewTransport]
});

logger.warn("checkout slow", { orderId: 42 });
logger.error(new Error("payment failed"));
await logbrewTransport.flush();
```

The Winston adapter receives Winston `info` objects, maps `debug`/`silly` to LogBrew `info`, `warn` to `warning`, `error` to `error`, `fatal`/`critical` to `critical`, and other common Winston levels to `info`. It captures primitive info fields as `context.*`, captures nested `err`/`error` objects or formatted error stack name/message, omits stack text unless `includeErrorStack: true` is set, and exposes `onError` for capture failures. Like Winston's built-in transports, it sends only records that the transport `level` allows, or the logger level when the transport has no `level`. It does not mutate Winston globals or replace the app's logger.

Each Winston message is also kept as an issue breadcrumb (category `log.winston`, message capped at 512 characters, no info fields), so the next issue shows the log lines that led to it. With `@logbrew/node`, breadcrumbs written during a request stay with that request's issues. Pass `breadcrumbs: false` to turn this off.

Use the same `traceProvider: getActiveLogBrewTrace` option with LogBrew Node/framework helpers when you want Winston logs to carry the active request trace. The adapter only copies normalized W3C-shaped IDs and sampled state; it does not patch Winston globally or serialize arbitrary active context.

Use a clearly fake placeholder like `LOGBREW_API_KEY` in examples. Call `flush` or `shutdown` to send queued events through a transport, and use `previewJson()` when you want a stable local JSON preview before sending anything.

## Check delivery with the LogBrew CLI

Confirm delivery and read events back with the LogBrew CLI ([setup guide](https://docs.logbrew.co/guides/verify-setup)):

```bash
logbrew doctor --project <project_id>
```
