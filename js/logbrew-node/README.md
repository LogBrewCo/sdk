# @logbrew/node

<p align="center">
  <img src="https://raw.githubusercontent.com/LogBrewCo/sdk/main/assets/brand/logbrew-logo-transparent-512.png" alt="LogBrew logo" width="96" height="96">
</p>

Node.js runtime helpers for the public LogBrew JavaScript SDK.

This package is intentionally thin. It adds a wrapper for standard `node:http` handlers, outbound `fetch`, opt-in reversible global fetch and existing-Pino instrumentation, optional crash-safe delivery storage, database/cache/queue operation span capture, request/error event helpers, and request-local `req.logbrew` context while keeping event validation, retry, flush, and shutdown behavior in `@logbrew/sdk`.

- Documentation: [Node.js guide](https://docs.logbrew.co/guides/node-logging), [Docs home](https://docs.logbrew.co/introduction)
- Website: [logbrew.co](https://logbrew.co) (generous free tier, no card needed)
- AI coding agents and MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability)
- Package: [npm (@logbrew/node)](https://www.npmjs.com/package/@logbrew/node)

## Install

```bash
npm install @logbrew/sdk @logbrew/node
pnpm add @logbrew/sdk @logbrew/node
```

## Default Runtime Context

`createLogBrewNodeClient()` adds a bounded shared context to every signal by
default. It includes the Node.js runtime name/version, the operating-system
type/release reported by Node, and the runtime architecture. These fields help
people and coding agents distinguish runtime- or platform-specific failures
without extra setup.

When no service is set in `context` or `LOGBREW_SERVICE_NAME`, the service
name is the `name` field of the nearest `package.json` at or above the working
directory, so traces, logs, and issues show your app's own name. If that file
has no usable `name`, no service is sent. `addLogBrewPackageService(context)`
returns a context with the same service rule for clients you create yourself.

Caller context remains authoritative. Explicit runtime and operating-system
sections replace their defaults, while explicit device fields extend and
override the default architecture:

```js
const client = createLogBrewNodeClient({
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-api", version: "1.4.0" },
      device: { model: "container" },
      application: { name: "checkout", version: "1.4.0" }
    },
    tags: { plan: "team" }
  }
});
```

Set `captureRuntimeContext: false` to disable only these automatic defaults.
Any explicit `context` still passes through unchanged and remains subject to
the shared SDK validation contract.

Automatic runtime context reads only the three Node-provided values listed
above and that `package.json` name. It does not inspect other process or system
state, and it does not infer service, application, deployment, or framework
identity from `sdkName`. Add
those fields explicitly when they are stable and privacy-safe for your
application.

The client also reads three LogBrew variables, whether or not runtime context
is on: `LOGBREW_SERVICE_NAME` becomes `resource.service.name`,
`LOGBREW_ENVIRONMENT` becomes `resource.deployment.environment`, and
`LOGBREW_RELEASE` becomes `resource.deployment.release`. Explicit `context`
fields win one by one, so you can set the release in code and the environment
in the deployment. Blank values, values over 256 characters, and values with
control characters are ignored.

## HTTP Server

```js
import { createServer } from "node:http";
import { createNodeFetchTransport, withLogBrewHttpHandler } from "@logbrew/node";

const transport = createNodeFetchTransport();

const server = createServer(withLogBrewHttpHandler((req, res, logbrew) => {
  logbrew.client.log("evt_log_001", new Date().toISOString(), {
    message: `${req.method} ${req.url}`,
    level: "info",
    logger: "node"
  });
  res.end("ok");
}, {
  serverApiKey: "LOGBREW_SERVER_API_KEY",
  transport
}));

server.listen(3000);
```

`withLogBrewHttpHandler()` attaches `req.logbrew`, can capture completed requests from `finish`, captures thrown or rejected handler errors, and sends a plain `500` fallback when the app has not already written a response. Pass `captureRequests: false` when the app wants to record only its own explicit events.

Request metrics are opt-in. Set `captureRequestMetrics: true` to send an `http.server.duration` histogram in milliseconds for each completed request. It carries `framework`, `method`, `routeTemplate`, `statusCode`, and `statusCodeClass`, with record IDs in the path replaced by `:id` and no query text. Set `metricName` to use a different name. The metric follows the request span: a request whose handler throws an unhandled error sends the issue instead. Set `captureRequests: false` with `captureRequestMetrics: true` to send only the metric.

Without `transport`, the wrapper sends through the client's own transport: the default LogBrew HTTP transport for a client it creates, or the transport of the `client` you pass. Setup throws a `configuration_error` when neither has one, so events are never dropped without notice.

Errors with a 4xx `status` or `statusCode`, such as a thrown 404 for an unknown item or a 400 from input validation, are not issues: they describe the request, not a failure in your app. The fallback response uses that 4xx status instead of `500`, `onError` still receives the error, and the request span keeps the 4xx status. Set `captureClientErrors: true` to report them as issues too.

Use `serverApiKey` directly for local server examples, or set `LOGBREW_SERVER_API_KEY` in your server environment and omit it. `apiKey` and `LOGBREW_API_KEY` are still accepted for compatibility with the lower-level JavaScript SDK. Automatic request and error metadata records the path without query text by default.

Automatic event IDs keep a readable operation prefix and use a fresh random suffix for each capture, so repeated identical operations remain distinct. Once captured, an event keeps that same ID across delivery retries. Explicit `id` and `idFactory` values are preserved exactly.

Every wrapped request has a trace. A valid inbound W3C `traceparent` is continued with a fresh request span; an absent or malformed value starts a fresh local root without breaking the server. The wrapper attaches that context to `logbrew.trace`, exposes it through `getActiveLogBrewTrace()` across asynchronous handler work, and records the completed request as a span. Logs, issues, actions, and metrics captured by the same Node client inside that scope inherit the request trace unless their event context explicitly overrides it. Use `spanIdFactory` and `traceIdFactory` when an app-owned runtime needs deterministic IDs:

```js
const server = createServer(withLogBrewHttpHandler((req, res) => {
  res.end("ok");
}, {
  serverApiKey: "LOGBREW_SERVER_API_KEY",
  spanIdFactory: () => "b7ad6b7169203331",
  traceIdFactory: () => "4bf92f3577b34da6a3ce929d0e0e4736",
  transport
}));
```

`logbrew.trace` contains only normalized W3C IDs and the sampled flag. It does not include request bodies, response bodies, headers, query strings, or the raw `traceparent` value. Use it to correlate your own logs, errors, product actions, and downstream milestones with the current request span:

```js
import { getActiveLogBrewTrace } from "@logbrew/node";

const server = createServer(withLogBrewHttpHandler((req, res, logbrew) => {
  const trace = logbrew.trace ?? getActiveLogBrewTrace();

  logbrew.client.log("evt_checkout_received", new Date().toISOString(), {
    message: "checkout request accepted",
    level: "info",
    logger: "checkout-api",
    metadata: {
      routeTemplate: "/checkout/:cartId",
      traceId: trace?.traceId,
      spanId: trace?.spanId
    }
  });

  res.end("ok");
}, {
  serverApiKey: "LOGBREW_SERVER_API_KEY",
  transport
}));
```

## First Useful Telemetry

For a Node.js API, start with the signals that make incidents and product flows easy to inspect:

- Send `release` and `environment` once when the service starts.
- Wrap the `node:http` handler so every completed request becomes a W3C-linked span.
- Add explicit product actions for business steps such as checkout, signup, or billing.
- Add explicit network milestones for important downstream calls.
- Wrap important database calls with safe operation names and statement templates.
- Wrap important cache and queue calls with safe operation names and bounded metadata.
- Add low-cardinality metrics for request or workflow duration.
- Let the client deliver automatically, then call `shutdown()` at the app-owned graceful lifecycle boundary.

```js
import { createServer } from "node:http";
import {
  createNetworkMilestoneAttributes,
  createProductActionAttributes
} from "@logbrew/sdk";
import {
  createLogBrewNodeClient,
  createNodeFetchTransport,
  withLogBrewHttpHandler
} from "@logbrew/node";

const client = createLogBrewNodeClient({
  sdkName: "logbrew-node",
  sdkVersion: "0.1.40",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-api", version: "1.4.0" }
    }
  }
});
client.release("evt_release_checkout_api", new Date().toISOString(), {
  version: "1.4.0",
  commit: "abc123def456",
  metadata: { service: "checkout-api" }
});
client.environment("evt_environment_checkout_api", new Date().toISOString(), {
  name: "production",
  region: "us-east-1"
});
console.log(client.deliveryHealth());

const requestTransport = createNodeFetchTransport();

const server = createServer(withLogBrewHttpHandler((req, res, logbrew) => {
  const routeTemplate = "/checkout/:cartId";
  const trace = logbrew.trace;

  logbrew.client.action("evt_checkout_started", new Date().toISOString(), createProductActionAttributes({
    name: "checkout started",
    status: "running",
    sessionId: "sess_checkout_123",
    traceId: trace?.traceId,
    routeTemplate,
    funnel: "checkout",
    step: "payment"
  }));
  logbrew.client.action("evt_payment_authorized", new Date().toISOString(), createNetworkMilestoneAttributes({
    routeTemplate: "/payments/:paymentId",
    method: "POST",
    status: "success",
    statusCode: 202,
    durationMs: 43,
    sessionId: "sess_checkout_123",
    traceId: trace?.traceId
  }));
  logbrew.client.metric("evt_checkout_duration", new Date().toISOString(), {
    name: "checkout.duration",
    kind: "histogram",
    value: 128,
    unit: "ms",
    temporality: "delta",
    metadata: {
      routeTemplate,
      traceId: trace?.traceId,
      spanId: trace?.spanId
    }
  });

  res.statusCode = 202;
  res.end("accepted");
}, {
  sdkName: "logbrew-node",
  sdkVersion: "0.1.40",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-api", version: "1.4.0" }
    }
  },
  transport: requestTransport
}));

server.listen(3000);
```

Request spans and error titles are named by a route template, not by the raw path. The wrapper uses `routeTemplateFactory(req)` when you pass it, then the Express route that handled the request when no router mount is above it. Use `@logbrew/express` for full templates under mounted routers. Otherwise it replaces each numeric, UUID, or long hex (16 or more characters) path segment with `:id`, so `GET /orders/8412` becomes `GET /orders/:id`. `url.path` gets the same replacement. `http.route` is set only from a template, never from the path:

```js
const handler = withLogBrewHttpHandler(app, {
  routeTemplateFactory: (req) => (req.url?.startsWith("/checkout/") ? "/checkout/:cartId" : ""),
  sdkName: "logbrew-node",
  sdkVersion: "0.1.40",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-api", version: "1.4.0" }
    }
  }
});
```

An empty string falls back to the next source.

The wrapper keeps app response ownership, records URL path without query text, and adds portable HTTP semantic metadata such as `http.request.method`, `http.response.status_code`, and `url.path`. It does not collect request bodies, response bodies, arbitrary headers, or outgoing calls automatically. Use the explicit action, network milestone, and outbound fetch helpers when you want AI coding assistants or teammates to inspect a workflow without replaying a full session.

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

## Request User

Call `setLogBrewUser(id)` inside a request (`withLogBrewHttpHandler`, framework middleware, or `runWithLogBrewTrace`) once you know who made it. Every later event of that request carries `context.subject`. The ID stays with its own request trace, so it never reaches another request's events; outside a request the call does nothing and returns `false`. Use an opaque app-owned ID, not an email address or name, and pass `{ kind: "anonymous" }` for visitors who have not signed in. IDs are 1 to 200 characters without control characters. Request contexts also expose `context.setUser(id)`.

## Campaign Attribution

`withLogBrewHttpHandler`, like the Express, Fastify, NestJS, and Next.js packages, records where each visit came from. It reads `utm_source`, `utm_medium`, and `utm_campaign` from the request URL and the host name of the `Referer` header, if that site is not your own. These values become the `utm_source`, `utm_medium`, `utm_campaign`, and `referrer_domain` tags on the request span and on every issue and log of that request. It reads no other query value and no referrer path, and it skips values longer than 100 characters. Tags you set on an event win over these.

LogBrew analytics reads them as the `tag.utm_source` and `tag.referrer_domain` properties, so you can compare sign-ups by campaign or referring site.

## Process Crashes

Request middleware sees only errors that reach a request. Install process error capture once at startup to also report uncaught exceptions, unhandled promise rejections, and worker thread errors, including failures in timers, queue consumers, and startup code:

```js
import {
  createLogBrewNodeClient,
  installLogBrewProcessErrorCapture
} from "@logbrew/node";

const client = createLogBrewNodeClient({
  sdkName: "logbrew-node",
  sdkVersion: "0.1.40",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-api", version: "1.4.0" }
    }
  }
});
installLogBrewProcessErrorCapture({ client });
```

Each crash becomes one unhandled issue with the exception type, structured stack frames, and the active request trace when the failure happened inside one. The mechanism is `node.uncaught_exception` or `node.unhandled_rejection`.

Node's exit behavior does not change. When no other `uncaughtException` handler exists, the SDK waits at most `flushTimeoutMs` (default 2000, maximum 30000) for delivery, prints the error, and exits with code 1. An unhandled rejection still ends the process in Node's default mode and is reported once. If your app has its own `uncaughtException` or `unhandledRejection` handler, or runs with `--unhandled-rejections=warn`, `none`, or `warn-with-error-code`, the SDK reports the error and leaves the process running, as Node would. If your own handler exits the process, call `await client.flush()` before it exits.

Errors thrown in `worker_threads` workers are captured too. When your app listens for a worker's `error` event, the SDK reports the error as an `error`-level issue with mechanism `node.worker_error` and leaves the handling to your listener. Without a listener, the error ends the process as an uncaught exception, as in plain Node, and is reported once. Bun does not announce new workers, so worker capture needs Node.js.

With a persistent queue (`persistentQueuePath`), a crash report that cannot be delivered before exit stays on disk. The next process that opens the queue sends it.

Raw stack text stays out of metadata unless you pass `includeErrorStack: true`. `onCaptureError(error)` receives capture or delivery failures and never changes the exit path. Only one capture can be installed per process; `uninstall()` removes its listeners.

## Automatic Breadcrumbs

`createLogBrewNodeClient()` records what led up to an error and attaches it to the next issue as ordered breadcrumbs:

- `console.debug`, `log`, `info`, `warn`, and `error` calls, as the level and the first string argument (the message template, at most 512 characters). Later arguments are never recorded, so values passed to `console` stay out of breadcrumbs.
- Outbound HTTP requests from `http`, `https`, `fetch`, and undici, as method, scheme, host, path, and status code. Query strings, fragments, user info, headers, and bodies are never recorded. LogBrew's own delivery requests are skipped.
- Pino records (Pino 9.11 or newer in the 9.x line, or 10.1 or newer), as level and message.
- Winston records sent through `createLogBrewWinstonTransport` from `@logbrew/sdk`, as level and message.

Breadcrumbs recorded inside a request (`withLogBrewHttpHandler`, framework middleware, or `runWithLogBrewTrace`) attach only to issues from that request. Breadcrumbs outside a request attach to issues outside a request, such as process crashes. Each scope keeps the newest 64 and marks the issue `breadcrumbsTruncated` when older ones were dropped. Add your own with `addLogBrewBreadcrumb({ category: "checkout", message: "payment submitted" })`. Pass `breadcrumbs: false` to turn the automatic sources off. HTTP breadcrumbs need Node.js diagnostics channels, which Bun does not provide.

Console text is telemetry, so keep access keys and personal data out of console messages, as you would for any log.

## Existing Pino Logs

If a Node service already uses Pino, install the opt-in diagnostics-channel integration once before the logs you want to capture. It observes Pino's finalized JSON record without replacing its destination, patching the logger, or adding Pino as an SDK dependency:

```js
import pino from "pino";
import {
  createLogBrewNodeClient,
  installLogBrewPinoInstrumentation
} from "@logbrew/node";

const client = createLogBrewNodeClient({
  sdkName: "logbrew-node",
  sdkVersion: "0.1.40",
  context: {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-api", version: "1.4.0" }
    }
  }
});
const pinoCapture = installLogBrewPinoInstrumentation({
  client,
  metadata: { service: "checkout-api" },
  onError(error) {
    console.error("LogBrew Pino capture failed", error);
  }
});

const logger = pino({
  level: "info",
  redact: ["authorization", "cookie", "password", "token"]
});

logger.info({ orderState: "queued" }, "checkout queued");

// At the app-owned graceful lifecycle boundary:
pinoCapture.uninstall();
await client.shutdown();
```

Automatic capture requires Node.js 18.19 or newer and a Pino line with tracing-channel support: Pino 9.11 or newer in the 9.x line, or Pino 10.1 or newer. Older Pino versions can still use `createLogBrewPinoDestination()` from `@logbrew/sdk` as an app-owned destination or multistream target.

The integration captures root and child loggers, respects custom Pino message/error keys, preserves the original serialized output, exposes `uninstall()` and `flush()`, and permits only one process-wide owner so accidental double installation cannot duplicate logs. `shouldCapture(record, context)` can skip records before they enter the LogBrew queue. Capture and callback failures are advisory and never throw through the Pino call.

Primitive structured fields become `context.*` metadata. Runtime defaults and nested objects are omitted. Credentials, authorization and cookie fields, bodies, payloads, query fields, raw URLs, propagation headers, local file paths, and stack fields are also excluded automatically; serialized error name/message remain available, while stack text requires `includeErrorStack: true`. The log message itself is telemetry, so keep secrets and user-entered text out of messages and retain your normal Pino redaction policy.

Inside `withLogBrewHttpHandler()`, active W3C trace IDs are added automatically. Framework adapters share this same Node scope through `createLogBrewTraceContext()`, `runWithLogBrewTrace()`, and `enterWithLogBrewTrace()`, so application signals and child operations join the request trace without copying propagation headers or payloads.

## Delivery Bounds

`createLogBrewNodeClient()` owns a fetch transport by default and accepts the core delivery controls directly. It sends 1 second after the first queued event or at 50 queued events by default, retains at most 1,000 events and 4 MiB of compact event data, then splits each flush into at most 100 events or 256 KiB of UTF-8 JSON per request.

```js
const client = createLogBrewNodeClient({
  maxQueueSize: 1000,
  maxQueueBytes: 4 * 1024 * 1024,
  maxBatchEvents: 100,
  maxBatchBytes: 256 * 1024,
  deliveryIntervalMs: 1000,
  deliveryQueueThreshold: 50
});
```

The automatic timer is client-owned and `unref()`'d, so it does not keep Node running. Instead, when the event loop empties, a client that was not shut down sends its queued events once, so a script that logs and then ends does not lose them. With the built-in transport, that send stops after 2 seconds. Node does not emit `beforeExit` for `process.exit()` or a signal, so call `await client.shutdown()` before you exit that way. No signal handler is installed. Set `automaticDelivery: false` for manual-only operation, or pass a custom `transport` to keep the same automatic lifecycle with app-owned I/O. Concurrent flush calls are serialized. Events captured during network I/O form at most one coalesced trailing cohort, retries reuse one stable body, and only acknowledged prefixes leave memory. `shutdown()` cancels scheduling, blocks new capture while draining once, and reopens the retained remainder if delivery fails. `deliveryHealth()` is content-free and exposes only lifecycle, queue, drop, in-flight/coalesced, outcome, and bounded counter fields.

The two persistence options below are mutually exclusive. Use `persistentQueue` when caller-managed encryption at rest is required; use `persistentQueuePath` for the crash-safe lease and atomic-record protocol. Omitting both keeps the default in-memory queue. Both options also keep unreported drop counts in a small `client-report.json` file; it holds only reason codes, counts, and a random report ID, so it is not encrypted.

### Encrypted restart recovery

Node services can opt into an app-scoped disk queue. The default remains memory-only. Supply a canonical absolute directory and an app-managed 32-byte key:

```js
import fs from "node:fs";
import { createLogBrewNodeClient } from "@logbrew/node";

const client = createLogBrewNodeClient({
  persistentQueue: {
    directory: process.env.LOGBREW_QUEUE_DIRECTORY,
    encryptionKey: fs.readFileSync(process.env.LOGBREW_QUEUE_KEY_FILE),
    onWarning({ code }) {
      console.warn("LogBrew persistent queue warning", code);
    }
  }
});
```

The POSIX-only adapter writes one AES-256-GCM record per event before volatile admission, replays oldest-first after restart, and advances an accepted-sequence marker before deleting acknowledged files. Failed batches retain their exact compact event JSON and stable event IDs, so backend deduplication can make at-least-once replay safe. A successful `shutdown()` drains and releases the queue; a failed shutdown leaves the encrypted remainder recoverable. If a rename completes but its directory sync cannot be confirmed, the adapter raises `persistence_commit_error` and blocks further queue use until restart rather than guessing whether the record or marker committed. Call `client.purgePendingEvents()` only when no delivery operation is active to explicitly remove pending data.

The directory must be normalized, below the filesystem root, owned by the current user, mode `0700`, and contain no symbolic-link component. Queue files are mode `0600`, regular, single-linked files. One live process owns a queue at a time; a later process can recover a lock whose recorded PID no longer exists. The adapter encrypts event content and does not add the encryption key, transport API key, endpoint, headers, or local path to queue files or the content-free manifest. Keep the key outside the queue, provision it with your normal key-management system, and retain it across restarts or the encrypted records intentionally fail closed.

Persistence uses synchronous filesystem operations so capture returns only after the event is durable. Use a dedicated local filesystem directory, keep normal queue bounds, and do not place it on a shared or network filesystem. The adapter itself does not start timers, intercept process exits, or promise durability after `process.exit()`/`os._exit`; the client-owned scheduler handles normal delivery and your app still owns graceful shutdown.

### Crash-safe Node delivery

The default queue remains in memory. On a POSIX filesystem where owner and mode checks are available, set `persistentQueuePath` to an existing app-owned `0700` parent directory to retain accepted captures across an abrupt process exit:

```js
import {
  createLogBrewNodeClient,
  purgeLogBrewNodePersistentQueue
} from "@logbrew/node";

const client = createLogBrewNodeClient({
  serverApiKey: "LOGBREW_SERVER_API_KEY",
  persistentQueuePath: queueParent
});

client.log("evt_worker_started", new Date().toISOString(), {
  level: "info",
  message: "worker started"
});

await client.shutdown(transport);

// Purge only while no client owns this queue.
purgeLogBrewNodePersistentQueue({ persistentQueuePath: queueParent });
```

The SDK owns one fixed child directory, stores one compact event per atomic record, replays oldest first, and removes accepted prefixes and events evicted to make room for a crash report, so a restart never resends them. Drop counts not yet reported are kept in the same directory, so the next process sends them under their original `report_id`. Clean shutdown releases ownership at once. After a crash, the next process on the same host takes over at once when the old process no longer runs, so a process manager can restart the app without a wait. A process on another host or in a new container takes over 30 s after the old owner's last heartbeat. Existing queue, UTF-8 byte, batch, and drop-new limits apply before disk admission.

Persistent mode fails closed for linked, weakly permissioned, corrupt, unexpected, concurrently owned, or unsupported storage. It never falls back to memory. Records necessarily contain the captured event JSON, but the storage protocol adds no API key, endpoint, request headers, caller path, or raw storage error. The ownership record holds only the owner's process ID and a SHA-256 hash that identifies its host and process namespace. Browser clients and Node clients without either persistence option keep the existing in-memory behavior.

## Outbound Fetch Spans

Use `fetchWithLogBrewSpan()` for important downstream calls you want linked to the active request trace. It wraps one app-owned `fetch` call, clones caller headers, writes one normalized W3C `traceparent`, queues one client span, and leaves flushing/shutdown to your existing `LogBrewClient` lifecycle:

```js
import { fetchWithLogBrewSpan } from "@logbrew/node";

const response = await fetchWithLogBrewSpan("https://payments.example/payments/123?coupon=summer", {
  method: "POST",
  headers: { accept: "application/json" }
}, {
  client: logbrew.client,
  trace: logbrew.trace,
  routeTemplate: "/payments/:paymentId",
  timings({ durationMs, response }) {
    const contentLength = Number(response?.headers.get("content-length"));
    return {
      responseBodyBytes: Number.isFinite(contentLength) ? contentLength : undefined,
      responseMs: 6,
      waitMs: Math.max(0, durationMs - 6)
    };
  }
});

if (!response.ok) {
  throw new Error("payment authorization failed");
}
```

The emitted span records the method, route template or URL path, status code, duration, sampled flag, W3C trace IDs, and portable HTTP semantic metadata (`http.request.method`, `http.response.status_code`, `http.route`, `url.path`). If your app already has safe timing data, pass `timings` as either an object or function. LogBrew keeps only finite non-negative numbers for `nameLookupMs`, `connectMs`, `tlsMs`, `requestMs`, `waitMs`, `responseMs`, `redirectMs`, `requestBodyBytes`, `responseBodyBytes`, `encodedBodySize`, and `decodedBodySize`; invalid values and unknown keys are dropped. It does not capture payloads, serialize arbitrary headers, store the raw propagation header, keep query strings/fragments, or infer timing streams from hidden fetch/Undici hooks.

If a service has many existing `fetch(...)` calls, opt into reversible global fetch instrumentation explicitly:

```js
import { installLogBrewFetchInstrumentation } from "@logbrew/node";

const fetchInstrumentation = installLogBrewFetchInstrumentation({
  client: logbrew.client,
  trace: logbrew.trace,
  tracePropagationTargets: ["https://api.example.com/"],
  routeTemplateFactory({ path }) {
    return path.replace(/\/\d+/g, "/:id");
  },
  metadata: {
    service: "checkout-api",
    release: "checkout-api@1.4.0"
  }
});

await fetch("https://api.example.com/orders/42?email=hidden", {
  method: "POST"
});

fetchInstrumentation.uninstall();
```

`installLogBrewFetchInstrumentation()` wraps `globalThis.fetch` by default, or another fetch owner when you pass `globalObject`. Only URLs matching `tracePropagationTargets` or `captureTargets` are captured and receive a normalized W3C `traceparent`; unmatched fetches pass through unchanged. `uninstall()` puts the original fetch back only if LogBrew still owns the slot, so a later app wrapper is not clobbered. The captured spans use the same safe `node:fetch` metadata as `fetchWithLogBrewSpan()` and drop unsafe metadata keys such as bodies, headers, URLs, query text, cookies, auth values, raw `traceparent`, payloads, and exception messages. It does not subscribe to Undici diagnostic channels, patch HTTP clients globally beyond the fetch function you opt into, capture request/response bodies, read arbitrary headers, persist offline requests, infer baggage/tracestate, or instrument LogBrew transport calls unless your target list matches them.

Global fetch instrumentation also accepts the same `timings` option. The timing function receives only the emitted method, route-template path, duration, response/error, and trace context so it cannot accidentally depend on full URLs or request headers.

When your app already uses Node's built-in `fetch` or Undici clients broadly and you want one target-gated process-wide hook, use `installLogBrewUndiciInstrumentation()`:

```js
import { installLogBrewUndiciInstrumentation } from "@logbrew/node";

const undiciInstrumentation = installLogBrewUndiciInstrumentation({
  client: logbrew.client,
  trace: logbrew.trace,
  captureTargets({ path }) {
    return path.startsWith("/payments/");
  },
  routeTemplateFactory({ path }) {
    return path.replace(/\/\d+/g, "/:id");
  }
});

await fetch("https://api.example.com/payments/42?email=hidden", {
  method: "POST"
});

undiciInstrumentation.uninstall();
```

This installer subscribes to Node's public Undici diagnostic channels and captures matching `fetch`, `undici.request`, `undici.stream`, and other Undici-backed requests without adding an Undici dependency. It writes one normalized `traceparent`, creates one `node:undici` client span, records status, total duration, safe phase timings (`http.phase.request_ms`, `http.phase.wait_ms`, `http.phase.response_ms`), and `content-length` as `http.response_content_length` when available. It is off by default, target-gated, reversible, and one installation per process to avoid duplicate spans. It does not capture arbitrary headers, request or response payloads, query strings, fragments, hosts, socket addresses, error messages, baggage, tracestate, or raw propagation metadata.

## Node HTTP Client Spans

For libraries or app code that still use Node core `http` or `https` modules directly, install target-scoped module instrumentation explicitly. LogBrew wraps only the module objects you pass, puts them back on `uninstall()`, and leaves unmatched requests untouched:

```js
import http from "node:http";
import https from "node:https";
import { installLogBrewHttpClientInstrumentation } from "@logbrew/node";

const httpInstrumentation = installLogBrewHttpClientInstrumentation({
  client: logbrew.client,
  trace: logbrew.trace,
  modules: { http, https },
  captureTargets({ path }) {
    return path.startsWith("/payments/");
  },
  tracePropagationTargets({ path }) {
    return path.startsWith("/payments/");
  },
  routeTemplateFactory({ path }) {
    return path.replace(/\/\d+/g, "/:id");
  },
  metadata: {
    service: "checkout-api",
    release: "checkout-api@1.4.0"
  }
});

const req = http.request("http://payments.example/payments/123?coupon=hidden", {
  method: "POST",
  headers: { accept: "application/json" }
}, (res) => {
  res.resume();
});
req.end();

httpInstrumentation.uninstall();
```

Captured spans use `framework: "node:http"` or `framework: "node:https"` with method, route or query-free path, status code, duration, sampled flag, and W3C trace IDs. LogBrew clones request options before writing one normalized `traceparent`, so caller-owned header objects are not mutated. HTTP 4xx/5xx responses become error-status spans with a type-only `HttpStatusError` event, but the original response is still delivered normally. LogBrew does not patch modules you do not pass, capture request or response bodies, keep query strings/fragments, serialize arbitrary headers, store raw `traceparent`, include network addresses/socket details in telemetry, infer baggage/tracestate, or include exception messages/stacks.

## Outbound Axios Spans

If your service already uses Axios, install LogBrew on the Axios instance your app owns. The helper uses Axios interceptors, injects one normalized W3C `traceparent`, captures one client span per matching request, and returns an `uninstall()` handle:

```js
import axios from "axios";
import { instrumentLogBrewAxiosInstance } from "@logbrew/node";

const payments = axios.create({
  baseURL: "https://payments.example"
});

const axiosInstrumentation = instrumentLogBrewAxiosInstance(payments, {
  client: logbrew.client,
  trace: logbrew.trace,
  tracePropagationTargets: ["https://payments.example/"],
  routeTemplateFactory({ path }) {
    return path.replace(/\/\d+/g, "/:id");
  },
  metadata: {
    service: "checkout-api",
    release: "checkout-api@1.4.0"
  }
});

await payments.post("/payments/123?coupon=hidden", {
  cartId: "cart_123"
});

axiosInstrumentation.uninstall();
```

For one important call, wrap the request explicitly instead of installing interceptors:

```js
import { axiosRequestWithLogBrewSpan } from "@logbrew/node";

const response = await axiosRequestWithLogBrewSpan(payments, {
  method: "GET",
  url: "/payments/123?coupon=hidden"
}, {
  client: logbrew.client,
  trace: logbrew.trace,
  routeTemplate: "/payments/:paymentId"
});
```

Axios spans use `framework: "node:axios"` with method, route or query-free path, status code, duration, sampled flag, and W3C trace IDs. `tracePropagationTargets` and `captureTargets` accept the same string, regular expression, and predicate matchers as fetch instrumentation. LogBrew does not install Axios for you, patch all Node HTTP clients globally, capture request or response bodies, keep query strings/fragments, serialize arbitrary headers, store raw `traceparent`, infer baggage/tracestate, or include exception messages. If an Axios instance is already instrumented, do not wrap the same call with `axiosRequestWithLogBrewSpan()` or you will intentionally create two spans.

## Database Operation Spans

Use `databaseOperationWithLogBrewSpan()` around important app-owned database calls when you want request, log, error, and DB timing correlation without installing driver instrumentation:

```js
import { databaseOperationWithLogBrewSpan } from "@logbrew/node";

const orders = await databaseOperationWithLogBrewSpan("orders.select_by_id", {
  client: logbrew.client,
  trace: logbrew.trace,
  system: "postgresql",
  operationKind: "SELECT",
  databaseName: "checkout",
  statementTemplate: "SELECT * FROM orders WHERE id = ?",
  rowCount: 1,
  events: [{ name: "db.pool.wait", metadata: { phase: "before_query" } }],
  links: [{ traceId: "11111111111111111111111111111111", spanId: "2222222222222222", metadata: { relation: "batch_item" } }],
  operation: () => db.query("SELECT * FROM orders WHERE id = $1", [orderId])
});
```

The helper returns or rethrows exactly what your `operation` does, records one child span, and keeps the active trace available inside asynchronous work started by the operation. Metadata records the DB system, operation name, operation kind, optional database name, optional safe statement template, row count, duration, sampled flag, W3C trace IDs, and portable DB semantic metadata (`db.system.name`, `db.operation.name`, `db.namespace`). Optional `events` record up to eight explicit low-cardinality span milestones with primitive metadata; optional `links` record up to eight related trace/span IDs with primitive metadata for fan-out, batch, retry, or queue relationships; failed operations add a type-only `exception` event to the span and send one issue (see [Operation Outcomes](#operation-outcomes)). It does not monkey-patch drivers, capture raw SQL, serialize parameters, record connection strings, store auth values, collect result rows, infer baggage/tracestate, or store raw propagation headers.

### `pg` Query Spans

Use `instrumentLogBrewPgClient()` when your app already uses `pg` and wants query spans without global patching. Pass the app-owned `Client` or `Pool`, keep `pg` as your own dependency, and uninstall when the wrapped instance should return to its original behavior:

```js
import { createLogBrewNodeClient, instrumentLogBrewPgClient } from "@logbrew/node";
import pg from "pg";

const client = createLogBrewNodeClient({
  sdkName: "logbrew-node",
  sdkVersion: "0.1.40",
  context: {
    schemaVersion: 1,
    resource: { service: { name: "checkout-api", version: "1.4.0" } }
  }
});
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const pgInstrumentation = instrumentLogBrewPgClient(pool, {
  client,
  databaseName: "checkout",
  metadata: { feature: "checkout" }
});

const result = await pool.query({
  name: "orders.select_by_id",
  text: "SELECT * FROM orders WHERE id = $1",
  values: [orderId]
});

pgInstrumentation.uninstall();
```

The wrapper records one child span per `query()` call, preserves Promise and callback query results, rethrows driver errors, and uses the active LogBrew request trace when one exists. Metadata includes `framework: "node:pg"`, `db.system.name: "postgresql"`, operation kind, safe prepared-statement name when present, optional database name, row count, duration, sampled flag, and W3C trace IDs. Failed queries add a type-only `exception` event. It does not patch the `pg` module globally, capture raw SQL, serialize parameters, record result rows, store connection strings, read connection endpoint/user/passphrase fields, inject SQL comments, infer baggage/tracestate, or store raw propagation headers.

### MongoDB Collection Spans

Use `instrumentLogBrewMongoCollection()` when your app already uses the MongoDB driver and wants collection or cursor spans without global driver patching. Pass the app-owned collection, keep `mongodb` as your own dependency, and uninstall when the wrapped collection should return to its original behavior:

```js
import { createLogBrewNodeClient, instrumentLogBrewMongoCollection } from "@logbrew/node";

const client = createLogBrewNodeClient({
  sdkName: "logbrew-node",
  sdkVersion: "0.1.40",
  context: {
    schemaVersion: 1,
    resource: { service: { name: "checkout-api", version: "1.4.0" } }
  }
});
const orders = mongo.db("checkout").collection("orders");

const mongoInstrumentation = instrumentLogBrewMongoCollection(orders, {
  client,
  databaseName: "checkout",
  metadata: { feature: "checkout" }
});

const order = await orders.findOne({ id: orderId });
const recentOrders = await orders.find({ status: "open" }).toArray();

mongoInstrumentation.uninstall();
```

The wrapper records one child span per supported collection operation and per wrapped cursor materialization method such as `toArray()` or `next()`. It preserves operation and cursor results, rethrows MongoDB driver errors, and uses the active LogBrew request trace when one exists. Metadata includes `framework: "node:mongodb"`, `db.system.name: "mongodb"`, operation kind, optional database and collection names, duration, sampled flag, and W3C trace IDs. Failed operations add a type-only `exception` event. It does not patch MongoDB modules globally, capture filters, serialize documents, store update specs, record aggregation pipelines, include connection strings or endpoint details, infer baggage/tracestate, or store raw propagation headers.

### Mongoose Model Spans

Use `instrumentLogBrewMongooseModel()` when your app already uses Mongoose and wants model/query/document spans without global Mongoose or MongoDB driver patching. Pass each app-owned model you want to observe, keep `mongoose` as your own dependency, and uninstall when that model should return to its original behavior:

```js
import { createLogBrewNodeClient, instrumentLogBrewMongooseModel } from "@logbrew/node";
import mongoose from "mongoose";

const client = createLogBrewNodeClient({
  sdkName: "logbrew-node",
  sdkVersion: "0.1.40",
  context: {
    schemaVersion: 1,
    resource: { service: { name: "checkout-api", version: "1.4.0" } }
  }
});
const profileSchema = new mongoose.Schema({ email: String, name: String }, { collection: "profiles" });
const Profile = mongoose.model("Profile", profileSchema);

const mongooseInstrumentation = instrumentLogBrewMongooseModel(Profile, {
  client,
  databaseName: "checkout",
  metadata: { feature: "checkout" }
});

const profile = await Profile.findOne({ email }).exec();
await Profile.updateOne({ email }, { $set: { name } }).exec();
await new Profile({ email, name }).save();

mongooseInstrumentation.uninstall();
```

The wrapper records one child span around Query or Aggregate `exec()` calls, supported direct model methods such as `create()` or `insertMany()`, and model instance methods such as `save()`, `updateOne()`, and `deleteOne()`. It preserves results, rethrows Mongoose errors, and uses the active LogBrew request trace when one exists. Metadata includes `framework: "node:mongoose"`, `db.system.name: "mongoose"`, operation kind, safe model/collection/database names when known, result count when safe, duration, sampled flag, and W3C trace IDs. Failed operations add a type-only `exception` event. It does not patch Mongoose modules globally, capture filters, serialize documents, store update specs, record aggregation pipelines, include connection strings or endpoint details, infer baggage/tracestate, or store raw propagation headers.

### Redis Command Spans

Use `instrumentLogBrewRedisClient()` when your app already uses `redis` or `ioredis` and wants command spans without global module patching. Pass the app-owned client, keep the Redis package as your own dependency, and uninstall when the wrapped instance should return to its original behavior:

```js
import { createLogBrewNodeClient, instrumentLogBrewRedisClient } from "@logbrew/node";
import { createClient } from "redis";

const client = createLogBrewNodeClient({
  sdkName: "logbrew-node",
  sdkVersion: "0.1.40",
  context: {
    schemaVersion: 1,
    resource: { service: { name: "checkout-api", version: "1.4.0" } }
  }
});
const redis = createClient({ url: process.env.REDIS_URL });

const redisInstrumentation = instrumentLogBrewRedisClient(redis, {
  client,
  cacheName: "profiles",
  metadata: { feature: "profile-cache" },
  tracePipelines: true
});

await redis.connect();
const profile = await redis.sendCommand(["GET", profileKey]);
const pipelineResult = await redis.multi()
  .set(profileKey, JSON.stringify({ cached: true }))
  .get(profileKey)
  .execAsPipeline();

redisInstrumentation.uninstall();
```

The wrapper records one child span per `sendCommand()` call and one optional `connect()` span when the client exposes `connect()`. With `tracePipelines: true`, it also wraps only pipeline objects returned by that owned client instance and records one aggregate `redis.pipeline` or `redis.multi` span around `exec()` / `execAsPipeline()`. Pipeline metadata is limited to command count and capped command verbs such as `SET,GET`; keys, values, command arguments, raw command text, connection details, and replies are never serialized. It preserves command and pipeline results, rethrows Redis driver errors, supports node-redis array commands and ioredis-style `{ name, args }` command objects, and uses the active LogBrew request trace when one exists. Metadata includes `framework: "node:redis"`, `db.system.name: "redis"`, operation kind, optional cache name, cache-hit boolean for read commands when the result is available, duration, sampled flag, and W3C trace IDs. Failed commands and pipelines add a type-only `exception` event. It does not patch Redis modules globally, capture command arguments, serialize keys or values, record host/port/URLs/connection strings, store connection access values, infer baggage/tracestate, or store raw propagation headers.

## Cache Operation Spans

Use `cacheOperationWithLogBrewSpan()` around important app-owned cache calls when you want cache timing and hit/miss correlation without installing Redis or memcached instrumentation:

```js
import { cacheOperationWithLogBrewSpan } from "@logbrew/node";

const profile = await cacheOperationWithLogBrewSpan("profile.get", {
  client: logbrew.client,
  trace: logbrew.trace,
  system: "redis",
  operationKind: "GET",
  cacheName: "profiles",
  hit: true,
  itemSizeBytes: 128,
  operation: () => redis.get(profileKey)
});
```

The helper returns or rethrows exactly what your `operation` does, records one child span, and keeps the active trace available inside asynchronous work started by the operation. Metadata records the cache system, operation name, operation kind, optional cache name, hit flag, item size/count, duration, sampled flag, W3C trace IDs, and portable Redis-like DB semantic metadata when available (`db.system.name`, `db.operation.name`, `db.namespace`). Optional `events` record up to eight explicit low-cardinality span milestones with primitive metadata; optional `links` record up to eight related trace/span IDs with primitive metadata; failed operations add a type-only `exception` event to the span and send one issue (see [Operation Outcomes](#operation-outcomes)). It does not monkey-patch cache clients, capture cache keys, serialize values, store commands, record headers, infer baggage/tracestate, or store raw propagation headers.

## Queue Operation Spans

Use `queueOperationWithLogBrewSpan()` around important producer or consumer work when you want queue timing correlation without installing AMQP, Kafka, BullMQ, or cloud queue instrumentation:

```js
import {
  createLogBrewQueueTraceHeaders,
  createLogBrewQueueTraceLinks,
  queueBatchOperationWithLogBrewSpan,
  queueOperationWithLogBrewSpan
} from "@logbrew/node";

await queueOperationWithLogBrewSpan("email.publish", {
  client: logbrew.client,
  trace: logbrew.trace,
  system: "amqp",
  operationKind: "publish",
  queueName: "email",
  taskName: "send_welcome_email",
  messageCount: 1,
  operation: () => channel.sendToQueue("email", payload, {
    headers: createLogBrewQueueTraceHeaders()
  })
});

await queueOperationWithLogBrewSpan("email.process", {
  client: logbrew.client,
  system: "amqp",
  operationKind: "process",
  queueName: "email",
  traceparent: message.headers?.traceparent,
  operation: () => processMessage(message)
});

const links = createLogBrewQueueTraceLinks(messages.map((item) => item.headers), {
  relation: "batch_item"
});

await queueOperationWithLogBrewSpan("email.batch_process", {
  client: logbrew.client,
  system: "amqp",
  operationKind: "process",
  queueName: "email",
  messageCount: messages.length,
  links,
  operation: () => processBatch(messages)
});

await queueBatchOperationWithLogBrewSpan("email.batch_process", {
  client: logbrew.client,
  system: "amqp",
  operationKind: "process",
  queueName: "email",
  messages,
  linkMetadata: { relation: "batch_item" },
  operation: () => processBatch(messages)
});
```

The helper returns or rethrows exactly what your `operation` does, records one child span, and keeps the active trace available inside asynchronous work started by the operation. Call `createLogBrewQueueTraceHeaders()` inside a producer operation to create one normalized W3C `traceparent` header from the active queue span, then pass that header into a consumer span through `traceparent` when you process one message. For batch consumers, use `queueBatchOperationWithLogBrewSpan()` with message objects that expose `headers`, or call `createLogBrewQueueTraceLinks()` directly when your queue library has a different carrier shape. Both paths cap links at eight, skip malformed propagation, and avoid retaining raw broker headers.

Metadata records the queue system, operation name, operation kind, optional queue/task names, message count, duration, sampled flag, W3C trace IDs, and portable messaging semantic metadata when available (`messaging.system`, `messaging.destination.name`, `messaging.operation.name`, `messaging.operation.type`, `messaging.batch.message_count`). Optional `events` record up to eight explicit low-cardinality span milestones with primitive metadata; optional `links` record up to eight related trace/span IDs with primitive metadata; failed operations add a type-only `exception` event to the span and send one issue (see [Operation Outcomes](#operation-outcomes)). Queue link metadata is primitive-only and drops unsafe keys such as bodies, payloads, headers, raw messages, URLs, traceparents, and auth-like values. It does not monkey-patch queue clients, mutate broker headers outside your explicit call, capture message bodies, serialize job arguments, record broker URLs, infer baggage/tracestate, or store raw propagation headers.

## Operation Outcomes

The database, cache, and queue helpers above also send the outcome of each operation:

- One duration histogram in milliseconds with the OpenTelemetry name for the kind: `db.client.operation.duration`, `cache.operation.duration`, `messaging.process.duration` for queue `process` operations, or `messaging.client.operation.duration` for other queue operations. Its metadata holds the same system and operation fields as the span, `status`, and `errorType` for failures.
- One issue for each failed operation, with the title `<system> <operation kind> <name> failed`, the exception type, and stack frames from `createIssueAttributesFromError()`. The error message is not sent, because database and queue errors often quote the data they failed on. A failed queue `process` operation is marked unhandled. Other failures are marked handled, because your code receives the error.
- One breadcrumb for each operation, so a later issue in the same request or job shows the query or message that came before it.

The issue, metric, and span share the trace, span, and request user of the operation. Capture failures go to `onCaptureError` and never reach your operation.

Use `captureLogBrewLog(client, { level, logger, message, metadata })` to send a framework log line as a log on the active trace and a breadcrumb for the next issue. Levels are `trace`, `debug`, `info`, `warn`, `error`, and `fatal`. The message is cut to 2048 characters.

## HTTP Delivery

`createNodeFetchTransport()` sends batches with Node's built-in `fetch`, sets `content-type: application/json`, passes the SDK key through the `authorization` header, and preserves a valid standard `Retry-After` seconds/date value as `retryAfterMs`. On a `429` it also reads up to 4 KiB of the response body to report a `rate_limited` or `usage_limit_exceeded` code as `errorCode`. Override `endpoint`, `headers`, or `fetchImpl` when you need a proxy, local collector, or custom fetch implementation:

```js
import { createNodeFetchTransport } from "@logbrew/node";

const transport = createNodeFetchTransport({
  endpoint: "https://api.logbrew.co/v1/events",
  headers: {
    "x-logbrew-source": "checkout-api"
  }
});
```

## Example Source

The package includes example source for standard `node:http` handlers, first useful telemetry, request/error capture, and fetch-based delivery. Use the snippets above as the starting point for wiring LogBrew into your Node.js service.

## Check delivery with the LogBrew CLI

Confirm delivery and read events back with the LogBrew CLI ([setup guide](https://docs.logbrew.co/guides/verify-setup)):

```bash
logbrew doctor --project <project_id>
```
