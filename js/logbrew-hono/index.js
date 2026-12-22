/* @ts-self-types="./index.d.ts" */
import { captureLogBrewLog, createNodeFetchTransport, getActiveLogBrewTrace, runWithLogBrewTrace, setLogBrewUser } from "@logbrew/node";
import { createErrorEvent, createLogBrewHonoClient, createRequestEvent, createRequestLogEvent, createRequestMetricEvent, createRequestTraceContext, readLogBrewContext } from "./events.js";
import { createOutgoingTraceHeaders, getHeader, getRouteTemplate, getStatusCode, isClientError, isObjectLike, normalizeTracestate, readErrorStatus, readField, stripAnsi } from "./internal.js";

/**
 * @import { ErrorHandler, MiddlewareHandler, Next } from "hono"
 * @import { LogBrewLogInput, LogBrewTraceContext } from "@logbrew/node"
 * @import { LogBrewClient, Transport, TransportResponse } from "@logbrew/sdk"
 * @import { LogBrewHonoContext, LogBrewHonoErrorHandlerOptions, LogBrewHonoLoggerOptions, LogBrewHonoOptions, LogBrewHonoRuntimeContext, LogBrewHonoTraceHeaders } from "./index.js"
 */

/**
 * @typedef {LogBrewHonoRuntimeContext["context"]} HonoContext
 * @typedef {{ readonly client: LogBrewClient, readonly transport: Transport }} ClientPair
 * @typedef {{ readonly caughtError: unknown, readonly threw: boolean }} DownstreamOutcome
 * @typedef {{ readonly context: HonoContext, readonly nextMiddleware: Next }} MiddlewareCall
 * @typedef {{ readonly context: HonoContext, readonly error: unknown }} ErrorCall
 * @typedef {{ readonly client: LogBrewClient, readonly context: HonoContext, readonly durationMs: number, readonly requestError: unknown, readonly routeTemplate: string, readonly statusCode: number, readonly trace: LogBrewTraceContext, readonly transport: Transport }} FinishedSignals
 * @typedef {{ readonly client: LogBrewClient, readonly context: HonoContext, readonly startedAt: number, readonly trace: LogBrewTraceContext, readonly traceHeaders: LogBrewHonoTraceHeaders, readonly transport: Transport }} RequestExecution
 */

const ZERO = 0;
const OK_STATUS = 200;
const SERVER_ERROR = 500;

/** @type {WeakSet<LogBrewClient>} */
const ownedClients = new WeakSet();
/** @type {WeakSet<object>} */
const capturedErrors = new WeakSet();
/** @type {WeakMap<LogBrewTraceContext, LogBrewClient>} */
const traceClients = new WeakMap();

/**
 * @param {LogBrewHonoOptions} options
 * @returns {number}
 */
function nowMs(options) {
  return typeof options.nowMs === "function" ? options.nowMs() : performance.now();
}

/**
 * @param {LogBrewHonoOptions} options
 * @param {Transport | undefined} sharedTransport
 * @param {HonoContext} context
 * @returns {ClientPair}
 */
function resolvePair(options, sharedTransport, context) {
  const client = typeof options.client === "function" ? options.client({ context }) : options.client ?? createLogBrewHonoClient(options);
  if (typeof options.client === "function" || options.client === undefined) {
    ownedClients.add(client);
  }
  const transport = typeof options.transport === "function" ? options.transport({ client, context }) : sharedTransport ?? createNodeFetchTransport(options);
  return { client, transport };
}

/**
 * @param {LogBrewClient} client
 * @param {Transport} transport
 * @returns {Promise<TransportResponse>}
 */
async function releaseClient(client, transport) {
  return ownedClients.has(client) ? client.shutdown(transport) : client.flush(transport);
}

/**
 * @param {LogBrewHonoOptions} options
 * @param {unknown} error
 * @param {LogBrewHonoRuntimeContext} runtime
 * @returns {Promise<boolean>}
 */
async function notifyFailure(options, error, runtime) {
  if (typeof options.onCaptureError !== "function") {
    return false;
  }
  try {
    await options.onCaptureError(error, runtime);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {unknown} headers
 * @param {string} name
 * @param {string} value
 * @returns {void}
 */
function setHeaderIfMissing(headers, name, value) {
  const setFn = readField(headers, "set");
  const getFn = readField(headers, "get");
  if (typeof setFn !== "function") {
    return;
  }
  /** @type {unknown} */
  const existing = typeof getFn === "function" ? Reflect.apply(getFn, headers, [name]) : undefined;
  if (typeof existing !== "string" || existing === "") {
    Reflect.apply(setFn, headers, [name, value]);
  }
}

/**
 * @param {HonoContext} context
 * @param {LogBrewHonoTraceHeaders} traceHeaders
 * @returns {boolean}
 */
function applyTraceHeaders(context, traceHeaders) {
  const headers = readField(readField(context, "res"), "headers");
  try {
    setHeaderIfMissing(headers, "traceparent", traceHeaders.traceparent);
    if (traceHeaders.tracestate !== undefined) {
      setHeaderIfMissing(headers, "tracestate", traceHeaders.tracestate);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {ClientPair} pair
 * @param {LogBrewTraceContext} trace
 * @param {LogBrewHonoTraceHeaders} traceHeaders
 * @returns {LogBrewHonoContext}
 */
function createRequestContext({ client, transport }, trace, traceHeaders) {
  return {
    client,
    flush: async () => client.flush(transport),
    log: (message, record) => {
      captureLogBrewLog(client, { level: record?.level ?? "info", logger: record?.logger ?? "hono", message, ...(record?.metadata === undefined ? {} : { metadata: record.metadata }) });
    },
    logbrew: client,
    previewJson: () => client.previewJson(),
    setUser: (id, userOptions) => setLogBrewUser(id, { ...userOptions, trace }),
    shutdown: async () => client.shutdown(transport),
    trace,
    traceHeaders,
    traceparent: traceHeaders.traceparent,
    ...(traceHeaders.tracestate === undefined ? {} : { tracestate: traceHeaders.tracestate }),
    transport
  };
}

/**
 * @param {LogBrewHonoOptions} options
 * @param {unknown} error
 * @param {LogBrewHonoRuntimeContext} runtime
 * @returns {void}
 */
function recordError(options, error, runtime) {
  if ((options.captureClientErrors !== true && isClientError(error)) || (isObjectLike(error) && capturedErrors.has(error))) {
    return;
  }
  if (isObjectLike(error)) {
    capturedErrors.add(error);
  }
  const event = createErrorEvent(error, runtime.context, { now: options.now, trace: runtime.trace });
  runtime.client?.issue(event.id, event.timestamp, event.attributes);
}

/**
 * @param {LogBrewHonoOptions} options
 * @param {FinishedSignals} data
 * @returns {void}
 */
function emitSignals(options, { client, context, durationMs, routeTemplate, statusCode, trace }) {
  const shared = { durationMs, now: options.now, routeTemplate, statusCode, trace };
  if (options.captureRequests !== false) {
    const span = createRequestEvent(context, { ...options, ...shared });
    client.span(span.id, span.timestamp, span.attributes);
  }
  if (options.captureRequestLogs === true) {
    const logEvent = createRequestLogEvent(context, shared);
    client.log(logEvent.id, logEvent.timestamp, logEvent.attributes);
  }
  if (options.captureRequestMetrics === true) {
    const metric = createRequestMetricEvent(context, { ...shared, metricName: options.metricName });
    client.metric(metric.id, metric.timestamp, metric.attributes);
  }
}

/**
 * @param {LogBrewHonoOptions} options
 * @param {FinishedSignals} data
 * @returns {Promise<void>}
 */
async function flushSignals(options, data) {
  const { client, context, requestError, trace, transport } = data;
  /** @type {LogBrewHonoRuntimeContext} */
  const runtime = { client, context, trace };
  try {
    if (requestError !== undefined) {
      recordError(options, requestError, runtime);
    }
    emitSignals(options, data);
    const response = await releaseClient(client, transport);
    if (typeof options.onFlush === "function") {
      await options.onFlush(response, runtime);
    }
  } catch (flushError) {
    await notifyFailure(options, flushError, runtime);
  }
}

/**
 * @param {LogBrewHonoOptions} options
 * @param {RequestExecution} execution
 * @param {DownstreamOutcome} outcome
 * @returns {Promise<void>}
 */
async function finalizeRequest(options, execution, outcome) {
  const { client, context, startedAt, trace, traceHeaders, transport } = execution;
  const requestError = outcome.threw ? outcome.caughtError : readField(context, "error");
  const routeTemplate = getRouteTemplate(context);
  const fallbackStatus = requestError === undefined ? OK_STATUS : readErrorStatus(requestError) ?? SERVER_ERROR;
  const statusCode = outcome.threw ? fallbackStatus : getStatusCode(context, fallbackStatus);
  const durationMs = Math.max(ZERO, Math.round(nowMs(options) - startedAt));
  if (options.propagateTraceHeaders !== false) {
    applyTraceHeaders(context, traceHeaders);
  }
  await flushSignals(options, { client, context, durationMs, requestError, routeTemplate, statusCode, trace, transport });
}

/**
 * @param {Next} nextMiddleware
 * @returns {Promise<DownstreamOutcome>}
 */
async function runNext(nextMiddleware) {
  try {
    await nextMiddleware();
    return { caughtError: undefined, threw: false };
  } catch (error) {
    return { caughtError: error, threw: true };
  }
}

/**
 * @param {LogBrewHonoOptions} options
 * @param {ClientPair} pair
 * @param {HonoContext} context
 * @returns {{ readonly trace: LogBrewTraceContext, readonly traceHeaders: LogBrewHonoTraceHeaders }}
 */
function attachTrace(options, pair, context) {
  const trace = createRequestTraceContext(context, options);
  const traceHeaders = createOutgoingTraceHeaders(trace, normalizeTracestate(getHeader(context, "tracestate")));
  const setFn = readField(context, "set");
  if (typeof setFn === "function") {
    Reflect.apply(setFn, context, ["logbrew", createRequestContext(pair, trace, traceHeaders)]);
  }
  traceClients.set(trace, pair.client);
  return { trace, traceHeaders };
}

/**
 * @param {LogBrewHonoOptions} options
 * @param {Transport | undefined} sharedTransport
 * @param {MiddlewareCall} call
 * @returns {Promise<void>}
 */
async function runMiddleware(options, sharedTransport, { context, nextMiddleware }) {
  let pair = undefined;
  try {
    pair = resolvePair(options, sharedTransport, context);
  } catch (setupError) {
    await notifyFailure(options, setupError, { context });
    await nextMiddleware();
    return;
  }
  const { trace, traceHeaders } = attachTrace(options, pair, context);
  await runWithLogBrewTrace(trace, async () => {
    const startedAt = nowMs(options);
    const outcome = await runNext(nextMiddleware);
    await finalizeRequest(options, { ...pair, context, startedAt, trace, traceHeaders }, outcome);
    if (outcome.threw) {
      throw outcome.caughtError;
    }
  });
}

/**
 * @param {LogBrewHonoOptions} [options]
 * @returns {MiddlewareHandler}
 */
function logbrewHonoMiddleware(options = {}) {
  if (options.enabled === false) {
    return async (_context, nextMiddleware) => {
      await nextMiddleware();
    };
  }
  const sharedTransport = typeof options.transport === "function" ? undefined : options.transport ?? createNodeFetchTransport(options);
  return async (context, nextMiddleware) => {
    await runMiddleware(options, sharedTransport, { context, nextMiddleware });
  };
}

/**
 * @param {unknown} value
 * @returns {value is LogBrewHonoContext}
 */
function isHonoContext(value) {
  return isObjectLike(value) && isObjectLike(readField(value, "client")) && isObjectLike(readField(value, "transport"));
}

/**
 * @param {LogBrewHonoErrorHandlerOptions} options
 * @param {Transport | undefined} sharedTransport
 * @param {ErrorCall} call
 * @returns {Promise<void>}
 */
async function captureError(options, sharedTransport, { context, error }) {
  const existing = readLogBrewContext(context);
  if (isHonoContext(existing)) {
    recordError(options, error, { client: existing.client, context, trace: existing.trace });
    return;
  }
  try {
    const { client, transport } = resolvePair(options, sharedTransport, context);
    const trace = getActiveLogBrewTrace() ?? createRequestTraceContext(context, options);
    await runWithLogBrewTrace(trace, async () => {
      recordError(options, error, { client, context, trace });
      await releaseClient(client, transport);
    });
  } catch (setupError) {
    await notifyFailure(options, setupError, { context });
  }
}

/**
 * @param {LogBrewHonoErrorHandlerOptions} [options]
 * @returns {ErrorHandler}
 */
function logbrewHonoErrorHandler(options = {}) {
  const sharedTransport = options.enabled === false || typeof options.transport === "function" ? undefined : options.transport ?? createNodeFetchTransport(options);
  return async (error, context) => {
    if (options.enabled !== false) {
      await captureError(options, sharedTransport, { context, error });
    }
    if (typeof options.fallback === "function") {
      return options.fallback(error, context);
    }
    const getResponse = readField(error, "getResponse");
    if (typeof getResponse === "function") {
      /** @type {unknown} */
      const response = Reflect.apply(getResponse, error, []);
      if (response instanceof Response) {
        return response;
      }
    }
    return new Response("Internal Server Error", { status: SERVER_ERROR });
  };
}

/**
 * @param {LogBrewHonoLoggerOptions} [options]
 * @returns {(message: string, ...rest: readonly string[]) => void}
 */
function createLogBrewHonoLogger(options = {}) {
  return (message, ...rest) => {
    if (typeof options.forward === "function") {
      options.forward(message, ...rest);
    }
    if (options.enabled === false) {
      return;
    }
    const trace = getActiveLogBrewTrace();
    const client = options.client ?? (trace === undefined ? undefined : traceClients.get(trace));
    const text = stripAnsi([message, ...rest].filter((part) => part !== "").join(" "));
    if (client !== undefined && text !== "") {
      /** @type {LogBrewLogInput} */
      const record = { level: options.level ?? "info", logger: options.logger ?? "hono", message: text };
      captureLogBrewLog(client, record);
    }
  };
}

const logbrewMiddleware = logbrewHonoMiddleware;
const api = {
  createErrorEvent,
  createLogBrewHonoClient,
  createLogBrewHonoLogger,
  createRequestEvent,
  createRequestMetricEvent,
  getActiveLogBrewTrace,
  logbrewHonoErrorHandler,
  logbrewHonoMiddleware,
  logbrewMiddleware
};

export { createErrorEvent, createLogBrewHonoClient, createRequestEvent, createRequestMetricEvent } from "./events.js";
export { getActiveLogBrewTrace } from "@logbrew/node";
export { createLogBrewHonoLogger, logbrewHonoErrorHandler, logbrewHonoMiddleware, logbrewMiddleware };
export default api;
