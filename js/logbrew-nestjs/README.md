# @logbrew/nestjs

<p align="center">
  <img src="https://raw.githubusercontent.com/LogBrewCo/sdk/main/assets/brand/logbrew-logo-transparent-512.png" alt="LogBrew logo" width="96" height="96">
</p>

NestJS interceptor helpers for the public LogBrew JavaScript SDK.

This package is intentionally thin. It adds NestJS HTTP interceptor UX while keeping event validation, retry, flush, and shutdown behavior in `@logbrew/sdk`.

- Documentation: [NestJS guide](https://docs.logbrew.co/guides/nestjs), [Docs home](https://docs.logbrew.co/introduction)
- Website: [logbrew.co](https://logbrew.co) (generous free tier, no card needed)
- AI coding agents and MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability)
- Package: [npm (@logbrew/nestjs)](https://www.npmjs.com/package/@logbrew/nestjs)

## Install

```bash
npm install @logbrew/sdk @logbrew/node @logbrew/nestjs @nestjs/common @nestjs/core @nestjs/platform-express reflect-metadata rxjs
pnpm add @logbrew/sdk @logbrew/node @logbrew/nestjs @nestjs/common @nestjs/core @nestjs/platform-express reflect-metadata rxjs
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
  logbrew projects create nestjs-service \
    --runtime node \
    --environment development \
    --ingest-key-file "$HOME/.logbrew/nestjs-service.ingest" \
    --json
)"
export LOGBREW_PROJECT_ID="$(jq -er '.project.id' <<<"$project_result")"
unset project_result
export LOGBREW_SERVER_API_KEY="$(< "$HOME/.logbrew/nestjs-service.ingest")"
```

Events name the service after the `name` in your app's `package.json`. Set
`LOGBREW_SERVICE_NAME` to use a different name.

Start the app after registering the interceptor below, then request one safe
route that your app already owns. For example:

```bash
curl --fail http://127.0.0.1:3000/health

logbrew doctor --project "$LOGBREW_PROJECT_ID" --json
logbrew read logs --project "$LOGBREW_PROJECT_ID" \
  --search "GET /health" \
  --since 1h \
  --json
```

A successful ingest response confirms submission. The authenticated read confirms
that the event is indexed for the same project. If you no longer need the
temporary project, archive it and remove its revoked one-time key file:

```bash
unset LOGBREW_SERVER_API_KEY
logbrew projects archive "$LOGBREW_PROJECT_ID" --yes --json
rm -f "$HOME/.logbrew/nestjs-service.ingest"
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

## Global Interceptor

```ts
import { NestFactory } from "@nestjs/core";
import { LogBrewInterceptor } from "@logbrew/nestjs";
import { AppModule } from "./app.module";

const app = await NestFactory.create(AppModule);

app.useGlobalInterceptors(new LogBrewInterceptor({
  serverApiKey: process.env.LOGBREW_SERVER_API_KEY,
  onCaptureError(error) {
    console.error("LogBrew request capture failed", error);
  }
}));

await app.listen(3000);
```

With no `transport` option, the interceptor sends to the LogBrew ingest API by default
through `@logbrew/node`. You can pass `endpoint`, `fetchImpl`, or `headers` to
configure that fetch transport, or pass an explicit LogBrew `Transport`.
Delivery failures call `onCaptureError`; they are never converted into a
simulated successful response.

Inside a controller, the Express request object exposes `request.logbrew`:

```ts
import { Controller, Get, Req } from "@nestjs/common";
import type { Request } from "express";

@Controller()
export class AppController {
  @Get("/health")
  health(@Req() request: Request) {
    request.logbrew?.client.log({
      message: "health check reached",
      level: "info",
      logger: "nestjs"
    });
    return { ok: true };
  }
}
```

The interceptor uses Nest's HTTP `ExecutionContext`, adds `request.logbrew` before the route handler runs, captures successful request completion, and captures thrown route errors with RxJS `catchError` before rethrowing them to Nest's normal exception handling path.

A server error becomes an issue titled with the method and route template, for example `GET /orders/:orderId failed`, and the request span records the 5xx status once Nest sends the error response. The issue carries the error type, an unhandled `nestjs.interceptor` mechanism, structured stack frames, and the bounded `Error.cause` and `AggregateError` chain. Exception-chain messages are redacted. The issue omits raw stack text and query strings.

Errors with a 4xx `status` or `statusCode`, such as `NotFoundException` or a `BadRequestException` from a validation pipe, are not issues: they describe the request, not a failure in your app. Nest still sends its normal error response, and the request span records the 4xx status once the response is sent. Set `captureClientErrors: true` to report them as issues too.

Use `serverApiKey` directly for local server examples, or set `LOGBREW_SERVER_API_KEY` in your server environment and omit it. `apiKey` and `LOGBREW_API_KEY` are still accepted for compatibility with the lower-level JavaScript SDK.

`RecordingTransport` remains available from `@logbrew/sdk` when you want to
inspect serialized events locally. It does not send data to LogBrew; use the
default Node fetch transport for production telemetry:

```ts
import { RecordingTransport } from "@logbrew/sdk";

const previewTransport = RecordingTransport.alwaysAccept();
app.useGlobalInterceptors(new LogBrewInterceptor({
  serverApiKey: "local-preview-key",
  transport: previewTransport
}));
```

Every incoming request receives a LogBrew span. A valid W3C `traceparent` continues its trace with a fresh child span; an absent or malformed value starts a fresh local root without breaking the controller. The interceptor exposes that context through `request.logbrew.trace` and `getActiveLogBrewTrace()` across asynchronous controller work. Logs, issues, actions, and metrics captured by the default NestJS client inside the request inherit the same trace unless their event context overrides it. Automatic request metadata uses the path without query text by default. Use `captureRequests: false` when a controller should only flush manual events, and use `spanIdFactory` and `traceIdFactory` when your runtime needs app-provided IDs.

```ts
import { Controller, Get, Req } from "@nestjs/common";
import { getActiveLogBrewTrace } from "@logbrew/nestjs";
import type { Request } from "express";

@Controller()
export class CheckoutController {
  @Get("/checkout/:cartId")
  async checkout(@Req() request: Request) {
    await Promise.resolve();
    const trace = request.logbrew?.trace ?? getActiveLogBrewTrace();
    const metadata = trace ? {
      traceId: trace.traceId,
      spanId: trace.spanId,
      parentSpanId: trace.parentSpanId,
      sampled: trace.sampled
    } : undefined;
    request.logbrew?.client.log({
      message: "checkout started",
      level: "info",
      logger: "nestjs",
      ...(metadata ? { metadata } : {})
    });
    return { ok: true };
  }
}
```

The trace context contains only normalized W3C IDs plus sampled state. The interceptor does not serialize the raw `traceparent` header and does not capture request bodies, headers, query strings, or arbitrary controller values.

### Request User

Nest runs guards before interceptors, so `request.logbrew` does not exist yet inside a guard. Pass a `user` hook to read the user that your authentication guard put on the request. The hook runs once per request, after the guards. It returns an opaque app-owned ID, `{ id, kind }`, or nothing for an unknown visitor:

```ts
app.useGlobalInterceptors(new LogBrewInterceptor({
  serverApiKey: "LOGBREW_SERVER_API_KEY",
  user: (request) => request.user?.accountId
}));
```

To set the user inside a guard, register the interceptor's `middleware` with `app.use()` too. It starts the request trace before Nest runs the guards. A `setLogBrewUser(id)` call in the guard then reaches every event of the request, and logger lines from the guard join the request trace:

```ts
import { setLogBrewUser } from "@logbrew/node";

const logbrew = new LogBrewInterceptor({
  serverApiKey: process.env.LOGBREW_SERVER_API_KEY
});
app.use(logbrew.middleware);
app.useGlobalInterceptors(logbrew);

// In the authentication guard, after it accepts the request:
setLogBrewUser(request.user.accountId);
```

In a pipe, a controller, or a later interceptor, call `request.logbrew.setUser(id)` instead. That call wins over the hook. Every later event of that request carries `context.subject`. Use an opaque app-owned ID, not an email address or name. Pass `{ kind: "anonymous" }` for visitors who have not signed in. The ID never reaches another request. When the hook throws or returns an invalid ID, the request is still captured without a user, and `onCaptureError` receives the error.

## Request Duration Metrics

Enable request metrics when you want low-cardinality latency histograms from NestJS routes without changing controller behavior:

```ts
app.useGlobalInterceptors(new LogBrewInterceptor({
  serverApiKey: "LOGBREW_SERVER_API_KEY",
  captureRequestMetrics: true
}));
```

This emits an explicit `http.server.duration` histogram with the stable description `Duration of one completed server request.` and primitive metadata for `framework`, `method`, `routeTemplate`, `statusCode`, and `statusCodeClass`. Route templates are preferred when Nest exposes them through the underlying HTTP adapter, and query strings or hashes are omitted by default. Use `captureRequests: false` with `captureRequestMetrics: true` when you only want request metrics.

## NestJS Logger

Use `createLogBrewNestLogger` when you want Nest's own logger calls to share the same release, environment, request, trace, and span context as the interceptor:

```ts
import { ConsoleLogger } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { createNodeFetchTransport } from "@logbrew/node";
import {
  createLogBrewNestClient,
  createLogBrewNestLogger,
  LogBrewInterceptor
} from "@logbrew/nestjs";
import { AppModule } from "./app.module";

const app = await NestFactory.create(AppModule, { logger: false });
const logbrewServerApiKey = process.env.LOGBREW_SERVER_API_KEY;
if (logbrewServerApiKey) {
  const transport = createNodeFetchTransport();
  const client = createLogBrewNestClient({
    serverApiKey: logbrewServerApiKey,
    sdkName: "logbrew-nestjs",
    sdkVersion: "0.1.22"
  });

  const logger = createLogBrewNestLogger({
    client,
    transport,
    baseLogger: new ConsoleLogger("LogBrew")
  });

  app.useLogger(logger);
  app.useGlobalInterceptors(new LogBrewInterceptor({
    client,
    transport
  }));
}

await app.listen(3000);
```

The logger implements the Nest logger shape (`log`, `warn`, `error`, `debug`, `verbose`, `fatal`, and `setLogLevels`). It forwards to `baseLogger` first so existing console/file behavior stays app-owned, then captures LogBrew `log` events for `log`/`warn`/`debug`/`verbose` and `issue` events for `error`/`fatal`. Error and fatal calls keep the message and error type when available, but omit stack text, request headers, query strings, bodies, raw `traceparent`, and arbitrary object payloads. An error that the interceptor already sent as an issue, such as the one Nest's `ExceptionsHandler` logs next, becomes an `error` log, so one failure makes one issue. Each logger line is also kept as a breadcrumb for the next issue of the same request. A Nest `Logger` as `baseLogger` sends each call back to the app logger after `app.useLogger()`, so the LogBrew logger captures that call once and prints nothing. Use a `ConsoleLogger` to keep console output.

When the logger shares a client with `LogBrewInterceptor`, request completion flushes captured logger events without shutting down the shared app-owned client. If you use the logger outside a request path, call `await logger.flush()` during graceful shutdown or set `flushOnCapture: true` for small standalone scripts. The logger also uses the Node fetch transport by default when `transport` is omitted.

## Campaign Attribution

`LogBrewInterceptor` records where each visit came from. It reads `utm_source`, `utm_medium`, and `utm_campaign` from the request URL and the host name of the `Referer` header, if that site is not your own. These values become the `utm_source`, `utm_medium`, `utm_campaign`, and `referrer_domain` tags on the request span and on every issue and log of that request. It reads no other query value and no referrer path, and it skips values longer than 100 characters. Tags you set on an event win over these.

LogBrew analytics reads them as the `tag.utm_source` and `tag.referrer_domain` properties, so you can compare sign-ups by campaign or referring site.

## Packaged Examples

The package includes example source for the interceptor, controller access, and app-owned response handling. The packaged examples use an explicit `RecordingTransport` so they can run locally and print serialized event batches without sending them. Use the network-delivery snippets above as the starting point for wiring LogBrew into your NestJS application.
