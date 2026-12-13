/**
 * Trace Hono requests, capture unhandled errors, and correlate request logs
 * with LogBrew.
 *
 * @example
 * ```js
 * import { Hono } from "hono";
 * import { logbrewHonoMiddleware } from "@logbrew/hono";
 *
 * const app = new Hono();
 * app.use("*", logbrewHonoMiddleware({ serverApiKey: process.env.LOGBREW_SERVER_API_KEY }));
 * ```
 *
 * @module
 */

/// <reference path="./context-variables.d.ts" />
import type { Context, ErrorHandler, MiddlewareHandler } from "hono";
import type { IssueAttributes, LogAttributes, LogBrewClient, MetricAttributes, SpanAttributes, TelemetryContext, Transport, TransportResponse } from "@logbrew/sdk";
import type { LogBrewLogInput, LogBrewTraceContext, LogBrewUserOptions, NodeFetchTransportConfig } from "@logbrew/node";

type CreateLogBrewHonoClientConfig = {
  serverApiKey?: string;
  apiKey?: string;
  captureRuntimeContext?: boolean;
  context?: TelemetryContext;
  sdkName?: string;
  sdkVersion?: string;
  maxRetries?: number;
};

type LogBrewHonoTraceHeaders = { readonly traceparent: string; readonly tracestate?: string };
type LogBrewHonoLogOptions = { readonly level?: LogBrewLogInput["level"]; readonly logger?: string; readonly metadata?: LogBrewLogInput["metadata"] };

type LogBrewHonoContext = {
  client: LogBrewClient;
  logbrew: LogBrewClient;
  trace: LogBrewTraceContext;
  traceparent: string;
  tracestate?: string;
  traceHeaders: LogBrewHonoTraceHeaders;
  transport: Transport;
  setUser: (id: string, options?: LogBrewUserOptions) => boolean;
  log: (message: string, options?: LogBrewHonoLogOptions) => void;
  previewJson: () => string;
  flush: () => Promise<TransportResponse>;
  shutdown: () => Promise<TransportResponse>;
};

type LogBrewHonoRuntimeContext = {
  readonly context: Context;
  readonly client?: LogBrewClient | undefined;
  readonly trace?: Readonly<LogBrewTraceContext> | undefined;
};

type HeaderMapLike = Headers | Readonly<Record<string, string | readonly string[] | undefined>>;

type LogBrewHonoContextLike = {
  readonly req?: {
    readonly method?: string;
    readonly path?: string;
    readonly url?: string;
    readonly routePath?: string;
    readonly header?: (name: string) => string | undefined;
    readonly headers?: HeaderMapLike;
    readonly raw?: Request;
  };
  readonly res?: { readonly status?: number; readonly headers?: Headers };
  readonly method?: string;
  readonly path?: string;
  readonly url?: string;
  readonly routePath?: string;
  readonly statusCode?: number;
  readonly finalized?: boolean;
  readonly headers?: HeaderMapLike;
};

type LogBrewHonoLogRequestEvent = { id: string; timestamp: string; type: "log"; attributes: LogAttributes };
type LogBrewHonoSpanRequestEvent = { id: string; timestamp: string; type: "span"; attributes: SpanAttributes };
type LogBrewHonoErrorEvent = { id: string; timestamp: string; attributes: IssueAttributes };
type LogBrewHonoRequestMetricEvent = { id: string; timestamp: string; attributes: MetricAttributes };

type LogBrewHonoOptions = CreateLogBrewHonoClientConfig & NodeFetchTransportConfig & {
  enabled?: boolean;
  client?: LogBrewClient | ((args: { readonly context: Context }) => LogBrewClient);
  transport?: Transport | ((runtime: LogBrewHonoRuntimeContext) => Transport);
  captureRequests?: boolean;
  captureRequestLogs?: boolean;
  captureRequestMetrics?: boolean;
  captureClientErrors?: boolean;
  propagateTraceHeaders?: boolean;
  now?: () => string;
  nowMs?: () => number;
  spanIdFactory?: (context: Context) => string;
  traceIdFactory?: (context: Context) => string;
  metricName?: string;
  onFlush?: (response: Readonly<TransportResponse>, runtime: LogBrewHonoRuntimeContext) => void | Promise<void>;
  onCaptureError?: (error: unknown, runtime: LogBrewHonoRuntimeContext) => void | Promise<void>;
};

type LogBrewHonoErrorHandlerOptions = LogBrewHonoOptions & { fallback?: ErrorHandler };
type LogBrewHonoLoggerOptions = { enabled?: boolean; client?: LogBrewClient; level?: LogBrewLogInput["level"]; logger?: string; forward?: (message: string, ...rest: readonly string[]) => void };

declare function createLogBrewHonoClient(config?: CreateLogBrewHonoClientConfig): LogBrewClient;
declare function logbrewHonoMiddleware(options?: LogBrewHonoOptions): MiddlewareHandler;
declare const logbrewMiddleware: typeof logbrewHonoMiddleware;
declare function logbrewHonoErrorHandler(options?: LogBrewHonoErrorHandlerOptions): ErrorHandler;
declare function createLogBrewHonoLogger(options?: LogBrewHonoLoggerOptions): (message: string, ...rest: readonly string[]) => void;
declare function getActiveLogBrewTrace(): LogBrewTraceContext | undefined;

declare function createRequestEvent<HonoContext extends LogBrewHonoContextLike = Context>(
  context: HonoContext,
  options?: { readonly now?: (() => string) | undefined; readonly durationMs?: number | undefined; readonly routeTemplate?: string | undefined; readonly statusCode?: number | undefined; readonly spanIdFactory?: ((context: HonoContext) => string) | undefined; readonly traceIdFactory?: ((context: HonoContext) => string) | undefined; readonly trace?: Readonly<LogBrewTraceContext> | undefined }
): LogBrewHonoSpanRequestEvent;

declare function createRequestMetricEvent(
  context: LogBrewHonoContextLike,
  options?: { readonly now?: (() => string) | undefined; readonly durationMs?: number | undefined; readonly metricName?: string | undefined; readonly routeTemplate?: string | undefined; readonly statusCode?: number | undefined }
): LogBrewHonoRequestMetricEvent;

declare function createErrorEvent(
  error: unknown,
  context: LogBrewHonoContextLike,
  options?: { readonly now?: (() => string) | undefined; readonly routeTemplate?: string | undefined; readonly trace?: Readonly<LogBrewTraceContext> | undefined }
): LogBrewHonoErrorEvent;

declare const defaultExport: {
  createErrorEvent: typeof createErrorEvent;
  createLogBrewHonoClient: typeof createLogBrewHonoClient;
  createLogBrewHonoLogger: typeof createLogBrewHonoLogger;
  createRequestEvent: typeof createRequestEvent;
  createRequestMetricEvent: typeof createRequestMetricEvent;
  getActiveLogBrewTrace: typeof getActiveLogBrewTrace;
  logbrewHonoErrorHandler: typeof logbrewHonoErrorHandler;
  logbrewHonoMiddleware: typeof logbrewHonoMiddleware;
  logbrewMiddleware: typeof logbrewMiddleware;
};

export type { CreateLogBrewHonoClientConfig, LogBrewHonoContext, LogBrewHonoContextLike, LogBrewHonoErrorEvent, LogBrewHonoErrorHandlerOptions, LogBrewHonoLogOptions, LogBrewHonoLogRequestEvent, LogBrewHonoLoggerOptions, LogBrewHonoOptions, LogBrewHonoRequestMetricEvent, LogBrewHonoRuntimeContext, LogBrewHonoSpanRequestEvent, LogBrewHonoTraceHeaders };
export { createErrorEvent, createLogBrewHonoClient, createLogBrewHonoLogger, createRequestEvent, createRequestMetricEvent, getActiveLogBrewTrace, logbrewHonoErrorHandler, logbrewHonoMiddleware, logbrewMiddleware };
export type { LogBrewTraceContext } from "@logbrew/node";
export default defaultExport;
