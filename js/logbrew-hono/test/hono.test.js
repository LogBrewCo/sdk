import { createErrorEvent, createLogBrewHonoClient, createLogBrewHonoLogger, createRequestEvent, getActiveLogBrewTrace, logbrewHonoErrorHandler, logbrewHonoMiddleware } from "@logbrew/hono";
import { HTTPException } from "hono/http-exception";
import { Hono } from "hono";
import { RecordingTransport } from "@logbrew/sdk";
import assert from "node:assert/strict";
import commonjsHono from "../index.cjs";
import { defineHandler } from "hono/handler";
import { logger } from "hono/logger";
import { setLogBrewUser } from "@logbrew/node";
import test from "node:test";

/**
 * @typedef {{ activeSpan: string | undefined, traceparent: string | undefined, tracestate: string | undefined }} ObservedTrace
 * @typedef {{ readonly format: string, readonly logbrewHonoErrorHandler: typeof logbrewHonoErrorHandler, readonly logbrewHonoMiddleware: typeof logbrewHonoMiddleware }} Adapter
 */

const OK = 200;
const NOT_FOUND = 404;
const SERVER_ERROR = 500;
const ZERO = 0;
const ONE = 1;
const TWO = 2;
const START_MS = 100;
const END_MS = 125;
const DURATION_MS = 25;
const LONG_UNDERSCORE_COUNT = 50_000;
const MAX_LINEAR_SLUG_MS = 1000;
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const PARENT_SPAN_ID = "00f067aa0ba902b7";
const SPAN_ID = "b7ad6b7169203331";
const IN_TRACEPARENT = `00-${TRACE_ID}-${PARENT_SPAN_ID}-01`;
const OUT_TRACEPARENT = `00-${TRACE_ID}-${SPAN_ID}-01`;
const TRACESTATE = "congo=t61rcWkgMzE,rojo=00f067aa0ba902b7";
const KEY = "LOGBREW_SERVER_API_KEY";

/** @type {readonly Adapter[]} */
const adapters = [
  { format: "esm", logbrewHonoErrorHandler, logbrewHonoMiddleware },
  { format: "cjs", logbrewHonoErrorHandler: commonjsHono.logbrewHonoErrorHandler, logbrewHonoMiddleware: commonjsHono.logbrewHonoMiddleware }
];

/**
 * @param {unknown} value
 * @returns {value is readonly unknown[]}
 */
function isList(value) {
  return Array.isArray(value);
}

/**
 * @param {unknown} value
 * @param {readonly string[]} path
 * @returns {unknown}
 */
function readPath(value, path) {
  let current = value;
  for (const key of path) {
    current = typeof current === "object" && current !== null ? Object.getOwnPropertyDescriptor(current, key)?.value : undefined;
  }
  return current;
}

/**
 * @param {RecordingTransport} transport
 * @param {string} type
 * @returns {readonly unknown[]}
 */
function recordedOfType(transport, type) {
  /** @type {unknown[]} */
  const all = [];
  for (const body of transport.sentBodies) {
    /** @type {unknown} */
    const parsed = JSON.parse(body);
    const events = readPath(parsed, ["events"]);
    if (isList(events)) {
      all.push(...events.filter((event) => readPath(event, ["type"]) === type));
    }
  }
  return all;
}

/**
 * @param {Adapter} adapter
 * @returns {{ readonly app: Hono, readonly observed: ObservedTrace, readonly transport: RecordingTransport }}
 */
function createTracedApp(adapter) {
  const transport = RecordingTransport.alwaysAccept();
  let tick = ZERO;
  const times = [START_MS, END_MS];
  /** @type {ObservedTrace} */
  const observed = { activeSpan: undefined, traceparent: undefined, tracestate: undefined };
  const app = new Hono();
  app.use("*", adapter.logbrewHonoMiddleware({ captureRequestLogs: true, captureRequestMetrics: true, now: () => "2026-06-02T10:00:06.025Z", nowMs: () => { const value = times[tick] ?? END_MS; tick += ONE; return value; }, serverApiKey: KEY, spanIdFactory: () => SPAN_ID, transport }));
  const api = new Hono();
  api.get("/orders/:orderId", defineHandler(async (context) => {
    await Promise.resolve();
    const logbrew = context.get("logbrew");
    observed.activeSpan = getActiveLogBrewTrace()?.spanId;
    observed.traceparent = logbrew?.traceHeaders.traceparent;
    observed.tracestate = logbrew?.traceHeaders.tracestate;
    setLogBrewUser("user_hono_1");
    logbrew?.log("order loaded", { metadata: { stage: "read" } });
    return { ok: true, orderId: context.req.param("orderId") };
  }));
  app.route("/api", api);
  return { app, observed, transport };
}

/**
 * @param {RecordingTransport} transport
 * @returns {void}
 */
function assertTracedTelemetry(transport) {
  const [span] = recordedOfType(transport, "span");
  const logs = recordedOfType(transport, "log");
  const [metric] = recordedOfType(transport, "metric");
  assert.equal(readPath(span, ["attributes", "name"]) === "GET /api/orders/:orderId" && readPath(span, ["attributes", "traceId"]) === TRACE_ID && readPath(span, ["attributes", "spanId"]) === SPAN_ID && readPath(span, ["attributes", "parentSpanId"]) === PARENT_SPAN_ID, true);
  assert.equal(readPath(span, ["attributes", "durationMs"]) === DURATION_MS && readPath(span, ["timestamp"]) === "2026-06-02T10:00:06.000Z" && readPath(span, ["attributes", "context", "subject", "id"]) === "user_hono_1", true);
  assert.deepEqual(readPath(span, ["attributes", "context", "tags"]), { referrer_domain: "forum.example.org", utm_campaign: "launch", utm_medium: "email", utm_source: "newsletter" });
  assert.equal(logs.length === TWO && readPath(logs[ZERO], ["attributes", "context", "trace", "traceId"]) === TRACE_ID && readPath(logs[ONE], ["attributes", "message"]) === "GET /api/orders/:orderId 200", true);
  assert.equal(readPath(metric, ["attributes", "metadata", "routeTemplate"]) === "/api/orders/:orderId" && readPath(metric, ["attributes", "metadata", "statusCodeClass"]) === "2xx", true);
  assert.equal(transport.sentBodies.join("\n").includes("private-value") || transport.sentBodies.join("\n").includes("t61rcWkgMzE"), false);
}

/**
 * @param {Adapter} adapter
 * @returns {{ readonly app: Hono, readonly transport: RecordingTransport }}
 */
function createErrorApp(adapter) {
  const transport = RecordingTransport.alwaysAccept();
  const app = new Hono();
  app.use("*", adapter.logbrewHonoMiddleware({ serverApiKey: KEY, spanIdFactory: () => SPAN_ID, transport }));
  app.onError(adapter.logbrewHonoErrorHandler({ fallback: (thrown, context) => context.json({ failed: thrown.message }, SERVER_ERROR), serverApiKey: KEY, transport }));
  app.get("/checkout/:cartId", (context) => { context.get("logbrew")?.log("charging card", { level: "warn" }); throw new Error("gateway timeout"); });
  app.get("/non-error/:id", () => { throw "upstream string fault"; });
  return { app, transport };
}

/**
 * @param {boolean} captureClientErrors
 * @returns {{ readonly app: Hono, readonly forwarded: readonly string[], readonly transport: RecordingTransport }}
 */
function createClientErrorApp(captureClientErrors) {
  const transport = RecordingTransport.alwaysAccept();
  /** @type {string[]} */
  const forwarded = [];
  const app = new Hono();
  app.use("*", logbrewHonoMiddleware({ captureClientErrors, serverApiKey: KEY, transport }));
  app.use("*", logger(createLogBrewHonoLogger({ forward: (line) => { forwarded.push(line); } })));
  app.get("/missing/:id", () => { throw new HTTPException(NOT_FOUND, { message: "not found" }); });
  return { app, forwarded, transport };
}

for (const adapter of adapters) {
  void test(`${adapter.format}: captures route-template spans, sub-apps, defineHandler, W3C traceparent/tracestate, correlated logs, metrics, campaign source, and user`, async () => {
    const { app, observed, transport } = createTracedApp(adapter);
    const response = await app.request("https://shop.example.com/api/orders/ord-99?utm_source=newsletter&utm_medium=email&utm_campaign=launch&session=private-value", { headers: { referer: "https://forum.example.org/post/12", traceparent: IN_TRACEPARENT, tracestate: TRACESTATE } });
    assert.equal(response.status === OK && response.headers.get("traceparent") === OUT_TRACEPARENT && response.headers.get("tracestate") === TRACESTATE, true);
    assert.deepEqual(await response.json(), { ok: true, orderId: "ord-99" });
    assert.deepEqual(observed, { activeSpan: SPAN_ID, traceparent: OUT_TRACEPARENT, tracestate: TRACESTATE });
    assertTracedTelemetry(transport);
  });

  void test(`${adapter.format}: captures unhandled Error and non-Error throws via Hono v5 onError, attaches breadcrumbs, and deduplicates with logbrewHonoErrorHandler`, async () => {
    const { app, transport } = createErrorApp(adapter);
    const first = await app.request("http://localhost/checkout/cart-77", { headers: { traceparent: IN_TRACEPARENT } });
    const second = await app.request("http://localhost/non-error/item-2");
    const issues = recordedOfType(transport, "issue");
    const [span] = recordedOfType(transport, "span");
    assert.equal(first.status === SERVER_ERROR && second.status === SERVER_ERROR && first.headers.get("traceparent") === OUT_TRACEPARENT, true);
    assert.equal(issues.length === TWO && readPath(issues[ZERO], ["attributes", "title"]) === "GET /checkout/:cartId failed" && readPath(issues[ONE], ["attributes", "title"]) === "GET /non-error/:id failed", true);
    assert.equal(readPath(issues[ZERO], ["attributes", "exception", "mechanism", "type"]) === "hono.onError" && readPath(issues[ZERO], ["attributes", "exception", "mechanism", "handled"]) === false && readPath(span, ["attributes", "status"]) === "error", true);
    assert.equal(isList(readPath(issues[ZERO], ["attributes", "stackFrames"])) && isList(readPath(issues[ZERO], ["attributes", "breadcrumbs"])), true);
  });
}

void test("skips 4xx HTTPException by default, captures when captureClientErrors is true, and integrates with hono/logger", async () => {
  const defaultCase = createClientErrorApp(false);
  const optInCase = createClientErrorApp(true);
  const res1 = await defaultCase.app.request("http://localhost/missing/abc");
  const res2 = await optInCase.app.request("http://localhost/missing/abc");
  assert.equal(res1.status === NOT_FOUND && res2.status === NOT_FOUND && defaultCase.forwarded.length > ZERO, true);
  assert.equal(recordedOfType(defaultCase.transport, "issue").length === ZERO && recordedOfType(defaultCase.transport, "log").length > ZERO && recordedOfType(optInCase.transport, "issue").length === ONE, true);
});

void test("fails open when disabled or missing API key", async () => {
  const transport = RecordingTransport.alwaysAccept();
  /** @type {unknown[]} */
  const setupErrors = [];
  const app = new Hono();
  app.use("/disabled/*", logbrewHonoMiddleware({ enabled: false, transport }));
  app.use("/nokey/*", logbrewHonoMiddleware({ onCaptureError: (caught) => { setupErrors.push(caught); } }));
  app.get("/disabled/health", (context) => context.json({ ok: true }));
  app.get("/nokey/health", (context) => context.json({ ok: true }));
  const disabledRes = await app.request("http://localhost/disabled/health");
  const noKeyRes = await app.request("http://localhost/nokey/health");
  assert.equal(disabledRes.status === OK && noKeyRes.status === OK && transport.sentBodies.length === ZERO && !disabledRes.headers.has("traceparent") && setupErrors.length === ONE, true);
});

void test("fails open on malformed W3C headers and transport failures, and supports synthetic event helpers", async () => {
  /** @type {unknown[]} */
  const errors = [];
  const app = new Hono();
  app.use("*", logbrewHonoMiddleware({ onCaptureError: (caught) => { errors.push(caught); }, serverApiKey: KEY, transport: { send: async () => { throw new Error("down"); } } }));
  app.get("/ping", (context) => context.text("pong"));
  const res = await app.request("http://localhost/ping", { headers: { traceparent: "bad", tracestate: "bad===state" } });
  assert.equal(res.status === OK && !res.headers.has("tracestate") && errors.length === ONE, true);
  assert.match(res.headers.get("traceparent") ?? "", /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/u);
  assert.throws(() => createLogBrewHonoClient({}), /configuration_error|serverApiKey/u);
  assert.equal(createRequestEvent({ method: "POST", path: "/s", routePath: "/s/:id", statusCode: OK }).attributes.name === "POST /s/:id" && createErrorEvent(new Error("boom"), { method: "DELETE", path: "/i/9", routePath: "/i/:id" }).attributes.title === "DELETE /i/:id failed", true);
});

void test("slugifies long repeated underscores in linear time without backtracking", () => {
  const underscores = "_".repeat(LONG_UNDERSCORE_COUNT);
  const startMs = performance.now();
  const event = createErrorEvent(new Error(`${underscores}timeout${underscores}!`), { method: "GET", path: `/${underscores}`, routePath: "/health" });
  const elapsedMs = performance.now() - startMs;
  assert.equal(event.id === "evt_hono_error_get_timeout" && elapsedMs < MAX_LINEAR_SLUG_MS, true);
});
