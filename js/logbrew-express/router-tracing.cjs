"use strict";

const diagnosticsChannel = require("node:diagnostics_channel");
const {
  isClientError,
  isObjectLike,
  nowMs,
  randomHex,
  readField,
  slugify,
  spanStartTimestamp
} = require("./internal.cjs");

/**
 * @import { LogBrewTraceContext } from "@logbrew/node"
 * @import { LogBrewClient } from "@logbrew/sdk"
 * @import { LogBrewExpressOptions } from "./index.cjs"
 * @typedef {Readonly<Record<string, unknown>>} Traced
 * @typedef {{ readonly label: string, readonly type: string }} HandlerKind
 * @typedef {{
 *   readonly client: LogBrewClient,
 *   readonly isOpen: () => boolean,
 *   readonly options: LogBrewExpressOptions,
 *   readonly trace: Readonly<LogBrewTraceContext>
 * }} HandlerSpanTarget
 * @typedef {{ readonly kind: HandlerKind, readonly req: Traced, readonly routeTemplate: string | undefined }} HandlerStart
 * @typedef {{
 *   readonly kind: HandlerKind,
 *   readonly name: string,
 *   readonly routeTemplate: string | undefined,
 *   readonly startedAt: number,
 *   readonly target: HandlerSpanTarget
 * }} OpenHandler
 * @typedef {{ readonly route: unknown, readonly template: string | undefined }} MatchedRoute
 */

const ROUTER_CHANNEL = "express.router.request";
const ROOT = "";
const SEPARATOR = "/";
const TRAILING_SLASHES = /\/+$/u;
const VARIABLE_DEPTH = /[*\\{}]/u;
const ANONYMOUS = "<anonymous>";
const FIRST_PART = 0;
const NONE = 0;
const SPAN_STEP = 1;
const MAX_HANDLER_SPANS = 32;
const ID_BYTES = 8;
/** @type {Readonly<Record<"error" | "middleware" | "route", HandlerKind>>} */
const HANDLER_KINDS = Object.freeze({
  error: { label: "error handler", type: "error_handler" },
  middleware: { label: "middleware", type: "middleware" },
  route: { label: "request handler", type: "request_handler" }
});

/** @type {WeakMap<object, Map<string, string | undefined>>} */
const requestMounts = new WeakMap();
/** @type {WeakMap<object, MatchedRoute>} */
const matchedRoutes = new WeakMap();
/** @type {WeakMap<object, HandlerSpanTarget>} */
const spanTargets = new WeakMap();
/** @type {WeakMap<object, number>} */
const spanCounts = new WeakMap();
/** @type {WeakMap<object, OpenHandler>} */
const openHandlers = new WeakMap();
/** @type {unknown[]} */
const routerChannels = [];

/**
 * @param {unknown} pattern
 * @returns {string | undefined}
 */
function declaredPath(pattern) {
  return typeof pattern === "string" && !VARIABLE_DEPTH.test(pattern) ? pattern.replace(TRAILING_SLASHES, "") : undefined;
}

/**
 * @param {string} base
 * @param {string} path
 * @returns {string | undefined}
 */
function parentBase(base, path) {
  const depth = path.split(SEPARATOR).filter((part) => part !== ROOT).length;
  const parts = base.split(SEPARATOR);
  return depth > NONE && parts.length > depth ? parts.slice(FIRST_PART, parts.length - depth).join(SEPARATOR) : undefined;
}

/**
 * @param {Traced} req
 * @param {string} base
 * @returns {string | undefined}
 */
function mountTemplate(req, base) {
  return base === ROOT ? ROOT : requestMounts.get(req)?.get(base);
}

/**
 * @param {Traced} req
 * @returns {Map<string, string | undefined>}
 */
function mountsOf(req) {
  const known = requestMounts.get(req);
  if (known !== undefined) {
    return known;
  }
  /** @type {Map<string, string | undefined>} */
  const created = new Map();
  requestMounts.set(req, created);
  return created;
}

/**
 * @param {Traced} req
 * @param {string} base
 * @param {unknown} pattern
 * @returns {void}
 */
function recordMount(req, base, pattern) {
  const path = declaredPath(pattern);
  if (base === ROOT || path === ROOT) {
    return;
  }
  const parent = path === undefined ? undefined : parentBase(base, path);
  const prefix = parent === undefined ? undefined : mountTemplate(req, parent);
  mountsOf(req).set(base, prefix === undefined || path === undefined ? undefined : `${prefix}${path}`);
}

/**
 * @param {string} mount
 * @param {string} path
 * @returns {string}
 */
function joinTemplate(mount, path) {
  return mount !== ROOT && path === SEPARATOR ? mount : `${mount}${path}`;
}

/**
 * @param {Traced} req
 * @param {string} base
 * @returns {string | undefined}
 */
function recordRoute(req, base) {
  const route = readField(req, "route");
  const path = readField(route, "path");
  const template = typeof path === "string" ? joinTemplate(mountTemplate(req, base) ?? ROOT, path) : undefined;
  matchedRoutes.set(req, { route, template });
  return template;
}

/**
 * @param {Traced} ctx
 * @param {Traced} req
 * @returns {HandlerKind}
 */
function handlerKind(ctx, req) {
  if (ctx["errorHandler"] === true) {
    return HANDLER_KINDS.error;
  }
  const path = readField(readField(req, "route"), "path");
  const pattern = ctx["route"];
  return path === pattern || (Array.isArray(path) && path.includes(pattern)) ? HANDLER_KINDS.route : HANDLER_KINDS.middleware;
}

/**
 * @param {Traced} ctx
 * @param {HandlerStart} start
 * @returns {void}
 */
function openHandler(ctx, start) {
  const target = spanTargets.get(start.req);
  const count = spanCounts.get(start.req) ?? NONE;
  if (target === undefined || count >= MAX_HANDLER_SPANS) {
    return;
  }
  spanCounts.set(start.req, count + SPAN_STEP);
  const { handler } = ctx;
  openHandlers.set(ctx, {
    kind: start.kind,
    name: typeof handler === "function" && handler.name !== ROOT ? handler.name : ANONYMOUS,
    routeTemplate: start.routeTemplate,
    startedAt: nowMs(target.options),
    target
  });
}

/**
 * @param {unknown} ctx
 * @returns {void}
 */
function onHandlerStart(ctx) {
  const req = readField(ctx, "req");
  if (!isObjectLike(ctx) || !isObjectLike(req) || ctx["param"] !== undefined) {
    return;
  }
  const { baseUrl } = req;
  const base = typeof baseUrl === "string" ? baseUrl : ROOT;
  const kind = handlerKind(ctx, req);
  if (kind === HANDLER_KINDS.middleware) {
    recordMount(req, base, ctx["route"]);
  }
  openHandler(ctx, { kind, req, routeTemplate: kind === HANDLER_KINDS.route ? recordRoute(req, base) : undefined });
}

/**
 * @param {OpenHandler} open
 * @param {boolean} failed
 * @returns {void}
 */
function recordHandlerSpan(open, failed) {
  const { kind, name, routeTemplate, startedAt, target } = open;
  if (!target.isOpen()) {
    return;
  }
  const { client, options, trace } = target;
  const durationMs = Math.max(NONE, Math.round(nowMs(options) - startedAt));
  const spanName = `${kind.label} ${kind === HANDLER_KINDS.route ? (routeTemplate ?? name) : name}`;
  const now = options.now?.() ?? new Date().toISOString();
  client.span(`evt_express_handler_${slugify(spanName)}_${randomHex(ID_BYTES)}`, spanStartTimestamp(now, durationMs), {
    durationMs,
    metadata: {
      framework: "express",
      handler: name,
      handlerType: kind.type,
      ...(routeTemplate === undefined ? {} : { routeTemplate }),
      sampled: trace.sampled
    },
    name: spanName,
    parentSpanId: trace.spanId,
    spanId: randomHex(ID_BYTES),
    status: failed ? "error" : "ok",
    traceId: trace.traceId
  });
}

/**
 * @param {unknown} ctx
 * @returns {void}
 */
function closeHandler(ctx) {
  if (!isObjectLike(ctx)) {
    return;
  }
  const open = openHandlers.get(ctx);
  if (open === undefined) {
    return;
  }
  openHandlers.delete(ctx);
  recordHandlerSpan(open, Object.hasOwn(ctx, "error") && !isClientError(ctx["error"]));
}

/**
 * @param {unknown} ctx
 * @returns {void}
 */
function onHandlerEnd(ctx) {
  if (isObjectLike(ctx) && (Object.hasOwn(ctx, "result") || Object.hasOwn(ctx, "error"))) {
    closeHandler(ctx);
  }
}

/**
 * @param {() => void} operation
 * @returns {boolean}
 */
function attempt(operation) {
  try {
    operation();
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {(ctx: unknown) => void} handle
 * @returns {(ctx: unknown) => void}
 */
function guarded(handle) {
  return (ctx) => {
    attempt(() => {
      handle(ctx);
    });
  };
}

/**
 * @returns {void}
 */
function subscribeRouterTracing() {
  if (routerChannels.length > NONE || typeof diagnosticsChannel.tracingChannel !== "function") {
    return;
  }
  const channel = diagnosticsChannel.tracingChannel(ROUTER_CHANNEL);
  channel.start.subscribe(guarded(onHandlerStart));
  channel.end.subscribe(guarded(onHandlerEnd));
  channel.asyncEnd.subscribe(guarded(closeHandler));
  routerChannels.push(channel);
}

/**
 * @param {object} req
 * @param {HandlerSpanTarget} target
 * @returns {void}
 */
function traceHandlerSpans(req, target) {
  if (routerChannels.length > NONE) {
    spanTargets.set(req, target);
  }
}

/**
 * @param {unknown} req
 * @param {unknown} route
 * @returns {string | undefined}
 */
function tracedRouteTemplate(req, route) {
  const matched = isObjectLike(req) ? matchedRoutes.get(req) : undefined;
  return matched !== undefined && matched.route === route ? matched.template : undefined;
}

module.exports = { subscribeRouterTracing, traceHandlerSpans, tracedRouteTemplate };
