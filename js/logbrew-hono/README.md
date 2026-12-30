# @logbrew/hono

<p align="center"><img src="https://raw.githubusercontent.com/LogBrewCo/sdk/main/assets/brand/logbrew-logo-transparent-512.png" alt="LogBrew logo" width="96" height="96"></p>

Hono v5 middleware helpers for the public LogBrew JavaScript SDK. This package adds Hono v5 route-template request spans, unhandled exception capture, W3C `traceparent` and `tracestate` propagation, and correlated request logs while keeping validation, retry, flush, and shutdown behavior in `@logbrew/sdk`. LogBrew starts with a generous free tier, no card needed, at [logbrew.co](https://logbrew.co).

- Documentation: [Hono guide](https://docs.logbrew.co/guides/hono), [Docs home](https://docs.logbrew.co/introduction)
- Website: [logbrew.co](https://logbrew.co) (generous free tier, no card needed)
- AI coding agents and MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability)
- Package: [npm (@logbrew/hono)](https://www.npmjs.com/package/@logbrew/hono)

## Install

```bash
npm install @logbrew/sdk @logbrew/node @logbrew/hono hono
```

`@logbrew/hono` requires Node.js 18+ (or an edge runtime with Node.js compatibility enabled, such as Cloudflare Workers with `nodejs_compat`) because it delegates tracing context and HTTP delivery to `@logbrew/node`.

Set `LOGBREW_SERVER_API_KEY` to a project-scoped server ingest key (or `LOGBREW_SERVICE_NAME` to override the service name from `package.json`).

## Request middleware

```js
import { Hono } from "hono";
import { defineHandler } from "hono/handler";
import { logbrewHonoMiddleware } from "@logbrew/hono";

const app = new Hono();
app.use("*", logbrewHonoMiddleware({ serverApiKey: process.env.LOGBREW_SERVER_API_KEY, captureRequestLogs: true }));
app.get("/orders/:orderId", defineHandler((c) => {
  c.get("logbrew")?.log("order lookup started", { metadata: { stage: "read" } });
  return { ok: true, orderId: c.req.param("orderId") };
}));
```

With no `transport` option, the middleware sends to LogBrew through `@logbrew/node`. Setup or delivery failures call `onCaptureError` and never break the HTTP response. Set `enabled: false` to pass requests through with no telemetry work. Pass `RecordingTransport.alwaysAccept()` from `@logbrew/sdk` to inspect batches locally.

## Route templates and W3C trace propagation

Each request creates a span named with the HTTP method and matched Hono v5 route template from `hono/route` (`matchedRoutes`), such as `GET /orders/:orderId` or `GET /api/posts/:id` for sub-apps mounted with `app.route()`.

A valid incoming W3C `traceparent` continues that trace with a fresh child span, while an absent or malformed value starts a fresh root trace. A valid incoming W3C `tracestate` is validated and forwarded in `c.get("logbrew").traceHeaders` and response headers, while malformed values are ignored. Set `propagateTraceHeaders: false` to omit response trace headers. `c.get("logbrew").trace` and `getActiveLogBrewTrace()` return the active trace across async work.

## Correlated request logs and error capture

Call `c.get("logbrew")?.log(message, { level, logger, metadata })` inside handlers, set `captureRequestLogs: true` for completion logs, or pass `createLogBrewHonoLogger({ forward: console.log })` to `logger()` from `hono/logger`.

Hono v5 wraps thrown Error and non-Error values in an `Error` (preserving non-Error values in `err.cause`), sets `c.error`, and runs `app.onError`. `logbrewHonoMiddleware` captures `c.error` and directly thrown errors as issues with mechanism `hono.onError`, structured stack frames, breadcrumbs, and bounded cause chains. You can also wire `logbrewHonoErrorHandler({ fallback })` into `app.onError`; when both are active, each error is captured once. 4xx errors such as `new HTTPException(404)` are skipped by default; set `captureClientErrors: true` to report them.

## Request metrics, campaign attribution, and readback

Set `captureRequestMetrics: true` to emit `http.server.duration` histogram metrics with low-cardinality metadata (`framework`, `method`, `routeTemplate`, `statusCode`, `statusCodeClass`). `logbrewHonoMiddleware` tags spans, issues, and logs with `utm_source`, `utm_medium`, `utm_campaign`, and outside `referrer_domain` (up to 100 characters).

## Privacy Defaults

- Request spans and `http.server.duration` metrics record the HTTP method and matched Hono route template without concrete URLs, headers, cookies, request or response bodies, or arbitrary query strings.
- Campaign attribution reads only `utm_source`, `utm_medium`, `utm_campaign`, and the outside `Referer` host name (up to 100 characters), ignoring other query parameters and referrer paths.
- Exception capture records structured stack frames and bounded cause chains without raw stack text by default, and skips 4xx errors unless `captureClientErrors: true` is set.

After sending a request, confirm delivery and read events back with the LogBrew CLI (`logbrew doctor`, `logbrew read logs`, and `logbrew issues`) as described in [Read your events back](https://docs.logbrew.co/guides/verify-setup).
