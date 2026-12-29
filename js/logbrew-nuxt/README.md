# @logbrew/nuxt

<p align="center"><img src="https://raw.githubusercontent.com/LogBrewCo/sdk/main/assets/brand/logbrew-logo-transparent-512.png" alt="LogBrew logo" width="96" height="96"></p>

Nuxt module for LogBrew error tracking and monitoring. Add it to `modules` and your Nuxt app sends page views, Vue component errors, server errors, and request traces to LogBrew. LogBrew starts with a generous free tier, no card needed, at [logbrew.co](https://logbrew.co).

- Documentation: [Nuxt guide](https://docs.logbrew.co/guides/nuxt), [Docs home](https://docs.logbrew.co/introduction)
- Website: [logbrew.co](https://logbrew.co) (generous free tier, no card needed)
- AI coding agents and MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability)
- Package: [npm (@logbrew/nuxt)](https://www.npmjs.com/package/@logbrew/nuxt)

## Install

```bash
npm install @logbrew/nuxt @logbrew/vue @logbrew/browser @logbrew/node @logbrew/sdk
```

The module needs Nuxt 4 or later.

## Setup

```ts
// nuxt.config.ts
export default defineNuxtConfig({
  modules: ["@logbrew/nuxt"],
  logbrew: {
    clientKey: "LOGBREW_CLIENT_KEY",
    release: "web@1.2.3",
    environment: "production",
    serviceName: "checkout-web"
  }
});
```

`clientKey` is a browser key for your project. It is the only required option. With it, the browser side of your app:

- sends a page view for the first page and for each route change;
- sends each Vue component error as an issue with stack frames and breadcrumbs for console calls, requests, and route changes;
- records a span for each `fetch` and XHR request;
- adds a `traceparent` header to requests to your own server, so a server span joins the trace of the page that made the request.

The module reports component errors from Nuxt's `vue:error` hook. Nuxt keeps its own Vue error handler, so your error pages work as before.

## Server errors and request traces

Set a server key to capture the Nitro server too:

```bash
NUXT_LOGBREW_SERVER_API_KEY="<server ingest key>"
```

The server then sends a span for each page and API request, and an issue with stack frames for each error a server route or a server render throws. A response with a 4xx status, such as a 404, stays a span and does not become an issue. The server does not record requests for build assets. The server side needs a Node.js compatible Nitro preset.

The server key stays in Nuxt's private runtime config. The module never puts it in the public runtime config or in a client bundle. You can also set it as `logbrew.serverApiKey` in `nuxt.config`, but an environment variable keeps the key out of your repository.

In a server route, `event.context.logbrew` is the request's LogBrew context. Use it to name the signed-in user with an ID from your app:

```ts
// server/api/cart.get.ts
export default defineEventHandler((event) => {
  event.context.logbrew?.setUser("user_123");
  return { items: 2 };
});
```

## Options

| Option | What it does |
| --- | --- |
| `clientKey` | Browser key. Also read from `NUXT_PUBLIC_LOGBREW_CLIENT_KEY` at runtime. |
| `serverApiKey` | Server key. Also read from `NUXT_LOGBREW_SERVER_API_KEY` at runtime. When both are empty, the server reads `LOGBREW_SERVER_API_KEY`. |
| `release` | Release name on every event, for example `web@1.2.3`. |
| `environment` | Environment name on every event, for example `production`. |
| `serviceName` | Service name on every event. |
| `captureRequestMetrics` | Set `true` to send an `http.server.duration` histogram for each server request. Defaults to `false`. |
| `endpoint` | Where events go. Defaults to the LogBrew API. |

The module auto-imports `useLogBrew()` from `@logbrew/vue`. It returns the browser client, so you can send your own events and call `flush()`. Call it in browser code, such as `onMounted` or an event handler. It throws during server rendering and when no client key is set.

A small app that uses the module is in [`examples`](https://github.com/LogBrewCo/sdk/tree/main/js/logbrew-nuxt/examples). Its button throws an error, and the module sends that error as an issue.

## Privacy Defaults

- The server key (`serverApiKey` or `NUXT_LOGBREW_SERVER_API_KEY`) stays in Nitro private runtime config and is never placed in public runtime config or client bundles.
- Browser `traceparent` propagation applies only to same-origin requests, and page views and request spans omit request and response bodies, cookies, and authorization headers by default.
- Server capture skips build asset paths (`app.buildAssetsDir`) and `/__nuxt_error`, records 4xx responses as spans only, and accepts opaque app-owned user IDs through `event.context.logbrew?.setUser(...)`.

## Read events back

After your app sends an event, confirm delivery and read it back with the LogBrew CLI (`logbrew doctor --project <project_id>`, `logbrew read logs`, and `logbrew issues`), as described in [Read your events back](https://docs.logbrew.co/guides/verify-setup).
