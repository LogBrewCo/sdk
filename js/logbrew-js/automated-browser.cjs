"use strict";

const { propertyOf } = require("./error-details.cjs");

/**
 * @param {string} brand
 * @returns {boolean}
 */
function isMadeUpBrand(brand) {
  const letters = brand.toLowerCase().replaceAll(/[^a-z]/gu, "");
  return letters.startsWith("not") && letters.endsWith("brand");
}

/**
 * @param {unknown} browserNavigator
 * @returns {boolean}
 */
function isAutomatedBrowser(browserNavigator) {
  if (propertyOf(browserNavigator, "webdriver") === true) {
    return true;
  }
  const brands = propertyOf(propertyOf(browserNavigator, "userAgentData"), "brands");
  if (!Array.isArray(brands)) {
    return false;
  }
  const names = brands.map((entry) => propertyOf(entry, "brand")).filter((name) => typeof name === "string");
  return names.some((name) => name.toLowerCase().includes("headless")) || names.every((name) => isMadeUpBrand(name));
}

module.exports = { isAutomatedBrowser };
