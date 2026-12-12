/* @ts-self-types="./middleware.d.ts" */
import { createLogBrewNodeClient, createLogBrewTraceContext, createNodeFetchTransport, runWithLogBrewTrace, setLogBrewRequestSource } from "@logbrew/node";
import { createIssueAttributesFromError } from "@logbrew/sdk";

/**
 * @import { LogBrewTraceContext } from "@logbrew/node"
 * @import { LogBrewClient, Transport } from "@logbrew/sdk"
 * @import { LogBrewAstroMiddleware, LogBrewAstroMiddlewareOptions, LogBrewAstroRequestContext } from "./middleware.js"
 * @typedef {{ readonly client: LogBrewClient, readonly flushOnRequest: boolean, readonly transport: Transport }} Delivery
 * @typedef {{
 *   readonly method: string,
 *   readonly route: string,
 *   readonly startedAt: number,
 *   readonly timestamp: string,
 *   readonly trace: LogBrewTraceContext
 * }} Capture
 */

const SERVER_ERROR = 500;

/**
 * @param {LogBrewAstroMiddlewareOptions} options
 * @returns {Delivery | undefined}
 */
function createDelivery(options) {
  const { flushOnRequest = false, transport = createNodeFetchTransport(options), ...clientOptions } = options;
  try {
    const client = createLogBrewNodeClient({ sdkName: "logbrew-astro", sdkVersion: "0.1.1", ...clientOptions, transport });
    return { client, flushOnRequest, transport };
  } catch {
    return undefined;
  }
}

/**
 * @param {LogBrewAstroRequestContext} context
 * @returns {Capture}
 */
function startCapture(context) {
  const { headers } = context.request;
  const trace = createLogBrewTraceContext(headers.get("traceparent") ?? undefined);
  setLogBrewRequestSource(trace, { headers, url: `${context.url.pathname}${context.url.search}` });
  return {
    method: context.request.method,
    route: context.routePattern,
    startedAt: performance.now(),
    timestamp: new Date().toISOString(),
    trace
  };
}

/**
 * @param {LogBrewClient} client
 * @param {Capture} capture
 * @param {unknown} error
 * @returns {void}
 */
function recordError(client, { method, route, trace }, error) {
  client.issue(`evt_astro_error_${trace.spanId}`, new Date().toISOString(), createIssueAttributesFromError(error, {
    handled: false,
    mechanism: "astro.middleware",
    metadata: { framework: "astro", method, routeTemplate: route },
    source: "astro.middleware",
    title: `${method} ${route} failed`,
    trace
  }));
}

/**
 * @param {LogBrewClient} client
 * @param {Capture} capture
 * @param {number} statusCode
 * @returns {void}
 */
function recordRequest(client, { method, route, startedAt, timestamp, trace }, statusCode) {
  const durationMs = performance.now() - startedAt;
  const metadata = { framework: "astro", method, routeTemplate: route, statusCode };
  client.span(`evt_astro_request_${trace.spanId}`, timestamp, {
    durationMs,
    metadata: { ...metadata, sampled: trace.sampled },
    name: `${method} ${route}`,
    ...(trace.parentSpanId === undefined ? {} : { parentSpanId: trace.parentSpanId }),
    spanId: trace.spanId,
    status: statusCode >= SERVER_ERROR ? "error" : "ok",
    traceId: trace.traceId
  });
  client.metric(`evt_astro_request_metric_${trace.spanId}`, timestamp, {
    description: "Duration of one completed server request.",
    kind: "histogram",
    metadata,
    name: "http.server.duration",
    temporality: "delta",
    unit: "ms",
    value: durationMs
  });
}

/**
 * @param {Delivery} delivery
 * @returns {Promise<boolean>}
 */
async function deliver({ client, flushOnRequest, transport }) {
  try {
    if (flushOnRequest) {
      await client.flush(transport);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {Delivery} delivery
 * @param {Capture} capture
 * @param {() => Promise<Response>} render
 * @returns {Promise<Response>}
 */
async function captureRequest(delivery, capture, render) {
  let statusCode = SERVER_ERROR;
  try {
    const response = await render();
    statusCode = response.status;
    return response;
  } catch (error) {
    recordError(delivery.client, capture, error);
    throw error;
  } finally {
    recordRequest(delivery.client, capture, statusCode);
    await deliver(delivery);
  }
}

/**
 * @param {LogBrewAstroMiddlewareOptions} [options]
 * @returns {LogBrewAstroMiddleware}
 */
function logbrewMiddleware(options = {}) {
  /** @type {{ delivery: Delivery | undefined, started: boolean }} */
  const state = { delivery: undefined, started: false };
  return async function onRequest(context, render) {
    if (!context.isPrerendered && !state.started) {
      state.started = true;
      state.delivery = createDelivery(options);
    }
    const { delivery } = state;
    if (context.isPrerendered || delivery === undefined) {
      return render();
    }
    const capture = startCapture(context);
    return runWithLogBrewTrace(capture.trace, async () => captureRequest(delivery, capture, render));
  };
}

export { logbrewMiddleware };
