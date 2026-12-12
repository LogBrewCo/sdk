/* @ts-self-types="./index.d.ts" */
import { writeFile } from "node:fs/promises";

/**
 * @import { LogBrewAstroIntegration, LogBrewAstroOptions } from "./index.js"
 */

const SERVER_KEY_OPTIONS = ["apiKey", "serverApiKey"];

/**
 * @param {LogBrewAstroOptions} [options]
 * @returns {LogBrewAstroIntegration}
 */
function logbrew(options = {}) {
  const serverKeyOption = SERVER_KEY_OPTIONS.find((name) => Object.hasOwn(options, name));
  if (serverKeyOption !== undefined) {
    throw new TypeError(`@logbrew/astro: remove ${serverKeyOption} from astro.config. Set LOGBREW_SERVER_API_KEY on the server.`);
  }
  const { server = false, ...browser } = options;
  return {
    hooks: {
      "astro:config:setup": async ({ addMiddleware, createCodegenDir, injectScript, logger }) => {
        if (browser.clientKey === undefined || browser.clientKey === "") {
          logger.warn("No clientKey. Add a LogBrew client key to send page views and browser errors.");
        } else {
          injectScript("page", `import { startLogBrew } from "@logbrew/astro/client";\nstartLogBrew(${JSON.stringify(browser)});`);
        }
        if (server) {
          const entrypoint = new URL("middleware.mjs", createCodegenDir());
          const { context, endpoint } = browser;
          await writeFile(
            entrypoint,
            `import { logbrewMiddleware } from "@logbrew/astro/middleware";\nexport const onRequest = logbrewMiddleware(${JSON.stringify({ context, endpoint })});\n`
          );
          addMiddleware({ entrypoint, order: "pre" });
        }
      }
    },
    name: "@logbrew/astro"
  };
}

export { logbrew };
export default logbrew;
