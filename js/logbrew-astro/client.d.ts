/**
 * Browser entrypoint for `@logbrew/astro`.
 *
 * @module
 */

import type { LogBrewBrowserContext, LogBrewBrowserOptions } from "@logbrew/browser";
import type { ConsoleMethodName } from "@logbrew/sdk";

type LogBrewAstroClientOptions = LogBrewBrowserOptions & {
  /** Console methods to send as logs, for example `["warn", "error"]`. Defaults to none. */
  consoleLevels?: ConsoleMethodName[] | undefined;
  /**
   * Send a span and a duration metric for each `fetch` call. Calls to a path on the same site carry a
   * `traceparent` header, so the server span joins the trace. Defaults to false.
   */
  fetchSpans?: boolean | undefined;
};

/**
 * Start LogBrew in the browser: page views for full loads and client-side route changes, visit sources,
 * sessions, and unhandled errors. The integration calls it on every page. A second call returns the first handle.
 */
declare function startLogBrew(options?: LogBrewAstroClientOptions): LogBrewBrowserContext;

/** The handle `startLogBrew` created, for `captureBrowserAction` and the other `@logbrew/browser` helpers. */
declare function getLogBrew(): LogBrewBrowserContext | undefined;

export type { LogBrewAstroClientOptions };
export { getLogBrew, startLogBrew };
