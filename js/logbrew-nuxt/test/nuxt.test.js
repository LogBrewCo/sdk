import { IncomingMessage, ServerResponse } from "node:http";
import { names, readPath, received, serve, startCollector, waitFor } from "./support.js";
import { registered, state } from "./nuxt.js";
import assert from "node:assert/strict";
import clientPlugin from "../runtime/client.js";
import commonjsModule from "../index.cjs";
import { createApp } from "vue";
import logbrewModule from "../index.js";
import serverPlugin from "../runtime/server.js";
import test from "node:test";

/**
 * @import { App } from "vue"
 * @import { H3Event, NitroApp, VueErrorHook } from "#imports"
 * @import { Collector } from "./support.js"
 * @import { LogBrewNuxtPublicConfig } from "@logbrew/nuxt"
 * @import { Nuxt } from "@nuxt/kit"
 */

const CLIENT_KEY = "LOGBREW_CLIENT_KEY";
const SERVER_KEY = "LOGBREW_SERVER_API_KEY";
const RELEASE = "web@1.2.3";
const OK = 200;
const NOT_FOUND = 404;
const SERVER_ERROR = 500;
const NONE = 0;
const ONE = 1;
const PATHS = Object.freeze(["/", "/api/fail", "/api/missing", "/_nuxt/entry.js"]);
const TRACED = Object.freeze(["GET /", "GET /api/cart", "GET /api/fail", "GET /api/missing"]);

/**
 * @returns {Nuxt}
 */
function createNuxt() {
  return { options: { build: { transpile: [] }, runtimeConfig: { public: { logbrew: { environment: "staging" } } } } };
}

/**
 * @returns {Window}
 */
function installBrowserWindow() {
  const location = new URL("https://shop.example.test/");
  Reflect.set(globalThis, "window", {
    addEventListener: () => undefined,
    fetch: globalThis.fetch,
    history: {
      /**
       * @param {unknown} _state
       * @param {string} _title
       * @param {string} path
       * @returns {void}
       */
      pushState: (_state, _title, path) => {
        location.pathname = path;
      }
    },
    location,
    navigator: { userAgent: "test" },
    removeEventListener: () => undefined
  });
  return globalThis.window;
}

/**
 * @param {Readonly<LogBrewNuxtPublicConfig>} config
 * @returns {{ readonly app: App, readonly fail: (failure: unknown) => void, readonly hooks: readonly VueErrorHook[] }}
 */
function startClient(config) {
  const app = createApp({});
  /** @type {VueErrorHook[]} */
  const hooks = [];
  clientPlugin({
    $config: { app: { buildAssetsDir: "/_nuxt/" }, logbrew: {}, public: { logbrew: config } },
    hook: (_name, handler) => {
      hooks.push(handler);
    },
    vueApp: app
  });
  return {
    app,
    fail: (failure) => {
      for (const hook of hooks) {
        hook(failure, null, "setup function");
      }
    },
    hooks
  };
}

/**
 * @param {NitroApp} nitroApp
 * @param {H3Event} event
 * @returns {Promise<void>}
 */
async function route(nitroApp, event) {
  event.context.logbrew?.setUser("user_123");
  if (event.path === "/api/fail") {
    throw new Error("payment declined");
  }
  if (event.path === "/api/missing") {
    throw Object.assign(new Error("Not Found"), { statusCode: NOT_FOUND });
  }
  if (event.path === "/") {
    const req = Object.assign(new IncomingMessage(event.node.req.socket), { method: "GET", url: "/api/cart" });
    const res = new ServerResponse(req);
    await nitroApp.h3App.handler({ context: {}, node: { req, res }, path: "/api/cart" });
    res.emit("finish");
  }
}

/**
 * @param {string} endpoint
 * @param {string} [serverApiKey]
 * @returns {NitroApp}
 */
function startNitro(endpoint, serverApiKey = SERVER_KEY) {
  state.runtimeConfig = {
    app: { buildAssetsDir: "/_nuxt/" },
    logbrew: { serverApiKey },
    public: { logbrew: { endpoint, release: RELEASE } }
  };
  /** @type {NitroApp} */
  const nitroApp = { h3App: { handler: async (event) => route(nitroApp, event) } };
  serverPlugin(nitroApp);
  return nitroApp;
}

/**
 * @param {NitroApp} nitroApp
 * @param {IncomingMessage} req
 * @param {ServerResponse} res
 * @returns {Promise<void>}
 */
async function respond(nitroApp, req, res) {
  try {
    await nitroApp.h3App.handler({ context: {}, node: { req, res }, path: req.url ?? "/" });
    res.end("ok");
  } catch (error) {
    res.writeHead(readPath(error, ["statusCode"]) === NOT_FOUND ? NOT_FOUND : SERVER_ERROR).end();
  }
}

/**
 * @param {string} url
 * @returns {Promise<number>}
 */
async function statusOf(url) {
  const response = await fetch(url);
  await response.text();
  return response.status;
}

/**
 * @param {Collector} collector
 * @returns {void}
 */
function assertServerTelemetry(collector) {
  const spans = new Map(received(collector, "span").map((span) => [readPath(span, ["attributes", "name"]), span]));
  const page = spans.get("GET /");
  const cart = spans.get("GET /api/cart");
  const pageTrace = readPath(page, ["attributes", "traceId"]);
  assert.deepEqual(new Set(spans.keys()), new Set(TRACED));
  assert.deepEqual(names(collector, "issue"), new Set(["GET /api/fail failed"]));
  assert.equal(readPath(spans.get("GET /api/fail"), ["attributes", "status"]), "error");
  assert.equal(readPath(cart, ["attributes", "context", "subject", "id"]), "user_123");
  assert.deepEqual(
    [typeof pageTrace, readPath(cart, ["attributes", "traceId"])],
    ["string", pageTrace],
    "a request the page makes to its own server shares the page trace"
  );
  assert.deepEqual([readPath(page, ["sdk"]), readPath(page, ["key"])], ["logbrew-nuxt", `Bearer ${SERVER_KEY}`]);
}

/**
 * @returns {Promise<void>}
 */
async function untouched() {
  await Promise.resolve();
}

void test("module keeps the server key out of public runtime config and registers both plugins", async () => {
  const nuxt = createNuxt();
  await logbrewModule(
    { captureRequestMetrics: true, clientKey: CLIENT_KEY, environment: "production", release: RELEASE, serverApiKey: SERVER_KEY },
    nuxt
  );
  const { runtimeConfig } = nuxt.options;
  assert.deepEqual(runtimeConfig.public.logbrew, { clientKey: CLIENT_KEY, environment: "staging", release: RELEASE });
  assert.deepEqual(runtimeConfig.logbrew, { captureRequestMetrics: true, serverApiKey: SERVER_KEY });
  assert.deepEqual(registered.plugins.map((plugin) => [plugin.mode, plugin.src.endsWith("/runtime/client.js")]), [["client", true]]);
  assert.deepEqual(registered.serverPlugins.map((path) => path.endsWith("/runtime/server.js")), [true]);
});

void test("CommonJS entry sets up the same module", async () => {
  const nuxt = createNuxt();
  await commonjsModule.default({ clientKey: CLIENT_KEY }, nuxt);
  assert.deepEqual(nuxt.options.runtimeConfig.public.logbrew, { clientKey: CLIENT_KEY, environment: "staging" });
});

void test("client plugin sends component errors from the vue:error hook and a page view for each route change", async () => {
  const collector = await startCollector();
  const browserWindow = installBrowserWindow();
  const { app, fail } = startClient({ clientKey: CLIENT_KEY, endpoint: collector.endpoint, release: RELEASE });
  browserWindow.history.pushState({}, "", "/checkout/42");
  fail(new Error("payment declined"));
  await waitFor(() => received(collector, "issue").length === ONE && names(collector, "span").has("page_view /checkout/42"));
  const [issue] = received(collector, "issue");
  assert.equal(app.config.errorHandler, undefined, "Nuxt keeps its own Vue error handler");
  assert.deepEqual(
    [
      readPath(issue, ["attributes", "exception", "mechanism", "handled"]),
      readPath(issue, ["attributes", "context", "resource", "deployment", "release"]),
      readPath(issue, ["sdk"]),
      readPath(issue, ["key"])
    ],
    [false, RELEASE, "logbrew-nuxt", `Bearer ${CLIENT_KEY}`]
  );
  collector.close();
});

void test("client plugin stays off without a client key", () => {
  const { app, hooks } = startClient({ clientKey: "" });
  assert.deepEqual([hooks.length, "$logbrew" in app.config.globalProperties], [NONE, false]);
});

void test("server plugin sends a span for each request and an issue for each server error, and rethrows the error", async () => {
  const collector = await startCollector();
  const nitroApp = startNitro(collector.endpoint);
  const server = await serve((req, res) => {
    void respond(nitroApp, req, res);
  });
  const statuses = await Promise.all(PATHS.map(async (path) => statusOf(`${server.origin}${path}`)));
  assert.deepEqual(statuses, [OK, SERVER_ERROR, NOT_FOUND, OK]);
  await waitFor(() => received(collector, "span").length === TRACED.length && received(collector, "issue").length === ONE);
  assertServerTelemetry(collector);
  server.close();
  collector.close();
});

void test("server plugin sends with the trimmed LOGBREW_SERVER_API_KEY when the runtime config has no server key", async (testContext) => {
  process.env["LOGBREW_SERVER_API_KEY"] = " nuxt-server-key\n";
  testContext.after(() => {
    delete process.env["LOGBREW_SERVER_API_KEY"];
  });
  const collector = await startCollector();
  const nitroApp = startNitro(collector.endpoint, "");
  const server = await serve((req, res) => {
    void respond(nitroApp, req, res);
  });
  testContext.after(() => {
    server.close();
    collector.close();
  });
  assert.equal(await statusOf(`${server.origin}/api/cart`), OK);
  await waitFor(() => received(collector, "span").length === ONE);
  assert.equal(readPath(received(collector, "span")[NONE], ["key"]), "Bearer nuxt-server-key");
});

void test("server plugin stays off without a server key", () => {
  state.runtimeConfig = { app: { buildAssetsDir: "/_nuxt/" }, logbrew: { serverApiKey: "" }, public: { logbrew: {} } };
  const nitroApp = { h3App: { handler: untouched } };
  serverPlugin(nitroApp);
  assert.equal(nitroApp.h3App.handler, untouched);
});

void test("client and server plugins start when serviceName is set without environment or release", async (testContext) => {
  const collector = await startCollector();
  const browserWindow = installBrowserWindow();
  const { fail } = startClient({ clientKey: CLIENT_KEY, endpoint: collector.endpoint, serviceName: "checkout-web" });
  browserWindow.history.pushState({}, "", "/checkout");
  fail(new Error("service only"));
  await waitFor(() => received(collector, "issue").length === ONE);
  const [issue] = received(collector, "issue");
  assert.equal(readPath(issue, ["attributes", "context", "resource", "service", "name"]), "checkout-web");
  assert.equal(readPath(issue, ["attributes", "context", "resource", "deployment"]), undefined);

  state.runtimeConfig = {
    app: { buildAssetsDir: "/_nuxt/" },
    logbrew: { serverApiKey: SERVER_KEY },
    public: { logbrew: { endpoint: collector.endpoint, serviceName: "checkout-web" } }
  };
  /** @type {NitroApp} */
  const nitroApp = { h3App: { handler: async (event) => route(nitroApp, event) } };
  serverPlugin(nitroApp);
  const server = await serve((req, res) => {
    void respond(nitroApp, req, res);
  });
  testContext.after(() => {
    server.close();
    collector.close();
  });
  assert.equal(await statusOf(`${server.origin}/api/cart`), OK);
  await waitFor(() => received(collector, "span").some((span) => readPath(span, ["attributes", "name"]) === "GET /api/cart"));
  const serverSpan = received(collector, "span").find((span) => readPath(span, ["attributes", "name"]) === "GET /api/cart");
  assert.equal(readPath(serverSpan, ["attributes", "context", "resource", "service", "name"]), "checkout-web");
  assert.equal(readPath(serverSpan, ["attributes", "context", "resource", "deployment"]), undefined);
});
