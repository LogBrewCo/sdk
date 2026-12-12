/**
 * Add LogBrew to an Astro site from `astro.config`.
 *
 * @example
 * ```js
 * import { defineConfig } from "astro/config";
 * import logbrew from "@logbrew/astro";
 *
 * export default defineConfig({
 *   integrations: [logbrew({ clientKey: "LOGBREW_BROWSER_KEY" })]
 * });
 * ```
 *
 * @module
 */

import type { ConsoleMethodName } from "@logbrew/sdk";
import type { LogBrewBrowserOptions } from "@logbrew/browser";

/** Options the integration sends to the browser. Every value is public: it ships in the page script. */
type LogBrewAstroBrowserOptions = Pick<
  LogBrewBrowserOptions,
  | "anonymousSubject"
  | "breadcrumbs"
  | "captureAttribution"
  | "captureGlobalErrors"
  | "capturePageViews"
  | "captureUnhandledRejections"
  | "context"
  | "endpoint"
  | "environment"
  | "release"
  | "service"
  | "session"
> & {
  /** Browser client key of the LogBrew project. Without it, the browser sends nothing. */
  clientKey?: string | undefined;
  /** Console methods to send as logs, for example `["warn", "error"]`. Defaults to none. */
  consoleLevels?: ConsoleMethodName[] | undefined;
  /**
   * Send a span and a duration metric for each `fetch` call in the browser. Calls to a path on the same site
   * carry a `traceparent` header, so the server span joins the trace. Defaults to false.
   */
  fetchSpans?: boolean | undefined;
};

type LogBrewAstroOptions = LogBrewAstroBrowserOptions & {
  /**
   * Add the request middleware from `@logbrew/astro/middleware` to pages and endpoints rendered on demand.
   * Needs `@logbrew/node` and a Node.js server. The server reads its key from `LOGBREW_SERVER_API_KEY`,
   * never from these options. Defaults to false.
   */
  server?: boolean | undefined;
};

/** The parts of Astro's `astro:config:setup` hook that the integration uses. */
type LogBrewAstroSetup = {
  readonly addMiddleware: (middleware: { readonly entrypoint: URL; readonly order: "pre" }) => void;
  readonly createCodegenDir: () => URL;
  readonly injectScript: (stage: "page", content: string) => void;
  readonly logger: { readonly warn: (message: string) => void };
};

type LogBrewAstroIntegration = {
  hooks: { "astro:config:setup": (setup: LogBrewAstroSetup) => Promise<void> };
  name: string;
};

/** Create the LogBrew integration for the `integrations` list in `astro.config`. */
declare function logbrew(options?: LogBrewAstroOptions): LogBrewAstroIntegration;

export type { LogBrewAstroBrowserOptions, LogBrewAstroIntegration, LogBrewAstroOptions, LogBrewAstroSetup };
export { logbrew };
export default logbrew;
