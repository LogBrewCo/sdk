# @logbrew/react

<p align="center">
  <img src="https://raw.githubusercontent.com/LogBrewCo/sdk/main/assets/brand/logbrew-logo-transparent-512.png" alt="LogBrew logo" width="96" height="96">
</p>

React helpers for the public LogBrew JavaScript SDK.

- Documentation: [React guide](https://docs.logbrew.co/guides/react), [Docs home](https://docs.logbrew.co/introduction)
- Website: [logbrew.co](https://logbrew.co) (generous free tier, no card needed)
- AI coding agents and MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability)
- Package: [npm (@logbrew/react)](https://www.npmjs.com/package/@logbrew/react)

## Install

```bash
npm install @logbrew/sdk @logbrew/browser @logbrew/react react
pnpm add @logbrew/sdk @logbrew/browser @logbrew/react react
```

The package ships plain ESM and CommonJS entrypoints, `.d.ts` and `.d.cts` declarations, a `LogBrewProvider`, `LogBrewErrorBoundary`, `useLogBrew`, `useLogBrewActions`, `useLogBrewAction`, `useLogBrewNetwork`, `useLogBrewReactRouterNavigation`, `createLogBrewReactRouterNavigationObserver`, `createReactRouterRouteTemplate`, `createLogBrewReactClient`, `createLogBrewReactRootOptions` for React 19 root errors, handled React error helpers, and explicit W3C trace propagation helpers for frontend-to-backend fetch calls. It keeps `@logbrew/sdk` and `react` as peer dependencies so app owners control their React/runtime versions. Pair `createLogBrewReactClient()` with `installLogBrewBrowser({ client })` from `@logbrew/browser` to deliver queued events over HTTP and capture page views, breadcrumbs, and exit flushes.

## Example

```js
import React from "react";
import { installLogBrewBrowser } from "@logbrew/browser";
import {
  LogBrewProvider,
  createLogBrewReactClient,
  useLogBrewAction,
  useLogBrewNetwork
} from "@logbrew/react";

const client = createLogBrewReactClient({
  clientKey: "LOGBREW_CLIENT_KEY",
  sdkName: "logbrew-react"
});

export const browser = installLogBrewBrowser({ client });

function CheckoutButton() {
  const captureAction = useLogBrewAction({
    metadata: {
      funnel: "checkout",
      routeTemplate: "/checkout",
      sessionId: "sess_123"
    }
  });
  const captureNetwork = useLogBrewNetwork({
    routeTemplate: "/api/checkout",
    sessionId: "sess_123"
  });

  async function onClick() {
    captureAction({
      name: "checkout-click",
      metadata: { step: "submit" }
    });

    captureNetwork({
      durationMs: 124,
      method: "POST",
      statusCode: 202,
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736"
    });
  }

  return React.createElement("button", { onClick }, "Checkout");
}

export function App() {
  return React.createElement(
    LogBrewProvider,
    { client },
    React.createElement(CheckoutButton)
  );
}
```

For browser React apps, prefer a browser-scoped public key through `clientKey`. `apiKey` is still accepted for compatibility with lower-level SDK examples. Attach `installLogBrewBrowser({ client })` from `@logbrew/browser` (or pass `transport: createFetchTransport()` directly to `createLogBrewReactClient()`) so queued events deliver over HTTP; without a transport or `installLogBrewBrowser({ client })`, events stay queued in memory until you pass a transport to `flush(transport)` or `shutdown(transport)`. Use `previewJson()` when you want a stable local JSON preview before sending anything.

`createLogBrewReactClient()` also passes through the core SDK queue and delivery controls: `maxQueueSize`, `eventFilter`, `onEventDropped`, `maxRetries`, `transport`, `automaticDelivery`, `deliveryIntervalMs`, and `deliveryQueueThreshold`. Use them to keep heavy UI bursts bounded and observable without interrupting React rendering.

## Sessions And Trace Context

`createLogBrewReactClient()` adds a session ID to every event as `context.session.id`. The ID is 32 random hexadecimal characters and lives in the tab's `sessionStorage`, so a reload continues it. A session ends after 30 minutes without events, or 4 hours after it starts. Set `session: false` to send no session ID. A `session` that you set in `context` replaces the automatic one.

After `captureReactRouterNavigation()` or the React Router hooks record a route span, every later event from the client, such as an error, action, or log, carries that route's `traceId` and `spanId` in `context.trace`.

## Campaign Attribution

`createLogBrewReactClient()` records where a visit came from. On the first page of a browser tab session, it reads `utm_source`, `utm_medium`, `utm_campaign`, and `googsrc` from the page URL and the host name of the referring site, if that site is not your own. These values become the `utm_source`, `utm_medium`, `utm_campaign`, `googsrc`, and `referrer_domain` tags on every event of that session. Later pages in the same tab keep the first values, and `installLogBrewBrowser()` reads the same values, so both packages report 1 source for the visit.

The client reads nothing else from the URL or the referrer. Tags that you set in `context.tags` win. Set `captureAttribution: false` to turn this off. A client that you create during a server render has no browser window and adds no tags.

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

## Product Actions And Network Milestones

Use `useLogBrewAction()` for product steps your React app already understands, such as route changes, clicks, form submits, retry decisions, and funnel steps. Use `useLogBrewNetwork()` for important API milestones that should be correlated with the same session or trace. Both helpers enqueue LogBrew `action` events and add a bounded breadcrumb for later issues. React Router navigation helpers do the same with sanitized route templates. This gives LogBrew and AI agents a structured timeline across many app sessions without requiring visual replay.

Keep metadata low-cardinality and privacy-safe. Prefer route templates such as `/checkout` or `/api/orders/:id`; avoid raw selectors, full URLs, query strings, user-entered text, headers, request bodies, response bodies, screenshots, and replay payloads unless your application owns an explicit opt-in and redaction policy. `useLogBrewNetwork()` strips query strings and hashes from `routeTemplate`, records method/status/duration/session/trace metadata, and does not patch `fetch` automatically.

## Browser Timing Spans

Use `useLogBrewBrowserInstrumentation()` from `@logbrew/react/browser` when a React browser app wants the provider's LogBrew client to capture browser timing spans. This subpath is opt-in: it requires `@logbrew/browser`, runs from a React effect, unregisters observers on unmount, and does not change the default `@logbrew/react` import path.

```js
import React from "react";
import { installLogBrewBrowser } from "@logbrew/browser";
import { LogBrewProvider, createLogBrewReactClient } from "@logbrew/react";
import { useLogBrewBrowserInstrumentation } from "@logbrew/react/browser";

const client = createLogBrewReactClient({
  clientKey: "LOGBREW_CLIENT_KEY",
  sdkName: "logbrew-react",
  sdkVersion: "0.1.14",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-web" }
    }
  }
});

export const browser = installLogBrewBrowser({ client });

function BrowserTimingObserver({ webVitals }) {
  useLogBrewBrowserInstrumentation({
    interactionTiming: {
      interactionPathTemplate: "/checkout"
    },
    traceContext: {
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "b7ad6b7169203331"
    },
    webVitals: {
      metricNames: ["LCP", "CLS", "INP"],
      webVitals,
      webVitalPathTemplate: "/checkout"
    }
  });

  return null;
}

export function App({ webVitals }) {
  return React.createElement(
    LogBrewProvider,
    { client },
    React.createElement(BrowserTimingObserver, { webVitals })
  );
}
```

Set `fetch: true` to also wrap `window.fetch`. Each request then becomes a `browser.fetch` span and an `http.client.duration` metric in milliseconds. Web Vitals also arrive as `browser.web_vital.<name>` metrics.

The hook delegates to `@logbrew/browser` for the actual Web Vitals and PerformanceObserver logic. It defaults `flushOnCapture` to `false`, so timing spans join the in-memory SDK queue and are sent only when your app flushes through an app-owned transport. It records route templates and timing fields, not raw element selectors, full URLs, query strings, hashes, headers, payloads, screenshots, or replay data. Pass a stable options object when possible to avoid reinstalling observers during React rerenders.

## React Router Route Spans

Use `useLogBrewReactRouterNavigation()` when a React Router app should capture route changes as low-cardinality spans. The helper stays dependency-free: your app imports `useLocation`, `useNavigationType`, and `matchRoutes` from its own React Router version, then passes route matches or a stable route template into LogBrew.

```js
import React from "react";
import {
  matchRoutes,
  useLocation,
  useNavigationType
} from "react-router";
import {
  createLogBrewReactRouterNavigationObserver,
  useLogBrewReactRouterNavigation
} from "@logbrew/react";

const routes = [
  {
    path: "/projects/:projectId/settings",
    element: React.createElement(ProjectSettings)
  }
];

function LogBrewRouteObserver() {
  const location = useLocation();
  const navigationType = useNavigationType();

  useLogBrewReactRouterNavigation({
    location,
    matchRoutes,
    navigationType,
    routes,
    traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-b7ad6b7169203331-01"
  });

  return null;
}
```

For a component-style setup, create an observer once from the React Router hooks your app already owns:

```js
const LogBrewRouteObserver = createLogBrewReactRouterNavigationObserver({
  matchRoutes,
  routes,
  traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-b7ad6b7169203331-01",
  useLocation,
  useNavigationType
});

export function AppRoutes() {
  return React.createElement(
    LogBrewProvider,
    { client },
    React.createElement(React.Fragment, null, React.createElement(LogBrewRouteObserver), React.createElement(App))
  );
}
```

`createReactRouterRouteTemplate(routeMatches)` derives names such as `/projects/:projectId/settings` from React Router matches, matching the route-pattern style developers expect from mature SDKs. It does not record route params, history state, query strings, hashes, headers, bodies, or browser storage values. The hook accepts `traceparent`, `traceId`, or `traceId` plus `spanId`, and starts a new trace when it gets none. It never throws into your page: when a capture fails, it drops that span and calls `onCaptureError` if you pass one. Use `captureReactRouterNavigation(client, input)` or `createReactRouterNavigationSpanEvent(input)` when you already have route matches outside React hooks.

## Error Boundary

Wrap risky subtrees with `LogBrewErrorBoundary` when you want React render errors to become LogBrew issues and also render a scoped fallback UI. The boundary records a typed exception with `react.error_boundary` and `handled: true`, includes prior bounded breadcrumbs, and records React's component stack by default. Raw JavaScript stack text stays opt-in through `includeStack: true`.

```js
import React from "react";
import { installLogBrewBrowser } from "@logbrew/browser";
import {
  LogBrewErrorBoundary,
  LogBrewProvider,
  createLogBrewReactClient
} from "@logbrew/react";

const client = createLogBrewReactClient({
  clientKey: "LOGBREW_CLIENT_KEY"
});

export const browser = installLogBrewBrowser({ client });

export function App() {
  return React.createElement(
    LogBrewProvider,
    { client },
    React.createElement(
      LogBrewErrorBoundary,
      {
        fallback: ({ error, resetError }) => React.createElement(
          "button",
          { onClick: resetError },
          `Retry after ${error instanceof Error ? error.message : "React error"}`
        ),
        metadata: { section: "checkout" },
        onError: (_error, _info, event) => {
          console.info("captured LogBrew issue", event.id);
        }
      },
      React.createElement(CheckoutButton)
    )
  );
}
```

Use `captureReactError(client, error, options)` for app-owned custom boundaries, event handlers, or async catch blocks. `createReactErrorEvent(error, options)` returns the issue event shape without queueing it, which is useful for previews or custom review screens.

## React 19 Root Errors

React 19 reports errors outside your boundaries through root options. Pass
`createLogBrewReactRootOptions(client)` to `createRoot` or `hydrateRoot`:

```js
import { createRoot } from "react-dom/client";
import { createLogBrewReactRootOptions } from "@logbrew/react";

createRoot(container, createLogBrewReactRootOptions(client)).render(app);
```

- `onUncaughtError` records `react.uncaught_error` with `handled: false`.
- `onCaughtError` records `react.caught_error` for errors caught by other
  boundaries. Errors a `LogBrewErrorBoundary` caught are skipped, so each
  error is reported once.
- `onRecoverableError` records `react.recoverable_error` at `warning` level,
  such as hydration mismatches React recovered from.

Each issue includes React's component stack. React's console reporting stays
on. Pass your own `onUncaughtError`, `onCaughtError`, or `onRecoverableError`
to replace it; your handler runs after LogBrew records the error.

## Trace Propagation

Use `createTraceparentFetch()` when a React app should connect frontend work to backend traces. Propagation is target-scoped by default: no `traceparent` header is attached unless the request URL matches `tracePropagationTargets`.

```js
import {
  createReactTraceparent,
  createTraceparentFetch
} from "@logbrew/react";

const tracedFetch = createTraceparentFetch({
  traceparentFactory: () => createReactTraceparent(),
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

`tracePropagationTargets` accepts strings, regular expressions, or `(url) => boolean` functions. String URL targets apply only to the same origin plus a path prefix, so `https://api.example.com/v1` covers `/v1/orders` on that origin but not `https://wrong.example.com` or `/v10`. Keep targets narrow so React apps do not send tracing headers to unrelated origins. If the API is on another origin, configure that backend's CORS policy to allow the `traceparent` request header.

## Check delivery with the LogBrew CLI

Confirm delivery and read events back with the LogBrew CLI ([setup guide](https://docs.logbrew.co/guides/verify-setup)):

```bash
logbrew doctor --project <project_id>
```
