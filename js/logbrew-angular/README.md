# @logbrew/angular

<p align="center">
  <img src="https://raw.githubusercontent.com/LogBrewCo/sdk/main/assets/brand/logbrew-logo-transparent-512.png" alt="LogBrew logo" width="96" height="96">
</p>

Angular providers and DI helpers for the public LogBrew JavaScript SDK.

This package is intentionally thin. It adds Angular `providers`, an injection token, `injectLogBrew()`, view helper events, and optional `ErrorHandler` capture. In the browser it runs on `@logbrew/browser`, which sends events, records breadcrumbs, and times requests. `@logbrew/sdk` keeps event validation, retry, flush, and shutdown.

- Documentation: [Angular guide](https://docs.logbrew.co/guides/angular), [Docs home](https://docs.logbrew.co/introduction)
- Website: [logbrew.co](https://logbrew.co) (generous free tier, no card needed)
- AI coding agents and MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability)
- Package: [npm (@logbrew/angular)](https://www.npmjs.com/package/@logbrew/angular)

## Install

```bash
npm install @logbrew/sdk @logbrew/browser @logbrew/angular @angular/core
pnpm add @logbrew/sdk @logbrew/browser @logbrew/angular @angular/core
```

## Providers

```ts
import { ApplicationConfig } from "@angular/core";
import { provideLogBrew } from "@logbrew/angular";

export const appConfig: ApplicationConfig = {
  providers: [
    provideLogBrew({
      clientKey: "LOGBREW_CLIENT_KEY",
      context: {
        schemaVersion: 1,
        resource: {
          service: { name: "checkout-web" },
          deployment: { environment: "production", release: "web@1.2.3" }
        }
      },
      tracePropagationTargets: [/^\/api\//u]
    })
  ]
};
```

In the browser the provider starts `installLogBrewBrowser()` from `@logbrew/browser` when Angular first needs it, so with no other setup it:

- sends events to LogBrew with the fetch transport, and again when the page is hidden or closed;
- sends every error that reaches Angular's `ErrorHandler` as an issue with stack frames and the current route;
- adds breadcrumbs for console calls, `fetch` and XHR requests, and route changes to each issue;
- records a page view span and a span for each `fetch` and XHR request, `HttpClient` calls included, all in one page trace;
- adds a `traceparent` header to requests that match `tracePropagationTargets`, so backend spans join the page trace.

Set `captureRequests: false` to stop request spans, or `captureTargets` to keep only some requests. The provider also accepts the other `installLogBrewBrowser()` options, such as `endpoint`, `persistOffline`, and `breadcrumbs`. It removes its listeners when the injector is destroyed. During server rendering there is no window, so the provider creates a client and sends with the fetch transport only. Pass `client` and `transport` to use your own.

For Angular browser apps, prefer a browser-scoped public key through `clientKey`. `apiKey` and `LOGBREW_API_KEY` are still accepted for compatibility with lower-level SDK examples and server-side use.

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

## Injection

```ts
import { createAngularViewEvent, injectLogBrew } from "@logbrew/angular";

export class DashboardComponent {
  private readonly logbrew = injectLogBrew();

  ngOnInit(): void {
    const event = createAngularViewEvent("Dashboard", {
      path: "/dashboard",
      now: () => new Date().toISOString()
    });
    this.logbrew.client.log(event.id, event.timestamp, event.attributes);
  }
}
```

`provideLogBrew()` installs `LOG_BREW_ANGULAR_CONTEXT` and, by default, an Angular `ErrorHandler` that captures component/application errors. The handler flushes each error and keeps the client open, so the app keeps sending errors, logs, and spans after the first error. Pass `captureErrors: false` if the app owns error handling elsewhere, or pass `delegateErrorHandler` to keep an existing handler in the loop after telemetry capture.

## Trace Propagation

In the browser, set `tracePropagationTargets` on the provider, as shown above. Use `createTraceparentFetch()` to add a `traceparent` header to a single fetch function without the provider. Propagation is target-scoped by default: no `traceparent` header is attached unless the request URL matches `tracePropagationTargets`.

```ts
import { createAngularTraceparent, createTraceparentFetch } from "@logbrew/angular";

const tracedFetch = createTraceparentFetch({
  traceparentFactory: () => createAngularTraceparent(),
  tracePropagationTargets: [
    "https://api.example.com/",
    /^\/api\//u
  ]
});

await tracedFetch("/api/cart");
```

`tracePropagationTargets` accepts strings, regular expressions, or `(url) => boolean` functions. String URL targets apply only to the same origin plus a path prefix, so `https://api.example.com/v1` covers `/v1/orders` on that origin but not `https://wrong.example.com` or `/v10`. Keep targets narrow so Angular does not send tracing headers to unrelated origins. If the API is on another origin, configure that backend's CORS policy to allow the `traceparent` request header.

## Example Source

The package includes example source for the provider, DI helper, view events, error capture, and trace propagation setup. Use the snippets above as the starting point for wiring LogBrew into your Angular application.

## Privacy Defaults

- Browser capture runs through `@logbrew/browser` and omits query strings, hash fragments, request and response bodies, cookies, and authorization headers by default.
- Error capture records the exception type, sanitized frames, component name, and route path without raw stack text unless explicitly enabled.
- W3C `traceparent` headers are sent only to origins matching `tracePropagationTargets`.

## Check delivery with the LogBrew CLI

Confirm delivery and read events back with the LogBrew CLI ([setup guide](https://docs.logbrew.co/guides/verify-setup)):

```bash
logbrew doctor --project <project_id>
```
