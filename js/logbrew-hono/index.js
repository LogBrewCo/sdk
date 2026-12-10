import hono from "./index.cjs";

const {
  createErrorEvent,
  createLogBrewHonoClient,
  createLogBrewHonoLogger,
  createRequestEvent,
  createRequestMetricEvent,
  getActiveLogBrewTrace,
  logbrewHonoErrorHandler,
  logbrewHonoMiddleware,
  logbrewMiddleware
} = hono;
const defaultExport = hono.default;

export {
  createErrorEvent,
  createLogBrewHonoClient,
  createLogBrewHonoLogger,
  createRequestEvent,
  createRequestMetricEvent,
  getActiveLogBrewTrace,
  logbrewHonoErrorHandler,
  logbrewHonoMiddleware,
  logbrewMiddleware
};
export default defaultExport;
