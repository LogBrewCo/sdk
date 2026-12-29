# @logbrew/vue

<p align="center">
  <img src="https://raw.githubusercontent.com/LogBrewCo/sdk/main/assets/brand/logbrew-logo-transparent-512.png" alt="LogBrew logo" width="96" height="96">
</p>

Vue plugin and composable helpers for the public LogBrew JavaScript SDK.

This package is intentionally thin. It adds Vue 3 `app.use(...)`, app-level provide/inject, a `useLogBrew()` composable, `$logbrew`, view helper events, and Vue error-handler capture. In the browser it runs on `@logbrew/browser`, which sends events, records breadcrumbs, and times requests. `@logbrew/sdk` keeps event validation, retry, flush, and shutdown.

- Documentation: [Vue guide](https://docs.logbrew.co/guides/vue), [Docs home](https://docs.logbrew.co/introduction)
- Website: [logbrew.co](https://logbrew.co) (generous free tier, no card needed)
- AI coding agents and MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability)
- Package: [npm (@logbrew/vue)](https://www.npmjs.com/package/@logbrew/vue)

## Install

```bash
npm install @logbrew/sdk @logbrew/browser @logbrew/vue vue
pnpm add @logbrew/sdk @logbrew/browser @logbrew/vue vue
```

## App Plugin

```js
import { createApp } from "vue";
import { createLogBrewVuePlugin } from "@logbrew/vue";
import App from "./App.vue";

createApp(App)
  .use(createLogBrewVuePlugin({
    clientKey: "LOGBREW_CLIENT_KEY",
    context: {
      schemaVersion: 1,
      resource: {
        service: { name: "checkout-web" },
        deployment: { environment: "production", release: "web@1.2.3" }
      }
    },
    tracePropagationTargets: [/^\/api\//u]
  }))
  .mount("#app");
```

In the browser the plugin starts `installLogBrewBrowser()` from `@logbrew/browser`, so with no other setup it:

- sends events to LogBrew with the fetch transport, and again when the page is hidden or closed;
- sends each component error as an issue with stack frames, the component name, and Vue's `info` text;
- adds breadcrumbs for console calls, `fetch` and XHR requests, and route changes to each issue;
- records a page view span and a span for each `fetch` and XHR request, all in one page trace;
- adds a `traceparent` header to requests that match `tracePropagationTargets`, so backend spans join the page trace.

Set `captureRequests: false` to stop request spans, or `captureTargets` to keep only some requests. The plugin also accepts the other `installLogBrewBrowser()` options, such as `endpoint`, `persistOffline`, and `breadcrumbs`. The plugin removes its listeners when the app unmounts. During server rendering there is no window, so the plugin creates a client and sends with the fetch transport only. Pass `client` and `transport` to use your own.

For Vue browser apps, prefer a browser-scoped public key through `clientKey`. `apiKey` and `LOGBREW_API_KEY` are still accepted for compatibility with lower-level SDK examples and server-side use.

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

## Composable

```js
import { createVueViewEvent, useLogBrew } from "@logbrew/vue";

export default {
  setup() {
    const logbrew = useLogBrew();
    const event = createVueViewEvent("Dashboard", {
      path: "/dashboard",
      now: () => new Date().toISOString()
    });
    logbrew.client.log(event.id, event.timestamp, event.attributes);
    return { pending: logbrew.client.pendingEvents() };
  }
};
```

The plugin uses Vue's app-level `provide` so `useLogBrew()` works from descendant components. It also wraps `app.config.errorHandler` by default, captures component errors, and then calls any existing handler so normal app behavior is preserved.

## Trace Propagation

In the browser, set `tracePropagationTargets` on the plugin, as shown above. Use `createTraceparentFetch()` to add a `traceparent` header to a single fetch function without the plugin. Propagation is target-scoped by default: no `traceparent` header is attached unless the request URL matches `tracePropagationTargets`.

```js
import { createTraceparentFetch, createVueTraceparent } from "@logbrew/vue";

const tracedFetch = createTraceparentFetch({
  traceparentFactory: () => createVueTraceparent(),
  tracePropagationTargets: [
    "https://api.example.com/",
    /^\/api\//u
  ]
});

await tracedFetch("/api/cart");
```

`tracePropagationTargets` accepts strings, regular expressions, or `(url) => boolean` functions. String URL targets apply only to the same origin plus a path prefix, so `https://api.example.com/v1` covers `/v1/orders` on that origin but not `https://wrong.example.com` or `/v10`. Keep targets narrow so Vue does not send tracing headers to unrelated origins. If the API is on another origin, configure that backend's CORS policy to allow the `traceparent` request header.

## Example Source

The package includes example source for plugin setup, composables, view events, Vue error capture, and target-scoped trace propagation. Use the snippets above as the starting point for wiring LogBrew into your Vue application.

## Privacy Defaults

- Browser capture runs through `@logbrew/browser` and omits query strings, hash fragments, request and response bodies, cookies, and authorization headers by default.
- Component error capture records the exception type, sanitized frames, component name, and Vue `info` string without raw stack text unless explicitly enabled.
- W3C `traceparent` headers are sent only to origins matching `tracePropagationTargets`.

## Check delivery with the LogBrew CLI

Confirm delivery and read events back with the LogBrew CLI ([setup guide](https://docs.logbrew.co/guides/verify-setup)):

```bash
logbrew doctor --project <project_id>
```
