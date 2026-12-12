/**
 * Server request middleware for `@logbrew/astro`.
 *
 * @module
 */

import type { CreateLogBrewNodeClientConfig } from "@logbrew/node";

type LogBrewAstroMiddlewareOptions = CreateLogBrewNodeClientConfig & {
  /**
   * Wait for delivery before each response returns. Set it on serverless hosts, which can stop the process
   * when the response ends. Defaults to false: a Node.js server delivers in the background.
   */
  flushOnRequest?: boolean | undefined;
};

/** The parts of Astro's middleware context that the middleware reads. */
type LogBrewAstroRequestContext = {
  readonly isPrerendered: boolean;
  readonly request: Request;
  readonly routePattern: string;
  readonly url: URL;
};

type LogBrewAstroMiddleware = (context: LogBrewAstroRequestContext, render: () => Promise<Response>) => Promise<Response>;

/**
 * Create an Astro `onRequest` middleware that sends a span and a duration metric for each request rendered on
 * demand and an issue for each error a page or endpoint throws. Prerendered pages send nothing. Without a server
 * key in the options or in `LOGBREW_SERVER_API_KEY`, every request passes through untouched.
 */
declare function logbrewMiddleware(options?: LogBrewAstroMiddlewareOptions): LogBrewAstroMiddleware;

export type { LogBrewAstroMiddleware, LogBrewAstroMiddlewareOptions, LogBrewAstroRequestContext };
export { logbrewMiddleware };
