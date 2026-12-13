import test from "node:test";
import assert from "node:assert/strict";
import { loadBrowserPackage } from "./support.mjs";

const QUEUE = { flushOnCapture: false };
const TRANSPORT = { async send() { return { statusCode: 202 }; } };
const HEADLESS_CHROME = {
  userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36",
  webdriver: true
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

async function capturedNames(browser, options) {
  const browserWindow = createWindow(HEADLESS_CHROME);
  const context = browser.installLogBrewBrowser({
    browserWindow,
    clientKey: "LOGBREW_BROWSER_KEY",
    flushOnCapture: false,
    transport: TRANSPORT,
    ...options
  });
  browser.installLogBrewBrowserNavigationInstrumentation(context, QUEUE);
  browserWindow.history.pushState({}, "", "/checkout");
  await browser.captureBrowserWebVital(LCP, context, QUEUE);
  browserWindow.dispatch("error", { error: new Error("checkout failed"), message: "checkout failed" });
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
  return JSON.parse(context.previewJson()).events.map((event) => `${event.type} ${event.attributes.name ?? ""}`.trim());
}

test("an automated browser sends errors but no page views or Web Vitals unless captureAutomatedBrowsers is true", async () => {
  for (const [format, browser] of Object.entries(await loadBrowserPackage())) {
    assert.deepEqual(await capturedNames(browser), ["issue"], format);
    assert.deepEqual(await capturedNames(browser, { captureAutomatedBrowsers: true }), [
      "span page_view /pricing",
      "span page_view /checkout",
      "span browser.web_vital LCP /",
      "metric browser.web_vital.lcp",
      "issue"
    ], format);
  }
});
