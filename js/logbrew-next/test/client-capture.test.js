import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const jsDir = path.resolve(packageDir, "..");

const inertReact = "module.exports = { useEffect() {}, useRef() { return {}; } };\n";
// Runs each effect at once, as React does after a commit, so a thrown effect error reaches the caller.
const effectReact = "module.exports = { useEffect(effect) { effect(); }, useRef(current) { return { current }; } };\n";

function runClientConsumer(source, env = {}, reactSource = inertReact) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "logbrew-next-client-"));
  try {
    const scope = path.join(root, "node_modules", "@logbrew");
    fs.mkdirSync(scope, { recursive: true });
    fs.symlinkSync(path.join(jsDir, "logbrew-js"), path.join(scope, "sdk"), "dir");
    fs.symlinkSync(path.join(jsDir, "logbrew-node"), path.join(scope, "node"), "dir");
    fs.symlinkSync(packageDir, path.join(scope, "next"), "dir");
    const react = path.join(root, "node_modules", "react");
    fs.mkdirSync(react, { recursive: true });
    fs.writeFileSync(path.join(react, "package.json"), JSON.stringify({ name: "react", main: "index.js" }));
    fs.writeFileSync(path.join(react, "index.js"), reactSource);
    fs.writeFileSync(path.join(root, "consumer.mjs"), source);
    return spawnSync(process.execPath, ["--preserve-symlinks", path.join(root, "consumer.mjs")], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, ...env }
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("the Next.js browser client sends error-boundary and window errors with release and environment", () => {
  const result = runClientConsumer(`
    import assert from "node:assert/strict";
    import {
      captureNextClientError,
      createLogBrewNextBrowserClient,
      installLogBrewNextClientErrorCapture
    } from "@logbrew/next/client";

    const sent = [];
    globalThis.fetch = async (url, init) => { sent.push({ url, init }); return { status: 202 }; };
    const client = createLogBrewNextBrowserClient({ clientKey: "LOGBREW_CLIENT_KEY" });
    await captureNextClientError(client, Object.assign(new RangeError("cart total failed"), { digest: "abc123" }), {
      routeTemplate: "/cart/[cartId]"
    });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].init.keepalive, true);
    const boundary = JSON.parse(sent[0].init.body).events[0].attributes;
    assert.deepEqual(boundary.exception, { type: "RangeError", mechanism: { type: "nextjs.error_boundary", handled: false } });
    assert.equal(boundary.metadata.errorDigest, "abc123");
    assert.equal(boundary.metadata.routeTemplate, "/cart/[cartId]");
    assert.deepEqual(boundary.context.resource.deployment, { environment: "preview", release: "9c1e7aa" });

    const listeners = new Map();
    const browserWindow = {
      addEventListener(type, listener) { listeners.set(type, listener); },
      removeEventListener(type) { listeners.delete(type); }
    };
    const capture = installLogBrewNextClientErrorCapture({ client, browserWindow });
    listeners.get("error")({ error: new TypeError("button handler failed") });
    listeners.get("unhandledrejection")({ reason: new Error("save failed") });
    listeners.get("pagehide")();
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    const mechanisms = sent.slice(1).flatMap(({ init }) => JSON.parse(init.body).events)
      .map((event) => event.attributes.exception.mechanism.type);
    assert.deepEqual(mechanisms, ["nextjs.window_error", "nextjs.unhandled_rejection"]);
    capture.uninstall();
    assert.equal(listeners.size, 0);
    await client.shutdown();
  `, { NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA: "9c1e7aa", NEXT_PUBLIC_VERCEL_ENV: "preview" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("window errors and rejections carry the route template of the latest page view", () => {
  const result = runClientConsumer(`
    import assert from "node:assert/strict";
    import {
      captureNextNavigation,
      createLogBrewNextBrowserClient,
      installLogBrewNextClientErrorCapture
    } from "@logbrew/next/client";

    const client = createLogBrewNextBrowserClient({ clientKey: "LOGBREW_CLIENT_KEY", transport: null });
    const listeners = new Map();
    const browserWindow = {
      location: { pathname: "/projects/proj_123/settings" },
      addEventListener(type, listener) { listeners.set(type, listener); },
      removeEventListener(type) { listeners.delete(type); }
    };
    installLogBrewNextClientErrorCapture({ client, browserWindow, breadcrumbs: false, webVitals: false });
    listeners.get("error")({ error: new TypeError("before the first page view") });
    captureNextNavigation(client, { routeTemplate: "/projects/[projectId]" });
    listeners.get("error")({ error: new TypeError("after the first page view") });
    captureNextNavigation(client, { routeTemplate: "/projects/[projectId]/settings" });
    listeners.get("unhandledrejection")({ reason: new Error("after the second page view") });

    const issues = JSON.parse(client.previewJson()).events.filter((event) => event.type === "issue");
    assert.deepEqual(issues.map((event) => event.attributes.metadata.routeTemplate),
      [undefined, "/projects/[projectId]", "/projects/[projectId]/settings"]);
    assert.ok(!client.previewJson().includes("proj_123"), "issues never carry the concrete path");
  `);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("a routeTemplate resolver names the route of errors raised before the first page view", () => {
  const result = runClientConsumer(`
    import assert from "node:assert/strict";
    import {
      captureNextNavigation,
      createLogBrewNextBrowserClient,
      installLogBrewNextClientErrorCapture
    } from "@logbrew/next/client";

    const client = createLogBrewNextBrowserClient({ clientKey: "LOGBREW_CLIENT_KEY", transport: null });
    const listeners = new Map();
    const browserWindow = {
      location: { pathname: "/de/produkte/rohrreiniger" },
      addEventListener(type, listener) { listeners.set(type, listener); },
      removeEventListener(type) { listeners.delete(type); }
    };
    const seen = [];
    let resolverThrows = false;
    installLogBrewNextClientErrorCapture({
      client,
      browserWindow,
      breadcrumbs: false,
      webVitals: false,
      routeTemplate(pathname) {
        seen.push(pathname);
        if (resolverThrows) throw new Error("resolver failed");
        return pathname.startsWith("/de/produkte/") ? "/[locale]/products/[slug]" : undefined;
      }
    });
    listeners.get("error")({ error: new Error("Hydration failed") });
    captureNextNavigation(client, { routeTemplate: "/[locale]/products/[slug]" });
    browserWindow.location.pathname = "/unknown";
    listeners.get("error")({ error: new Error("resolver returns nothing") });
    resolverThrows = true;
    listeners.get("unhandledrejection")({ reason: new Error("resolver throws") });

    const issues = JSON.parse(client.previewJson()).events.filter((event) => event.type === "issue");
    assert.deepEqual(issues.map((event) => event.attributes.metadata.routeTemplate),
      ["/[locale]/products/[slug]", "/[locale]/products/[slug]", "/[locale]/products/[slug]"]);
    assert.deepEqual(seen, ["/de/produkte/rohrreiniger", "/unknown", "/unknown"]);
    assert.ok(!client.previewJson().includes("rohrreiniger"), "issues never carry the concrete path");
  `);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("transport: null keeps the browser client manual, and LOGBREW variables win over Vercel ones", () => {
  const result = runClientConsumer(`
    import assert from "node:assert/strict";
    import { createLogBrewNextBrowserClient } from "@logbrew/next/client";

    const client = createLogBrewNextBrowserClient({ clientKey: "LOGBREW_CLIENT_KEY", transport: null });
    assert.equal(client.automaticDelivery, false);
    client.log("evt_log", "2026-06-02T10:00:00Z", { message: "ready", level: "info" });
    const event = JSON.parse(client.previewJson()).events[0];
    assert.deepEqual(event.attributes.context.resource.deployment, { environment: "production", release: "web@2.0.0" });
  `, {
    NEXT_PUBLIC_LOGBREW_RELEASE: "web@2.0.0",
    NEXT_PUBLIC_LOGBREW_ENVIRONMENT: "production",
    NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA: "9c1e7aa",
    NEXT_PUBLIC_VERCEL_ENV: "preview"
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("the browser client sends one queued event within 1.5 s by default", () => {
  const result = runClientConsumer(`
    import assert from "node:assert/strict";
    import { createLogBrewNextBrowserClient } from "@logbrew/next/client";

    const sent = [];
    globalThis.fetch = async (url, init) => { sent.push({ url, init }); return { status: 202 }; };
    const client = createLogBrewNextBrowserClient({ clientKey: "LOGBREW_CLIENT_KEY" });
    client.log("evt_default_interval", "2026-06-02T10:00:00Z", { message: "ready", level: "info" });
    await new Promise((resolve) => { setTimeout(resolve, 1500); });
    assert.equal(sent.length, 1, "the default interval must deliver one event within 1.5 s");
    await client.shutdown();
  `);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("server clients and request-error issues name the service after the app's package.json", () => {
  const result = runClientConsumer(`
    import assert from "node:assert/strict";
    import { writeFileSync } from "node:fs";
    import { RecordingTransport } from "@logbrew/sdk";
    import { createLogBrewNextClient, createLogBrewNextRequestErrorHandler } from "@logbrew/next";

    writeFileSync("package.json", JSON.stringify({ name: "storefront-web" }));
    function service(client) {
      client.log("evt_log", "2026-06-02T10:00:00Z", { message: "ready", level: "info" });
      return JSON.parse(client.previewJson()).events[0].attributes.context?.resource?.service;
    }

    assert.deepEqual(service(createLogBrewNextClient({ serverApiKey: "LOGBREW_SERVER_API_KEY" })), { name: "storefront-web" });
    assert.deepEqual(service(createLogBrewNextClient({
      serverApiKey: "LOGBREW_SERVER_API_KEY",
      context: { schemaVersion: 1, resource: { service: { name: "checkout-web" } } }
    })), { name: "checkout-web" });
    process.env.LOGBREW_SERVICE_NAME = "storefront";
    assert.deepEqual(service(createLogBrewNextClient({ serverApiKey: "LOGBREW_SERVER_API_KEY" })), { name: "storefront" });
    delete process.env.LOGBREW_SERVICE_NAME;

    const transport = RecordingTransport.alwaysAccept();
    await createLogBrewNextRequestErrorHandler({ serverApiKey: "LOGBREW_SERVER_API_KEY", transport })(
      new Error("render failed"),
      { path: "/orders/1", method: "GET", headers: {} },
      { routerKind: "App Router", routePath: "/orders/[id]", routeType: "render" }
    );
    const issue = JSON.parse(transport.lastBody()).events[0];
    assert.deepEqual(issue.attributes.context.resource.service, { name: "storefront-web" });
  `);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("server clients read release and environment from LOGBREW and Vercel variables", () => {
  const result = runClientConsumer(`
    import assert from "node:assert/strict";
    import { createLogBrewNextClient } from "@logbrew/next";

    const client = createLogBrewNextClient({ serverApiKey: "LOGBREW_SERVER_API_KEY" });
    client.log("evt_log", "2026-06-02T10:00:00Z", { message: "ready", level: "info" });
    const event = JSON.parse(client.previewJson()).events[0];
    assert.deepEqual(event.attributes.context.resource.deployment, { environment: "production", release: "api@3.1.0" });
    assert.deepEqual(event.attributes.context.resource.service, { name: "storefront" });
  `, { LOGBREW_RELEASE: "api@3.1.0", VERCEL_GIT_COMMIT_SHA: "9c1e7aa", VERCEL_ENV: "production", LOGBREW_SERVICE_NAME: "storefront" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("client error capture records fetch, console, and route breadcrumbs, skipping the LogBrew endpoint", () => {
  const result = runClientConsumer(`
    import assert from "node:assert/strict";
    import { createLogBrewNextBrowserClient, installLogBrewNextClientErrorCapture } from "@logbrew/next/client";

    const sent = [];
    const listeners = new Map();
    const browserWindow = {
      addEventListener(type, listener) { listeners.set(type, listener); },
      removeEventListener(type) { listeners.delete(type); },
      console: { error() {}, info() {}, log() {}, warn() {}, debug() {} },
      fetch: async (url, init) => { sent.push({ url: String(url), init }); return { status: 202 }; },
      history: {
        pushState(_state, _title, url) {
          const next = new URL(url, browserWindow.location.href);
          browserWindow.location = { href: next.href, pathname: next.pathname };
        },
        replaceState() {}
      },
      location: { href: "https://shop.example/cart", pathname: "/cart" }
    };
    globalThis.fetch = (...args) => browserWindow.fetch(...args);
    const client = createLogBrewNextBrowserClient({ clientKey: "LOGBREW_CLIENT_KEY", endpoint: "https://ingest.example/v1/events" });
    const capture = installLogBrewNextClientErrorCapture({ client, browserWindow });
    await browserWindow.fetch("https://api.shop.example/cart?coupon=SPRING", { method: "POST" });
    browserWindow.console.warn("cart %s stale", "c_42");
    browserWindow.history.pushState({}, "", "/checkout");
    listeners.get("error")({ error: new TypeError("checkout failed") });
    await client.flush();
    const issue = sent.map(({ init }) => init?.body).filter(Boolean)
      .flatMap((body) => JSON.parse(body).events)
      .find((event) => event.attributes.exception?.mechanism?.type === "nextjs.window_error");
    assert.ok(issue, "window error was not sent");
    const crumbs = issue.attributes.breadcrumbs.map(({ category, message, data }) => ({ category, message, data }));
    assert.deepEqual(crumbs.map(({ category }) => category), ["fetch", "console", "navigation"]);
    assert.deepEqual(crumbs[0].data, { method: "POST", url: "https://api.shop.example/cart", status_code: 202 });
    assert.equal(crumbs[1].message, "cart %s stale");
    assert.ok(!JSON.stringify(crumbs).includes("ingest.example"));
    capture.uninstall();
    await client.shutdown();
  `);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("breadcrumbs: false leaves fetch and console untouched", () => {
  const result = runClientConsumer(`
    import assert from "node:assert/strict";
    import { createLogBrewNextBrowserClient, installLogBrewNextClientErrorCapture } from "@logbrew/next/client";

    const fetch = async () => ({ status: 200 });
    const browserWindow = { addEventListener() {}, removeEventListener() {}, console: { warn() {} }, fetch };
    const originalWarn = browserWindow.console.warn;
    const client = createLogBrewNextBrowserClient({ clientKey: "LOGBREW_CLIENT_KEY", transport: null });
    installLogBrewNextClientErrorCapture({ client, browserWindow, breadcrumbs: false }).uninstall();
    installLogBrewNextClientErrorCapture({ client, browserWindow, breadcrumbs: false });
    assert.equal(browserWindow.fetch, fetch);
    assert.equal(browserWindow.console.warn, originalWarn);
  `);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("the navigation hook accepts a trace ID alone and never throws into the page", () => {
  const result = runClientConsumer(`
    import assert from "node:assert/strict";
    import { createLogBrewNextBrowserClient, useLogBrewNextNavigation } from "@logbrew/next/client";

    const client = createLogBrewNextBrowserClient({ clientKey: "LOGBREW_CLIENT_KEY", transport: null });
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    useLogBrewNextNavigation({ client, routeTemplate: "/[locale]/privacy", traceId });
    useLogBrewNextNavigation({ client, routeTemplate: "/[locale]/terms" });
    useLogBrewNextNavigation({ client, routeTemplate: "/[locale]/help", traceparent: "malformed" });
    useLogBrewNextNavigation({ routeTemplate: "/[locale]/faq", traceId });

    const spans = JSON.parse(client.previewJson()).events.map(({ attributes }) => attributes);
    assert.deepEqual(spans.map(({ name }) => name), ["next.route /[locale]/privacy", "next.route /[locale]/terms"]);
    assert.equal(spans[0].traceId, traceId);
    assert.match(spans[0].spanId, /^[0-9a-f]{16}$/u);
    assert.match(spans[1].traceId, /^[0-9a-f]{32}$/u);
    assert.notEqual(spans[1].traceId, traceId);
  `, {}, effectReact);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("the navigation hook marks each route span as a page view of its route template", () => {
  const result = runClientConsumer(`
    import assert from "node:assert/strict";
    import { createLogBrewNextBrowserClient, useLogBrewNextNavigation } from "@logbrew/next/client";

    const client = createLogBrewNextBrowserClient({ clientKey: "LOGBREW_CLIENT_KEY", transport: null });
    useLogBrewNextNavigation({ client, pathname: "/projects/p_42/settings", routePatterns: ["/projects/[projectId]/settings"] });

    const [span] = JSON.parse(client.previewJson()).events.map(({ attributes }) => attributes);
    assert.equal(span.metadata.analyticsKind, "page_view");
    assert.equal(span.metadata.analyticsSchemaVersion, 1);
    assert.equal(span.metadata.analyticsSurface, "/projects/[projectId]/settings");
    assert.ok(!JSON.stringify(span).includes("p_42"));
  `, {}, effectReact);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

const webVitalsPage = `
    const listeners = { window: new Map(), document: new Map() };
    const observers = new Map();
    class PerformanceObserver {
      constructor(callback) { this.callback = callback; }
      observe({ type }) { observers.set(type, this); }
      takeRecords() { return []; }
      disconnect() { this.disconnected = true; }
    }
    const emit = (type, entries) => observers.get(type).callback({ getEntries: () => entries });
    const document = {
      visibilityState: "visible",
      addEventListener(type, listener) { listeners.document.set(type, listener); },
      removeEventListener(type) { listeners.document.delete(type); }
    };
    const browserWindow = {
      PerformanceObserver,
      addEventListener(type, listener) { listeners.window.set(type, listener); },
      removeEventListener(type) { listeners.window.delete(type); },
      document,
      performance: { getEntriesByType: () => [{ activationStart: 0, responseStart: 182.4, type: "navigate" }] }
    };
    const hide = () => { document.visibilityState = "hidden"; listeners.document.get("visibilitychange")?.(); };
`;

test("client capture sends LCP, INP, CLS, FCP, and TTFB as metrics once, when the page is first hidden", () => {
  const result = runClientConsumer(`
    import assert from "node:assert/strict";
    import {
      createLogBrewNextBrowserClient,
      installLogBrewNextClientErrorCapture,
      useLogBrewNextNavigation
    } from "@logbrew/next/client";
    ${webVitalsPage}
    const sent = [];
    const client = createLogBrewNextBrowserClient({
      clientKey: "LOGBREW_CLIENT_KEY",
      transport: { async send(_key, body) { sent.push(...JSON.parse(body).events); return { statusCode: 202, attempts: 1 }; } }
    });
    installLogBrewNextClientErrorCapture({ client, browserWindow, breadcrumbs: false });
    useLogBrewNextNavigation({ client, pathname: "/docs/intro", routePatterns: ["/docs/[slug]"] });
    emit("paint", [{ name: "first-paint", startTime: 300 }, { name: "first-contentful-paint", startTime: 412.6 }]);
    emit("largest-contentful-paint", [{ startTime: 900 }, { startTime: 2710.2 }]);
    emit("layout-shift", [
      { hadRecentInput: false, startTime: 1000, value: 0.05 },
      { hadRecentInput: false, startTime: 1500, value: 0.04 },
      { hadRecentInput: true, startTime: 1600, value: 0.5 },
      { hadRecentInput: false, startTime: 9000, value: 0.02 }
    ]);
    emit("event", [
      { duration: 64, interactionId: 7 },
      { duration: 248, interactionId: 14 },
      { duration: 96, interactionId: 14 },
      { duration: 500, interactionId: 0 }
    ]);
    hide();
    hide();
    listeners.window.get("pagehide")?.({ type: "pagehide" });
    await client.flush();
    assert.equal(sent.filter(({ type }) => type === "metric").length, 5);

    const metrics = Object.fromEntries(sent.filter(({ type }) => type === "metric").map(({ attributes }) => [attributes.name, attributes]));
    assert.deepEqual(Object.keys(metrics).sort(), [
      "browser.web_vital.cls",
      "browser.web_vital.fcp",
      "browser.web_vital.inp",
      "browser.web_vital.lcp",
      "browser.web_vital.ttfb"
    ]);
    const values = Object.fromEntries(Object.entries(metrics).map(([name, { value }]) => [name, value]));
    assert.deepEqual(values, {
      "browser.web_vital.cls": 0.09,
      "browser.web_vital.fcp": 413,
      "browser.web_vital.inp": 248,
      "browser.web_vital.lcp": 2710,
      "browser.web_vital.ttfb": 182
    });
    const lcp = metrics["browser.web_vital.lcp"];
    assert.equal(lcp.kind, "histogram");
    assert.equal(lcp.temporality, "delta");
    assert.equal(lcp.unit, "ms");
    assert.equal(metrics["browser.web_vital.cls"].unit, "1");
    assert.equal(lcp.metadata.rating, "needs-improvement");
    assert.equal(metrics["browser.web_vital.ttfb"].metadata.rating, "good");
    assert.equal(lcp.metadata.routeTemplate, "/docs/[slug]");
    assert.ok(!JSON.stringify(metrics).includes("intro"));
    assert.ok([...observers.values()].every(({ disconnected }) => disconnected));
  `, {}, effectReact);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("webVitals: false observes no performance entries and sends no metrics", () => {
  const result = runClientConsumer(`
    import assert from "node:assert/strict";
    import { createLogBrewNextBrowserClient, installLogBrewNextClientErrorCapture } from "@logbrew/next/client";
    ${webVitalsPage}
    const client = createLogBrewNextBrowserClient({ clientKey: "LOGBREW_CLIENT_KEY", transport: null });
    installLogBrewNextClientErrorCapture({ client, browserWindow, breadcrumbs: false, webVitals: false });
    assert.equal(observers.size, 0);
    assert.equal(listeners.document.size, 0);
    assert.deepEqual(JSON.parse(client.previewJson()).events, []);
  `);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
