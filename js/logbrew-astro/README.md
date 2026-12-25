# @logbrew/astro

<p align="center"><img src="https://raw.githubusercontent.com/LogBrewCo/sdk/main/assets/brand/logbrew-logo-transparent-512.png" alt="LogBrew logo" width="96" height="96"></p>

LogBrew for Astro. One line in `astro.config` sends page views, visit sources, sessions, and unhandled browser errors from every page of your site. One more option sends a span, a duration metric, and an issue with a stack trace for each request that Astro renders on a Node.js server. LogBrew starts with a generous free tier, no card needed, at [logbrew.co](https://logbrew.co).

- Documentation: [Astro guide](https://docs.logbrew.co/guides/astro), [Docs home](https://docs.logbrew.co/introduction)
- Website: [logbrew.co](https://logbrew.co) (generous free tier, no card needed)
- AI coding agents and MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability)
- Package: [npm (@logbrew/astro)](https://www.npmjs.com/package/@logbrew/astro)

## Install

```bash
npm install @logbrew/astro @logbrew/browser @logbrew/sdk
```

The integration works with Astro 5 and later.

## Setup

```js
import { defineConfig } from "astro/config";
import logbrew from "@logbrew/astro";

export default defineConfig({
  integrations: [logbrew({ clientKey: "LOGBREW_BROWSER_KEY" })]
});
```

Use the browser client key of your LogBrew project. That is the whole setup for a static site.

Each page then sends:

- A page view for each full page load and each client-side route change, with `<ClientRouter />` or without it.
- The visit source: `utm_source`, `utm_medium`, `utm_campaign`, and the domain of an outside referrer.
- An issue with a stack trace and breadcrumbs for each unhandled error and each unhandled Promise rejection.
- A session, so you can follow one visit across pages.

The browser reads the path without the query string or hash. `astro build` sends nothing. Without `clientKey`, the integration adds no script and prints a warning.

## Options

Every option ships in the page script, so every value is public. Do not put a server key in `astro.config`: the integration stops the build when it finds `apiKey` or `serverApiKey`.

| Option | Default | What it does |
| --- | --- | --- |
| `clientKey` | none | Browser client key of your LogBrew project |
| `service` | none | Service name on every browser event |
| `release` | none | Release on every browser event, for example a commit SHA |
| `environment` | none | Environment on every browser event, for example `production` |
| `consoleLevels` | none | Console methods to send as logs, for example `["warn", "error"]` |
| `fetchSpans` | `false` | Send a span and a duration metric for each `fetch` call in the browser |
| `anonymousSubject` | `false` | Keep a random anonymous visitor ID in `localStorage`, so you can count returning visitors. Get consent where the law requires it |
| `capturePageViews` | `true` | Send page views |
| `captureGlobalErrors` | `true` | Send unhandled errors |
| `captureUnhandledRejections` | `true` | Send unhandled Promise rejections |
| `captureAttribution` | `true` | Send the visit source |
| `server` | `false` | Add the request middleware, see the next section |

`breadcrumbs`, `session`, `context`, and `endpoint` work as they do in [`@logbrew/browser`](https://www.npmjs.com/package/@logbrew/browser).

## Server requests and errors

Pages and endpoints that Astro renders on demand can report from the server too. Install the Node.js package and set `server`:

```bash
npm install @logbrew/node
```

```js
export default defineConfig({
  adapter: node({ mode: "standalone" }),
  integrations: [logbrew({ clientKey: "LOGBREW_BROWSER_KEY", server: true })]
});
```

Set `LOGBREW_SERVER_API_KEY` in the environment of the server. The server key never enters the page script. `LOGBREW_SERVICE_NAME`, `LOGBREW_ENVIRONMENT`, and `LOGBREW_RELEASE` set the service, environment, and release of server events.

Each request rendered on demand then sends:

- A span named with the method and the route pattern, for example `GET /checkout/[cartId]`.
- An `http.server.duration` metric.
- An issue with stack frames when a page or an endpoint throws. Astro still gets the error and shows its error page.
- The visit source, as in the browser.

The server records the route pattern, never the concrete path or the query string. A request with a W3C `traceparent` header continues that trace. With `fetchSpans: true`, each browser `fetch` call to a path on your own site carries the header, so the browser span and the server span share one trace.

Prerendered pages send nothing from the server. Without a server key, every request passes through untouched.

### Add the middleware yourself

Leave `server` off and add the middleware in `src/middleware.js` when you want to choose its position or its options:

```js
import { logbrewMiddleware } from "@logbrew/astro/middleware";
import { sequence } from "astro:middleware";

export const onRequest = sequence(logbrewMiddleware({ flushOnRequest: true }), yourMiddleware);
```

`flushOnRequest: true` waits for delivery before each response returns. Use it on a serverless host, which can stop the process when the response ends. A long-running Node.js server delivers in the background and does not need it. The other options are those of `createLogBrewNodeClient` in [`@logbrew/node`](https://www.npmjs.com/package/@logbrew/node).

### Signed-in users

Call `setLogBrewUser` when you know who made the request. Every later event of that request carries the ID.

```astro
---
import { setLogBrewUser } from "@logbrew/node";

setLogBrewUser(Astro.locals.user.id);
---
```

## Send your own events from the browser

`getLogBrew()` returns the handle that the integration started. Use it with the helpers of `@logbrew/browser`:

```astro
<script>
  import { captureBrowserAction } from "@logbrew/browser";
  import { getLogBrew } from "@logbrew/astro/client";

  document.querySelector("#pay")?.addEventListener("click", () => {
    const logbrew = getLogBrew();
    if (logbrew) captureBrowserAction({ name: "checkout.clicked", status: "success" }, logbrew);
  });
</script>
```

## Check your setup

Open your site, then read the events back with the LogBrew CLI (`logbrew doctor`, `logbrew read logs`, and `logbrew issues`) as described in [Read your events back](https://docs.logbrew.co/guides/verify-setup).
