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

test("the navigation hook marks each route span as a page view of its route template unless capturePageViews is false", () => {
  const result = runClientConsumer(`
    import assert from "node:assert/strict";
    import { createLogBrewNextBrowserClient, useLogBrewNextNavigation } from "@logbrew/next/client";

    const navigation = { pathname: "/projects/p_42/settings", routePatterns: ["/projects/[projectId]/settings"] };
    const routeSpan = (capturePageViews) => {
      const client = createLogBrewNextBrowserClient({ clientKey: "LOGBREW_CLIENT_KEY", transport: null });
      useLogBrewNextNavigation({ client, ...navigation, ...(capturePageViews === undefined ? {} : { capturePageViews }) });
      return JSON.parse(client.previewJson()).events[0].attributes;
    };

    const span = routeSpan(undefined);
    assert.equal(span.metadata.analyticsKind, "page_view");
    assert.equal(span.metadata.analyticsSchemaVersion, 1);
    assert.equal(span.metadata.analyticsSurface, "/projects/[projectId]/settings");
    assert.ok(!JSON.stringify(span).includes("p_42"));

    const optedOut = routeSpan(false);
    assert.equal(optedOut.name, "next.route /projects/[projectId]/settings");
    assert.equal(optedOut.metadata.routeTemplate, "/projects/[projectId]/settings");
    assert.deepEqual(Object.keys(optedOut.metadata).filter((key) => key.startsWith("analytics")), []);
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

test("an automated browser sends errors but no page views or Web Vitals unless captureAutomatedBrowsers is true", () => {
  const result = runClientConsumer(`
    import assert from "node:assert/strict";
    import {
      createLogBrewNextBrowserClient,
      installLogBrewNextClientErrorCapture,
      useLogBrewNextNavigation
    } from "@logbrew/next/client";
    ${webVitalsPage}
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { userAgent: "Mozilla/5.0 HeadlessChrome/131.0.0.0 Safari/537.36" }
    });
    const capturedNames = (options, webVitals = true) => {
      document.visibilityState = "visible";
      observers.clear();
      const client = createLogBrewNextBrowserClient({ clientKey: "LOGBREW_CLIENT_KEY", transport: null, ...options });
      const capture = installLogBrewNextClientErrorCapture({ client, browserWindow, breadcrumbs: false, webVitals });
      useLogBrewNextNavigation({ client, pathname: "/docs/intro", routePatterns: ["/docs/[slug]"] });
      observers.get("largest-contentful-paint")?.callback({ getEntries: () => [{ startTime: 2710.2 }] });
      listeners.window.get("error")({ error: new TypeError("button handler failed") });
      hide();
      capture.uninstall();
      const events = JSON.parse(client.previewJson()).events;
      for (const event of events) {
        assert.equal(event.attributes.metadata?.userAgent, undefined);
      }
      return events.map(({ attributes, type }) => \`\${type} \${attributes.name ?? attributes.metadata.routeTemplate}\`);
    };
    const errorsOnly = ["issue /docs/[slug]"];
    for (const browserNavigator of [
      { webdriver: true },
      { userAgentData: { brands: [] } },
      { userAgentData: { brands: [{ brand: "HeadlessChrome" }] } },
      { userAgent: "bingbot/2.0" }
    ]) {
      assert.deepEqual(capturedNames({ browserNavigator }), errorsOnly);
    }
    assert.deepEqual(capturedNames(), errorsOnly);
    assert.deepEqual(capturedNames({}, false), errorsOnly);
    const expected = [
      "span next.route /docs/[slug]",
      "issue /docs/[slug]",
      "metric browser.web_vital.ttfb",
      "metric browser.web_vital.cls",
      "metric browser.web_vital.lcp"
    ];
    assert.deepEqual(capturedNames({ captureAutomatedBrowsers: true }), expected);
    assert.deepEqual(capturedNames({ browserNavigator: { userAgent: "Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36" } }), expected);
  `, {}, effectReact);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("Next.js browser issues carry low-entropy browser brand, platform, and device family from navigator.userAgentData", () => {
  const result = runClientConsumer(`
    import assert from "node:assert/strict";
    import { createRequire } from "node:module";
    import { LogBrewClient } from "@logbrew/sdk";
    import {
      captureNextClientError,
      createLogBrewNextBrowserClient,
      installLogBrewNextClientErrorCapture
    } from "@logbrew/next/client";

    const require = createRequire(import.meta.url);
    const cjsClient = require("@logbrew/next/client");

    const marker = "must-not-enter-next-browser-telemetry";
    let userAgentReads = 0;
    let highEntropyCalls = 0;
    let highEntropyReads = 0;
    const chromeUserAgentData = {
      brands: [
        { brand: "Not_A Brand", version: "99" },
        { brand: "Chromium", version: "126" },
        { brand: "Google Chrome", version: "126" }
      ],
      mobile: false,
      platform: "macOS",
      getHighEntropyValues() {
        highEntropyCalls += 1;
        return Promise.resolve({ model: marker });
      }
    };
    const readHighEntropy = () => {
      highEntropyReads += 1;
      return marker;
    };
    for (const key of ["architecture", "bitness", "fullVersionList", "model", "platformVersion"]) {
      Object.defineProperty(chromeUserAgentData, key, { get: readHighEntropy });
    }
    const desktopNavigator = { language: marker, userAgentData: chromeUserAgentData };
    Object.defineProperty(desktopNavigator, "userAgent", {
      get() {
        userAgentReads += 1;
        return marker;
      }
    });

    const expectedDesktopResource = {
      runtime: { name: "Google Chrome", version: "126" },
      operatingSystem: { name: "macOS" },
      device: { family: "desktop" },
      deployment: { environment: "production", release: "web@2.1.0" }
    };

    const client = createLogBrewNextBrowserClient({
      browserNavigator: desktopNavigator,
      clientKey: "LOGBREW_CLIENT_KEY",
      transport: null
    });
    await captureNextClientError(client, new RangeError("boundary failed"), { flush: false });

    const listeners = new Map();
    const browserWindow = {
      navigator: desktopNavigator,
      addEventListener(type, listener) { listeners.set(type, listener); },
      removeEventListener(type) { listeners.delete(type); }
    };
    const capture = installLogBrewNextClientErrorCapture({ client, browserWindow, breadcrumbs: false, webVitals: false });
    listeners.get("error")({ error: new TypeError("hydration failed") });
    listeners.get("unhandledrejection")({ reason: new Error("rejection failed") });
    capture.uninstall();

    const issues = JSON.parse(client.previewJson()).events;
    assert.equal(issues.length, 3);
    for (const issue of issues) {
      assert.deepEqual(issue.attributes.context, { schemaVersion: 1, resource: expectedDesktopResource });
      assert.equal(issue.attributes.metadata.userAgent, undefined);
    }

    const mobileNavigator = {
      userAgentData: {
        brands: [{ brand: "Chromium", version: "126" }],
        mobile: true,
        platform: "Android"
      }
    };
    const mobileClient = cjsClient.createLogBrewNextBrowserClient({
      browserNavigator: mobileNavigator,
      clientKey: "LOGBREW_CLIENT_KEY",
      transport: null
    });
    await cjsClient.captureNextClientError(mobileClient, new Error("mobile failed"), { flush: false });
    const mobileIssue = JSON.parse(mobileClient.previewJson()).events[0].attributes;
    assert.deepEqual(mobileIssue.context, {
      schemaVersion: 1,
      resource: {
        runtime: { name: "Chromium", version: "126" },
        operatingSystem: { name: "Android" },
        device: { family: "mobile" },
        deployment: { environment: "production", release: "web@2.1.0" }
      }
    });

    const callerContext = Object.freeze({
      schemaVersion: 1,
      resource: Object.freeze({
        service: Object.freeze({ name: "checkout-web" }),
        runtime: Object.freeze({ name: "WebView", version: "4.5" }),
        operatingSystem: Object.freeze({ name: "TestOS", version: "4.5" }),
        device: Object.freeze({ model: "simulator" })
      }),
      tags: Object.freeze({ plan: "team" })
    });
    const customClient = createLogBrewNextBrowserClient({
      browserNavigator: desktopNavigator,
      clientKey: "LOGBREW_CLIENT_KEY",
      context: callerContext,
      transport: null
    });
    await captureNextClientError(customClient, new Error("custom failed"), { flush: false });
    const customIssue = JSON.parse(customClient.previewJson()).events[0].attributes;
    assert.deepEqual(customIssue.context, {
      schemaVersion: 1,
      resource: {
        service: { name: "checkout-web" },
        runtime: { name: "WebView", version: "4.5" },
        operatingSystem: { name: "TestOS", version: "4.5" },
        device: { family: "desktop", model: "simulator" },
        deployment: { environment: "production", release: "web@2.1.0" }
      },
      tags: { plan: "team" }
    });
    assert.equal(callerContext.resource.device.family, undefined);

    const rawClient = LogBrewClient.create({
      apiKey: "LOGBREW_CLIENT_KEY",
      sdkName: "custom-client",
      sdkVersion: "1.0.0"
    });
    const rawListeners = new Map();
    const rawWindow = {
      navigator: desktopNavigator,
      addEventListener(type, listener) { rawListeners.set(type, listener); },
      removeEventListener(type) { rawListeners.delete(type); }
    };
    const rawCapture = installLogBrewNextClientErrorCapture({
      client: rawClient,
      browserWindow: rawWindow,
      breadcrumbs: false,
      webVitals: false
    });
    rawListeners.get("error")({ error: new Error("raw client window error") });
    rawCapture.uninstall();
    await captureNextClientError(rawClient, new Error("raw client boundary"), { browserWindow: rawWindow, flush: false });
    for (const event of JSON.parse(rawClient.previewJson()).events) {
      assert.deepEqual(event.attributes.context, {
        schemaVersion: 1,
        resource: {
          runtime: { name: "Google Chrome", version: "126" },
          operatingSystem: { name: "macOS" },
          device: { family: "desktop" }
        }
      });
    }

    assert.throws(
      () => createLogBrewNextBrowserClient({
        browserNavigator: desktopNavigator,
        captureRuntimeContext: "yes",
        clientKey: "LOGBREW_CLIENT_KEY",
        transport: null
      }),
      /captureRuntimeContext must be a boolean/u
    );
    assert.throws(
      () => createLogBrewNextBrowserClient({
        browserNavigator: desktopNavigator,
        clientKey: "LOGBREW_CLIENT_KEY",
        context: { resource: { runtime: { name: "browser" } } },
        transport: null
      }),
      /schemaVersion must be 1/u
    );

    assert.equal(userAgentReads, 0);
    assert.equal(highEntropyCalls, 0);
    assert.equal(highEntropyReads, 0);
    assert.equal(client.previewJson().includes(marker), false);
    assert.equal(rawClient.previewJson().includes(marker), false);
  `, { NEXT_PUBLIC_LOGBREW_ENVIRONMENT: "production", NEXT_PUBLIC_LOGBREW_RELEASE: "web@2.1.0" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("browsers without navigator.userAgentData fall back to runtime browser and keep full userAgent opt-in", () => {
  const result = runClientConsumer(`
    import assert from "node:assert/strict";
    import { createRequire } from "node:module";
    import {
      captureNextClientError,
      createLogBrewNextBrowserClient,
      installLogBrewNextClientErrorCapture
    } from "@logbrew/next/client";

    const require = createRequire(import.meta.url);
    const cjsClient = require("@logbrew/next/client");

    const fullUserAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 Safari/605.1.15";
    let userAgentReads = 0;
    const safariNavigator = {};
    Object.defineProperty(safariNavigator, "userAgent", {
      get() {
        userAgentReads += 1;
        return fullUserAgent;
      }
    });

    const client = createLogBrewNextBrowserClient({
      browserNavigator: safariNavigator,
      clientKey: "LOGBREW_CLIENT_KEY",
      transport: null
    });
    const listeners = new Map();
    const browserWindow = {
      navigator: safariNavigator,
      addEventListener(type, listener) { listeners.set(type, listener); },
      removeEventListener(type) { listeners.delete(type); }
    };

    const defaultCapture = installLogBrewNextClientErrorCapture({
      client,
      browserWindow,
      breadcrumbs: false,
      webVitals: false
    });
    listeners.get("error")({ error: new TypeError("safari default window error") });
    defaultCapture.uninstall();
    await captureNextClientError(client, new Error("safari default boundary"), { browserWindow, flush: false });

    const defaultIssues = JSON.parse(client.previewJson()).events;
    assert.equal(defaultIssues.length, 2);
    for (const issue of defaultIssues) {
      assert.deepEqual(issue.attributes.context, { schemaVersion: 1, resource: { runtime: { name: "browser" } } });
      assert.equal(issue.attributes.metadata.userAgent, undefined);
    }
    assert.equal(userAgentReads, 0);
    assert.equal(client.previewJson().includes(fullUserAgent), false);

    const optInClient = cjsClient.createLogBrewNextBrowserClient({
      browserNavigator: safariNavigator,
      clientKey: "LOGBREW_CLIENT_KEY",
      transport: null
    });
    const optInListeners = new Map();
    const optInWindow = {
      navigator: safariNavigator,
      addEventListener(type, listener) { optInListeners.set(type, listener); },
      removeEventListener(type) { optInListeners.delete(type); }
    };
    const optInCapture = cjsClient.installLogBrewNextClientErrorCapture({
      client: optInClient,
      browserWindow: optInWindow,
      breadcrumbs: false,
      includeUserAgent: true,
      webVitals: false
    });
    optInListeners.get("error")({ error: new TypeError("safari opt-in window error") });
    optInListeners.get("unhandledrejection")({ reason: new Error("safari opt-in rejection") });
    optInCapture.uninstall();
    await cjsClient.captureNextClientError(optInClient, new Error("safari opt-in boundary"), {
      browserWindow: optInWindow,
      flush: false,
      includeUserAgent: true
    });

    const optInIssues = JSON.parse(optInClient.previewJson()).events;
    assert.equal(optInIssues.length, 3);
    for (const issue of optInIssues) {
      assert.deepEqual(issue.attributes.context, { schemaVersion: 1, resource: { runtime: { name: "browser" } } });
      assert.equal(issue.attributes.metadata.userAgent, fullUserAgent);
    }
    assert.equal(userAgentReads, 3);

    const disabledClient = createLogBrewNextBrowserClient({
      browserNavigator: safariNavigator,
      captureRuntimeContext: false,
      clientKey: "LOGBREW_CLIENT_KEY",
      transport: null
    });
    const disabledListeners = new Map();
    const disabledWindow = {
      navigator: safariNavigator,
      addEventListener(type, listener) { disabledListeners.set(type, listener); },
      removeEventListener(type) { disabledListeners.delete(type); }
    };
    const disabledCapture = installLogBrewNextClientErrorCapture({
      client: disabledClient,
      browserWindow: disabledWindow,
      breadcrumbs: false,
      webVitals: false
    });
    disabledListeners.get("error")({ error: new Error("disabled runtime") });
    disabledCapture.uninstall();
    await captureNextClientError(disabledClient, new Error("disabled boundary"), { browserWindow: disabledWindow, flush: false });
    for (const issue of JSON.parse(disabledClient.previewJson()).events) {
      assert.equal(issue.attributes.context, undefined);
    }
  `);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
