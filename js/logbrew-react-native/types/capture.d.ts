import type {
  CaptureAppStateChangeOptions,
  CaptureReactNativeErrorOptions,
  CaptureScreenViewOptions,
  CreateAppStateListenerOptions,
  ReactNativeActionEvent,
  ReactNativeActionInput,
  ReactNativeContextOptions,
  ReactNativeErrorEvent,
  ReactNativeNavigationSpanInput,
  ReactNativeNetworkInput,
  ReactNativeResourceSpanInput,
  ReactNativeSpanEvent,
  ReactNavigationContainerLike,
  ReactNavigationSpanListenerOptions
} from "./events.js";
import type { LogBrewClient, Metadata } from "@logbrew/sdk";
import type { ReactNativeAppStateLike, ReactNativeLinkingLike } from "./config.js";

declare function getReactNativeContext(options?: ReactNativeContextOptions): Metadata;
declare function captureScreenView(
  client: LogBrewClient,
  screenName: string,
  options?: CaptureScreenViewOptions
): void;
declare function captureAppStateChange(
  client: LogBrewClient,
  state: string,
  options?: CaptureAppStateChangeOptions
): void;
declare function createReactNativeActionEvent(
  input?: ReactNativeActionInput
): ReactNativeActionEvent;
declare function captureReactNativeAction(
  client: LogBrewClient,
  input?: ReactNativeActionInput
): ReactNativeActionEvent;
declare function createReactNativeNetworkEvent(
  input?: ReactNativeNetworkInput
): ReactNativeActionEvent;
declare function captureReactNativeNetwork(
  client: LogBrewClient,
  input?: ReactNativeNetworkInput
): ReactNativeActionEvent;
declare function createReactNativeNavigationSpanEvent(
  input?: ReactNativeNavigationSpanInput
): ReactNativeSpanEvent;
declare function captureReactNativeNavigationSpan(
  client: LogBrewClient,
  input?: ReactNativeNavigationSpanInput
): ReactNativeSpanEvent;
declare function createReactNativeResourceSpanEvent(
  input?: ReactNativeResourceSpanInput
): ReactNativeSpanEvent;
declare function captureReactNativeResourceSpan(
  client: LogBrewClient,
  input?: ReactNativeResourceSpanInput
): ReactNativeSpanEvent;
declare function createReactNavigationSpanListener(
  client: LogBrewClient,
  navigationContainer: ReactNavigationContainerLike,
  options?: ReactNavigationSpanListenerOptions
): () => void;
declare function createReactNativeErrorEvent(
  error: unknown,
  options?: CaptureReactNativeErrorOptions
): ReactNativeErrorEvent;
declare function captureReactNativeError(
  client: LogBrewClient,
  error: unknown,
  options?: CaptureReactNativeErrorOptions
): ReactNativeErrorEvent;
declare function createAppStateListener(
  client: LogBrewClient,
  appState: ReactNativeAppStateLike,
  options?: CreateAppStateListenerOptions
): () => void;
/**
 * Record where the app was opened from, so every later event of the client carries the `utm_source`,
 * `utm_medium`, `utm_campaign`, and `referrer_domain` tags. Pass the link that opened the app. Only those
 * 3 query values and the host of an outside web `referrer` are read, each at most 100 characters. Each
 * call replaces the source of the previous link. Tags in the client or event `context` win.
 */
declare function setReactNativeVisitSource(
  client: LogBrewClient,
  url: string,
  options?: { referrer?: string }
): void;
/**
 * Call `setReactNativeVisitSource()` with `Linking.getInitialURL()` and with each later `url` event.
 * The returned function stops it.
 */
declare function createReactNativeVisitSourceListener(
  client: LogBrewClient,
  linking: ReactNativeLinkingLike
): () => void;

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
};
