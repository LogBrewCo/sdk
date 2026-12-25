# @logbrew/browser

<p align="center">
  <img src="https://raw.githubusercontent.com/LogBrewCo/sdk/main/assets/brand/logbrew-logo-transparent-512.png" alt="LogBrew logo" width="96" height="96">
</p>

Browser helpers for the public LogBrew JavaScript SDK.

This package captures page views, synchronous browser errors, unhandled Promise rejections, product actions, app-owned network milestones, and opt-in browser timing spans while keeping validation, buffering, retry, flush, and shutdown behavior in `@logbrew/sdk`.

- Documentation: [Browser guide](https://docs.logbrew.co/guides/browser), [Docs home](https://docs.logbrew.co/introduction)
- Website: [logbrew.co](https://logbrew.co) (generous free tier, no card needed)
- AI coding agents and MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability)
- Package: [npm (@logbrew/browser)](https://www.npmjs.com/package/@logbrew/browser)

## Install

```bash
npm install @logbrew/sdk @logbrew/browser
pnpm add @logbrew/sdk @logbrew/browser
```

## Browser Setup

```js
import { installLogBrewBrowser } from "@logbrew/browser";

const logbrew = installLogBrewBrowser({
  clientKey: "LOGBREW_BROWSER_KEY"
});

logbrew.client.log("evt_log_001", new Date().toISOString(), {
  message: "browser app started",
  level: "info",
  logger: "browser"
});
```

`installLogBrewBrowser()` attaches `error` and `unhandledrejection` listeners with `addEventListener()`, captures an initial page-view span (not in an [automated browser](#automated-browsers)), creates one W3C trace context for the browser session, and returns a handle with `client`, `traceContext`, `flush()`, `shutdown()`, `previewJson()`, and `uninstall()`. The page-view span carries the versioned `page_view` analytics classification, the semantic `browser.navigation` operation, and a path-only surface; this classifies the span already being captured and does not add a second event. Page views plus explicit browser actions and network milestones also add privacy-bounded breadcrumbs to later issues. Its built-in fetch transport delivers on `pagehide` and hidden visibility with authenticated, bounded `keepalive` requests. A signal during a delivery sends only the queued events that no request carries yet, at once and in their own request, so Web Vitals reported on `visibilitychange` after `pagehide` still leave before the page closes. No batch leaves twice, a signal with no new events sends nothing, and `uninstall()` removes both listeners idempotently.

Automatic event IDs keep a readable signal prefix and use a fresh random suffix for each capture, so repeated visits and otherwise identical browser work remain distinct. The readable part repeats only the event name. When you set a path template, the ID holds the template and not the page path, and error and rejection IDs hold no error message. A captured event keeps that ID across delivery retries, and an explicit `idFactory` remains authoritative.

Route changes in single-page apps are explicit. Use `installLogBrewBrowserNavigationInstrumentation()` when your app wants LogBrew to observe `history.pushState`, `history.replaceState`, and `popstate`, create a fresh route trace context, and capture a page-view span for each path change. It is not installed by default.

`onFlush(response, context, details)` and `onCaptureError(error, context, details)` receive `details.reason` as `capture`, `online`, `pagehide`, or `visibility_hidden`, so apps can distinguish normal capture flushes from lifecycle and connectivity delivery without parsing browser events globally.

For browser apps, prefer a browser-scoped public key through `clientKey`. `apiKey` is still accepted for compatibility with lower-level SDK examples.

By default, browser metadata keeps the current path without query string or hash. The only query values the SDK reads are `utm_source`, `utm_medium`, `utm_campaign`, and `googsrc`, described in [Campaign Attribution](#campaign-attribution). It does not include document title or user agent unless `includeDocumentTitle` or `includeUserAgent` is enabled. Pass a low-cardinality `metadata.routeTemplate` when a concrete path contains identifiers and should group under a stable analytics surface. Pass `sanitizeMetadata(metadata, kind)` to remove or rewrite metadata before events are queued.

Set `flushOnOnline: false`, `flushOnPageHide: false`, or `flushOnVisibilityHidden: false` if your app wants to own lifecycle or connectivity delivery itself.

Lifecycle delivery never uses `sendBeacon`, a custom transport, or a fetch transport configured with `keepalive: false`. Unsupported or oversized work remains in the existing queue; it is not silently dropped. Each exit request is sent once, without the immediate `maxRetries` retries, because the browser can still deliver a keepalive request after its fetch fails. If it fails, the batch stays queued and the next flush sends it. Browsers limit the bodies of all pending `keepalive` requests of a page to 64 KiB together, so an exit request that does not fit fails at once and its events stay queued. After importing `createFetchTransport`, an app can deliver work that exceeds a deliberately lowered keepalive limit with `logbrew.client.flush(createFetchTransport({ keepalive: false }))`. Authentication, usage-limit, and nonretryable responses pause additional lifecycle sends until a later flush succeeds, from a capture, the `online` event, or an explicit `flush()`. A short rate limit (a `429` with `Retry-After` or `code: "rate_limited"`) does not. The client key stays in the `Authorization` header and is never added to the endpoint, query string, request body, persistence metadata, or delivery health.

## Automated Browsers

Automation scripts, uptime checks, and crawlers that open your pages in a browser do not count as visits and do not move your Web Vitals. A handle from `installLogBrewBrowser()` sends no page views and no Web Vitals from an automated browser. A browser is automated when `navigator.webdriver` is `true`, as under Playwright, Puppeteer, Selenium, or another WebDriver client, or when its client hint brands name a headless browser or no browser. Errors, logs, actions, and network spans from that browser still go out. The check reads only `navigator.webdriver` and the client hint brands. It never reads the user-agent string.

To keep page views and Web Vitals from automated browsers, for example for synthetic monitoring, set `captureAutomatedBrowsers: true`:

```js
const logbrew = installLogBrewBrowser({
  clientKey: "LOGBREW_BROWSER_KEY",
  captureAutomatedBrowsers: true
});
```

`isAutomatedBrowser(navigator)` from `@logbrew/sdk` runs the same check, so your app can use it for its own analytics.

## Campaign Attribution

`installLogBrewBrowser()` records where a visit came from. On the first page of a browser tab session it reads `utm_source`, `utm_medium`, `utm_campaign`, and `googsrc` from the page URL and the host name of the referring site, if that site is not your own. These values become the `utm_source`, `utm_medium`, `utm_campaign`, `googsrc`, and `referrer_domain` tags on every event of that session, including page views, actions, and errors. Later pages in the same tab keep the first values. `tag.googsrc` separates Google AI clicks from regular Google search visits.

Nothing else from the URL or the referrer is read: no other query parameters, no referrer path, and no values longer than 100 characters. Tags you pass in `context.tags` win over these. Set `captureAttribution: false` to turn this off.

Read the tags back as analytics properties, then compare sources:

```bash
logbrew analytics properties --project "<project_id>" --since 24h --json
logbrew analytics compare --project "<project_id>" --since 24h \
  --target-kind interaction --target-event signup_completed \
  --segment newsletter=Newsletter --segment-property newsletter:tag.utm_source=newsletter \
  --segment forum=Forum --segment-property forum:tag.referrer_domain=forum.example.org --json
```

## Returning Visitors

A site without sign-in can count returning visitors with an anonymous ID. Set `anonymousSubject: true` and the SDK keeps 1 random ID per browser. It adds the ID to every event as `context.subject` with `kind: "anonymous"`, so LogBrew retention and lifecycle analytics can count the same visitor across visits.

```js
const logbrew = installLogBrewBrowser({
  clientKey: "LOGBREW_BROWSER_KEY",
  anonymousSubject: true
});
```

This option is off by default. When it is off, the SDK stores no ID.

When it is on, the SDK stores 1 record in `localStorage` under the key `logbrew:browser:anonymous-subject`. The record holds a random UUID, its creation time, and its expiry time. Nothing else goes into the record: no IP address, user agent, or fingerprint. The ID expires 395 days (13 months) after the SDK creates it. Later visits do not extend this time. After expiry, the next event gets a new ID. Set a shorter time with `anonymousSubject: { maxAgeDays: 90 }`; the limit is 1 to 395 days. If `localStorage` is not available, the ID stays in page memory and ends when the page closes.

A subject that your app sets wins. If you set `context.subject` on the client or on an event, for example `{ id: "user_42", kind: "user" }` after sign-in, that event carries your subject and not the anonymous ID.

Control the ID after install:

```js
logbrew.anonymousSubject.enable();  // consent given: start or continue the ID
logbrew.anonymousSubject.reset();   // sign-out: remove the ID; the next event gets a new one
logbrew.anonymousSubject.disable(); // consent withdrawn: remove the ID and stop adding it
```

The ID is stored on the visitor's device. You own the site, so you decide if the law requires consent for it, for example under the ePrivacy rules in the EU. If it does, get consent before you set `anonymousSubject: true` or call `enable()`, and call `disable()` when the visitor withdraws consent. Tell visitors about the ID in your privacy policy.

`anonymousSubject` works only when `installLogBrewBrowser()` creates the client. It throws a configuration error together with the `client` option.

## Sessions

`installLogBrewBrowser()` adds a session ID to every event as `context.session.id`. The ID is 32 random hexadecimal characters. It holds no data about the visitor.

- The SDK keeps the session in the tab's `sessionStorage` under the key `logbrew:session`, so a reload in the same tab continues it. Each new tab starts a new session.
- A session ends after 30 minutes without events, or 4 hours after it starts. The next event then starts a new session.
- If `sessionStorage` is not available, the session stays in page memory and ends when the page closes.
- Set `session: false` to send no session ID. A `session` that you set in `context` replaces the automatic one.

The session works only when `installLogBrewBrowser()` creates the client. A client that you pass with the `client` option keeps its own context.

## Timing Metrics

Each request and page timing that the SDK sends as a span is also sent as a histogram metric, so dashboards can chart it without span queries:

| Source | Metric name | Unit | Metadata |
| --- | --- | --- | --- |
| Fetch and XHR spans | `http.client.duration` | `ms` | `method`, `requestPath`, `statusCode` |
| Document load timing | `browser.page_load.duration` | `ms` | `documentPath`, `navigationType` |
| Web Vitals | `browser.web_vital.<name>`, for example `browser.web_vital.lcp` | `ms`, or `1` for CLS | `vitalPath`, `rating` |

The metric carries the same `context.trace` and `context.session` as its span.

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

## Default Runtime Context

`installLogBrewBrowser()` and `createLogBrewBrowserClient()` add a small typed
runtime context to every release, environment, issue, log, span, action, and
metric. When the browser exposes low-entropy User-Agent Client Hints, the
context contains the browser brand and significant version, platform name, and
`mobile` or `desktop` device family. Browsers without those hints send only
`runtime.name: "browser"`.

This default reads only `navigator.userAgentData.brands`, `platform`, and
`mobile`. It never reads the legacy user-agent string, calls
`getHighEntropyValues()`, or collects a device model, architecture, OS version,
screen, language, memory, CPU, document value, host, network identifier, or
user identity. Caller-provided shared context remains authoritative and can add
explicit service, deployment, application, trace, session, opaque subject, or
safe tag context:

```js
const logbrew = installLogBrewBrowser({
  clientKey: "LOGBREW_BROWSER_KEY",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-web" },
      deployment: { environment: "production", release: "web@2026.07.04" }
    }
  }
});
```

Set `captureRuntimeContext: false` to disable only the automatic browser
defaults. Explicit `context` remains intact. When an app passes an already
created `client` to `installLogBrewBrowser()`, that client keeps the context
chosen when it was created.

## Browser Error Source Maps

Prepare and upload source maps with the `@logbrew/sdk` Vite release-artifact
plugin. The built bundle registers its Debug ID automatically, so captured
`error` and `unhandledrejection` issues carry release-artifact metadata without
an application-owned map:

```js
const logbrew = installLogBrewBrowser({
  clientKey: "LOGBREW_BROWSER_KEY",
  release: "web@2026.07.04",
  environment: "production",
  service: "checkout-web",
  runtime: "browser"
});
```

Use `debugIdMap` only as an explicit override for a different app-owned build
flow that cannot register Debug IDs at runtime.

Browser issues record a typed exception, an explicit unhandled capture mechanism, prior bounded breadcrumbs, a fixed error summary, path-only frames, line, column, low-cardinality grouping key, bounded cause-chain type/source summaries, optional Debug ID, release, environment, service, runtime, and active trace/span IDs. Automatic capture does not send exception messages. Every exception-chain message reports `redacted`, and `errorMessage` is absent from metadata. A frame from a browser extension script keeps its extension URL, such as `chrome-extension://<extension-id>/content.js`, so the `browser_extensions` inbound filter can drop errors that extensions throw on your pages. Raw stack text also stays out by default; set `includeErrorStack: true` only if your app has a clear redaction policy. Debug ID code files, grouping keys, and automatic breadcrumbs use sanitized event fields, so full URLs, hosts, query strings, hash fragments, headers, payloads, cookies, screenshots, replay data, baggage, and tracestate are not captured.

## Browser Error Suppression

Use `errorSuppressionRules` for known noisy browser issues that should not be queued or flushed, such as third-party widget errors your team has already triaged. Rules match only local event fields and report a safe summary through `onIssueSuppressed`:

```js
const logbrew = installLogBrewBrowser({
  clientKey: "LOGBREW_BROWSER_KEY",
  errorSuppressionRules: [{
    errorName: "ResizeObserverError",
    frameFile: /\/assets\/vendor-widget\.js$/u,
    reason: "third_party_resize_observer"
  }],
  onIssueSuppressed(summary) {
    console.debug("LogBrew issue suppressed", summary.reason);
  }
});
```

Rules can match `source`, `errorName`, `path`, `frameFile`, `groupingKey`, `fingerprint`, or `message` with strings, regular expressions, or arrays of either. Message matching happens inside the app before the SDK discards the raw message. When a rule matches, the returned value is `{ suppressed: true, reason }`; LogBrew does not enqueue the issue and does not flush the transport. Suppression summaries include only source, error type, current path, path-only frame file, grouping key, optional fingerprint, and reason. They do not include the raw message, stack text, full URL, host, query string, hash, headers, payloads, cookies, replay data, baggage, or tracestate.

For app-owned logic, pass `shouldCaptureError(event, summary)` and return `false` to suppress. The callback receives the same sanitized issue event that LogBrew would enqueue plus the smaller suppression summary.

## Structured Actions

Use `captureBrowserAction()` for the product steps your app already understands, such as clicks, form submits, route changes, retry decisions, or funnel steps. Use `captureBrowserNetwork()` for important API milestones that should be correlated with the same session or trace. These action events give LogBrew and AI agents a session timeline that can be analyzed across many users without requiring a person to watch individual recordings.

```js
import {
  captureBrowserAction,
  captureBrowserNetwork,
  installLogBrewBrowser
} from "@logbrew/browser";

const logbrew = installLogBrewBrowser({
  clientKey: "LOGBREW_BROWSER_KEY"
});

await captureBrowserAction({
  name: "checkout.clicked",
  status: "success",
  metadata: {
    funnel: "checkout",
    routeTemplate: "/checkout",
    sessionId: "sess_123",
    step: 2
  }
}, logbrew);

await captureBrowserNetwork({
  method: "POST",
  routeTemplate: "/api/checkout",
  statusCode: 503,
  durationMs: 842,
  sessionId: "sess_123",
  traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
  metadata: {
    funnel: "checkout",
    retryAttempt: 1
  }
}, logbrew);
```

Action and network metadata is sanitized to primitive values. Browser product actions carry the versioned `interaction` analytics classification; network milestones do not. Keep metadata low-cardinality and avoid raw selectors, full URLs, query strings, headers, request or response bodies, user-entered text, screenshots, or replay payloads unless your application owns a clear opt-in and redaction policy. `captureBrowserNetwork()` records route templates, methods, status codes, durations, trace IDs, session IDs, and your own primitive metadata; it does not patch `fetch` or inspect network payloads automatically. See the repository [product analytics capture contract](../../README.md#product-analytics-capture) for the reserved fields and compatibility rules.

## Resource Timing Spans

Use `captureBrowserResourceTiming()` when your app wants browser `PerformanceResourceTiming` entries to appear as trace spans under the current page or route trace. Pass `resourcePathTemplate` for high-cardinality routes so resource spans group by a stable path instead of a specific ID.

```js
import {
  captureBrowserResourceTiming,
  installLogBrewBrowser
} from "@logbrew/browser";

const logbrew = installLogBrewBrowser({
  clientKey: "LOGBREW_BROWSER_KEY"
});

for (const entry of performance.getEntriesByType("resource")) {
  if (entry.name.includes("/api/checkout/")) {
    await captureBrowserResourceTiming(entry, logbrew, {
      resourcePathTemplate: "/api/checkout/:id"
    });
  }
}
```

For app-owned automatic capture, opt in with `installLogBrewBrowserResourceTimingInstrumentation()` after setup. It uses `PerformanceObserver` for `resource` entries, can be removed with `uninstall()`, and is not enabled by default.

```js
import {
  installLogBrewBrowser,
  installLogBrewBrowserResourceTimingInstrumentation
} from "@logbrew/browser";

const logbrew = installLogBrewBrowser({
  clientKey: "LOGBREW_BROWSER_KEY"
});

const resources = installLogBrewBrowserResourceTimingInstrumentation(logbrew, {
  resourcePathTemplate({ path }) {
    return path.replace(/\/\d+$/u, "/:id");
  }
});

// Later, if your app owns teardown.
resources.uninstall();
```

Resource timing spans keep the active trace ID, create a child span ID, record duration, status code when the browser exposes it, initiator type, size fields, and bounded phase timings such as lookup, connect, TLS, request, and response time. They store only path/template metadata; full URLs, hosts, query strings, hash fragments, headers, request or response bodies, cookies, baggage, and tracestate are not captured.

## Document Load Timing Spans

Use `captureBrowserNavigationTiming()` when your app wants a browser `PerformanceNavigationTiming` entry to explain the initial document load under the current page or route trace. This gives one `browser.document <path>` child span with first-byte, name lookup, connect, TLS, request, response, DOM, and load-event timings without adopting hidden global tracing.

```js
import {
  captureBrowserNavigationTiming,
  installLogBrewBrowser
} from "@logbrew/browser";

const logbrew = installLogBrewBrowser({
  clientKey: "LOGBREW_BROWSER_KEY"
});

const [entry] = performance.getEntriesByType("navigation");

if (entry) {
  await captureBrowserNavigationTiming(entry, logbrew, {
    navigationPathTemplate: "/checkout"
  });
}
```

For app-owned one-shot capture after the browser load event, opt in with `installLogBrewBrowserNavigationTimingInstrumentation()`. It reads the current navigation entry once, waits until `load` has completed when needed, can be removed with `uninstall()`, and is not enabled by default.

```js
import {
  installLogBrewBrowser,
  installLogBrewBrowserNavigationTimingInstrumentation
} from "@logbrew/browser";

const logbrew = installLogBrewBrowser({
  clientKey: "LOGBREW_BROWSER_KEY"
});

const documentLoad = installLogBrewBrowserNavigationTimingInstrumentation(logbrew, {
  navigationPathTemplate({ path }) {
    return path.replace(/\/\d+$/u, "/:id");
  }
});

// Later, if your app owns teardown.
documentLoad.uninstall();
```

Document load timing spans keep the active trace ID, create a child span ID, record status, transfer sizes, first byte, DOM milestones, load-event timing, and bounded phase durations. They store only path/template metadata; full URLs, hosts, query strings, hash fragments, server timing records, headers, request or response bodies, cookies, baggage, and tracestate are not captured.

## Web Vitals Spans

Use `captureBrowserWebVital()` when your app already receives Web Vital metrics, such as from the optional `web-vitals` package. LogBrew turns each metric into a `browser.web_vital <name> <path>` child span under the active page or route trace, so LCP, CLS, INP, FCP, and TTFB can be read next to page-load, route, fetch, XHR, resource, action, log, and error events.

```js
import {
  captureBrowserWebVital,
  installLogBrewBrowser
} from "@logbrew/browser";
import { onLCP } from "web-vitals";

const logbrew = installLogBrewBrowser({
  clientKey: "LOGBREW_BROWSER_KEY"
});

onLCP((metric) => {
  void captureBrowserWebVital(metric, logbrew, {
    webVitalPathTemplate: "/checkout"
  });
});
```

If your app wants LogBrew to register multiple app-owned Web Vital callbacks at once, pass the imported callbacks through `installLogBrewBrowserWebVitalsInstrumentation()`.

```js
import {
  installLogBrewBrowser,
  installLogBrewBrowserWebVitalsInstrumentation
} from "@logbrew/browser";
import * as webVitals from "web-vitals";

const logbrew = installLogBrewBrowser({
  clientKey: "LOGBREW_BROWSER_KEY"
});

const webVitalSpans = installLogBrewBrowserWebVitalsInstrumentation(logbrew, {
  metricNames: ["LCP", "CLS", "INP", "FCP", "TTFB"],
  webVitalPathTemplate: "/checkout",
  webVitals
});

// Later, if your app owns teardown.
webVitalSpans.uninstall();
```

Web Vital spans keep the active trace ID, create a child span ID, record metric name, value, unit, rating, navigation type, delta, and safe timing subparts such as time to first byte or resource load duration when the metric provides them. They do not include DOM selectors, interaction targets, raw attribution entries, full URLs, hosts, query strings, hash fragments, headers, request or response bodies, cookies, user text, baggage, or tracestate.

## Interaction, Long-Task, and Long-Animation-Frame Timing Spans

Use `captureBrowserInteractionTiming()` when your app already receives `PerformanceEventTiming`, `first-input`, `longtask`, or `long-animation-frame` entries and wants click/input/main-thread latency next to the active route trace. Pass `interactionPathTemplate` so high-cardinality paths group under a stable route name.

```js
import {
  captureBrowserInteractionTiming,
  captureBrowserInteractionToNextPaint,
  installLogBrewBrowser
} from "@logbrew/browser";

const logbrew = installLogBrewBrowser({
  clientKey: "LOGBREW_BROWSER_KEY"
});

for (const entry of performance.getEntriesByType("event")) {
  await captureBrowserInteractionTiming(entry, logbrew, {
    interactionPathTemplate: "/checkout"
  });
}
```

If your app already buffers `PerformanceEventTiming` entries for a view, use
`captureBrowserInteractionToNextPaint()` to emit one INP-style ranked summary
span. Pass `interactionCount` from `performance.interactionCount` when
available; LogBrew keeps only the slowest bounded candidates and records the
p98-style rank, not every click target.

```js
await captureBrowserInteractionToNextPaint(performance.getEntriesByType("event"), logbrew, {
  interactionCount: performance.interactionCount,
  interactionPathTemplate: "/checkout"
});
```

For app-owned automatic capture, opt in with `installLogBrewBrowserInteractionTimingInstrumentation()`. It uses `PerformanceObserver` for `event` and `longtask` entries, can be removed with `uninstall()`, and is not enabled by default.

```js
import {
  installLogBrewBrowser,
  installLogBrewBrowserInteractionTimingInstrumentation
} from "@logbrew/browser";

const logbrew = installLogBrewBrowser({
  clientKey: "LOGBREW_BROWSER_KEY"
});

const interactions = installLogBrewBrowserInteractionTimingInstrumentation(logbrew, {
  interactionDurationThresholdMs: 40,
  interactionPathTemplate({ path }) {
    return path.replace(/\/\d+$/u, "/:id");
  }
});

// Later, if your app owns teardown.
interactions.uninstall();
```

When the browser reports `PerformanceObserver.supportedEntryTypes` with `long-animation-frame`, the default observer captures `event` plus `long-animation-frame`; older browsers keep the `event` plus `longtask` fallback. You can pass `entryTypes` explicitly if your app owns a different policy.

Interaction timing spans keep the active trace ID, create a child span ID, and record entry type, interaction type, interaction ID, input delay, processing duration, presentation delay, start time, task name, long-animation-frame blocking/render/style timing, aggregate script duration/count, INP-style candidate rank, view interaction count, and route template when available. They do not include DOM targets, selectors, element text, script URLs, script function names, script invokers, attribution script URLs, full URLs, hosts, query strings, hash fragments, headers, request or response bodies, cookies, user text, baggage, or tracestate.

## Fetch Spans

Use `createLogBrewBrowserFetch()` when browser API calls should become trace spans and optionally propagate W3C `traceparent` to your own backend. This wraps an app-owned `fetch` function and is separate from the lower-level `createTraceparentFetch()` header helper.

```js
import {
  createLogBrewBrowserFetch,
  installLogBrewBrowser
} from "@logbrew/browser";

const logbrew = installLogBrewBrowser({
  clientKey: "LOGBREW_BROWSER_KEY"
});

const logbrewFetch = createLogBrewBrowserFetch(logbrew, {
  resourcePathTemplate({ path }) {
    return path.replace(/\/\d+$/u, "/:id");
  },
  tracePropagationTargets: [/^\/api\//]
});

await logbrewFetch("/api/orders/123", {
  method: "POST",
  body: JSON.stringify({ cartId: "cart_123" })
});
```

`createLogBrewBrowserFetch()` creates an `http.client` child span under the active page or route trace, injects exactly one normalized `traceparent` only when `tracePropagationTargets` matches, measures duration, records method, path/template, status code, response content length when exposed, and error type for network failures, then rethrows the original fetch error. It never captures request or response bodies, arbitrary headers, full URLs, hosts, query strings, hash fragments, cookies, error messages, baggage, or tracestate.

If your app intentionally wants a global browser fetch patch, opt in with `installLogBrewBrowserFetchInstrumentation()` and keep the returned teardown handle.

```js
const fetchInstrumentation = installLogBrewBrowserFetchInstrumentation(logbrew, {
  resourcePathTemplate: "/api/orders/:id",
  tracePropagationTargets: [/^\/api\/orders\//]
});

// Later, if your app owns teardown.
fetchInstrumentation.uninstall();
```

Fetch instrumentation is not installed by default. If your XHR calls already go through an app-owned wrapper, use `captureBrowserXhrSpan()` or `captureBrowserResourceTiming()` instead of prototype instrumentation.

## XHR Spans

Use `installLogBrewBrowserXhrInstrumentation()` only when your app intentionally wants LogBrew to observe browser `XMLHttpRequest` calls. It patches `XMLHttpRequest.prototype.open/send` after explicit install and returns a teardown handle.

```js
import {
  installLogBrewBrowser,
  installLogBrewBrowserXhrInstrumentation
} from "@logbrew/browser";

const logbrew = installLogBrewBrowser({
  clientKey: "LOGBREW_BROWSER_KEY"
});

const xhrInstrumentation = installLogBrewBrowserXhrInstrumentation(logbrew, {
  resourcePathTemplate({ path }) {
    return path.replace(/\/\d+$/u, "/:id");
  },
  tracePropagationTargets: [/^\/api\//]
});

// Later, if your app owns teardown.
xhrInstrumentation.uninstall();
```

XHR instrumentation creates an `http.client` child span under the active page or route trace, injects exactly one normalized `traceparent` only when `tracePropagationTargets` matches, measures duration, records method, path/template, status code, response content length when exposed, and event type for network failures such as `error`, `abort`, or `timeout`. It never captures request or response bodies, arbitrary headers, full URLs, hosts, query strings, hash fragments, cookies, error messages, baggage, or tracestate.

If your app already has its own XHR wrapper, use `captureBrowserXhrSpan()` or `createBrowserXhrSpanEvent()` with your sanitized request summary instead of installing prototype instrumentation.

## Fetch Transport

```js
import { createFetchTransport, installLogBrewBrowser } from "@logbrew/browser";

installLogBrewBrowser({
  clientKey: "LOGBREW_BROWSER_KEY",
  transport: createFetchTransport({
    endpoint: "https://api.logbrew.co/v1/events",
    maxKeepaliveBodyBytes: 64 * 1024
  })
});
```

`createFetchTransport()` uses browser `fetch` with `keepalive: true` by default so explicit page-lifecycle flushes can finish during navigation. To keep that behavior predictable, LogBrew refuses keepalive payloads above `maxKeepaliveBodyBytes` before calling `fetch`; the queued events remain available for a later non-keepalive flush. Set `keepalive: false` for app-owned large-batch delivery. LogBrew does not use `sendBeacon` by default because beacon cannot send the same Authorization header as `fetch`; use the explicit beacon transport only when your intake endpoint accepts the Authorization-headerless browser beacon envelope.

## Optional Beacon Transport

Use `createBeaconTransport()` for app-owned page-exit delivery only when the target endpoint accepts a JSON body shaped as `{ ingest_key, envelope }`.

```js
import { createBeaconTransport, installLogBrewBrowser } from "@logbrew/browser";

installLogBrewBrowser({
  clientKey: "LOGBREW_BROWSER_KEY",
  transport: createBeaconTransport({
    endpoint: "https://example.com/logbrew/browser-beacon",
    maxBeaconBodyBytes: 60 * 1024
  })
});
```

The beacon transport sends a `Blob` with `Content-Type: application/json` when the browser supports it, falls back to `fetch` when `sendBeacon` is unavailable, refused, or the body exceeds `maxBeaconBodyBytes`, and never places the browser key in the URL or request headers. The fallback fetch uses the same body-authenticated envelope and disables `keepalive` for oversized bodies to avoid browser keepalive failures. Persisted delivery still stores only the original sanitized telemetry envelope, not the browser key.

When an intake returns HTTP `429`, the browser transport reads the standard `Retry-After` header and passes it to the core SDK as `retryAfterMs`, and reads a `code` from a response body of up to 4 KiB as `errorCode`. The flush then raises `SdkError` code `rate_limited`, preserves queued events, and avoids immediate retry. With `Retry-After` or `code: "rate_limited"`, automatic delivery waits from 1 second to 1 hour and then resends on its own; with `code: "usage_limit_exceeded"` or neither signal, it pauses and resends the same batch on its own as a probe, from 30 seconds up to 5 minutes apart.

Browser clients inherit the core SDK's count-and-byte-bounded in-memory queue and race-safe request splitting. The browser factory uses a 64 KiB request default so normal batches fit the existing keepalive transport limit; set both `maxBatchBytes` and `maxKeepaliveBodyBytes` deliberately if the app changes that ceiling. Pass `maxQueueSize`, `maxQueueBytes`, `maxBatchEvents`, `maxBatchBytes`, and `onEventDropped` to `installLogBrewBrowser()` or `createLogBrewBrowserClient()` when the app wants explicit high-volume tuning and drop reporting. LogBrew also flushes queued in-memory events on the browser `online` event by default, which helps after temporary connectivity loss.

## Optional Persisted Delivery

Use `persistOffline: true` when a browser app should keep failed batches in Web Storage across a reload, navigation, or temporary offline session.

```js
import { installLogBrewBrowser } from "@logbrew/browser";

const logbrew = installLogBrewBrowser({
  clientKey: "LOGBREW_BROWSER_KEY",
  persistOffline: {
    maxStoredBatches: 10,
    maxStoredBytes: 256 * 1024,
    storage: window.localStorage
  }
});
```

Persisted delivery stores only the already-sanitized JSON batch body. It does not store the browser key, request headers, cookies, raw payloads, full URLs, query strings, or hash fragments. Stored batches are bounded by `maxStoredBatches` and `maxStoredBytes`, deduplicated by exact batch body, replayed on install and on `online`, and cleared after a successful replay. If the same page session still has the failed events in memory, LogBrew treats that in-memory queue as the source of truth and avoids replaying its own persisted copy separately. With `persistOffline`, drop counts not yet reported are also kept in the tab's `sessionStorage`, so a reload or a reopened tab sends them with its original `report_id`, and LogBrew counts a report once even when another tab replays the stored batch that carried it.

When the browser provides the Web Locks API, automatic storage, delivery, acknowledgement, and replay are serialized per storage key so multiple tabs do not deliver the same persisted batch concurrently. Browsers without Web Locks, or runtimes that reject lock acquisition, retain the same persistence behavior without cross-tab coordination. Custom runtimes can provide a compatible `lockManager`; lock names contain neither the browser key nor telemetry data.

Use `createPersistentBrowserTransport({ transport, storage })` when your app wants to wrap a custom browser transport directly. Persistence is explicit recovery for the documented header-based `fetch` delivery path; it is not a hidden background worker or `sendBeacon` fallback.

Use `RecordingTransport.alwaysAccept()` from `@logbrew/sdk` when you want to inspect queued browser events before network delivery.

## Trace Propagation

Use `createTraceparentFetch()` when the browser app should connect frontend work to backend traces. Propagation is target-scoped by default: no `traceparent` header is attached unless the request URL matches `tracePropagationTargets`.

```js
import {
  createBrowserTraceContext,
  createTraceparentFetch
} from "@logbrew/browser";

const traceContext = createBrowserTraceContext();

const tracedFetch = createTraceparentFetch({
  traceContext,
  tracePropagationTargets: [
    "https://api.example.com/",
    /^\/api\//
  ]
});

await tracedFetch("/api/checkout", {
  method: "POST",
  body: JSON.stringify({ cartId: "cart_123" })
});
```

`installLogBrewBrowser()` creates a shared `traceContext` automatically and uses it for the initial page-view span. Every other event from that client, such as an action, error, unhandled rejection, network milestone, log, or metric, carries the same trace in `context.trace` (`traceId`, `spanId`, and `sampled`). Pass `traceContext: logbrew.traceContext` to `createTraceparentFetch()` when the browser request should use the same trace as the page and product actions.

If your app renews the active trace on SPA navigation, pass a provider so each request gets the current route trace:

```js
const tracedFetch = createTraceparentFetch({
  traceContext: () => logbrew.traceContext,
  tracePropagationTargets: [/^\/api\//]
});
```

`tracePropagationTargets` accepts strings, regular expressions, or `(url) => boolean` functions. String URL targets apply only to the same origin plus a path prefix, so `https://api.example.com/v1` covers `/v1/orders` on that origin but not `https://wrong.example.com` or `/v10`. Keep targets narrow so browser requests do not send tracing headers to unrelated origins. If the API is on another origin, configure that backend's CORS policy to allow the `traceparent` request header.

Without explicit fetch instrumentation, LogBrew never adds tracing headers, captures request/response bodies, copies arbitrary headers, stores query strings or hash fragments, or emits W3C baggage/tracestate from the browser helper. The automatic breadcrumbs below observe `fetch` and XHR calls but never change them. Use explicit app-owned fetch/XHR spans or network milestones for the routes that matter.

## Automatic Breadcrumbs

`installLogBrewBrowser()` records what led up to an error and attaches it to the next issue as ordered breadcrumbs:

- `console.debug`, `log`, `info`, `warn`, and `error` calls, as the level and the first string argument (the message template, at most 512 characters). Later arguments are never recorded.
- `fetch` and `XMLHttpRequest` calls, as method, scheme, host, path, and status code. Query strings, fragments, user info, headers, and bodies are never recorded. LogBrew's own delivery requests are skipped.
- Route changes through `history.pushState`, `history.replaceState`, and `popstate`, as the previous and next pathname without query or fragment.

The client keeps the newest 64 breadcrumbs. The wrappers only observe calls: they never add headers or change requests and responses. `uninstall()` puts back every method the wrappers still own. Pass `breadcrumbs: false` to leave `console`, `fetch`, XHR, and `history` untouched.

## SPA Navigation Tracing

Use the navigation helper after `installLogBrewBrowser()` when a browser app wants route-level page-view spans and route-scoped trace correlation without adopting a framework integration.

```js
import {
  captureBrowserAction,
  createTraceparentFetch,
  installLogBrewBrowser,
  installLogBrewBrowserNavigationInstrumentation
} from "@logbrew/browser";

const logbrew = installLogBrewBrowser({
  clientKey: "LOGBREW_BROWSER_KEY"
});

const navigation = installLogBrewBrowserNavigationInstrumentation(logbrew);

const tracedFetch = createTraceparentFetch({
  traceContext: () => logbrew.traceContext,
  tracePropagationTargets: [/^\/api\//]
});

await captureBrowserAction({
  name: "settings.opened",
  metadata: {
    routeTemplate: "/settings"
  }
}, logbrew);

await tracedFetch("/api/settings");

navigation.uninstall();
```

The helper captures only path changes by default. Query strings, hash fragments, history state objects, request bodies, response bodies, headers, browser storage values, screenshots, and replay data are not copied into telemetry. `uninstall()` removes the `popstate` listener and puts the original `history.pushState` and `history.replaceState` functions back when they are still the LogBrew wrappers.

## Example Source

The package includes example source for browser setup, page-view capture, error listeners, visibility flushing, and target-scoped trace propagation. Use the snippets above as the starting point for wiring LogBrew into your browser application.

## Check delivery with the LogBrew CLI

Confirm delivery and read events back with the LogBrew CLI ([setup guide](https://docs.logbrew.co/guides/verify-setup)):

```bash
logbrew doctor --project <project_id>
```
