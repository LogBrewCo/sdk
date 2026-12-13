import assert from "node:assert/strict";
import { isAutomatedBrowser } from "@logbrew/sdk";
import test from "node:test";

const CHROME_BRANDS = [{ brand: "Google Chrome" }, { brand: "Chromium" }, { brand: "Not_A Brand" }];

/** @type {ReadonlyArray<readonly [string, unknown, boolean]>} */
const NAVIGATORS = [
  ["Chrome", { userAgentData: { brands: CHROME_BRANDS }, webdriver: false }, false],
  ["Safari or Firefox, which have no client hints", { webdriver: false }, false],
  ["no navigator, as in a server render", undefined, false],
  ["a browser that WebDriver, Playwright, or Puppeteer drives", { userAgentData: { brands: CHROME_BRANDS }, webdriver: true }, true],
  ["client hints that name headless Chrome", { userAgentData: { brands: [{ brand: "HeadlessChrome" }] } }, true],
  ["client hints that name no browser", { userAgentData: { brands: [{ brand: "Not A(Brand" }] } }, true]
];

void test("isAutomatedBrowser flags driven and headless browsers and keeps real visitors", () => {
  for (const [name, browserNavigator, automated] of NAVIGATORS) {
    assert.equal(isAutomatedBrowser(browserNavigator), automated, name);
  }
});
