import test from "node:test";
import assert from "node:assert/strict";
import { importBrowserPackage, loadBrowserPackage } from "./support.mjs";

const CLIENT_KEY = "LOGBREW_BROWSER_KEY";
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const PARENT_SPAN_ID = "00f067aa0ba902b7";
const FETCH_SPAN_ID = "8888888888888888";

test("installed browser fetch wrapper emits a sanitized child span and scoped traceparent", async () => {
  const { imported, removeTempDir } = await importBrowserPackage();
  const {
    createBrowserTraceContext,
    createLogBrewBrowserFetch,
    installLogBrewBrowser
  } = imported;
  try {
    assert.equal(typeof createLogBrewBrowserFetch, "function");
    const fetchCalls = [];
    const browserWindow = createFakeBrowserWindow("https://app.example.test/checkout?email=dev@example.test#step2");
    const context = installLogBrewBrowser({
      browserWindow,
      capturePageViews: false,
      clientKey: CLIENT_KEY,
      flushOnCapture: false,
      traceContext: createBrowserTraceContext({
        sampled: true,
        spanId: PARENT_SPAN_ID,
        traceId: TRACE_ID
      }),
      transport: {
        async send() {
          return { statusCode: 202 };
        }
      }
    });
    const tracedFetch = createLogBrewBrowserFetch(context, {
      fetchImpl: async (input, init) => {
        fetchCalls.push({ init, input });
        return {
          headers: new globalThis.Headers({ "content-length": "456" }),
          status: 503
        };
      },
      flushOnCapture: false,
      now: () => "2026-07-04T10:00:00.000Z",
      nowMs: createNowMs([1000, 1123.456]),
      randomValues: sequenceBytes([0x88, 0x55]),
      resourcePathTemplate: "/api/orders/:id",
      tracePropagationTargets: [/^\/api\//u]
    });

    const response = await tracedFetch("/api/orders/123?email=dev@example.test#fragment", {
      body: "private body",
      headers: {
        Accept: "application/json"
      },
      method: "POST"
    });

    assert.equal(response.status, 503);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].init.headers.Accept, "application/json");
    assert.equal(fetchCalls[0].init.headers.traceparent, `00-${TRACE_ID}-${FETCH_SPAN_ID}-01`);

    const payload = JSON.parse(context.previewJson());
    assert.deepEqual(payload.events.map(({ type }) => type), ["span", "metric"]);
    const [event, metric] = payload.events;
    assert.deepEqual(
      [metric.attributes.name, metric.attributes.value, metric.attributes.unit],
      ["http.client.duration", event.attributes.durationMs, "ms"]
    );
    assert.equal(event.type, "span");
    assert.equal(event.attributes.name, "browser.fetch POST /api/orders/:id");
    assert.equal(event.attributes.traceId, TRACE_ID);
    assert.equal(event.attributes.parentSpanId, PARENT_SPAN_ID);
    assert.equal(event.attributes.spanId, FETCH_SPAN_ID);
    assert.equal(event.attributes.status, "error");
    assert.equal(event.attributes.durationMs, 123.456);
    assert.equal(event.attributes.metadata.operation, "http.client");
    assert.equal(event.attributes.metadata.source, "browser.fetch");
    assert.equal(event.attributes.metadata.path, "/checkout");
    assert.equal(event.attributes.metadata.method, "POST");
    assert.equal(event.attributes.metadata.requestPath, "/api/orders/:id");
    assert.equal(event.attributes.metadata.statusCode, 503);
    assert.equal(event.attributes.metadata.responseBodySize, 456);
    assert.equal(event.attributes.metadata.tracePropagated, true);
    assert.equal(JSON.stringify(event).includes("api.example.test"), false);
    assert.equal(JSON.stringify(event).includes("email=dev@example.test"), false);
    assert.equal(JSON.stringify(event).includes("#fragment"), false);
    assert.equal(JSON.stringify(event).includes("private body"), false);
    assert.equal(JSON.stringify(event).includes("application/json"), false);
  } finally {
    await removeTempDir();
  }
});

test("installed browser fetch wrapper records network failures without swallowing the original error", async () => {
  const { imported, removeTempDir } = await importBrowserPackage();
  const {
    createLogBrewBrowserFetch,
    installLogBrewBrowser
  } = imported;
  try {
    const browserWindow = createFakeBrowserWindow("https://app.example.test/settings");
    const context = installLogBrewBrowser({
      browserWindow,
      capturePageViews: false,
      clientKey: CLIENT_KEY,
      flushOnCapture: false,
      transport: {
        async send() {
          return { statusCode: 202 };
        }
      }
    });
    const networkError = new TypeError("Failed to fetch hidden query");
    const tracedFetch = createLogBrewBrowserFetch(context, {
      fetchImpl: async () => {
        throw networkError;
      },
      flushOnCapture: false,
      now: () => "2026-07-04T10:01:00.000Z",
      nowMs: createNowMs([2000, 2012]),
      randomValues: () => fillBytes(8, 0x66)
    });

    await assert.rejects(
      () => tracedFetch("/api/profile/42?sample=hidden", { method: "PATCH" }),
      (error) => error === networkError
    );

    const [event] = JSON.parse(context.previewJson()).events;
    assert.equal(event.attributes.name, "browser.fetch PATCH /api/profile/42");
    assert.equal(event.attributes.status, "error");
    assert.equal(event.attributes.durationMs, 12);
    assert.equal(event.attributes.metadata.errorType, "TypeError");
    assert.equal(event.attributes.metadata.errorMessage, undefined);
    assert.equal(JSON.stringify(event).includes("sample=hidden"), false);
    assert.equal(JSON.stringify(event).includes("hidden query"), false);
  } finally {
    await removeTempDir();
  }
});

test("browser fetch handles capture failures in soft and strict modes", async () => {
  const packages = await loadBrowserPackage();
  for (const [format, imported] of Object.entries(packages)) {
    const captureError = new Error("capture unavailable");
    const response = { headers: new globalThis.Headers(), status: 200 };
    const spans = [];
    const failures = [];
    let sanitized = 0;
    const softContext = createCaptureContext((_id, _timestamp, attributes) => spans.push(attributes));
    const softWrapped = imported.createLogBrewBrowserFetch(softContext, {
      fetchImpl: async () => response,
      flushOnCapture: false,
      onCaptureError: (error) => failures.push(error),
      randomValues: (length) => fillBytes(length, 0x88),
      sanitizeMetadata(metadata) {
        sanitized += 1;
        if (sanitized === 1) {
          throw captureError;
        }
        return metadata;
      }
    });

    assert.equal(await softWrapped("/api/orders?sample=hidden"), response, format);
    assert.equal(sanitized, 1, format);
    assert.deepEqual(failures, [captureError], format);
    assert.equal(spans.length, 0, format);
    assert.equal(await softWrapped("/api/orders?sample=hidden"), response, format);
    assert.equal(spans.length, 1, format);
    assert.equal(spans[0].status, "ok", format);
    assert.equal(spans[0].metadata.errorType, undefined, format);
    assert.equal(JSON.stringify(spans).includes("sample=hidden"), false, format);

    const strictFailures = [];
    let strictAttempts = 0;
    const strictContext = createCaptureContext(() => {
      strictAttempts += 1;
      throw captureError;
    });
    const strictWrapped = imported.createLogBrewBrowserFetch(strictContext, {
      fetchImpl: async () => ({ headers: new globalThis.Headers(), status: 200 }),
      flushOnCapture: false,
      onCaptureError: (error) => strictFailures.push(error),
      raiseCaptureErrors: true,
      randomValues: (length) => fillBytes(length, 0x88)
    });

    await assert.rejects(strictWrapped("/api/orders"), (error) => error === captureError);
    assert.equal(strictAttempts, 1, format);
    assert.deepEqual(strictFailures, [captureError], format);
  }
});

test("browser fetch preserves the network error when capture fails", async () => {
  const packages = await loadBrowserPackage();
  for (const [format, imported] of Object.entries(packages)) {
    for (const raiseCaptureErrors of [false, true]) {
      const networkError = new TypeError("network unavailable");
      const captureError = new Error("capture unavailable");
      const failures = [];
      let attempts = 0;
      const context = createCaptureContext(() => {
        attempts += 1;
        throw captureError;
      });
      const wrapped = imported.createLogBrewBrowserFetch(context, {
        fetchImpl: async () => { throw networkError; },
        flushOnCapture: false,
        onCaptureError: (error) => failures.push(error),
        raiseCaptureErrors,
        randomValues: (length) => fillBytes(length, 0x88)
      });

      await assert.rejects(wrapped("/api/orders"), (error) => error === networkError);
      assert.equal(attempts, 1, format);
      assert.deepEqual(failures, [captureError], format);
    }
  }
});

test("browser fetch reports delivery failure once when the callback rejects", async () => {
  const packages = await loadBrowserPackage();
  for (const [format, imported] of Object.entries(packages)) {
    const response = { headers: new globalThis.Headers(), status: 200 };
    const deliveryError = new Error("delivery unavailable");
    const callbackError = new Error("callback unavailable");
    const spans = [];
    const failures = [];
    const context = createCaptureContext(
      (_id, _timestamp, attributes) => spans.push(attributes),
      async () => { throw deliveryError; }
    );
    const wrapped = imported.createLogBrewBrowserFetch(context, {
      fetchImpl: async () => response,
      onCaptureError(error) {
        failures.push(error);
        return Promise.reject(callbackError);
      },
      randomValues: (length) => fillBytes(length, 0x88)
    });

    assert.equal(await wrapped("/api/orders"), response, format);
    assert.deepEqual(failures, [deliveryError], format);
    assert.equal(spans.length, 1, format);
    assert.equal(spans[0].status, "ok", format);
    assert.equal(spans[0].metadata.errorType, undefined, format);
  }
});

test("overlapping browser fetches keep outcomes, path templates, and start context after teardown", async () => {
  const packages = await loadBrowserPackage();
  for (const [format, imported] of Object.entries(packages)) {
    const first = deferredFetch();
    const second = deferredFetch();
    const response = { headers: new globalThis.Headers(), status: 200 };
    const networkError = new TypeError("network unavailable");
    const captureError = new Error("capture closed");
    const attempts = [];
    const failures = [];
    let closed = false;
    const context = createCaptureContext((_id, _timestamp, attributes) => {
      attempts.push(attributes);
      if (closed) {
        throw captureError;
      }
    });
    const originalFetch = (input) => (input === "/api/first/123" ? first.promise : second.promise);
    context.browserWindow.fetch = originalFetch;
    const instrumentation = imported.installLogBrewBrowserFetchInstrumentation(context, {
      flushOnCapture: false,
      onCaptureError: (error) => failures.push(error),
      randomValues: (length) => fillBytes(length, 0x88),
      resourcePathTemplate({ path }) {
        return path.replace(/\/\d+$/u, "/:id");
      }
    });
    assert.notEqual(context.browserWindow.fetch, originalFetch, format);
    const firstResult = context.browserWindow.fetch("/api/first/123");
    const secondTraceId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const secondSpanId = "bbbbbbbbbbbbbbbb";
    context.traceContext = { traceId: secondTraceId, spanId: secondSpanId };
    const secondResult = context.browserWindow.fetch("/api/second/456");
    context.traceContext = { traceId: "cccccccccccccccccccccccccccccccc", spanId: "dddddddddddddddd" };
    instrumentation.uninstall();
    instrumentation.uninstall();
    assert.equal(context.browserWindow.fetch, originalFetch, format);
    closed = true;

    const failed = assert.rejects(secondResult, (error) => error === networkError);
    second.reject(networkError);
    await failed;
    first.resolve(response);
    assert.equal(await firstResult, response, format);
    assert.equal(attempts.length, 2, format);
    assert.equal(attempts[0].name, "browser.fetch GET /api/second/:id", format);
    assert.equal(attempts[0].traceId, secondTraceId, format);
    assert.equal(attempts[0].parentSpanId, secondSpanId, format);
    assert.equal(attempts[0].metadata.errorType, "TypeError", format);
    assert.equal(attempts[1].name, "browser.fetch GET /api/first/:id", format);
    assert.equal(attempts[1].traceId, TRACE_ID, format);
    assert.equal(attempts[1].parentSpanId, PARENT_SPAN_ID, format);
    assert.equal(attempts[1].status, "ok", format);
    assert.equal(attempts[1].metadata.errorType, undefined, format);
    assert.deepEqual(failures, [captureError, captureError], format);
  }
});

test("excluded browser fetches do not enter the capture failure path", async () => {
  const packages = await loadBrowserPackage();
  for (const [format, imported] of Object.entries(packages)) {
    const response = { headers: new globalThis.Headers(), status: 200 };
    const context = createCaptureContext(() => { throw new Error("unexpected capture"); });
    const failures = [];
    const wrapped = imported.createLogBrewBrowserFetch(context, {
      captureTargets: [],
      fetchImpl: async () => response,
      onCaptureError: (error) => failures.push(error),
      randomValues: (length) => fillBytes(length, 0x88)
    });

    assert.equal(await wrapped("/api/orders"), response, format);
    assert.deepEqual(failures, [], format);
  }
});

function createCaptureContext(span, flush = async () => ({ statusCode: 202 })) {
  return {
    browserWindow: createFakeBrowserWindow("https://app.example.test/checkout"),
    client: { flush, metric() {}, span },
    traceContext: { traceId: TRACE_ID, spanId: PARENT_SPAN_ID },
    transport: {}
  };
}

function deferredFetch() {
  let resolvePromise;
  let rejectPromise;
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, reject: rejectPromise, resolve: resolvePromise };
}

function createFakeBrowserWindow(href) {
  const currentUrl = new URL(href);
  return {
    addEventListener() {},
    document: {
      addEventListener() {},
      removeEventListener() {},
      visibilityState: "visible"
    },
    fetch: undefined,
    localStorage: createMemoryStorage(),
    location: {
      hash: currentUrl.hash,
      href: currentUrl.href,
      origin: currentUrl.origin,
      pathname: currentUrl.pathname,
      search: currentUrl.search,
      toString() {
        return currentUrl.href;
      }
    },
    removeEventListener() {}
  };
}

function createMemoryStorage() {
  const values = new Map();
  return {
    getItem(key) {
      return values.has(key) ? values.get(key) : null;
    },
    removeItem(key) {
      values.delete(key);
    },
    setItem(key, value) {
      values.set(key, String(value));
    }
  };
}

function createNowMs(values) {
  let index = 0;
  return () => values[index++] ?? values.at(-1);
}

function fillBytes(length, value) {
  return Array.from({ length }, () => value);
}

function sequenceBytes(values) {
  let index = 0;
  return (length) => fillBytes(length, values[index++] ?? values.at(-1));
}
