/**
 * Nuxt module that sends page views, Vue component errors, server errors, and
 * request traces to LogBrew.
 *
 * @example
 * ```js
 * // nuxt.config.js
 * export default defineNuxtConfig({
 *   modules: ["@logbrew/nuxt"],
 *   logbrew: { clientKey: "LOGBREW_CLIENT_KEY" }
 * });
 * ```
 *
 * @module
 */

import type { LogBrewNodeContext } from "@logbrew/node";

/** Options for the `logbrew` key in `nuxt.config`. */
type LogBrewNuxtOptions = {
  /** Browser key. Nuxt sends it to the browser. Set it at runtime with `NUXT_PUBLIC_LOGBREW_CLIENT_KEY`. */
  clientKey?: string | undefined;
  /**
   * Server key. It stays in private runtime config. Set it at runtime with `NUXT_LOGBREW_SERVER_API_KEY`.
   * When both are empty, the server reads `LOGBREW_SERVER_API_KEY`.
   */
  serverApiKey?: string | undefined;
  /** Where events go. Defaults to the LogBrew API. */
  endpoint?: string | undefined;
  /** Release name on every event, for example `web@1.2.3`. */
  release?: string | undefined;
  /** Environment name on every event, for example `production`. */
  environment?: string | undefined;
  /** Service name on every event. */
  serviceName?: string | undefined;
  /** Send an `http.server.duration` histogram for each server request. Defaults to false. */
  captureRequestMetrics?: boolean | undefined;
};

/** The part of the options in `runtimeConfig.public.logbrew`. */
type LogBrewNuxtPublicConfig = Omit<LogBrewNuxtOptions, "captureRequestMetrics" | "serverApiKey">;

/** The part of the options in the private `runtimeConfig.logbrew`. */
type LogBrewNuxtPrivateConfig = Pick<LogBrewNuxtOptions, "captureRequestMetrics" | "serverApiKey">;

/** `event.context.logbrew` in a server route, for example `event.context.logbrew?.setUser(id)`. */
type LogBrewNuxtEventContext = LogBrewNodeContext;

type LogBrewNuxtModule = {
  (options: Readonly<LogBrewNuxtOptions>, nuxt: unknown): Promise<void>;
  getMeta?: () => Promise<{ name?: string; configKey?: string; compatibility?: { nuxt?: string } }>;
};

declare const logbrewNuxtModule: LogBrewNuxtModule;

export type {
  LogBrewNuxtEventContext,
  LogBrewNuxtModule,
  LogBrewNuxtOptions,
  LogBrewNuxtPrivateConfig,
  LogBrewNuxtPublicConfig
};
export default logbrewNuxtModule;
