/* @ts-self-types="./client.d.ts" */
import { installLogBrewBrowser, installLogBrewBrowserFetchInstrumentation, installLogBrewBrowserNavigationInstrumentation } from "@logbrew/browser";
import { installLogBrewConsoleCapture } from "@logbrew/sdk";

/**
 * @import { LogBrewBrowserContext } from "@logbrew/browser"
 * @import { LogBrewAstroClientOptions } from "./client.js"
 */

const SITE_RELATIVE_URL = /^\/(?!\/)/u;

/** @type {{ logbrew: LogBrewBrowserContext | undefined }} */
const installed = { logbrew: undefined };

/**
 * @param {LogBrewAstroClientOptions} options
 * @returns {LogBrewBrowserContext}
 */
function install({ consoleLevels, fetchSpans = false, ...browserOptions }) {
  const logbrew = installLogBrewBrowser({ sdkName: "logbrew-astro", sdkVersion: "0.1.1", ...browserOptions });
  installLogBrewBrowserNavigationInstrumentation(logbrew);
  if (fetchSpans) {
    installLogBrewBrowserFetchInstrumentation(logbrew, { tracePropagationTargets: [SITE_RELATIVE_URL] });
  }
  if (consoleLevels !== undefined) {
    installLogBrewConsoleCapture({ client: logbrew.client, levels: consoleLevels, logger: "console", transport: logbrew.transport });
  }
  return logbrew;
}

/**
 * @param {LogBrewAstroClientOptions} [options]
 * @returns {LogBrewBrowserContext}
 */
function startLogBrew(options = {}) {
  installed.logbrew ??= install(options);
  return installed.logbrew;
}

/**
 * @returns {LogBrewBrowserContext | undefined}
 */
function getLogBrew() {
  return installed.logbrew;
}

export { getLogBrew, startLogBrew };
