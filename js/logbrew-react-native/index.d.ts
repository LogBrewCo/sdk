import type { EventStore, LogBrewClient } from "@logbrew/sdk";
import type {
  LogBrewNativeProvider,
  useLogBrewNative,
  useLogBrewNativeActions
} from "./types/provider.js";
import type {
  bindLogBrewTrace,
  createReactNativeSpanAttributes,
  createReactNativeTraceContext,
  createReactNativeTraceHeaders,
  createReactNativeTraceparent,
  createTraceparentFetch,
  getActiveLogBrewTrace,
  getReactNativeTraceMetadata,
  shouldPropagateTraceparent,
  withLogBrewTrace
} from "./types/trace.js";
import type {
  captureAppStateChange,
  captureReactNativeAction,
  captureReactNativeError,
  captureReactNativeNavigationSpan,
  captureReactNativeNetwork,
  captureReactNativeResourceSpan,
  captureScreenView,
  createAppStateListener,
  createReactNativeActionEvent,
  createReactNativeErrorEvent,
  createReactNativeNavigationSpanEvent,
  createReactNativeNetworkEvent,
  createReactNativeResourceSpanEvent,
  createReactNativeVisitSourceListener,
  createReactNavigationSpanListener,
  getReactNativeContext,
  setReactNativeVisitSource
} from "./types/capture.js";
import type {
  CreateLogBrewReactNativeClientConfig,
  createReactNativeFetchTransport
} from "./types/config.js";
import type {
  captureDefaultAppStateChange,
  captureDefaultReactNativeAction,
  captureDefaultReactNativeError,
  captureDefaultReactNativeNetwork,
  captureDefaultScreenView,
  createDefaultAppStateListener,
  getDefaultReactNativeContext
} from "./types/defaults.js";
import type {
  getLogBrewAndroidNativeDiagnosticsStatus,
  installLogBrewAndroidNativeDiagnostics,
  uninstallLogBrewAndroidNativeDiagnostics
} from "./android-native-diagnostics.js";
import type {
  getLogBrewAppleNativeDiagnosticsStatus,
  installLogBrewAppleNativeDiagnostics,
  replayLogBrewAppleNativeDiagnostics,
  setLogBrewAppleNativeCrashContext
} from "./apple-native-diagnostics.js";
import type {
  installLogBrewReactNativeGlobalErrorHandler,
  installLogBrewReactNativePromiseRejectionTracker
} from "./global-errors.js";

type ReactNativePersistentQueueMode = "auto" | "required" | "disabled";

type CreateNativeLogBrewReactNativeClientConfig =
  Omit<CreateLogBrewReactNativeClientConfig, "eventStore"> & {
    /**
     * Sends one `app.start.duration` metric per process: milliseconds from process start
     * to the first frame. Defaults to `true`. Set `false` to turn it off.
     */
    captureAppStart?: boolean;
  } & ({
    /**
     * `auto` uses the linked app-private native queue when available and otherwise uses memory.
     * `required` fails client creation when the native queue is unavailable. `disabled` uses memory.
     */
    persistentQueue?: ReactNativePersistentQueueMode;
    eventStore?: undefined;
  } | {
    /** Advanced app-owned synchronous persistence adapter. Mutually exclusive with persistentQueue. */
    eventStore: EventStore;
    persistentQueue?: never;
  });

declare function createLogBrewReactNativeClient(
  config: CreateNativeLogBrewReactNativeClientConfig
): LogBrewClient;

declare function createDefaultLogBrewReactNativeClient(
  config: CreateNativeLogBrewReactNativeClientConfig
): LogBrewClient;

declare function purgeLogBrewReactNativePersistentQueue(
  config: { apiKey?: string | undefined; clientKey?: string | undefined }
): void;

declare const defaultExport: {
  LogBrewNativeProvider: typeof LogBrewNativeProvider;
  bindLogBrewTrace: typeof bindLogBrewTrace;
  captureAppStateChange: typeof captureAppStateChange;
  captureDefaultAppStateChange: typeof captureDefaultAppStateChange;
  captureDefaultReactNativeAction: typeof captureDefaultReactNativeAction;
  captureDefaultReactNativeError: typeof captureDefaultReactNativeError;
  captureDefaultReactNativeNetwork: typeof captureDefaultReactNativeNetwork;
  captureDefaultScreenView: typeof captureDefaultScreenView;
  captureReactNativeAction: typeof captureReactNativeAction;
  captureReactNativeError: typeof captureReactNativeError;
  captureReactNativeNetwork: typeof captureReactNativeNetwork;
  captureReactNativeNavigationSpan: typeof captureReactNativeNavigationSpan;
  captureReactNativeResourceSpan: typeof captureReactNativeResourceSpan;
  captureScreenView: typeof captureScreenView;
  createAppStateListener: typeof createAppStateListener;
  createDefaultAppStateListener: typeof createDefaultAppStateListener;
  createDefaultLogBrewReactNativeClient: typeof createDefaultLogBrewReactNativeClient;
  createLogBrewReactNativeClient: typeof createLogBrewReactNativeClient;
  createReactNavigationSpanListener: typeof createReactNavigationSpanListener;
  createReactNativeFetchTransport: typeof createReactNativeFetchTransport;
  createReactNativeSpanAttributes: typeof createReactNativeSpanAttributes;
  createReactNativeTraceContext: typeof createReactNativeTraceContext;
  createReactNativeTraceHeaders: typeof createReactNativeTraceHeaders;
  createReactNativeVisitSourceListener: typeof createReactNativeVisitSourceListener;
  createReactNativeActionEvent: typeof createReactNativeActionEvent;
  createReactNativeErrorEvent: typeof createReactNativeErrorEvent;
  createReactNativeNetworkEvent: typeof createReactNativeNetworkEvent;
  createReactNativeNavigationSpanEvent: typeof createReactNativeNavigationSpanEvent;
  createReactNativeResourceSpanEvent: typeof createReactNativeResourceSpanEvent;
  createReactNativeTraceparent: typeof createReactNativeTraceparent;
  createTraceparentFetch: typeof createTraceparentFetch;
  getActiveLogBrewTrace: typeof getActiveLogBrewTrace;
  getDefaultReactNativeContext: typeof getDefaultReactNativeContext;
  getLogBrewAndroidNativeDiagnosticsStatus: typeof getLogBrewAndroidNativeDiagnosticsStatus;
  getLogBrewAppleNativeDiagnosticsStatus: typeof getLogBrewAppleNativeDiagnosticsStatus;
  getReactNativeContext: typeof getReactNativeContext;
  getReactNativeTraceMetadata: typeof getReactNativeTraceMetadata;
  installLogBrewAndroidNativeDiagnostics: typeof installLogBrewAndroidNativeDiagnostics;
  installLogBrewAppleNativeDiagnostics: typeof installLogBrewAppleNativeDiagnostics;
  installLogBrewReactNativeGlobalErrorHandler: typeof installLogBrewReactNativeGlobalErrorHandler;
  installLogBrewReactNativePromiseRejectionTracker: typeof installLogBrewReactNativePromiseRejectionTracker;
  purgeLogBrewReactNativePersistentQueue: typeof purgeLogBrewReactNativePersistentQueue;
  replayLogBrewAppleNativeDiagnostics: typeof replayLogBrewAppleNativeDiagnostics;
  setLogBrewAppleNativeCrashContext: typeof setLogBrewAppleNativeCrashContext;
  setReactNativeVisitSource: typeof setReactNativeVisitSource;
  shouldPropagateTraceparent: typeof shouldPropagateTraceparent;
  uninstallLogBrewAndroidNativeDiagnostics: typeof uninstallLogBrewAndroidNativeDiagnostics;
  useLogBrewNative: typeof useLogBrewNative;
  useLogBrewNativeActions: typeof useLogBrewNativeActions;
  withLogBrewTrace: typeof withLogBrewTrace;
};

export type {
  CreateLogBrewReactNativeClientConfig,
  ReactNativeAppStateLike,
  ReactNativeFetchLike,
  ReactNativeFetchResponseLike,
  ReactNativeFetchTransportConfig,
  ReactNativeLinkingLike,
  ReactNativePlatformLike
} from "./types/config.js";
export {
  createReactNativeFetchTransport
} from "./types/config.js";
export type {
  ReactNativeSpanAttributesInput,
  ReactNativeTraceContext,
  ReactNativeTraceContextConfig,
  ReactNativeTraceInput,
  ReactNativeTraceparentConfig,
  TracePropagationTarget,
  TraceparentFetchConfig,
  TraceparentFetchLike
} from "./types/trace.js";
export {
  bindLogBrewTrace,
  createReactNativeSpanAttributes,
  createReactNativeTraceContext,
  createReactNativeTraceHeaders,
  createReactNativeTraceparent,
  createTraceparentFetch,
  getActiveLogBrewTrace,
  getReactNativeTraceMetadata,
  shouldPropagateTraceparent,
  withLogBrewTrace
} from "./types/trace.js";
export type {
  CaptureAppStateChangeOptions,
  CaptureReactNativeErrorOptions,
  CaptureScreenViewOptions,
  CreateAppStateListenerOptions,
  ReactNativeActionEvent,
  ReactNativeActionIdFactoryContext,
  ReactNativeActionInput,
  ReactNativeContextOptions,
  ReactNativeErrorEvent,
  ReactNativeErrorIdFactoryContext,
  ReactNativeNavigationSpanIdFactoryContext,
  ReactNativeNavigationSpanInput,
  ReactNativeNetworkIdFactoryContext,
  ReactNativeNetworkInput,
  ReactNativeResourceSpanIdFactoryContext,
  ReactNativeResourceSpanInput,
  ReactNativeSpanEvent,
  ReactNavigationContainerLike,
  ReactNavigationRouteLike,
  ReactNavigationSpanListenerOptions
} from "./types/events.js";
export {
  captureAppStateChange,
  captureReactNativeAction,
  captureReactNativeError,
  captureReactNativeNavigationSpan,
  captureReactNativeNetwork,
  captureReactNativeResourceSpan,
  captureScreenView,
  createAppStateListener,
  createReactNativeActionEvent,
  createReactNativeErrorEvent,
  createReactNativeNavigationSpanEvent,
  createReactNativeNetworkEvent,
  createReactNativeResourceSpanEvent,
  createReactNativeVisitSourceListener,
  createReactNavigationSpanListener,
  getReactNativeContext,
  setReactNativeVisitSource
} from "./types/capture.js";
export type {
  LogBrewNativeActions,
  LogBrewNativeContextValue,
  LogBrewNativeProviderProps
} from "./types/provider.js";
export {
  LogBrewNativeProvider,
  useLogBrewNative,
  useLogBrewNativeActions
} from "./types/provider.js";
export {
  captureDefaultAppStateChange,
  captureDefaultReactNativeAction,
  captureDefaultReactNativeError,
  captureDefaultReactNativeNetwork,
  captureDefaultScreenView,
  createDefaultAppStateListener,
  getDefaultReactNativeContext
} from "./types/defaults.js";
export type {
  LogBrewAppleNativeCrashContext,
  LogBrewAppleNativeCrashContextResult,
  LogBrewAppleNativeDiagnosticsConfiguration,
  LogBrewAppleNativeDiagnosticsReplayResult,
  LogBrewAppleNativeDiagnosticsStatus
} from "./apple-native-diagnostics.js";
export {
  getLogBrewAppleNativeDiagnosticsStatus,
  installLogBrewAppleNativeDiagnostics,
  replayLogBrewAppleNativeDiagnostics,
  setLogBrewAppleNativeCrashContext
} from "./apple-native-diagnostics.js";
export * from "./android-native-diagnostics.js";
export {
  installLogBrewReactNativeGlobalErrorHandler,
  installLogBrewReactNativePromiseRejectionTracker
} from "./global-errors.js";
export type {
  CreateNativeLogBrewReactNativeClientConfig,
  ReactNativePersistentQueueMode
};
export {
  createLogBrewReactNativeClient,
  createDefaultLogBrewReactNativeClient,
  purgeLogBrewReactNativePersistentQueue
};
export default defaultExport;
