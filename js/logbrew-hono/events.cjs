"use strict";

const { createTraceparentRequestSpan, getHeader, getRequestMethod, getRequestPath, getRouteTemplate, getStatusCode, readEnvAuthKey, readField, slugify, statusCodeClass } = require("./internal.cjs");
const { createLogBrewNodeClient, createLogBrewTraceContext, getActiveLogBrewTrace, setLogBrewRequestSource } = require("@logbrew/node");
const { SdkError, createIssueAttributesFromError } = require("@logbrew/sdk");

/**
 * @import { Context } from "hono"
 * @import { LogBrewTraceContext } from "@logbrew/node"
 * @import { LogBrewClient } from "@logbrew/sdk"
 * @import { CreateLogBrewHonoClientConfig, LogBrewHonoContextLike, LogBrewHonoErrorEvent, LogBrewHonoLogRequestEvent, LogBrewHonoRequestMetricEvent, LogBrewHonoSpanRequestEvent } from "./index.cjs"
 */

/**
 * @template HonoContext
 * @typedef {{
 *   readonly durationMs?: number | undefined,
 *   readonly metricName?: string | undefined,
 *   readonly now?: (() => string) | undefined,
 *   readonly routeTemplate?: string | undefined,
 *   readonly spanIdFactory?: ((context: HonoContext) => string) | undefined,
 *   readonly statusCode?: number | undefined,
 *   readonly trace?: Readonly<LogBrewTraceContext> | undefined,
 *   readonly traceIdFactory?: ((context: HonoContext) => string) | undefined
 * }} EventOptions
 */

const DEFAULT_SDK_NAME = "logbrew-hono";
const DEFAULT_SDK_VERSION = "0.1.0";
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_METRIC_NAME = "http.server.duration";
const ZERO = 0;
const MIN_CLIENT_ERROR = 400;
const MIN_SERVER_ERROR = 500;

/**
 * @param {CreateLogBrewHonoClientConfig} [config]
 * @returns {LogBrewClient}
 */
function createLogBrewHonoClient({ apiKey, captureRuntimeContext = true, context, maxRetries = DEFAULT_MAX_RETRIES, sdkName = DEFAULT_SDK_NAME, sdkVersion = DEFAULT_SDK_VERSION, serverApiKey } = {}) {
  const authKey = serverApiKey ?? apiKey ?? readEnvAuthKey();
  if (authKey === undefined || authKey === "") {
    throw new SdkError("configuration_error", "createLogBrewHonoClient requires serverApiKey, apiKey, LOGBREW_SERVER_API_KEY, or LOGBREW_API_KEY");
  }
  return createLogBrewNodeClient({ automaticDelivery: false, captureRuntimeContext, ...(context === undefined ? {} : { context }), maxRetries, sdkName, sdkVersion, serverApiKey: authKey });
}

/**
 * @param {unknown} context
 * @returns {unknown}
 */
function readLogBrewContext(context) {
  const getter = readField(context, "get");
  if (typeof getter === "function") {
    try {
      /** @type {unknown} */
      const value = Reflect.apply(getter, context, ["logbrew"]);
      if (value !== undefined) {
        return value;
      }
    } catch {
      return undefined;
    }
  }
  return readField(readField(context, "var"), "logbrew") ?? readField(context, "logbrew");
}

/**
 * @param {unknown} value
 * @returns {value is LogBrewTraceContext}
 */
function isTraceContext(value) {
  return typeof readField(value, "traceId") === "string" && typeof readField(value, "spanId") === "string";
}

/**
 * @template {LogBrewHonoContextLike} HonoContext
 * @param {HonoContext} context
 * @returns {LogBrewTraceContext | undefined}
 */
function getRequestTraceContext(context) {
  const trace = readField(readLogBrewContext(context), "trace");
  return isTraceContext(trace) ? trace : undefined;
}

/**
 * @template {LogBrewHonoContextLike} HonoContext
 * @param {HonoContext} context
 * @param {EventOptions<HonoContext>} factories
 * @returns {LogBrewTraceContext}
 */
function createRequestTraceContext(context, { spanIdFactory, traceIdFactory }) {
  const trace = createLogBrewTraceContext(getHeader(context, "traceparent"), {
    ...(spanIdFactory === undefined ? {} : { spanIdFactory: () => spanIdFactory(context) }),
    ...(traceIdFactory === undefined ? {} : { traceIdFactory: () => traceIdFactory(context) })
  });
  const req = readField(context, "req");
  setLogBrewRequestSource(trace, readField(req, "raw") ?? req ?? context);
  return trace;
}

/**
 * @template {LogBrewHonoContextLike} [HonoContext=Context]
 * @param {HonoContext} context
 * @param {EventOptions<HonoContext>} [options]
 * @returns {LogBrewHonoSpanRequestEvent}
 */
function createRequestEvent(context, options = {}) {
  const { durationMs = ZERO, now = () => new Date().toISOString(), routeTemplate, statusCode, trace } = options;
  const resolvedStatus = statusCode ?? getStatusCode(context);
  const method = getRequestMethod(context);
  return createTraceparentRequestSpan(
    trace ?? getRequestTraceContext(context) ?? createRequestTraceContext(context, options),
    { durationMs, id: `evt_hono_request_${slugify(`${method}_${getRequestPath(context)}_${String(resolvedStatus)}`)}`, method, now, path: routeTemplate ?? getRouteTemplate(context), statusCode: resolvedStatus }
  );
}

/**
 * @param {number} status
 * @returns {"error" | "info" | "warning"}
 */
function logLevelForStatus(status) {
  if (status >= MIN_SERVER_ERROR) {
    return "error";
  }
  return status >= MIN_CLIENT_ERROR ? "warning" : "info";
}

/**
 * @template {LogBrewHonoContextLike} [HonoContext=Context]
 * @param {HonoContext} context
 * @param {EventOptions<HonoContext>} [options]
 * @returns {LogBrewHonoLogRequestEvent}
 */
function createRequestLogEvent(context, options = {}) {
  const { durationMs = ZERO, now = () => new Date().toISOString(), routeTemplate, statusCode, trace } = options;
  const method = getRequestMethod(context);
  const resolvedStatus = statusCode ?? getStatusCode(context);
  const resolvedRoute = routeTemplate ?? getRouteTemplate(context);
  const traceContext = trace ?? getRequestTraceContext(context) ?? getActiveLogBrewTrace();
  return {
    attributes: {
      level: logLevelForStatus(resolvedStatus),
      logger: "hono",
      message: `${method} ${resolvedRoute} ${String(resolvedStatus)}`,
      metadata: { durationMs, framework: "hono", method, path: getRequestPath(context), routeTemplate: resolvedRoute, ...(traceContext === undefined ? {} : { spanId: traceContext.spanId }), statusCode: resolvedStatus, ...(traceContext === undefined ? {} : { traceId: traceContext.traceId }) }
    },
    id: `evt_hono_log_${slugify(`${method}_${getRequestPath(context)}_${String(resolvedStatus)}`)}`,
    timestamp: now(),
    type: "log"
  };
}

/**
 * @template {LogBrewHonoContextLike} [HonoContext=Context]
 * @param {unknown} error
 * @param {HonoContext} context
 * @param {EventOptions<HonoContext>} [options]
 * @returns {LogBrewHonoErrorEvent}
 */
function createErrorEvent(error, context, options = {}) {
  const { now = () => new Date().toISOString(), routeTemplate, trace } = options;
  const method = getRequestMethod(context);
  const resolvedRoute = routeTemplate ?? getRouteTemplate(context);
  const traceContext = trace ?? getRequestTraceContext(context) ?? getActiveLogBrewTrace();
  const message = error instanceof Error ? error.message : String(error);
  return {
    attributes: createIssueAttributesFromError(error, {
      handled: false,
      mechanism: "hono.onError",
      metadata: { framework: "hono", method, path: getRequestPath(context), routeTemplate: resolvedRoute },
      source: "hono.onError",
      title: `${method} ${resolvedRoute} failed`,
      ...(traceContext === undefined ? {} : { trace: traceContext })
    }),
    id: `evt_hono_error_${slugify(`${method}_${getRequestPath(context)}_${message}`)}`,
    timestamp: now()
  };
}

/**
 * @template {LogBrewHonoContextLike} [HonoContext=Context]
 * @param {HonoContext} context
 * @param {EventOptions<HonoContext>} [options]
 * @returns {LogBrewHonoRequestMetricEvent}
 */
function createRequestMetricEvent(context, options = {}) {
  const { durationMs = ZERO, metricName = DEFAULT_METRIC_NAME, now = () => new Date().toISOString(), routeTemplate, statusCode } = options;
  const resolvedStatus = statusCode ?? getStatusCode(context);
  const resolvedRoute = routeTemplate ?? getRouteTemplate(context);
  const method = getRequestMethod(context);
  return {
    attributes: {
      description: "Duration of one completed server request.",
      kind: "histogram",
      metadata: { framework: "hono", method, routeTemplate: resolvedRoute, statusCode: resolvedStatus, statusCodeClass: statusCodeClass(resolvedStatus) },
      name: metricName,
      temporality: "delta",
      unit: "ms",
      value: durationMs
    },
    id: `evt_hono_metric_${slugify(`${method}_${resolvedRoute}_${String(resolvedStatus)}`)}`,
    timestamp: now()
  };
}

module.exports = { createErrorEvent, createLogBrewHonoClient, createRequestEvent, createRequestLogEvent, createRequestMetricEvent, createRequestTraceContext, readLogBrewContext };
