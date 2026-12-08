"use strict";

const { createIssueAttributesFromError } = require("@logbrew/sdk");
const { createAutomaticEventId } = require("./automatic-event-id.cjs");
const { applyFunction, isTruthy, readMember, readOptionalMember, templateText } = require("./internal.cjs");
const {
  createLogBrewTraceContext,
  defaultSpanIdFactory,
  defaultTraceIdFactory,
  getActiveLogBrewTrace,
  setLogBrewRequestSource
} = require("./active-trace.cjs");
const { requestRoute } = require("./route-template.cjs");
const { slugify, spanStartTimestamp } = require("./span-support.cjs");

/**
 * @import { LogBrewTraceContext } from "./index.cjs"
 */

/**
 * @typedef {Readonly<{
 *   durationMs?: unknown,
 *   idFactory?: unknown,
 *   now?: unknown,
 *   routeTemplateFactory?: unknown,
 *   spanIdFactory?: unknown,
 *   trace?: LogBrewTraceContext | undefined,
 *   traceIdFactory?: unknown
 * }>} RequestEventOptions
 * @typedef {Readonly<{
 *   idFactory?: unknown,
 *   now?: unknown,
 *   routeTemplateFactory?: unknown,
 *   trace?: LogBrewTraceContext | undefined
 * }>} ErrorEventOptions
 * @typedef {Readonly<{
 *   durationMs?: unknown,
 *   metricName?: unknown,
 *   now?: unknown,
 *   routeTemplateFactory?: unknown
 * }>} RequestMetricEventOptions
 * @typedef {Readonly<{ spanIdFactory?: unknown, traceIdFactory?: unknown }>} RequestTraceOptions
 * @typedef {Readonly<{
 *   durationMs: unknown,
 *   id: unknown,
 *   method: unknown,
 *   now: unknown,
 *   path: string,
 *   responseCompleted: boolean,
 *   route: string,
 *   statusCode: number,
 *   template: string | undefined
 * }>} RequestSpanFields
 */

const NO_STATUS = 0;
const SERVER_ERROR_STATUS = 500;
const FIRST_VALUE = 0;
const NO_DURATION = 0;
const STATUS_CLASS_SIZE = 100;

/**
 * @returns {string}
 */
function currentTimestamp() {
  return new Date().toISOString();
}

/**
 * @param {unknown} factory
 * @param {string} name
 * @param {readonly unknown[]} args
 * @returns {unknown}
 */
function callHook(factory, name, args) {
  if (typeof factory !== "function") {
    throw new TypeError(`${name} is not a function`);
  }
  return applyFunction(factory, undefined, args);
}

/**
 * @param {unknown} req
 * @returns {unknown}
 */
function getRequestTraceContext(req) {
  return readOptionalMember(readMember(req, "logbrew"), "trace");
}

/**
 * @param {unknown} req
 * @returns {unknown}
 */
function getTraceparentHeader(req) {
  const value = readOptionalMember(readMember(req, "headers"), "traceparent");
  if (Array.isArray(value)) {
    /** @type {readonly unknown[]} */
    const values = value;
    return values[FIRST_VALUE];
  }
  return typeof value === "string" ? value : undefined;
}

/**
 * @param {unknown} req
 * @param {unknown} res
 * @param {RequestTraceOptions} [options]
 * @returns {LogBrewTraceContext}
 */
function createRequestTraceContext(req, res, {
  spanIdFactory = defaultSpanIdFactory,
  traceIdFactory = defaultTraceIdFactory
} = {}) {
  const trace = createLogBrewTraceContext(getTraceparentHeader(req), {
    spanIdFactory: () => callHook(spanIdFactory, "spanIdFactory", [req, res]),
    traceIdFactory: () => callHook(traceIdFactory, "traceIdFactory", [req, res])
  });
  setLogBrewRequestSource(trace, req);
  return trace;
}

/**
 * @param {unknown} req
 * @param {unknown} res
 * @returns {string}
 */
function defaultRequestEventId(req, res) {
  const method = templateText(readMember(req, "method") ?? "GET");
  const { route } = requestRoute(req, undefined);
  const statusCode = templateText(readMember(res, "statusCode") ?? NO_STATUS);
  return createAutomaticEventId("evt_node_request", slugify(`${method}_${route}_${statusCode}`));
}

/**
 * @param {unknown} error
 * @param {unknown} req
 * @returns {string}
 */
function defaultErrorEventId(_error, req) {
  const method = templateText(readMember(req, "method") ?? "GET");
  return createAutomaticEventId("evt_node_error", slugify(`${method}_${requestRoute(req, undefined).route}`));
}

/**
 * @param {unknown} traceContext
 * @param {RequestSpanFields} fields
 * @returns {Readonly<Record<string, unknown>>}
 */
function createTraceparentRequestSpan(traceContext, { durationMs, id, method, now, path, route, statusCode, responseCompleted, template }) {
  return {
    id,
    timestamp: spanStartTimestamp(callHook(now, "now", []), durationMs),
    type: "span",

    attributes: {
      name: `${templateText(method)} ${route}`,

      traceId: readMember(traceContext, "traceId"),

      spanId: readMember(traceContext, "spanId"),

      parentSpanId: readMember(traceContext, "parentSpanId"),
      status: statusCode >= SERVER_ERROR_STATUS || !responseCompleted ? "error" : "ok",

      durationMs,
      metadata: {
        framework: "node:http",
        "http.request.method": method,
        "http.response.status_code": statusCode,
        ...(template === undefined ? {} : { "http.route": template }),
        method,
        path,
        sampled: readMember(traceContext, "sampled"),
        statusCode,
        "url.path": path,
        ...(responseCompleted ? {} : { responseCompleted: false })
      }
    }
  };
}

/**
 * @param {unknown} req
 * @param {unknown} res
 * @param {RequestEventOptions} [options]
 * @returns {Readonly<Record<string, unknown>>}
 */
function createHttpRequestEvent(req, res, {
  now = currentTimestamp,
  durationMs = NO_DURATION,
  idFactory = defaultRequestEventId,
  routeTemplateFactory,
  spanIdFactory = defaultSpanIdFactory,
  traceIdFactory = defaultTraceIdFactory,
  trace
} = {}) {
  const method = readMember(req, "method") ?? "GET";
  const { path, route, template } = requestRoute(req, routeTemplateFactory);
  const statusCode = Number(readMember(res, "statusCode") ?? NO_STATUS);
  const id = callHook(idFactory, "idFactory", [req, res]);
  const traceContext = trace ?? getRequestTraceContext(req) ?? createRequestTraceContext(req, res, { spanIdFactory, traceIdFactory });
  const responseCompleted = readMember(req, "aborted") !== true &&
    !(readMember(res, "destroyed") === true && readMember(res, "writableFinished") === false);
  return createTraceparentRequestSpan(traceContext, { durationMs, id, method, now, path, responseCompleted, route, statusCode, template });
}

/**
 * @param {number} statusCode
 * @returns {string}
 */
function statusCodeClass(statusCode) {
  return Number.isFinite(statusCode) && statusCode > NO_STATUS
    ? `${String(Math.floor(statusCode / STATUS_CLASS_SIZE))}xx`
    : "unknown";
}

/**
 * @param {unknown} req
 * @param {unknown} res
 * @param {RequestMetricEventOptions} [options]
 * @returns {Readonly<Record<string, unknown>>}
 */
function createHttpRequestMetricEvent(req, res, {
  now = currentTimestamp,
  durationMs = NO_DURATION,
  metricName = "http.server.duration",
  routeTemplateFactory
} = {}) {
  const method = readMember(req, "method") ?? "GET";
  const { route } = requestRoute(req, routeTemplateFactory);
  const statusCode = Number(readMember(res, "statusCode") ?? NO_STATUS);
  return {
    id: createAutomaticEventId("evt_node_metric", slugify(`${templateText(method)}_${route}_${templateText(statusCode)}`)),
    timestamp: callHook(now, "now", []),
    attributes: {
      name: metricName,
      description: "Duration of one completed server request.",
      kind: "histogram",
      value: Number(durationMs),
      unit: "ms",
      temporality: "delta",
      metadata: {
        framework: "node:http",
        method,
        routeTemplate: route,
        statusCode,
        statusCodeClass: statusCodeClass(statusCode)
      }
    }
  };
}

/**
 * @param {unknown} error
 * @param {unknown} req
 * @param {ErrorEventOptions} [options]
 * @returns {Readonly<Record<string, unknown>>}
 */
function createHttpErrorEvent(error, req, {
  now = currentTimestamp,
  idFactory = defaultErrorEventId,
  routeTemplateFactory,
  trace
} = {}) {
  const method = readMember(req, "method") ?? "GET";
  const { path, route } = requestRoute(req, routeTemplateFactory);
  const traceContext = trace ?? getRequestTraceContext(req) ?? getActiveLogBrewTrace();
  return {
    id: callHook(idFactory, "idFactory", [error, req]),
    timestamp: callHook(now, "now", []),
    attributes: createIssueAttributesFromError(error, {
      title: `${templateText(method)} ${route} failed`,
      mechanism: "node.http",
      handled: false,
      source: "node.http",
      ...(isTruthy(traceContext) ? { trace: traceContext } : {}),
      metadata: { method, path }
    })
  };
}

module.exports = {
  createHttpErrorEvent,
  createHttpRequestEvent,
  createHttpRequestMetricEvent,
  createRequestTraceContext,
  getRequestTraceContext
};
