import test from "node:test";
import assert from "node:assert/strict";
import { loadBrowserPackage } from "./support.mjs";

const QUEUE = { flushOnCapture: false };
const TRANSPORT = { async send() { return { statusCode: 202 }; } };
const HEADLESS_CHROME = {
  userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36"
};
const LCP = { delta: 1200, id: "v4-lcp", name: "LCP", rating: "good", value: 1200 };

function createWindow(navigator) {
  const listeners = new Map();
  const location = { hash: "", href: "https://shop.example.test/pricing", pathname: "/pricing", search: "" };
  return {
    addEventListener(type, listener) {
      listeners.set(type, listener);
    },
    dispatch(type, event) {
      listeners.get(type)?.(event);
    },
    document: { addEventListener() {}, referrer: "", removeEventListener() {}, visibilityState: "visible" },
    history: {
      pushState(_state, _title, path) {
        location.pathname = path;
        location.href = `https://shop.example.test${path}`;
      }
    },
    location,
    navigator,
    removeEventListener() {}
  };
}

async function capturedNames(browser, navigator, options) {
  const browserWindow = createWindow(navigator);
  const context = browser.installLogBrewBrowser({
    browserWindow,
    clientKey: "LOGBREW_BROWSER_KEY",
    flushOnCapture: false,
    transport: TRANSPORT,
    ...options
  });
  const navigation = browser.installLogBrewBrowserNavigationInstrumentation(context, QUEUE);
  browserWindow.history.pushState({}, "", "/checkout");
  const navigationEntry = { duration: 80, entryType: "navigation", name: browserWindow.location.href, startTime: 0 };
  const resource = { duration: 20, entryType: "resource", initiatorType: "img", name: "https://shop.example.test/item.png" };
  const click = { duration: 64, entryType: "event", interactionId: 1, name: "click", startTime: 100 };
  await browser.captureBrowserNavigationTiming(navigationEntry, context, QUEUE);
  await browser.captureBrowserResourceTiming(resource, context, QUEUE);
  await browser.captureBrowserInteractionTiming(click, context, QUEUE);
  await browser.captureBrowserInteractionToNextPaint([click], context, QUEUE);
  await browser.captureBrowserWebVital(LCP, context, QUEUE);
  browserWindow.dispatch("error", { error: new Error("checkout failed"), message: "checkout failed" });
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  navigation.uninstall();
  context.uninstall();
  const events = JSON.parse(context.previewJson()).events;
  for (const event of events) {
    assert.equal(event.attributes.metadata?.userAgent, undefined);
  }
  return events.map((event) => `${event.type} ${event.attributes.name ?? ""}`.trim());
}

test("an automated browser sends errors but no page views or Web Vitals unless captureAutomatedBrowsers is true", async () => {
  for (const [format, browser] of Object.entries(await loadBrowserPackage())) {
    for (const navigator of [
      { webdriver: true },
      { userAgentData: { brands: [] } },
      { userAgentData: { brands: [{ brand: "Chromium" }, { brand: "HeadlessChrome" }] } },
      HEADLESS_CHROME,
      { userAgent: "Googlebot/2.1" }
    ]) {
      assert.deepEqual(await capturedNames(browser, navigator), ["issue"], format);
    }
    const expected = [
      "span page_view /pricing",
      "span page_view /checkout",
      "span browser.document /checkout",
      "metric browser.page_load.duration",
      "span browser.resource img /item.png",
      "span browser.interaction click /checkout",
      "span browser.interaction_to_next_paint /checkout",
      "span browser.web_vital LCP /",
      "metric browser.web_vital.lcp",
      "issue"
    ];
    assert.deepEqual(await capturedNames(browser, HEADLESS_CHROME, { captureAutomatedBrowsers: true }), expected, format);
    assert.deepEqual(await capturedNames(browser, { userAgent: "Mozilla/5.0 Firefox/130.0" }), expected, format);
  }
});

test("the browser package exposes the automation check", async () => {
  for (const [format, browser] of Object.entries(await loadBrowserPackage())) {
    assert.equal(browser.isAutomatedBrowser(HEADLESS_CHROME), true, format);
    assert.equal(browser.isAutomatedBrowser({ userAgent: "Mozilla/5.0 Firefox/130.0" }), false, format);
  }
});
