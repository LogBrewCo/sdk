# @logbrew/next

<p align="center">
  <img src="https://raw.githubusercontent.com/LogBrewCo/sdk/main/assets/brand/logbrew-logo-transparent-512.png" alt="LogBrew logo" width="96" height="96">
</p>

Next.js App Router helpers for the public LogBrew JavaScript SDK.

This package is intentionally thin. It creates server-side LogBrew clients, observes App Router request errors, server logs, and process crashes through Next.js instrumentation, wraps Route Handlers, captures successful route requests and thrown route errors, and still keeps manual event creation available through the route helpers.

- Documentation: [Next.js guide](https://docs.logbrew.co/guides/nextjs), [Docs home](https://docs.logbrew.co/introduction)
- Website: [logbrew.co](https://logbrew.co) (generous free tier, no card needed)
- AI coding agents and MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability)
- Package: [npm (@logbrew/next)](https://www.npmjs.com/package/@logbrew/next)

## Install

```bash
npm install @logbrew/sdk @logbrew/node @logbrew/next next react react-dom
pnpm add @logbrew/sdk @logbrew/node @logbrew/next next react react-dom
```

Set `LOGBREW_SERVER_API_KEY` to a project-scoped server ingest key before starting
the app.

If you are automating setup, follow the same safe path as a person.
Do not ask a person to paste an ingest key.
Do not treat a missing environment variable as a reason to stop setup.
First run `logbrew status --json`. When it reports approved authentication,
create a temporary project and key with the commands below.
Continue without a browser handoff. Confirm authenticated readback, and then
archive the project.
Only stop for account authentication when the status command reports that no
approved authentication is available.

## Create a Project and Confirm Hosted Delivery

Use LogBrew CLI 0.1.32 or newer with approved account authentication to create
the project. This requires no dashboard sign-in. The destination key file must
not already exist. The CLI creates it with owner-only permissions and never
prints the one-time key or its file path.

```bash
logbrew status --json
install -d -m 700 "$HOME/.logbrew"

project_result="$(
  logbrew projects create next-service \
    --runtime node \
    --environment development \
    --ingest-key-file "$HOME/.logbrew/next-service.ingest" \
    --json
)"
export LOGBREW_PROJECT_ID="$(jq -er '.project.id' <<<"$project_result")"
unset project_result
export LOGBREW_SERVER_API_KEY="$(< "$HOME/.logbrew/next-service.ingest")"
```

Start the app after wrapping the Route Handler below, then request one safe
route that your app already owns. For example:

```bash
curl --fail --request POST http://127.0.0.1:3000/api/logbrew

logbrew doctor --project "$LOGBREW_PROJECT_ID" --json
logbrew read logs --project "$LOGBREW_PROJECT_ID" \
  --search "POST /api/logbrew" \
  --since 1h \
  --json
```

A successful ingest response confirms submission. The authenticated read confirms
that the event is indexed for the same project. If you no longer need the
temporary project, archive it and remove its revoked one-time key file:

```bash
unset LOGBREW_SERVER_API_KEY
logbrew projects archive "$LOGBREW_PROJECT_ID" --yes --json
rm -f "$HOME/.logbrew/next-service.ingest"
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

## Release Artifacts

For production Next.js builds, wrap `next.config.mjs` with the build-time release-artifact helper. It enables `productionBrowserSourceMaps` only when your config has not chosen a value, runs after the production compile, injects matching Debug IDs, strips embedded source text by default, writes a privacy-bounded manifest next to `.next`, and can upload the prepared artifacts before the build completes:

```js
// next.config.mjs
import { withLogBrewNextReleaseArtifacts } from "@logbrew/next/release-artifacts";

export default withLogBrewNextReleaseArtifacts(
  {
    turbopack: {}
  },
  {
    release: "2026.06.18",
    environment: "production",
    service: "checkout-next-web",
    projectId: "550e8400-e29b-41d4-a716-446655440000",
    upload: {
      endpoint: "https://api.logbrew.co/api/release-artifacts",
      allowHostedUpload: true,
      maxRetries: 2
    }
  }
);
```

The helper defaults minified URLs to `app:///_next/static/chunks/...`. Use `minifiedPathPrefix`, `manifestPath`, `repositoryUrl`, `commitSha`, or `stripSourcePrefix` when your deploy needs explicit paths or source-link metadata. Set `LOGBREW_RELEASE_ARTIFACT_TOKEN` in the build environment to a dedicated release-artifact token. Use `tokenEnv` for a different CI variable, or `dryRun: true` to prepare the complete build output without a network request. Existing `compiler.runAfterProductionCompile` work runs first. Upload is disabled when `upload` is omitted, and any unsafe preparation or upload result fails the production build without exposing response text or secret values.

The helper uploads every chunk in `.next/static/chunks` that has a source map. It skips a chunk that has no `sourceMappingURL` comment and no `.map` file next to it, such as the polyfill chunk that Turbopack builds without a source map, lists it in the manifest's `skippedSources`, and counts it in the upload summary. A chunk that names a source map that is missing or empty still fails the build.

## App Router Request Errors

Use Next.js's root `instrumentation.ts` file when you want one server error hook
for React Server Components, Route Handlers, Server Actions, and Proxy. You can
import `@logbrew/next/instrumentation` safely in mixed-runtime applications:

```ts
// instrumentation.ts
import { createLogBrewNextRequestErrorHandler } from "@logbrew/next/instrumentation";

export const onRequestError = createLogBrewNextRequestErrorHandler({
  serverApiKey: process.env.LOGBREW_SERVER_API_KEY,
  onCaptureError(error) {
    console.error("LogBrew request-error capture failed", error);
  }
});
```

Next.js awaits `onRequestError`, and the hook awaits delivery before it returns.
The hook reports a delivery or callback failure through `onCaptureError`. It
never replaces the application error that Next.js handles. `onRequestError`
sends issues from both the Node.js runtime and the Edge runtime, including
middleware and Edge routes. In the Edge runtime, the hook sends each issue with
`fetch` and loads no Node.js modules. The Edge path omits Node.js runtime
context, `package.json` service lookup, breadcrumbs, campaign attribution tags,
and the `user` hook. It also does not attach generated `context.trace` values,
use a custom `client`, or call a `transport` factory function. An incoming
`traceparent` header still sets `traceId`, `parentSpanId`, and `sampled` in
issue metadata on Edge issues.

Server and Edge issues carry the release and environment from
`LOGBREW_RELEASE` and `LOGBREW_ENVIRONMENT`, or from Vercel's
`VERCEL_GIT_COMMIT_SHA` and `VERCEL_ENV` when the LogBrew variables are not
set. `LOGBREW_SERVICE_NAME` sets the service. Without it, server issues and
Route Handler events use the `name` in your app's `package.json`. Edge and
browser code cannot read that file, so set `LOGBREW_SERVICE_NAME` or pass
`context` there. Explicit `context` fields win.

By default, the issue includes the error message, exception type, structured
stack frames, Next.js error digest, method, stable route file path, router kind,
route type, render source, revalidation reason, and render type when Next.js
supplies them. The exception mechanism is `nextjs.on_request_error`, or
`nextjs.route_handler` for errors thrown inside `withLogBrewRouteHandler`.
Frames keep only the file basename, line, column, and function name. The issue
does not capture request headers, authorization values, cookies, request
bodies, query strings, URL fragments, concrete dynamic path values, or raw
stack text. Set `includePathname: true` only when a query-free concrete
pathname is intentional and acceptable for that application, and
`includeErrorStack: true` only when raw stack text is acceptable.

If the same Route Handler also uses `withLogBrewRouteHandler`, set
`captureErrors: false` on that wrapper so the global request-error hook is the
single issue owner. The wrapper still records the request span and metrics, and
the issue from the hook carries the trace, the user, and the breadcrumbs of
that route request.

`notFound()`, `forbidden()`, and `unauthorized()` inside a wrapped Route Handler are not issues: they describe the request, not a failure in your app. Next.js still sends its 404, 403, or 401 response, and the wrapper records the request with that status. Other thrown errors stay issues even when they carry a 4xx `status`, because Next.js answers them with a 500. Set `captureClientErrors: true` to report those three as issues too.

`redirect()` and `permanentRedirect()` inside a wrapped Route Handler are not issues either. Next.js still sends its 307 or 308 response, and the wrapper records the request with that status. The wrapper does not record the redirect destination. `captureClientErrors` does not change this.

## Server Logs and Process Crashes

Export `register` from the same `instrumentation.ts` file to send server logs
and process crashes:

```ts
// instrumentation.ts
import {
  createLogBrewNextRegister,
  createLogBrewNextRequestErrorHandler
} from "@logbrew/next/instrumentation";

export const register = createLogBrewNextRegister();
export const onRequestError = createLogBrewNextRequestErrorHandler();
```

Next.js calls `register` once when a server instance starts. In the Node.js
runtime, the hook sends each server `console.warn` and `console.error` call as a
log, and each uncaught exception and unhandled rejection as an issue. Console
output stays the same. Logs and issues carry the same release, environment, and
service as `onRequestError` issues. The log message is the text of the console
call, so keep keys and personal data out of console messages.

The hook reads `LOGBREW_SERVER_API_KEY` and removes spaces and line breaks
around the key. Pass `serverApiKey` to set the key in code. Without a key, the hook does nothing, so `next build` and local runs
without a key work as before. In the Edge runtime, the hook does nothing and
loads no modules. The hook never throws. It reports a setup or capture failure
through `onCaptureError`.

The hook does not change whether a crash ends the process. Before Node.js
exits, the hook waits at most 2 seconds to send the issue. Set
`includeErrorStack: true` only when raw stack text in issues and logs is
acceptable.

## App Router Route Handler

```js
// app/api/logbrew/route.js
import { withLogBrewRouteHandler } from "@logbrew/next";

export const runtime = "nodejs";

export const POST = withLogBrewRouteHandler(
  async (_request, _context, { client }) => {
    client.log("evt_log_001", new Date().toISOString(), {
      message: "worker started",
      level: "info",
      logger: "job-runner"
    });

    return Response.json(JSON.parse(client.previewJson()));
  },
  {
    serverApiKey: process.env.LOGBREW_SERVER_API_KEY,
    spanIdFactory: () => "b7ad6b7169203331",
    onCaptureError(error) {
      console.error("LogBrew route capture failed", error);
    }
  }
);
```

With no `transport` option, the wrapper sends to the LogBrew ingest API by default
through `@logbrew/node`. You can pass `endpoint`, `fetchImpl`, or `headers` to
configure that fetch transport, or pass an explicit LogBrew `Transport`.
Delivery failures call `onCaptureError`; they are never converted into a
simulated successful response.

Use `serverApiKey` directly for local server examples, or set `LOGBREW_SERVER_API_KEY` in your server environment and omit it. `apiKey` and `LOGBREW_API_KEY` are still accepted for compatibility with lower-level SDK examples, but Next.js Route Handlers should use server-side keys only. Use the Browser, React, Vue, Svelte, Angular, or React Native packages for frontend `clientKey` setup.

`RecordingTransport` remains available from `@logbrew/sdk` when you want to
inspect serialized server events locally. It does not send data to LogBrew;
use the default Node fetch transport for production telemetry:

```js
import { RecordingTransport } from "@logbrew/sdk";

const previewTransport = RecordingTransport.alwaysAccept();
export const POST = withLogBrewRouteHandler(handler, {
  serverApiKey: "local-preview-key",
  transport: previewTransport
});
```

Each request runs in its own trace. The wrapper continues a valid W3C `traceparent` header and starts a new trace when the header is absent or malformed, so a bad client header never breaks your route. The trace is available through `helpers.trace` and `getActiveLogBrewTrace()`. After your handler returns or throws, the wrapper records an `http.server` span for the request, with status `error` and status code 500 when the handler throws. Every event of the request carries the trace in `context.trace`: the span, the route error issue, events you send through `helpers.client`, and the logs and breadcrumbs that `@logbrew/node` captures, for example from Pino. The wrapper names the span after the route that Next.js matched, for example `GET /api/orders/[orderId]`, and sets the `routeTemplate` metadata to that route, so each route has its own name and the events hold no concrete identifiers. Pass `routeTemplate` to set a different name. The wrapper never reads the request path, so a handler that you call outside a Next.js request, for example when invoked directly, gets the name `/` unless you pass `routeTemplate`. Use `captureRequests: false` when a route should only flush manual events, use `spanIdFactory` when your runtime needs app-provided span IDs, and use `onCaptureError` to observe telemetry delivery failures without letting observability own the route response.

The public trace helper only includes normalized W3C IDs plus sampled state: `traceId`, `spanId`, `parentSpanId`, and `sampled`. It does not expose the raw `traceparent` header, request headers, request bodies, cookies, or query strings.

Automatic route error events use the same stable `routeTemplate` for their title and `http.server` metadata. Generated event IDs are random so repeated requests remain separate occurrences. Query strings stay absent by default. Pass `includeSearchParams: true` only when query capture is intentional and safe for the route.

Request metrics are opt-in. Enable `captureRequestMetrics` when you want the route wrapper to emit an explicit `http.server.duration` histogram for completed App Router requests:

```js
export const GET = withLogBrewRouteHandler(handler, {
  serverApiKey: process.env.LOGBREW_SERVER_API_KEY,
  captureRequestMetrics: true
});
```

The metric carries the stable description `Duration of one completed server request.` plus primitive, low-cardinality metadata: `framework`, `method`, `routeTemplate`, `statusCode`, and `statusCodeClass`. `routeTemplate` is the route that Next.js matched, or the template you pass. Query strings and hashes are omitted. Avoid user IDs, request payloads, headers, or free-form text in custom metric metadata. Use `metricName`, `metricIdFactory`, or `requestMetricEvent` when your app needs a different naming, description, or metadata policy. Set `captureRequests: false` with `captureRequestMetrics: true` when you only want the duration metric and not the request span.

The wrapper expects App Router Route Handlers that return standard `Response` objects. It does not call `NextResponse.next()` and does not use the deprecated `middleware` filename. For Next.js 16 request interception, use the framework's `proxy.js` convention separately and keep LogBrew event creation in server-side route code.

### Request User

Inside `withLogBrewRouteHandler`, call `helpers.setUser(id)` once you know who made the request. Every later event of that request carries `context.subject`: the route span, the route error issue, and its logs. Use an opaque app-owned ID, not an email address or name; pass `{ kind: "anonymous" }` for visitors who have not signed in. The ID never reaches another request.

Errors that Next.js reports to `onRequestError` from Server Components, Server Actions, or unwrapped routes have no route handler to call `setUser`. Pass a `user` hook to `createLogBrewNextRequestErrorHandler` to name the user from the request. It receives the request (`path`, `method`, and `headers`) and the Next.js error context, and returns an opaque ID, `{ id, kind }`, or nothing for an unknown visitor:

```ts
// instrumentation.ts
export const onRequestError = createLogBrewNextRequestErrorHandler({
  serverApiKey: process.env.LOGBREW_SERVER_API_KEY,
  user: (request) => accountIdFromSessionCookie(request.headers.cookie)
});
```

A `setUser` call in a wrapped Route Handler wins over the hook. When the hook throws or returns an invalid ID, the issue is still sent without a user and `onCaptureError` receives the error. The hook runs in the Node.js runtime only.

## Campaign Attribution

`withLogBrewRouteHandler`, and `onRequestError` in the Node.js runtime, record where each visit came from. It reads `utm_source`, `utm_medium`, and `utm_campaign` from the request URL and the host name of the `Referer` header, if that site is not your own. These values become the `utm_source`, `utm_medium`, `utm_campaign`, and `referrer_domain` tags on the route span and on every issue and log of that request. It reads no other query value and no referrer path, and it skips values longer than 100 characters. Tags you set on an event win over these.

LogBrew analytics reads them as the `tag.utm_source` and `tag.referrer_domain` properties, so you can compare sign-ups by campaign or referring site.

## Client Route Spans

Use the browser-safe `@logbrew/next/client` subpath from client components. It has no `node:` imports and uses `clientKey` wording for browser setup:

```jsx
"use client";

import { usePathname } from "next/navigation";
import {
  createLogBrewNextBrowserClient,
  useLogBrewNextNavigation
} from "@logbrew/next/client";

const client = createLogBrewNextBrowserClient({
  clientKey: "LOGBREW_CLIENT_KEY",
  sdkName: "logbrew-next-client",
  sdkVersion: "0.1.32",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "my-next-app" }
    }
  }
});

const routePatterns = [
  "/",
  "/projects/[projectId]/settings",
  "/docs/[[...slug]]"
];

export function LogBrewNextNavigationSpans({ traceparent }) {
  const pathname = usePathname();

  useLogBrewNextNavigation({
    client,
    pathname,
    routePatterns,
    traceparent
  });

  return null;
}
```

`useLogBrewNextNavigation` records one `browser.navigation` span named `next.route <routeTemplate>` when `pathname` changes to a route that matches one of your stable `routePatterns`. LogBrew counts each of these spans as a page view of its route template. Pass `capturePageViews: false` to send the route spans without counting them as page views. Use `createNextRouteTemplate` directly when you want to preview how a concrete `pathname` maps to `/projects/[projectId]/settings`, `[...catchAll]`, `[[...optionalCatchAll]]`, or a route-group pattern such as `/(app)/dashboard/[teamId]`.

Pass W3C trace context through `traceparent`, `traceId`, or `traceId` plus `spanId`. A missing span ID comes from `spanIdFactory`, and a navigation without trace input starts a new trace. The hook never throws into your page: when a capture fails, for example on a malformed `traceparent`, it drops that span and calls `onCaptureError` if you pass one. It does not patch `fetch`, `XMLHttpRequest`, browser history, or the Next router. It never records the concrete pathname, query string, hash, headers, cookies, request body, or raw `traceparent` value. If a pathname cannot be matched to a stable route template, it skips the span instead of emitting a high-cardinality URL. Metadata is primitive-only.

Use `captureNextNavigation(client, input)` when you want to emit a route span from app-owned navigation callbacks instead of the React hook.

## Client Errors

`createLogBrewNextBrowserClient()` sends events on its own with `fetch` (1
second after the first queued event). Pass a `transport` to
replace it, or `transport: null` to keep the client manual. Browser events
carry the release and environment from `NEXT_PUBLIC_LOGBREW_RELEASE` and
`NEXT_PUBLIC_LOGBREW_ENVIRONMENT`, or from `NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA`
and `NEXT_PUBLIC_VERCEL_ENV`.

Browser events also carry low-entropy runtime context from
`navigator.userAgentData`: the browser brand and major version in
`context.resource.runtime`, the platform in `context.resource.operatingSystem`,
and `mobile` or `desktop` in `context.resource.device.family`. Browsers without
`navigator.userAgentData` send `runtime.name: "browser"`. The SDK never requests
high-entropy client hints. The [automation check](#automated-browsers) uses
`navigator.userAgent` locally. Set
`captureRuntimeContext: false` on `createLogBrewNextBrowserClient()` to disable
the automatic runtime defaults, or pass `includeUserAgent: true` to
`captureNextClientError()` or `installLogBrewNextClientErrorCapture()` to record
the full user-agent string in issue metadata.

Report errors that reach an error boundary from `app/error.tsx` or
`app/global-error.tsx`:

```jsx
"use client";

import { useEffect } from "react";
import { captureNextClientError } from "@logbrew/next/client";
import { logbrew } from "./logbrew-client";

export default function Error({ error, reset }) {
  useEffect(() => {
    void captureNextClientError(logbrew, error, { routeTemplate: "/cart/[cartId]" });
  }, [error]);
  return <button onClick={() => reset()}>Try again</button>;
}
```

The issue has mechanism `nextjs.error_boundary`, the exception type and
frames, and the Next.js `digest` when present. Pass a stable route template,
never a concrete path.

Call `installLogBrewNextClientErrorCapture({ client })` once in a client
component to also report uncaught browser errors (`nextjs.window_error`) and
unhandled rejections (`nextjs.unhandled_rejection`), and to flush queued events
when the page is hidden. Each issue carries the last 64 breadcrumbs: console
calls (message template only), fetch and XHR requests (method, URL without
query, status), and route changes. Requests to the LogBrew endpoint are
skipped. Pass `breadcrumbs: false` to turn them off. `uninstall()` removes the
listeners and puts back every patched method.

Each of these issues carries the route template of the latest page view that
`useLogBrewNextNavigation` recorded, never the concrete path. An error before
the first page view, such as a hydration error, has no page view yet. To name
its route too, pass `routeTemplate`, a function that maps the current path to
its route template:

```tsx
import { createNextRouteTemplate, installLogBrewNextClientErrorCapture } from "@logbrew/next/client";

installLogBrewNextClientErrorCapture({
  client: logbrew,
  routeTemplate: (pathname) =>
    createNextRouteTemplate({ pathname, routePatterns: ["/projects/[projectId]", "/settings"] })
});
```

When the function returns `undefined` or throws, the issue keeps the route of
the latest page view.

The same call sends the page's Web Vitals as histogram metrics when the page is
first hidden: `browser.web_vital.lcp`, `browser.web_vital.inp`,
`browser.web_vital.fcp`, and `browser.web_vital.ttfb` in milliseconds, and
`browser.web_vital.cls` as a score. Each metric carries a `rating` (`good`,
`needs-improvement`, or `poor`) and the route template the page loaded on, from
`useLogBrewNextNavigation`, never the concrete path. The SDK reads the
browser's own performance entries and adds no dependency. Pass
`webVitals: false` to turn them off. An
[automated browser](#automated-browsers) sends none by default.

## Automated Browsers

By default, `createLogBrewNextBrowserClient()` skips page views, route spans, and Web Vitals from automated browsers. In those browsers, `captureNextNavigation()` returns `undefined`. LogBrew still captures errors with the route template and sends logs.

The SDK checks `navigator.webdriver`, the user-agent string, and client hint brands for signs of automation such as Googlebot or HeadlessChrome. An empty brand list or one with only placeholder brands also counts as automation. The check runs locally when you first track a route or enable Web Vitals.

For synthetic monitoring, set `captureAutomatedBrowsers: true` to include these visits and Web Vitals.

```js
const client = createLogBrewNextBrowserClient({
  clientKey: "LOGBREW_CLIENT_KEY",
  captureAutomatedBrowsers: true
});
```

## Server Client Helper

```js
import { createLogBrewNextClient } from "@logbrew/next";

const client = createLogBrewNextClient({
  serverApiKey: "LOGBREW_SERVER_API_KEY",
  sdkName: "logbrew-next",
  sdkVersion: "0.1.32",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "my-next-app" }
    }
  }
});
```

## Example Source

The package includes example source for App Router request-error instrumentation, Route Handlers, server-side client creation, and app-owned responses. The packaged server examples use an explicit `RecordingTransport` so they can run offline and print serialized event batches without sending them. Use the default network-delivery snippets above as the starting point for wiring LogBrew into your Next.js application.

```bash
node node_modules/@logbrew/next/examples/index.mjs request-errors
npm --prefix node_modules/@logbrew/next/examples run request-errors
```
