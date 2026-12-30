const { LogBrewClient, SdkError, createLogBrewSession } = require("@logbrew/sdk");
const {
  installLogBrewReactNativeGlobalErrorHandler,
  installLogBrewReactNativePromiseRejectionTracker
} = require("./global-errors.cjs");
const { createReactNativeErrorEvent, captureReactNativeError } = require("./index-errors.cjs");
const {
  captureAppStateChange,
  captureReactNativeAction,
  captureReactNativeNetwork,
  captureScreenView,
  createAppStateListener,
  createReactNativeActionEvent,
  createReactNativeNetworkEvent
} = require("./index-events.cjs");
const { createReactNavigationSpanListener } = require("./index-navigation.cjs");
const { LogBrewNativeProvider, useLogBrewNative, useLogBrewNativeActions } = require("./index-react.cjs");
const {
  captureReactNativeNavigationSpan,
  captureReactNativeResourceSpan,
  createReactNativeNavigationSpanEvent,
  createReactNativeResourceSpanEvent
} = require("./index-spans.cjs");
const { createTraceparentFetch, shouldPropagateTraceparent } = require("./index-trace-fetch.cjs");
const {
  bindLogBrewTrace,
  createReactNativeSpanAttributes,
  createReactNativeTraceContext,
  createReactNativeTraceHeaders,
  createReactNativeTraceparent,
  getActiveLogBrewTrace,
  getReactNativeTraceMetadata,
  getReactNativeTraceTelemetryContext,
  withLogBrewTrace
} = require("./index-trace.cjs");
const { createReactNativeFetchTransport, registerClientDeliveryEndpoint } = require("./index-transport.cjs");
const { getReactNativeContext } = require("./index-values.cjs");
const {
  createReactNativeVisitSourceListener,
  createVisitSource,
  registerVisitSource,
  setReactNativeVisitSource,
  visitSourceContextTags
} = require("./visit-source.cjs");

/**
 * @import { CreateLogBrewReactNativeClientConfig } from "./index.cjs"
 */

const DEFAULT_SDK_NAME = "logbrew-react-native";
const DEFAULT_SDK_VERSION = "0.1.62";
const CONTEXT_PROVIDER = Symbol.for("@logbrew/sdk.contextProvider");
const DEFAULT_REACT_NATIVE_DELIVERY_INTERVAL_MS = 1000;
const DEFAULT_MAX_RETRIES = 2;

/**
 * @param {string | undefined} key
 * @returns {key is string}
 */
function isPresentKey(key) {
  return key !== undefined && Boolean(key);
}

/**
 * Adds the active trace, the app session, and the visit source to every event.
 *
 * @param {{ id: () => string } | undefined} session
 * @param {Readonly<Record<string, string>> | undefined} sourceTags
 * @returns {Record<string, unknown> | undefined}
 */
function reactNativeEventContext(session, sourceTags) {
  const traceContext = getReactNativeTraceTelemetryContext();
  if (session === undefined && sourceTags === undefined) {
    return traceContext;
  }
  return {
    ...traceContext,
    schemaVersion: 1,
    ...(session === undefined ? {} : { session: { id: session.id() } }),
    ...(sourceTags === undefined ? {} : { tags: sourceTags })
  };
}

/**
 * @param {CreateLogBrewReactNativeClientConfig} options
 * @returns {LogBrewClient}
 */
function createLogBrewReactNativeClient({
  automaticDelivery,
  apiKey,
  clientKey,
  context,
  deliveryIntervalMs,
  deliveryQueueThreshold,
  eventStore,
  maxBatchBytes,
  maxBatchEvents,
  maxQueueBytes,
  maxQueueSize,
  onEventDropped,
  session,
  sdkName = DEFAULT_SDK_NAME,
  sdkVersion = DEFAULT_SDK_VERSION,
  maxRetries = DEFAULT_MAX_RETRIES,
  transport
}) {
  const authKey = clientKey ?? apiKey;
  if (!isPresentKey(authKey)) {
    throw new SdkError("configuration_error", "createLogBrewReactNativeClient requires clientKey or apiKey");
  }
  // A session the app sets in its own context wins.
  const appSession = session === false || context?.session !== undefined ? undefined : createLogBrewSession();
  const visitSource = createVisitSource();
  const client = LogBrewClient.create({
    apiKey: authKey,
    // Tags the app sets in its own context win over the visit source.
    [CONTEXT_PROVIDER]: () => reactNativeEventContext(appSession, visitSourceContextTags(visitSource, context?.tags)),
    deliveryIntervalMs: deliveryIntervalMs ?? DEFAULT_REACT_NATIVE_DELIVERY_INTERVAL_MS,
    maxRetries,
    sdkName,
    sdkVersion,
    ...(automaticDelivery === undefined ? {} : { automaticDelivery }),
    ...(context === undefined ? {} : { context }),
    ...(deliveryQueueThreshold === undefined ? {} : { deliveryQueueThreshold }),
    ...(eventStore === undefined ? {} : { eventStore }),
    ...(maxBatchBytes === undefined ? {} : { maxBatchBytes }),
    ...(maxBatchEvents === undefined ? {} : { maxBatchEvents }),
    ...(maxQueueBytes === undefined ? {} : { maxQueueBytes }),
    ...(maxQueueSize === undefined ? {} : { maxQueueSize }),
    ...(onEventDropped === undefined ? {} : { onEventDropped }),
    ...(transport === undefined ? {} : { transport })
  });
  registerClientDeliveryEndpoint(client, transport);
  registerVisitSource(client, visitSource);
  return client;
}

function purgeLogBrewReactNativePersistentQueue({ apiKey, clientKey } = {}) {
  const authKey = clientKey ?? apiKey;
  if (typeof authKey !== "string" || authKey.trim() === "") {
    throw new SdkError(
      "configuration_error",
      "purgeLogBrewReactNativePersistentQueue requires clientKey or apiKey"
    );
  }
  throw new SdkError(
    "configuration_error",
    "React Native persistent queue requires the linked LogBrew native module"
  );
}

function requireAndroidNativeBuild() {
  throw new SdkError(
    "unsupported_platform",
    "LogBrew Android native diagnostics require an Android native build"
  );
}

function requireAppleNativeBuild() {
  throw new SdkError(
    "unsupported_platform",
    "LogBrew Apple native diagnostics are available only in an iOS native build"
  );
}

function getLogBrewAndroidNativeDiagnosticsStatus() {
  requireAndroidNativeBuild();
}

function installLogBrewAndroidNativeDiagnostics() {
  requireAndroidNativeBuild();
}

function uninstallLogBrewAndroidNativeDiagnostics() {
  requireAndroidNativeBuild();
}

function getLogBrewAppleNativeDiagnosticsStatus() {
  requireAppleNativeBuild();
}

function installLogBrewAppleNativeDiagnostics() {
  requireAppleNativeBuild();
}

async function replayLogBrewAppleNativeDiagnostics() {
  requireAppleNativeBuild();
}

function setLogBrewAppleNativeCrashContext() {
  requireAppleNativeBuild();
}

const defaultExport = {
  LogBrewNativeProvider,
  captureAppStateChange,
  captureReactNativeAction,
  captureReactNativeError,
  captureReactNativeNetwork,

  captureReactNativeNavigationSpan,
  captureReactNativeResourceSpan,
  captureScreenView,

  bindLogBrewTrace,
  createAppStateListener,
  createLogBrewReactNativeClient,
  createReactNavigationSpanListener,

  createReactNativeFetchTransport,
  createReactNativeSpanAttributes,
  createReactNativeTraceContext,
  createReactNativeTraceHeaders,
  createReactNativeVisitSourceListener,

  createReactNativeActionEvent,
  createReactNativeErrorEvent,
  createReactNativeNetworkEvent,

  createReactNativeNavigationSpanEvent,
  createReactNativeResourceSpanEvent,
  createReactNativeTraceparent,
  createTraceparentFetch,
  getActiveLogBrewTrace,
  getLogBrewAndroidNativeDiagnosticsStatus,
  getLogBrewAppleNativeDiagnosticsStatus,
  getReactNativeContext,
  getReactNativeTraceMetadata,
  installLogBrewAndroidNativeDiagnostics,
  installLogBrewAppleNativeDiagnostics,
  installLogBrewReactNativeGlobalErrorHandler,
  installLogBrewReactNativePromiseRejectionTracker,
  purgeLogBrewReactNativePersistentQueue,
  replayLogBrewAppleNativeDiagnostics,
  setLogBrewAppleNativeCrashContext,
  setReactNativeVisitSource,
  shouldPropagateTraceparent,
  uninstallLogBrewAndroidNativeDiagnostics,
  useLogBrewNative,
  useLogBrewNativeActions,
  withLogBrewTrace
};

module.exports = { ...defaultExport, default: defaultExport };
