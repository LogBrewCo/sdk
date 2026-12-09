import test from "node:test";
import assert from "node:assert/strict";
import { importBrowserPackage } from "./support.mjs";

const CLIENT_KEY = "LOGBREW_BROWSER_KEY";
const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const PARENT_SPAN_ID = "00f067aa0ba902b7";

test("installed browser interaction timing capture emits sanitized trace-linked spans", async () => {
  const { imported, removeTempDir } = await importBrowserPackage();
  const {
    captureBrowserInteractionTiming,
    createBrowserTraceContext,
    installLogBrewBrowser
  } = imported;
  try {
    assert.equal(typeof captureBrowserInteractionTiming, "function");
    const browserWindow = createFakeBrowserWindow("https://app.example.test/products/42?email=dev@example.test#reviews");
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

    await captureBrowserInteractionTiming(createClickEventTimingEntry(), context, {
      flushOnCapture: false,
      interactionPathTemplate: "/products/:id",
      metadata: {
        feature: "catalog",
        nestedDropped: { value: "private" }
      },
      now: () => "2026-07-04T16:00:00.000Z",
      randomValues: sequenceRandomValues([
        fillBytes(8, 0x33),
        fillBytes(8, 0x44)
      ])
    });
    await captureBrowserInteractionTiming(createLongTaskEntry(), context, {
      flushOnCapture: false,
      interactionPathTemplate: "/products/:id",
      now: () => "2026-07-04T16:00:01.000Z",
      randomValues: sequenceRandomValues([
        fillBytes(8, 0x44)
      ])
    });
    await captureBrowserInteractionTiming(createLongAnimationFrameEntry(), context, {
      flushOnCapture: false,
      interactionPathTemplate: "/products/:id",
      now: () => "2026-07-04T16:00:02.000Z",
      randomValues: sequenceRandomValues([
        fillBytes(8, 0x55)
      ])
    });

    const payload = JSON.parse(context.previewJson());
    assert.equal(payload.events.length, 3);
    const [interactionSpan, longTaskSpan, longAnimationFrameSpan] = payload.events;
    assert.equal(interactionSpan.type, "span");
    assert.equal(interactionSpan.attributes.name, "browser.interaction click /products/:id");
    assert.equal(interactionSpan.attributes.traceId, TRACE_ID);
    assert.equal(interactionSpan.attributes.parentSpanId, PARENT_SPAN_ID);
    assert.equal(interactionSpan.attributes.spanId, "3333333333333333");
    assert.equal(interactionSpan.attributes.durationMs, 128);
    assert.equal(interactionSpan.attributes.metadata.source, "browser.interaction");
    assert.equal(interactionSpan.attributes.metadata.entryType, "event");
    assert.equal(interactionSpan.attributes.metadata.interactionType, "click");
    assert.equal(interactionSpan.attributes.metadata.interactionId, 91);
    assert.equal(interactionSpan.attributes.metadata.inputDelayMs, 20);
    assert.equal(interactionSpan.attributes.metadata.processingDurationMs, 55);
    assert.equal(interactionSpan.attributes.metadata.presentationDelayMs, 53);
    assert.equal(interactionSpan.attributes.metadata.path, "/products/42");
    assert.equal(interactionSpan.attributes.metadata.interactionPath, "/products/:id");
    assert.equal(interactionSpan.attributes.metadata.feature, "catalog");
    assert.equal(interactionSpan.attributes.metadata.nestedDropped, undefined);
    assert.equal(interactionSpan.attributes.metadata.target, undefined);
    assert.equal(interactionSpan.attributes.metadata.selector, undefined);
    assert.equal(interactionSpan.attributes.metadata.element, undefined);
    assert.equal(JSON.stringify(interactionSpan).includes("button.checkout"), false);

    assert.equal(longTaskSpan.attributes.name, "browser.long_task /products/:id");
    assert.equal(longTaskSpan.attributes.traceId, TRACE_ID);
    assert.equal(longTaskSpan.attributes.parentSpanId, PARENT_SPAN_ID);
    assert.equal(longTaskSpan.attributes.spanId, "4444444444444444");
    assert.equal(longTaskSpan.attributes.durationMs, 72.5);
    assert.equal(longTaskSpan.attributes.metadata.source, "browser.interaction");
    assert.equal(longTaskSpan.attributes.metadata.entryType, "longtask");
    assert.equal(longTaskSpan.attributes.metadata.taskName, "self");
    assert.equal(longTaskSpan.attributes.metadata.attribution, undefined);
    assert.equal(longTaskSpan.attributes.metadata.scripts, undefined);
    assert.equal(longAnimationFrameSpan.attributes.name, "browser.long_animation_frame /products/:id");
    assert.equal(longAnimationFrameSpan.attributes.traceId, TRACE_ID);
    assert.equal(longAnimationFrameSpan.attributes.parentSpanId, PARENT_SPAN_ID);
    assert.equal(longAnimationFrameSpan.attributes.spanId, "5555555555555555");
    assert.equal(longAnimationFrameSpan.attributes.durationMs, 120);
    assert.equal(longAnimationFrameSpan.attributes.metadata.entryType, "long-animation-frame");
    assert.equal(longAnimationFrameSpan.attributes.metadata.blockingDurationMs, 45);
    assert.equal(longAnimationFrameSpan.attributes.metadata.firstUIEventTimestampMs, 640);
    assert.equal(longAnimationFrameSpan.attributes.metadata.renderStartMs, 650);
    assert.equal(longAnimationFrameSpan.attributes.metadata.styleAndLayoutStartMs, 675);
    assert.equal(longAnimationFrameSpan.attributes.metadata.scriptCount, 2);
    assert.equal(longAnimationFrameSpan.attributes.metadata.scriptTotalDurationMs, 53);
    assert.equal(longAnimationFrameSpan.attributes.metadata.scriptMaxDurationMs, 40);
    assert.equal(longAnimationFrameSpan.attributes.metadata.scriptTotalPauseDurationMs, 5);
    assert.equal(longAnimationFrameSpan.attributes.metadata.scriptTotalForcedStyleAndLayoutDurationMs, 8);
    assert.equal(longAnimationFrameSpan.attributes.metadata.sourceURL, undefined);
    assert.equal(longAnimationFrameSpan.attributes.metadata.sourceFunctionName, undefined);
    assert.equal(longAnimationFrameSpan.attributes.metadata.invoker, undefined);
    assert.equal(JSON.stringify(longAnimationFrameSpan).includes("https://cdn.example.test/app.js"), false);
    assert.equal(JSON.stringify(longAnimationFrameSpan).includes("renderCheckout"), false);
    assert.equal(JSON.stringify(payload).includes("app.example.test"), false);
    assert.equal(JSON.stringify(payload).includes("email=dev@example.test"), false);
    assert.equal(JSON.stringify(payload).includes("#reviews"), false);
    assert.equal(JSON.stringify(payload).includes("https://cdn.example.test/app.js"), false);
  } finally {
    await removeTempDir();
  }
});

test("installed browser interaction timing instrumentation selects observer entry types and stops on uninstall", async () => {
  const { imported, removeTempDir } = await importBrowserPackage();
  const {
    installLogBrewBrowser,
    installLogBrewBrowserInteractionTimingInstrumentation
  } = imported;
  const cases = [
    {
      bytes: [0xaa, 0xbb],
      emitted: [createClickEventTimingEntry(), createLongAnimationFrameEntry(), createLongTaskEntry()],
      expectedObserved: [
        { buffered: true, durationThreshold: 40, type: "event" },
        { buffered: true, type: "long-animation-frame" }
      ],
      expectedSecondEntryType: "long-animation-frame",
      expectedSecondName: "browser.long_animation_frame /editor",
      expectedSpanIds: ["aaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbb"],
      href: "https://app.example.test/editor?sample=private#timeline",
      now: "2026-07-04T16:02:00.000Z",
      pathTemplate: "/editor",
      supportedEntryTypes: ["event", "long-animation-frame", "longtask"]
    },
    {
      bytes: [0x11, 0x22],
      emitted: [createClickEventTimingEntry(), createLongTaskEntry(), { entryType: "resource", name: "ignored" }],
      expectedObserved: [
        { buffered: true, durationThreshold: 40, type: "event" },
        { buffered: true, type: "longtask" }
      ],
      expectedSecondEntryType: "longtask",
      expectedSecondName: "browser.long_task /checkout",
      expectedSpanIds: ["1111111111111111", "2222222222222222"],
      href: "https://app.example.test/checkout?sample=private#pay",
      now: "2026-07-04T16:01:00.000Z",
      pathTemplate: "/checkout",
      supportedEntryTypes: undefined
    }
  ];
  try {
    for (const entry of cases) {
      const browserWindow = createFakeBrowserWindow(entry.href);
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
      const fakeObserver = createFakePerformanceObserver(entry.supportedEntryTypes);
      const instrumentation = installLogBrewBrowserInteractionTimingInstrumentation(context, {
        flushOnCapture: false,
        interactionPathTemplate: entry.pathTemplate,
        now: () => entry.now,
        performanceObserver: fakeObserver.PerformanceObserver,
        randomValues: sequenceRandomValues(entry.bytes.map((byte) => fillBytes(8, byte)))
      });

      assert.deepEqual(fakeObserver.observedOptions(), entry.expectedObserved);
      fakeObserver.emit(entry.emitted);
      instrumentation.uninstall();
      assert.equal(fakeObserver.disconnectedCount(), 2);
      fakeObserver.emit([createClickEventTimingEntry()]);

      const payload = JSON.parse(context.previewJson());
      const spans = payload.events.filter((event) => event.type === "span");
      assert.equal(spans.length, 2);
      assert.equal(spans[0].attributes.name, `browser.interaction click ${entry.pathTemplate}`);
      assert.equal(spans[0].attributes.spanId, entry.expectedSpanIds[0]);
      assert.equal(spans[1].attributes.name, entry.expectedSecondName);
      assert.equal(spans[1].attributes.spanId, entry.expectedSpanIds[1]);
      assert.equal(spans[1].attributes.metadata.entryType, entry.expectedSecondEntryType);
      assert.equal(JSON.stringify(payload).includes("sample=private"), false);
      assert.equal(JSON.stringify(payload).includes("renderCheckout"), false);
    }
  } finally {
    await removeTempDir();
  }
});

test("installed browser interaction-to-next-paint capture emits sanitized p98-ranked span", async () => {
  const { imported, removeTempDir } = await importBrowserPackage();
  const {
    captureBrowserInteractionToNextPaint,
    createBrowserTraceContext,
    installLogBrewBrowser
  } = imported;
  try {
    assert.equal(typeof captureBrowserInteractionToNextPaint, "function");
    const browserWindow = createFakeBrowserWindow("https://app.example.test/checkout?email=dev@example.test#pay");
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

    await captureBrowserInteractionToNextPaint(createInpRankingEntries(), context, {
      flushOnCapture: false,
      interactionCount: 55,
      interactionPathTemplate: "/checkout",
      now: () => "2026-07-04T17:00:00.000Z",
      randomValues: sequenceRandomValues([
        fillBytes(8, 0x66)
      ])
    });

    const payload = JSON.parse(context.previewJson());
    assert.equal(payload.events.length, 1);
    const [span] = payload.events;
    assert.equal(span.type, "span");
    assert.equal(span.attributes.name, "browser.interaction_to_next_paint /checkout");
    assert.equal(span.attributes.traceId, TRACE_ID);
    assert.equal(span.attributes.parentSpanId, PARENT_SPAN_ID);
    assert.equal(span.attributes.spanId, "6666666666666666");
    assert.equal(span.attributes.durationMs, 180);
    assert.equal(span.attributes.metadata.source, "browser.interaction_to_next_paint");
    assert.equal(span.attributes.metadata.path, "/checkout");
    assert.equal(span.attributes.metadata.interactionPath, "/checkout");
    assert.equal(span.attributes.metadata.interactionId, 7);
    assert.equal(span.attributes.metadata.interactionType, "press");
    assert.equal(span.attributes.metadata.viewInteractionCount, 55);
    assert.equal(span.attributes.metadata.rankedInteractionCount, 3);
    assert.equal(span.attributes.metadata.candidateRank, 2);
    assert.equal(span.attributes.metadata.inputDelayMs, 20);
    assert.equal(span.attributes.metadata.processingDurationMs, 70);
    assert.equal(span.attributes.metadata.presentationDelayMs, 90);
    assert.equal(span.attributes.metadata.maxInteractionDurationMs, 320);
    assert.equal(span.attributes.metadata.target, undefined);
    assert.equal(span.attributes.metadata.selector, undefined);
    assert.equal(span.attributes.metadata.element, undefined);
    assert.equal(JSON.stringify(payload).includes("button.checkout"), false);
    assert.equal(JSON.stringify(payload).includes("email=dev@example.test"), false);
    assert.equal(JSON.stringify(payload).includes("#pay"), false);
  } finally {
    await removeTempDir();
  }
});

function createClickEventTimingEntry() {
  return {
    duration: 128,
    entryType: "event",
    interactionId: 91,
    name: "click",
    processingEnd: 275,
    processingStart: 220,
    startTime: 200,
    target: {
      id: "checkout",
      tagName: "BUTTON",
      textContent: "button.checkout"
    }
  };
}

function createLongTaskEntry() {
  return {
    attribution: [{
      containerName: "iframe-private",
      containerSrc: "https://cdn.example.test/app.js?sample=masked",
      entryType: "taskattribution",
      name: "script"
    }],
    duration: 72.5,
    entryType: "longtask",
    name: "self",
    startTime: 500
  };
}

function createLongAnimationFrameEntry() {
  return {
    blockingDuration: 45,
    duration: 120,
    entryType: "long-animation-frame",
    firstUIEventTimestamp: 640,
    name: "long-animation-frame",
    renderStart: 650,
    scripts: [
      {
        duration: 40,
        executionStart: 620,
        forcedStyleAndLayoutDuration: 6,
        invoker: "DOMWindow.onclick",
        invokerType: "event-listener",
        pauseDuration: 3,
        sourceCharPosition: 120,
        sourceFunctionName: "renderCheckout",
        sourceURL: "https://cdn.example.test/app.js?sample=masked",
        startTime: 615,
        windowAttribution: "self"
      },
      {
        duration: 13,
        forcedStyleAndLayoutDuration: 2,
        invoker: "timer",
        pauseDuration: 2,
        sourceFunctionName: "hydratePrivateWidget",
        sourceURL: "https://cdn.example.test/vendor.js?sample=masked",
        startTime: 655
      }
    ],
    startTime: 600,
    styleAndLayoutStart: 675
  };
}

function createInpRankingEntries() {
  return [
    {
      duration: 64,
      entryType: "event",
      interactionId: 1,
      name: "click",
      processingEnd: 230,
      processingStart: 190,
      startTime: 180,
      target: {
        selector: "button.checkout",
        textContent: "Pay with private card"
      }
    },
    {
      duration: 180,
      entryType: "event",
      interactionId: 7,
      name: "keydown",
      processingEnd: 520,
      processingStart: 450,
      startTime: 430,
      target: {
        selector: "input.card-number"
      }
    },
    {
      duration: 140,
      entryType: "event",
      interactionId: 7,
      name: "keyup",
      processingEnd: 560,
      processingStart: 500,
      startTime: 490
    },
    {
      duration: 320,
      entryType: "first-input",
      interactionId: 42,
      name: "pointerdown",
      processingEnd: 950,
      processingStart: 860,
      startTime: 820
    },
    {
      duration: 80,
      entryType: "event",
      name: "click",
      processingEnd: 1020,
      processingStart: 1000,
      startTime: 980
    }
  ];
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
    localStorage: createMemoryStorage(),
    location: {
      hash: currentUrl.hash,
      href: currentUrl.href,
      pathname: currentUrl.pathname,
      search: currentUrl.search,
      toString() {
        return currentUrl.href;
      }
    },
    removeEventListener() {}
  };
}

function createFakePerformanceObserver(supportedEntryTypes) {
  const callbacks = [];
  const observers = [];
  const observed = [];
  const supported = supportedEntryTypes;
  class FakePerformanceObserver {
    static supportedEntryTypes = supported;

    constructor(callback) {
      callbacks.push(callback);
      observers.push(this);
    }

    disconnect() {
      this.disconnected = true;
    }

    observe(nextObservedOptions) {
      observed.push(nextObservedOptions);
    }
  }

  return {
    PerformanceObserver: FakePerformanceObserver,
    disconnectedCount() {
      return observers.filter((observer) => observer.disconnected).length;
    },
    emit(entries) {
      for (const callback of callbacks) {
        callback({
          getEntries() {
            return entries;
          }
        });
      }
    },
    observedOptions() {
      return observed;
    }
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

function fillBytes(length, value) {
  return Array.from({ length }, () => value);
}

function sequenceRandomValues(values) {
  let index = 0;
  return () => {
    if (index >= values.length) {
      return values[values.length - 1];
    }
    const nextValue = values[index];
    index += 1;
    return nextValue;
  };
}
