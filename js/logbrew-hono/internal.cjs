"use strict";

const { matchedRoutes } = require("hono/route");
const { createTraceContextHeaders, createTracestate, parseTracestate } = require("@logbrew/sdk");

/**
 * @import { LogBrewTraceContext } from "@logbrew/node"
 * @import { LogBrewHonoContextLike, LogBrewHonoSpanRequestEvent, LogBrewHonoTraceHeaders } from "./index.cjs"
 * @typedef {{ readonly durationMs: number, readonly id: string, readonly method: string, readonly now: () => string, readonly path: string, readonly statusCode: number }} RequestSpanFields
 */

const ZERO = 0;
const STEP = 1;
const ESCAPE_PREFIX = 2;
const MIN_STATUS = 100;
const MAX_STATUS = 999;
const MIN_CLIENT_ERROR = 400;
const MIN_SERVER_ERROR = 500;
const STATUS_BUCKET = 100;
const ESCAPE_CODE = 27;
const OPEN_BRACKET_CODE = 91;
const SGR_END_CODE = 109;
const DIGIT_ZERO_CODE = 48;
const DIGIT_NINE_CODE = 57;
const LOWER_A_CODE = 97;
const LOWER_Z_CODE = 122;

/**
 * @param {unknown} value
 * @returns {value is Readonly<Record<string, unknown>>}
 */
function isObjectLike(value) {
  return typeof value === "object" && value !== null;
}

/**
 * @param {unknown} value
 * @returns {value is readonly unknown[]}
 */
function isList(value) {
  return Array.isArray(value);
}

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {unknown}
 */
function readField(value, name) {
  return isObjectLike(value) ? value[name] : undefined;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function pathOnly(value) {
  const raw = typeof value === "string" ? value : String(value);
  try {
    return new URL(raw, "http://localhost").pathname || "/";
  } catch {
    const [part = ""] = raw.split("?");
    return part || "/";
  }
}

/**
 * @param {readonly unknown[]} routes
 * @param {boolean} specificOnly
 * @returns {string | undefined}
 */
function pickRoute(routes, specificOnly) {
  for (let index = routes.length - STEP; index >= ZERO; index -= STEP) {
    const route = routes[index];
    const path = readField(route, "path");
    if (typeof path === "string" && path !== "") {
      if (specificOnly && readField(route, "method") !== "ALL") {
        return path;
      }
      if (!specificOnly && path !== "*" && path !== "/*" && !path.endsWith("/*")) {
        return path;
      }
    }
  }
  return undefined;
}

/**
 * @param {LogBrewHonoContextLike} context
 * @returns {string}
 */
function getRequestMethod(context) {
  const method = readField(readField(context, "req"), "method") ?? readField(context, "method");
  return typeof method === "string" && method !== "" ? method.toUpperCase() : "GET";
}

/**
 * @param {LogBrewHonoContextLike} context
 * @returns {string}
 */
function getRequestPath(context) {
  const req = readField(context, "req");
  return pathOnly(readField(req, "path") ?? readField(req, "url") ?? readField(context, "path") ?? readField(context, "url") ?? "/");
}

/**
 * @param {LogBrewHonoContextLike} context
 * @returns {string}
 */
function fallbackRouteTemplate(context) {
  const routePath = readField(readField(context, "req"), "routePath") ?? readField(context, "routePath");
  return typeof routePath === "string" && routePath !== "" && routePath !== "*" && routePath !== "/*" ? pathOnly(routePath) : getRequestPath(context);
}

/**
 * @param {LogBrewHonoContextLike} context
 * @returns {string}
 */
function getRouteTemplate(context) {
  try {
    /** @type {unknown} */
    const rawRoutes = Reflect.apply(matchedRoutes, undefined, [context]);
    const routes = isList(rawRoutes) ? rawRoutes : [];
    const matched = pickRoute(routes, true) ?? pickRoute(routes, false);
    return matched === undefined ? fallbackRouteTemplate(context) : pathOnly(matched);
  } catch {
    return fallbackRouteTemplate(context);
  }
}

/**
 * @param {unknown} context
 * @param {number} [fallback]
 * @returns {number}
 */
function getStatusCode(context, fallback = ZERO) {
  const status = readField(context, "finalized") === false ? undefined : readField(readField(context, "res"), "status") ?? readField(context, "statusCode");
  return typeof status === "number" && Number.isInteger(status) && status >= MIN_STATUS && status <= MAX_STATUS ? status : fallback;
}

/**
 * @param {unknown} headers
 * @param {string} name
 * @returns {string | undefined}
 */
function readHeaderRecord(headers, name) {
  const getter = readField(headers, "get");
  if (typeof getter === "function") {
    /** @type {unknown} */
    const value = Reflect.apply(getter, headers, [name]);
    return typeof value === "string" ? value : undefined;
  }
  const direct = readField(headers, name) ?? readField(headers, name.toLowerCase());
  const first = isList(direct) ? direct[ZERO] : direct;
  return typeof first === "string" ? first : undefined;
}

/**
 * @param {unknown} context
 * @param {string} name
 * @returns {string | undefined}
 */
function getHeader(context, name) {
  const req = readField(context, "req");
  const headerFn = readField(req, "header");
  if (typeof headerFn === "function") {
    /** @type {unknown} */
    const value = Reflect.apply(headerFn, req, [name]);
    if (typeof value === "string") {
      return value;
    }
  }
  return readHeaderRecord(readField(readField(req, "raw"), "headers"), name) ?? readHeaderRecord(readField(req, "headers") ?? readField(context, "headers"), name);
}

/**
 * @param {unknown} raw
 * @returns {string | undefined}
 */
function normalizeTracestate(raw) {
  if (typeof raw !== "string" || raw.trim() === "") {
    return undefined;
  }
  try {
    const entries = parseTracestate(raw);
    return entries.length === ZERO ? undefined : createTracestate(entries);
  } catch {
    return undefined;
  }
}

/**
 * @param {Readonly<LogBrewTraceContext>} trace
 * @param {string | undefined} tracestate
 * @returns {LogBrewHonoTraceHeaders}
 */
function createOutgoingTraceHeaders(trace, tracestate) {
  const headers = createTraceContextHeaders({ spanId: trace.spanId, traceFlags: trace.sampled ? "01" : "00", traceId: trace.traceId, ...(tracestate === undefined ? {} : { tracestate }) });
  return { traceparent: headers.traceparent, ...(headers.tracestate === undefined ? {} : { tracestate: headers.tracestate }) };
}

/**
 * @param {string} character
 * @returns {boolean}
 */
function isAsciiSlugChar(character) {
  const code = character.codePointAt(ZERO) ?? ZERO;
  return (code >= DIGIT_ZERO_CODE && code <= DIGIT_NINE_CODE) || (code >= LOWER_A_CODE && code <= LOWER_Z_CODE);
}

/**
 * @param {string} value
 * @returns {string}
 */
function slugify(value) {
  let output = "";
  let separator = "";
  for (const character of value.toLowerCase()) {
    if (isAsciiSlugChar(character)) {
      output += `${separator}${character}`;
      separator = "";
    } else if (output !== "") {
      separator = "_";
    }
  }
  return output || "event";
}

/**
 * @param {string} value
 * @param {number} index
 * @returns {number}
 */
function skipAnsi(value, index) {
  let end = index + ESCAPE_PREFIX;
  while (end < value.length && value.codePointAt(end) !== SGR_END_CODE) {
    end += STEP;
  }
  return end < value.length ? end + STEP : value.length;
}

/**
 * @param {string} value
 * @returns {string}
 */
function stripAnsi(value) {
  let output = "";
  let index = ZERO;
  while (index < value.length) {
    if (value.codePointAt(index) === ESCAPE_CODE && value.codePointAt(index + STEP) === OPEN_BRACKET_CODE) {
      index = skipAnsi(value, index);
    } else {
      output += value[index] ?? "";
      index += STEP;
    }
  }
  return output.trim();
}

/**
 * @param {unknown} error
 * @returns {number | undefined}
 */
function readErrorStatus(error) {
  const status = readField(error, "status") ?? readField(error, "statusCode");
  return typeof status === "number" && Number.isInteger(status) && status >= MIN_STATUS && status <= MAX_STATUS ? status : undefined;
}

/**
 * @param {unknown} error
 * @returns {boolean}
 */
function isClientError(error) {
  const status = readErrorStatus(error);
  return status !== undefined && status >= MIN_CLIENT_ERROR && status < MIN_SERVER_ERROR;
}

/**
 * @param {number} statusCode
 * @returns {string}
 */
function statusCodeClass(statusCode) {
  return !Number.isInteger(statusCode) || statusCode < MIN_STATUS || statusCode > MAX_STATUS ? "unknown" : `${String(Math.floor(statusCode / STATUS_BUCKET))}xx`;
}

/**
 * @param {Readonly<LogBrewTraceContext>} trace
 * @param {RequestSpanFields} fields
 * @returns {LogBrewHonoSpanRequestEvent}
 */
function createTraceparentRequestSpan(trace, { durationMs, id, method, now, path, statusCode }) {
  const endTimestamp = now();
  const start = durationMs > ZERO ? new Date(Date.parse(endTimestamp) - durationMs) : undefined;
  const timestamp = start !== undefined && !Number.isNaN(start.getTime()) ? start.toISOString() : endTimestamp;
  return {
    attributes: {
      durationMs,
      metadata: { framework: "hono", method, path, sampled: trace.sampled, statusCode },
      name: `${method} ${path}`,
      ...(trace.parentSpanId === undefined ? {} : { parentSpanId: trace.parentSpanId }),
      spanId: trace.spanId,
      status: statusCode >= MIN_SERVER_ERROR ? "error" : "ok",
      traceId: trace.traceId
    },
    id,
    timestamp,
    type: "span"
  };
}

/**
 * @returns {string | undefined}
 */
function readEnvAuthKey() {
  return process.env["LOGBREW_SERVER_API_KEY"] ?? process.env["LOGBREW_API_KEY"];
}

module.exports = { createOutgoingTraceHeaders, createTraceparentRequestSpan, getHeader, getRequestMethod, getRequestPath, getRouteTemplate, getStatusCode, isClientError, isList, isObjectLike, normalizeTracestate, readEnvAuthKey, readErrorStatus, readField, slugify, statusCodeClass, stripAnsi };
