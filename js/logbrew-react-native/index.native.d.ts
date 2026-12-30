import type { LogBrewClient } from "@logbrew/sdk";
import type baseDefault from "./index.js";
import type { CreateNativeLogBrewReactNativeClientConfig } from "./index.js";
import type {
  captureDefaultAppStateChange,
  captureDefaultReactNativeAction,
  captureDefaultReactNativeError,
  captureDefaultReactNativeNetwork,
  captureDefaultScreenView,
  createDefaultAppStateListener,
  getDefaultReactNativeContext
} from "./types/defaults.js";

declare function createDefaultLogBrewReactNativeClient(
  config: CreateNativeLogBrewReactNativeClientConfig
): LogBrewClient;

declare const nativeDefaultExport: typeof baseDefault & {
  captureDefaultAppStateChange: typeof captureDefaultAppStateChange;
  captureDefaultReactNativeAction: typeof captureDefaultReactNativeAction;
  captureDefaultReactNativeError: typeof captureDefaultReactNativeError;
  captureDefaultReactNativeNetwork: typeof captureDefaultReactNativeNetwork;
  captureDefaultScreenView: typeof captureDefaultScreenView;
  createDefaultAppStateListener: typeof createDefaultAppStateListener;
  createDefaultLogBrewReactNativeClient: typeof createDefaultLogBrewReactNativeClient;
  getDefaultReactNativeContext: typeof getDefaultReactNativeContext;
};

export * from "./index.js";
export {
  captureDefaultAppStateChange,
  captureDefaultReactNativeAction,
  captureDefaultReactNativeError,
  captureDefaultReactNativeNetwork,
  captureDefaultScreenView,
  createDefaultAppStateListener,
  getDefaultReactNativeContext
} from "./types/defaults.js";
export { createDefaultLogBrewReactNativeClient };
export default nativeDefaultExport;
