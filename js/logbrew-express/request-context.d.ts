import type { LogBrewExpressContext } from "./index.js";

declare global {
  namespace Express {
    interface Request {
      logbrew?: LogBrewExpressContext;
    }
  }
}
