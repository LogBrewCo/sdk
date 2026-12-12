import { mkdtemp, readFile, rm } from "node:fs/promises";
import { RecordingTransport } from "@logbrew/sdk";
import assert from "node:assert/strict";
import { logbrew } from "@logbrew/astro";
import { logbrewMiddleware } from "@logbrew/astro/middleware";
import { pathToFileURL } from "node:url";
import { scheduler } from "node:timers/promises";
import { startLogBrew } from "@logbrew/astro/client";
import test from "node:test";
import { tmpdir } from "node:os";

/**
 * @import { LogBrewAstroOptions } from "@logbrew/astro"
 * @import { LogBrewAstroRequestContext } from "@logbrew/astro/middleware"
 * @import { TelemetryContext } from "@logbrew/sdk"
 * @typedef {{ readonly entrypoint: string, readonly module: string, readonly scripts: readonly string[], readonly warnings: readonly string[] }} Setup
 * @typedef {(event: unknown) => void} Listener
 * @typedef {{
 *   readonly addEventListener: (type: string, listener: Listener) => void,
 *   readonly document: { readonly referrer: string, readonly visibilityState: string },
 *   readonly fetch: (url: string, init?: RequestInit) => Promise<Response>,
 *   readonly history: { readonly pushState: (state: unknown, title: string, pathname: string) => void },
 *   readonly location: { readonly href: string, readonly pathname: string },
 *   readonly navigator: { readonly userAgent: string },
 *   readonly removeEventListener: () => void
 * }} PageWindow
 * @typedef {{ readonly fail: (error: Error) => void, readonly traceparents: readonly string[], readonly window: PageWindow }} Page
 */

const OK = 200;
const SERVER_ERROR = 500;
const NONE = 0;
const TRACE_FIELD = 1;
const SPAN_TRACE_FIELD = 2;
const TRACE_ID_FIELD = 4;
const SETTLE_MS = 20;
const ORIGIN = "https://shop.example.test";
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const PARENT_SPAN_ID = "00f067aa0ba902b7";
const CLIENT_KEY = "LOGBREW_BROWSER_KEY";
const SERVER_KEY = "LOGBREW_SERVER_API_KEY";
const ENDPOINT = "https://collector.example.test/v1/events";
/** @type {TelemetryContext} */
const CONTEXT = { resource: { service: { name: "storefront" } }, schemaVersion: 1 };

/**
 * @param {unknown} value
 * @returns {value is readonly unknown[]}
 */
function isList(value) {
  return Array.isArray(value);
}

/**
 * @param {unknown} value
 * @param {readonly string[]} keys
 * @returns {unknown}
 */
function readPath(value, keys) {
  let current = value;
  for (const key of keys) {
    current = typeof current === "object" && current !== null ? Object.getOwnPropertyDescriptor(current, key)?.value : undefined;
  }
  return current;
}

/**
 * @param {RecordingTransport} transport
 * @param {readonly (readonly string[])[]} fields
 * @returns {readonly (readonly unknown[])[]}
 */
function sent(transport, fields) {
  return transport.sentBodies.flatMap((body) => {
    /** @type {unknown} */
    const batch = JSON.parse(body);
    const events = readPath(batch, ["events"]);
    return isList(events) ? events.map((event) => fields.map((keys) => readPath(event, keys))) : [];
  });
}

/**
 * @param {LogBrewAstroOptions} options
 * @param {URL} directory
 * @returns {Promise<Setup>}
 */
async function runSetup(options, directory) {
  /** @type {string[]} */
  const scripts = [];
  /** @type {string[]} */
  const warnings = [];
  /** @type {string[]} */
  const entrypoints = [];
  await logbrew(options).hooks["astro:config:setup"]({
    addMiddleware: (middleware) => {
      entrypoints.push(`${middleware.order} ${middleware.entrypoint.href.replace(directory.href, "")}`);
    },
    createCodegenDir: () => directory,
    injectScript: (stage, content) => {
      scripts.push(`${stage} ${content}`);
    },
    logger: {
      warn: (message) => {
        warnings.push(message);
      }
    }
  });
  const module = entrypoints.length === NONE ? "" : await readFile(new URL("middleware.mjs", directory), "utf8");
  return { entrypoint: entrypoints.join(","), module, scripts, warnings };
}

/**
 * @param {LogBrewAstroOptions} options
 * @returns {Promise<Setup>}
 */
async function setUp(options) {
  const directory = await mkdtemp(`${tmpdir()}/logbrew-astro-test-`);
  try {
    return await runSetup(options, pathToFileURL(`${directory}/`));
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

/**
 * @returns {Page}
 */
function createPage() {
  /** @type {Map<string, Listener>} */
  const listeners = new Map();
  /** @type {string[]} */
  const traceparents = [];
  const location = { href: `${ORIGIN}/?utm_source=newsletter`, pathname: "/" };
  /** @type {PageWindow} */
  const window = {
    addEventListener: (type, listener) => {
      listeners.set(type, listener);
    },
    document: { referrer: "", visibilityState: "visible" },
    fetch: async (_url, init) => {
      traceparents.push(new Headers(init?.headers).get("traceparent") ?? "");
      return new Response("ok", { status: OK });
    },
    history: {
      pushState: (_state, _title, pathname) => {
        Object.assign(location, { href: `${ORIGIN}${pathname}`, pathname });
      }
    },
    location,
    navigator: { userAgent: "test" },
    removeEventListener: () => undefined
  };
  return { fail: (error) => listeners.get("error")?.({ error, message: error.message }), traceparents, window };
}

/**
 * @param {RecordingTransport} transport
 * @param {(error: Error) => void} fail
 * @returns {Promise<void>}
 */
async function browseShop(transport, fail) {
  const handle = startLogBrew({ clientKey: CLIENT_KEY, consoleLevels: ["debug"], fetchSpans: true, transport });
  assert.equal(startLogBrew({ clientKey: CLIENT_KEY, transport }), handle);
  globalThis.window.history.pushState({}, "", "/checkout");
  globalThis.console.debug("checkout started");
  await globalThis.window.fetch("/api/cart");
  fail(new Error("payment declined"));
  await scheduler.wait(SETTLE_MS);
  await handle.shutdown();
}

/**
 * @param {RecordingTransport} transport
 * @returns {Promise<readonly string[]>}
 */
async function visitShop(transport) {
  const page = createPage();
  Object.defineProperty(globalThis, "window", { configurable: true, value: page.window });
  try {
    await browseShop(transport, page.fail);
  } finally {
    Reflect.deleteProperty(globalThis, "window");
  }
  return page.traceparents;
}

/**
 * @param {string} url
 * @param {Readonly<Record<string, string>>} [headers]
 * @returns {LogBrewAstroRequestContext}
 */
function requestContext(url, headers = {}) {
  const target = new URL(url, ORIGIN);
  return { isPrerendered: false, request: new Request(target, { headers }), routePattern: "/checkout/[cartId]", url: target };
}

/**
 * @returns {Promise<Response>}
 */
async function renderPage() {
  return new Response("ok", { status: OK });
}

await test("the integration adds the browser script with the public options, and the server middleware only on request", async () => {
  assert.deepEqual(await setUp({ clientKey: CLIENT_KEY, context: CONTEXT, release: "web@1.2.3" }), {
    entrypoint: "",
    module: "",
    scripts: [
      `page import { startLogBrew } from "@logbrew/astro/client";\nstartLogBrew({"clientKey":"${CLIENT_KEY}","context":${JSON.stringify(CONTEXT)},"release":"web@1.2.3"});`
    ],
    warnings: []
  });
  assert.deepEqual(await setUp({ context: CONTEXT, endpoint: ENDPOINT, server: true }), {
    entrypoint: "pre middleware.mjs",
    module: `import { logbrewMiddleware } from "@logbrew/astro/middleware";\nexport const onRequest = logbrewMiddleware({"context":${JSON.stringify(CONTEXT)},"endpoint":"${ENDPOINT}"});\n`,
    scripts: [],
    warnings: ["No clientKey. Add a LogBrew client key to send page views and browser errors."]
  });
});

await test("the integration refuses a server key, because astro.config options ship to the browser", () => {
  for (const name of ["apiKey", "serverApiKey"]) {
    assert.throws(() => logbrew(Object.fromEntries([[name, SERVER_KEY]])), new RegExp(`remove ${name} from astro.config`, "u"));
  }
});

await test("the browser script starts once and sends page views for the first page and each route change, errors, chosen console logs, and traced fetch calls", async () => {
  const transport = RecordingTransport.alwaysAccept();
  const traceparents = await visitShop(transport);
  const events = sent(transport, [["type"], ["attributes", "name"], ["attributes", "message"], ["attributes", "context", "tags", "utm_source"], ["attributes", "traceId"]]);
  const fetchTrace = events.find(([, name]) => name === "browser.fetch GET /api/cart")?.at(TRACE_ID_FIELD);
  assert.deepEqual(events.map((event) => event.slice(NONE, TRACE_ID_FIELD)), [
    ["span", "page_view /", undefined, "newsletter"],
    ["span", "page_view /checkout", undefined, "newsletter"],
    ["log", undefined, "checkout started", "newsletter"],
    ["span", "browser.fetch GET /api/cart", undefined, "newsletter"],
    ["metric", "http.client.duration", undefined, "newsletter"],
    ["issue", undefined, "Unhandled browser error", "newsletter"]
  ]);
  assert.deepEqual(traceparents.map((traceparent) => traceparent.split("-").at(TRACE_FIELD)), [fetchTrace]);
});

await test("the middleware sends a span and a metric for a rendered request, on the incoming trace, with the outside visit source only", async () => {
  const transport = RecordingTransport.alwaysAccept();
  const onRequest = logbrewMiddleware({ flushOnRequest: true, serverApiKey: SERVER_KEY, transport });
  const headers = { host: "shop.example.test", referer: `${ORIGIN}/cart`, traceparent: `00-${TRACE_ID}-${PARENT_SPAN_ID}-01` };
  const response = await onRequest(requestContext("http://localhost/checkout/cart-1?utm_source=newsletter&cursor=redacted", headers), renderPage);
  assert.equal(response.status, OK);
  const tags = ["attributes", "context", "tags"];
  const fields = [["type"], ["attributes", "name"], ["attributes", "traceId"], ["attributes", "parentSpanId"], ["attributes", "status"], ["attributes", "metadata", "statusCode"], tags];
  assert.deepEqual(sent(transport, fields), [
    ["span", "GET /checkout/[cartId]", TRACE_ID, PARENT_SPAN_ID, "ok", OK, { utm_source: "newsletter" }],
    ["metric", "http.server.duration", undefined, undefined, undefined, OK, { utm_source: "newsletter" }]
  ]);
  assert.equal(transport.sentBodies.join("").includes("cart-1"), false);
});

await test("the middleware sends an issue with stack frames and an error span on one trace when a page throws, and throws the error on", async () => {
  const transport = RecordingTransport.alwaysAccept();
  const onRequest = logbrewMiddleware({ flushOnRequest: true, serverApiKey: SERVER_KEY, transport });
  const failure = new Error("payment declined");
  await assert.rejects(onRequest(requestContext("/checkout/cart-2"), async () => {
    throw failure;
  }), failure);
  const events = sent(transport, [["type"], ["attributes", "title"], ["attributes", "status"], ["attributes", "metadata", "statusCode"]]);
  assert.deepEqual(events, [
    ["issue", "GET /checkout/[cartId] failed", undefined, undefined],
    ["span", undefined, "error", SERVER_ERROR],
    ["metric", undefined, undefined, SERVER_ERROR]
  ]);
  const [issue, span] = sent(transport, [["attributes", "stackFrames", "0", "function"], ["attributes", "context", "trace", "traceId"], ["attributes", "traceId"]]);
  assert.deepEqual([typeof issue?.at(NONE), issue?.at(TRACE_FIELD)], ["string", span?.at(SPAN_TRACE_FIELD)]);
});

await test("the middleware sends nothing for a prerendered page or without a server key", async () => {
  const transport = RecordingTransport.alwaysAccept();
  const prerendered = await logbrewMiddleware({ flushOnRequest: true, serverApiKey: SERVER_KEY, transport })({ ...requestContext("/"), isPrerendered: true }, renderPage);
  const keyless = await logbrewMiddleware({ flushOnRequest: true, transport })(requestContext("/"), renderPage);
  assert.deepEqual([prerendered.status, keyless.status, transport.sentBodies], [OK, OK, []]);
});
