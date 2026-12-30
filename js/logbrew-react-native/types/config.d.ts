import type {
  DroppedEvent,
  EventStore,
  LogBrewClient,
  TelemetryContext,
  Transport
} from "@logbrew/sdk";

type ReactNativePlatformLike = {
  OS?: string;
  Version?: string | number;
  isPad?: boolean;
  constants?: { isTesting?: boolean; [key: string]: unknown };
};

type ReactNativeAppStateLike = {
  currentState?: string | null | undefined;
  addEventListener?: (
    type: "change",
    listener: (state: string) => void
  ) => { remove(): void } | (() => void);
};

/** React Native's `Linking` module, or an object with the same 2 methods. */
type ReactNativeLinkingLike = {
  getInitialURL?: () => Promise<string | null | undefined> | string | null | undefined;
  addEventListener: (
    type: "url",
    listener: (event: { url: string }) => void
  ) => { remove(): void } | (() => void) | void;
};

type CreateLogBrewReactNativeClientConfig = {
  automaticDelivery?: boolean | undefined;
  apiKey?: string | undefined;
  clientKey?: string | undefined;
  context?: TelemetryContext | undefined;
  /** Automatic delivery interval in milliseconds. Defaults to 1000. */
  deliveryIntervalMs?: number | undefined;
  deliveryQueueThreshold?: number | undefined;
  /** Advanced synchronous persistence seam. React Native apps normally use the native entry's persistentQueue mode. */
  eventStore?: EventStore | undefined;
  maxBatchBytes?: number | undefined;
  maxBatchEvents?: number | undefined;
  maxQueueBytes?: number | undefined;
  maxQueueSize?: number | undefined;
  maxRetries?: number | undefined;
  onEventDropped?: ((drop: DroppedEvent) => void) | undefined;
  sdkName?: string | undefined;
  sdkVersion?: string | undefined;
  /**
   * Adds `context.session.id` to every event. The app keeps 1 session ID in memory.
   * It ends after 30 minutes without events or 4 hours after it starts. `false` sends no session ID. A `session` in `context` replaces it.
   */
  session?: boolean | undefined;
  transport?: Transport | undefined;
};

type ReactNativeFetchResponseLike = {
  status: number;
  headers?: {
    get(name: string): string | null | undefined;
  };
};

type ReactNativeFetchLike = (
  endpoint: string,
  init: {
    body: string;
    headers: Record<string, string>;
    method: "POST";
  }
) => Promise<ReactNativeFetchResponseLike> | ReactNativeFetchResponseLike;

type ReactNativeFetchTransportConfig = {
  endpoint?: string | undefined;
  fetchImpl?: ReactNativeFetchLike | undefined;
  headers?: Record<string, string> | undefined;
};

declare function createLogBrewReactNativeClient(
  config: CreateLogBrewReactNativeClientConfig
): LogBrewClient;
declare function createReactNativeFetchTransport(
  config?: ReactNativeFetchTransportConfig
): Transport;

export type {
  CreateLogBrewReactNativeClientConfig,
  ReactNativeAppStateLike,
  ReactNativeFetchLike,
  ReactNativeFetchResponseLike,
  ReactNativeFetchTransportConfig,
  ReactNativeLinkingLike,
  ReactNativePlatformLike
};
export {
  createLogBrewReactNativeClient,
  createReactNativeFetchTransport
};
