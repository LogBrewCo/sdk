import assert from "node:assert/strict";
import { isAutomatedBrowser } from "@logbrew/sdk";
import test from "node:test";

const CHROME_BRANDS = [{ brand: "Google Chrome" }, { brand: "Chromium" }, { brand: "Not_A Brand" }];

/** @type {ReadonlyArray<readonly [string, import("@logbrew/sdk").BrowserNavigator | undefined, boolean]>} */
const NAVIGATORS = [
  ["Chrome", { userAgent: "Mozilla/5.0 Chrome/131.0.0.0 Safari/537.36", userAgentData: { brands: CHROME_BRANDS }, webdriver: false }, false],
  ["mobile Chrome", { userAgent: "Mozilla/5.0 (Linux; Android 10; CUBOT X30 Build/QP1A) Chrome/131.0 Mobile Safari/537.36" }, false],
  ["Safari", { userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile/15E148 Safari/604.1" }, false],
  ["desktop Safari", { userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.0 Safari/605.1.15" }, false],
  ["Firefox", { userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0" }, false],
  ["Edge", { userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0 Safari/537.36 Edg/131.0" }, false],
  ["no navigator, as in a server render", undefined, false],
  ["a browser that WebDriver, Playwright, or Puppeteer drives", { userAgentData: { brands: CHROME_BRANDS }, webdriver: true }, true],
  ["a crawler with Chrome hints", { userAgent: "Googlebot/2.1", userAgentData: { brands: CHROME_BRANDS } }, true],
  ["headless hints with a regular user agent", {
    userAgent: "Mozilla/5.0 Chrome/131.0 Safari/537.36",
    userAgentData: { brands: [{ brand: "HeadlessChrome" }, { brand: "Chromium" }] }
  }, true],
  ["an empty brand list", { userAgentData: { brands: [] } }, true],
  ["a blank brand", { userAgentData: { brands: [{ brand: " " }] } }, true],
  ["client hints that name no browser", { userAgentData: { brands: [{ brand: "Not A(Brand" }] } }, true]
];

void test("isAutomatedBrowser flags driven and headless browsers and keeps real visitors", () => {
  for (const [name, browserNavigator, automated] of NAVIGATORS) {
    assert.equal(isAutomatedBrowser(browserNavigator), automated, name);
  }
});

void test("automation tools and crawlers can identify themselves by user agent alone", () => {
  for (const userAgent of [
    "Playwright/1.50", "Puppeteer", "PhantomJS/2.1", "Selenium", "curl/8.0", "Slackbot-LinkExpanding 1.0",
    "Mozilla/5.0 (compatible; bingbot/2.0)", "Google-InspectionTool/1.0", "Chrome-Lighthouse", "facebookexternalhit/1.1"
  ]) {
    assert.equal(isAutomatedBrowser({ userAgent }), true, userAgent);
  }
});

void test("blocked navigator properties do not prevent checking the remaining signals", () => {
  const blocked = { get() { throw new Error("blocked"); } };
  assert.equal(isAutomatedBrowser(Object.defineProperty({ userAgent: "Googlebot" }, "webdriver", blocked)), true);
  assert.equal(isAutomatedBrowser(Object.defineProperty({ userAgentData: { brands: [] } }, "userAgent", blocked)), true);
  assert.equal(isAutomatedBrowser(Object.defineProperty({}, "userAgent", blocked)), false);
});
