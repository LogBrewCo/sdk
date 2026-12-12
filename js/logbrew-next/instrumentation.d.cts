import type { Transport } from "@logbrew/sdk";
import type {
  CreateLogBrewNextClientConfig,
  LogBrewNextRequestErrorHandler,
  LogBrewNextRequestErrorOptions
} from "./index.cjs";

export type {
  LogBrewNextRequestError,
  LogBrewNextRequestErrorCaptureContext,
  LogBrewNextRequestErrorContext,
  LogBrewNextRequestErrorEvent,
  LogBrewNextRequestErrorHandler,
  LogBrewNextRequestErrorInput,
  LogBrewNextRequestErrorOptions,
  LogBrewNextRequestErrorRequest,
  LogBrewNextRequestErrorRuntimeContext
} from "./index.cjs";

export declare function createLogBrewNextRequestErrorHandler(
  options?: LogBrewNextRequestErrorOptions
): LogBrewNextRequestErrorHandler;

export type LogBrewNextRegisterOptions = CreateLogBrewNextClientConfig &
  Pick<LogBrewNextRequestErrorOptions, "endpoint" | "fetchImpl" | "headers" | "includeErrorStack"> & {
    transport?: Transport;
    /** Receives a failure to set up or capture. The register hook never throws. */
    onCaptureError?: (error: unknown) => void;
  };

/** Next.js calls this once when a server instance starts. */
export type LogBrewNextRegister = () => Promise<void>;

/**
 * In the Node.js runtime, sends server `console.warn` and `console.error` calls as logs and process
 * crashes as issues. Does nothing without a server key, and does nothing in the Edge runtime.
 */
export declare function createLogBrewNextRegister(
  options?: LogBrewNextRegisterOptions
): LogBrewNextRegister;

declare const defaultExport: {
  createLogBrewNextRegister: typeof createLogBrewNextRegister;
  createLogBrewNextRequestErrorHandler: typeof createLogBrewNextRequestErrorHandler;
};

export default defaultExport;
