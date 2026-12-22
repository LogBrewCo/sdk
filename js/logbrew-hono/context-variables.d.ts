import type { LogBrewHonoContext } from "./index.js";

declare module "hono" {
  interface ContextVariableMap {
    logbrew?: LogBrewHonoContext;
  }
}
