/* @ts-self-types="./index.d.ts" */
import { LogBrewClient, SdkError } from "@logbrew/sdk";
import { captureSvelteError, createSvelteErrorEvent, currentTime, isLogBrewSvelteContext, readField } from "./capture.js";
import { createAutomaticBrowserEventId, createBrowserTraceparent, createFetchTransport, createTraceparentFetch, shouldPropagateTraceparent } from "@logbrew/browser";
import { getContext, hasContext, setContext } from "svelte";
import { createLogBrewSvelteKitHooks } from "./sveltekit.js";

/**
 * @import { Transport } from "@logbrew/sdk"
 * @import {
 *   CreateLogBrewSvelteClientConfig,
 *   LogBrewSvelteContext,
 *   LogBrewSvelteOptions,
 *   LogBrewSvelteViewEvent,
 *   LogBrewSvelteViewEventOptions
 * } from "./index.js"
 */

const DEFAULT_SDK_NAME = "logbrew-svelte";
const DEFAULT_SDK_VERSION = "0.1.14";
const DEFAULT_MAX_RETRIES = 2;

const LOG_BREW_SVELTE_KEY = Symbol.for("logbrew.svelte");
const createSvelteTraceparent = createBrowserTraceparent;

/**
 * @param {readonly unknown[]} keys
 * @returns {string | undefined}
 */
function resolveKey(keys) {
  const env = readField(readField(globalThis, "process"), "env");
  const envKeys = ["LOGBREW_SERVER_API_KEY", "LOGBREW_CLIENT_KEY", "LOGBREW_API_KEY"].map((name) => readField(env, name));
  for (const key of [...keys, ...envKeys]) {
    if (typeof key === "string" && key.trim() !== "") {
      return key.trim();
    }
  }
  return undefined;
}

/**
 * @param {CreateLogBrewSvelteClientConfig} [config]
 * @returns {LogBrewClient}
 */
function createLogBrewSvelteClient(config = {}) {
  const {
    apiKey,
    clientKey,
    context,
    maxRetries = DEFAULT_MAX_RETRIES,
    sdkName = DEFAULT_SDK_NAME,
    sdkVersion = DEFAULT_SDK_VERSION,
    serverApiKey
  } = config;
  const authKey = resolveKey([clientKey, serverApiKey, apiKey]);
  if (authKey === undefined) {
    throw new SdkError(
      "configuration_error",
      "pass clientKey in the browser; on the server, set LOGBREW_SERVER_API_KEY or pass serverApiKey"
    );
  }
  return LogBrewClient.create({ apiKey: authKey, maxRetries, sdkName, sdkVersion, ...(context === undefined ? {} : { context }) });
}

/**
 * @param {LogBrewSvelteOptions} options
 * @returns {LogBrewClient}
 */
function resolveClient(options) {
  if (typeof options.client === "function") {
    return options.client();
  }
  return options.client ?? createLogBrewSvelteClient(options);
}

/**
 * @param {LogBrewSvelteOptions} options
 * @param {LogBrewClient} client
 * @returns {Transport}
 */
function resolveTransport(options, client) {
  if (typeof options.transport === "function") {
    return options.transport({ client });
  }
  return options.transport ?? createFetchTransport(options);
}

/**
 * @param {LogBrewSvelteOptions} [options]
 * @returns {LogBrewSvelteContext}
 */
function createLogBrewSvelteContext(options = {}) {
  const client = resolveClient(options);
  const transport = resolveTransport(options, client);
  return {
    client,
    logbrew: client,
    transport,

    previewJson: () => client.previewJson(),

    flush: async () => client.flush(transport),
    shutdown: async () => client.shutdown(transport)
  };
}

/**
 * @param {LogBrewSvelteOptions | LogBrewSvelteContext} [options]
 * @returns {LogBrewSvelteContext}
 */
function setLogBrewContext(options = {}) {
  const context = isLogBrewSvelteContext(options) ? options : createLogBrewSvelteContext(options);
  setContext(LOG_BREW_SVELTE_KEY, context);
  return context;
}

/**
 * @returns {LogBrewSvelteContext}
 */
function useLogBrew() {
  if (!hasContext(LOG_BREW_SVELTE_KEY)) {
    throw new SdkError(
      "configuration_error",
      "useLogBrew requires setLogBrewContext to run in a parent Svelte component"
    );
  }
  return getContext(LOG_BREW_SVELTE_KEY);
}

const getLogBrewContext = useLogBrew;

/**
 * @param {string} name
 * @param {string} path
 * @returns {string}
 */
function defaultViewEventId(name, path) {
  return createAutomaticBrowserEventId("evt_svelte_view", `${name}_${path}`);
}

/**
 * @param {string} name
 * @param {LogBrewSvelteViewEventOptions} [options]
 * @returns {LogBrewSvelteViewEvent}
 */
function createSvelteViewEvent(name, options = {}) {
  const { idFactory = defaultViewEventId, metadata = {}, now: timestamp = currentTime, path = "" } = options;
  return {
    id: idFactory(name, path),
    timestamp: timestamp(),

    attributes: {
      message: path ? `Svelte view ${name} at ${path}` : `Svelte view ${name}`,

      level: "info",
      logger: "svelte",
      metadata: { ...metadata, name, path }
    }
  };
}

const defaultExport = {
  captureSvelteError,
  createLogBrewSvelteClient,
  createLogBrewSvelteContext,
  createLogBrewSvelteKitHooks,
  createSvelteErrorEvent,
  createSvelteTraceparent,
  createSvelteViewEvent,
  createTraceparentFetch,
  getLogBrewContext,

  LOG_BREW_SVELTE_KEY,
  setLogBrewContext,
  shouldPropagateTraceparent,
  useLogBrew
};

export { captureSvelteError, createSvelteErrorEvent } from "./capture.js";
export { createLogBrewSvelteKitHooks } from "./sveltekit.js";
export { createTraceparentFetch, shouldPropagateTraceparent } from "@logbrew/browser";
export {
  LOG_BREW_SVELTE_KEY,
  createLogBrewSvelteClient,
  createLogBrewSvelteContext,
  createSvelteTraceparent,
  createSvelteViewEvent,
  getLogBrewContext,
  setLogBrewContext,
  useLogBrew
};
export default defaultExport;
