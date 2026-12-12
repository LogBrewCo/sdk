import { SDK, quietly, telemetryContext } from "./context.js";
import { captureHttpError, createLogBrewNodeClient, getActiveLogBrewTrace, runWithLogBrewTrace, withLogBrewHttpHandler } from "@logbrew/node";
import { defineNitroPlugin, useRuntimeConfig } from "#imports";

const CLIENT_ERROR = 400;
const SERVER_ERROR = 500;

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isClientError(error) {
  /** @type {unknown} */
  const status = typeof error === "object" && error !== null ? Reflect.get(error, "statusCode") : undefined;
  return typeof status === "number" && status >= CLIENT_ERROR && status < SERVER_ERROR;
}

export default defineNitroPlugin((nitroApp) => {
  const { app, logbrew, public: { logbrew: shared } } = useRuntimeConfig();
  const { captureRequestMetrics = false, serverApiKey = "" } = logbrew;
  if (serverApiKey.trim() === "" && (process.env["LOGBREW_SERVER_API_KEY"] ?? "").trim() === "") {
    return;
  }
  const { endpoint = "" } = shared;
  const client = createLogBrewNodeClient({ ...SDK, ...telemetryContext(shared), ...(endpoint === "" ? {} : { endpoint }), serverApiKey });
  const options = { captureRequestMetrics, client };
  const untraced = [app.buildAssetsDir, "/__nuxt_error"];
  const handle = nitroApp.h3App.handler;
  nitroApp.h3App.handler = async (event) => {
    if (untraced.some((part) => event.path.includes(part))) {
      return handle(event);
    }
    const { req, res } = event.node;
    const parent = getActiveLogBrewTrace();
    withLogBrewHttpHandler(() => undefined, parent === undefined ? options : { ...options, traceIdFactory: () => parent.traceId })(req, res);
    const context = req.logbrew;
    if (context?.trace === undefined) {
      return handle(event);
    }
    event.context.logbrew = context;
    return runWithLogBrewTrace(context.trace, async () => {
      try {
        return await handle(event);
      } catch (error) {
        if (!isClientError(error)) {
          void quietly(async () => captureHttpError(error, req, res, context, options));
        }
        throw error;
      }
    });
  };
});
