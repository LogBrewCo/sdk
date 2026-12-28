"use strict";

const { isObjectLike, safeProperty } = require("./error-details.cjs");

const AUTOMATED_AGENT = /\bbot\b|bot(?:$|[/_.;)-]|\s+\d)|crawl|spider|slurp|headless|lighthouse|pagespeed|preview|facebookexternalhit|embedly|monitor|inspectiontool|playwright|puppeteer|phantomjs|selenium|\bcurl\b/iu;

/**
 * @param {unknown} value
 * @param {string} key
 * @returns {unknown}
 */
function read(value, key) {
  return isObjectLike(value) ? safeProperty(value, key).value : undefined;
}

/**
 * @param {string} brand
 * @returns {boolean}
 */
function isPlaceholder(brand) {
  const letters = brand.toLowerCase().replaceAll(/[^a-z]/gu, "");
  return letters === "" || (letters.startsWith("not") && letters.endsWith("brand"));
}

/**
 * @param {unknown} [browserNavigator]
 * @returns {boolean}
 */
function isAutomatedBrowser(browserNavigator = read(globalThis, "navigator")) {
  if (read(browserNavigator, "webdriver") === true) {
    return true;
  }
  const brands = read(read(browserNavigator, "userAgentData"), "brands");
  if (Array.isArray(brands)) {
    const names = brands.map((entry) => read(entry, "brand")).filter((name) => typeof name === "string");
    if (names.every((name) => isPlaceholder(name)) || names.some((name) => AUTOMATED_AGENT.test(name))) {
      return true;
    }
  }
  const userAgent = read(browserNavigator, "userAgent");
  return typeof userAgent === "string" && AUTOMATED_AGENT.test(userAgent);
}

module.exports = { isAutomatedBrowser };
