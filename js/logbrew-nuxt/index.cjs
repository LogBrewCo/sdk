"use strict";

/** @import { LogBrewNuxtOptions } from "@logbrew/nuxt" */

/**
 * @param {Readonly<LogBrewNuxtOptions>} options
 * @param {unknown} nuxt
 * @returns {Promise<void>}
 */
async function logbrewNuxtModule(options, nuxt) {
  const { default: nuxtModule } = await import("./index.js");
  await nuxtModule(options, nuxt);
}

module.exports = { default: logbrewNuxtModule };
