const {
  SdkError,
  createIssueAttributesFromError,
  parseTraceparent
} = require("@logbrew/sdk");
const {
  addLogBrewPackageService,
  createLogBrewNodeClient,
  createLogBrewTraceContext,
  createNodeFetchTransport,
  getActiveLogBrewTrace,
  runWithLogBrewTrace,
  setLogBrewRequestSource,
  setLogBrewUser
} = require("@logbrew/node");
const {
  createNextRequestErrorEvent,
  getTraceparentHeader,
  nextDeploymentContext,
  nextRoutePath,
  randomHex,
  readEnvApiKey,
  readEnvServerApiKey
} = require("./request-error-event.cjs");

// Next.js calls onRequestError after a wrapped Route Handler has returned, outside its trace scope,
// and the instrumentation file can load its own copy of this module and of @logbrew/node. A
// process-wide registry keyed by the thrown error hands the route's trace and user to that hook.
const ROUTE_ERRORS = Symbol.for("@logbrew/next.routeErrors");
const routeErrors = globalThis[ROUTE_ERRORS] ??= new WeakMap();

function createLogBrewNextClient({
  apiKey,
  serverApiKey,
  context,
  sdkName = "logbrew-next",
  sdkVersion = "0.1.25",
  maxRetries = 2
} = {}) {
  const authKey = serverApiKey ?? apiKey ?? readEnvServerApiKey() ?? readEnvApiKey();
  if (!authKey) {
    throw new SdkError(
      "configuration_error",
      "createLogBrewNextClient requires serverApiKey, apiKey, LOGBREW_SERVER_API_KEY, or LOGBREW_API_KEY"
    );
  }
  return createLogBrewNodeClient({
    serverApiKey: authKey,
    automaticDelivery: false,
    context: addLogBrewPackageService(nextDeploymentContext(context)),
    sdkName,
    sdkVersion,
    maxRetries
  });
}

function createLogBrewNextRequestErrorHandler(options = {}) {
  const defaultTransport = options.transport === undefined
    ? createNodeFetchTransport(options)
    : undefined;

  return async function logBrewNextRequestErrorHandler(error, request = {}, context = {}) {
    let runtime = { error, request, context };
    try {
      const resolvedClient = resolveRequestErrorClient(options, runtime);
      const client = resolvedClient.client;
      const transport = resolveTransport(options, { ...runtime, client }, defaultTransport);
      runtime = { ...runtime, client, transport };
      const route = routeErrorState(error);
      const trace = route?.trace ?? createLogBrewTraceContext(getTraceparentHeader(request));
      setLogBrewRequestSource(trace, request);
      try {
        setRequestUser(route?.user ?? (typeof options.user === "function" ? options.user(request, context) : undefined), trace);
      } catch (userError) {
        await notifyFailure(options, userError, runtime);
      }
      try {
        const event = typeof options.errorEvent === "function"
          ? options.errorEvent(error, runtime)
          : createNextRequestErrorEvent(error, request, context, options);
        runWithLogBrewTrace(trace, () => client.issue(event.id, event.timestamp, event.attributes));
      } catch (captureError) {
        await notifyFailure(options, captureError, runtime);
      }
      const response = resolvedClient.owned
        ? await client.shutdown(transport)
        : await client.flush(transport);
      await notifyFlush(options, response, runtime);
    } catch (captureError) {
      try {
        await notifyFailure(options, captureError, runtime);
      } catch {
        // Observability callbacks must not replace the application error Next.js is handling.
      }
    }
  };
}

function withLogBrewRouteHandler(handler, options = {}) {
  if (typeof handler !== "function") {
    throw new SdkError("configuration_error", "withLogBrewRouteHandler requires a handler function");
  }

  const defaultTransport = options.transport === undefined
    ? createNodeFetchTransport(options)
    : undefined;

  return async function logBrewRouteHandler(request, context = {}) {
    const { client, owned } = resolveClient(options, request, context);
    const transport = resolveTransport(options, { request, context, client }, defaultTransport);
    const { spanIdFactory } = options;
    const trace = createLogBrewTraceContext(getTraceparentHeader(request), {
      ...(typeof spanIdFactory === "function" ? { spanIdFactory: () => spanIdFactory(request) } : {})
    });
    setLogBrewRequestSource(trace, request);
    const route = { trace, user: undefined };
    const helpers = createRouteHelpers(client, transport, route);
    const startedAt = nowMs(options);
    const runtime = { request, context, client, owned, transport, startedAt, trace };

    return runWithLogBrewTrace(trace, async () => {
      try {
        const response = await handler(request, context, helpers);
        ensureResponse(response);
        await captureRouteResponse(options, { ...runtime, response });
        return response;
      } catch (error) {
        const nextStatus = nextResponseStatus(error, options);
        if (nextStatus === undefined) {
          rememberRouteError(error, route);
          await recordRouteError(options, error, runtime);
        }
        // Next.js answers any other thrown error with a 500.
        await captureRouteResponse(options, { ...runtime, response: new Response(null, { status: nextStatus ?? 500 }) });
        throw error;
      }
    });
  };
}

function createRouteRequestEvent(request, response, {
  now = () => new Date().toISOString(),
  durationMs = 0,
  idFactory = defaultRouteRequestId,
  routeTemplate,
  spanIdFactory = defaultSpanIdFactory,
  trace
} = {}) {
  const routePath = routeTemplateOnly(routeTemplate);
  const method = request?.method ?? "GET";
  const statusCode = Number(response?.status ?? 0);
  const id = idFactory(request, response, routePath);
  const routeTrace = trace ?? getActiveLogBrewTrace() ?? createRouteTraceContext(request, response, { spanIdFactory });
  const spanEvent = routeTrace
    ? createTraceparentRouteSpan(routeTrace, {
      durationMs,
      id,
      method,
      now,
      routeTemplate: routePath,
      statusCode
    })
    : undefined;
  if (spanEvent) {
    return spanEvent;
  }

  return {
    id,
    timestamp: now(),
    attributes: {
      message: `${method} ${routePath} ${statusCode}`,
      level: statusCode >= 500 ? "error" : "info",
      logger: "next",
      metadata: {
        framework: "nextjs",
        method,
        routeTemplate: routePath,
        statusCode,
        durationMs
      }
    }
  };
}

function createRouteErrorEvent(error, request, {
  includeErrorStack = false,
  includeSearchParams = false,
  now = () => new Date().toISOString(),
  idFactory = defaultRouteErrorId,
  routeTemplate,
  trace
} = {}) {
  const url = safeUrl(request);
  const routePath = routeTemplateOnly(routeTemplate);
  const method = request?.method ?? "GET";
  const routeTrace = trace ?? getActiveLogBrewTrace();
  return {
    id: idFactory(request, routePath),
    timestamp: now(),
    attributes: createIssueAttributesFromError(error, {
      title: `${method} ${routePath} failed`,
      mechanism: "nextjs.route_handler",
      handled: false,
      source: "nextjs.route_handler",
      includeErrorStack,
      metadata: {
        framework: "nextjs",
        method,
        operation: "http.server",
        routeTemplate: routePath,
        ...(includeSearchParams ? { search: url.search || null } : {}),
        ...traceMetadata(routeTrace)
      }
    })
  };
}

function createRequestMetricEvent(request, response, {
  now = () => new Date().toISOString(),
  durationMs = 0,
  idFactory = defaultRouteMetricId,
  metricName = "http.server.duration",
  routeTemplate
} = {}) {
  const method = request?.method ?? "GET";
  const resolvedRouteTemplate = routeTemplateOnly(routeTemplate);
  const statusCode = Number(response?.status ?? 0);
  return {
    id: idFactory(request, response, resolvedRouteTemplate),
    timestamp: now(),
    attributes: {
      name: metricName,
      description: "Duration of one completed server request.",
      kind: "histogram",
      value: Math.max(0, Number(durationMs)),
      unit: "ms",
      temporality: "delta",
      metadata: {
        framework: "nextjs",
        method,
        routeTemplate: resolvedRouteTemplate,
        statusCode,
        statusCodeClass: statusCodeClass(statusCode)
      }
    }
  };
}

function resolveClient(options, request, context) {
  if (typeof options.client === "function") {
    return { client: options.client({ request, context }), owned: true };
  }
  if (options.client) {
    return { client: options.client, owned: false };
  }
  return { client: createLogBrewNextClient(options), owned: true };
}

function resolveTransport(options, runtime, defaultTransport) {
  if (typeof options.transport === "function") {
    return options.transport(runtime);
  }
  return options.transport ?? defaultTransport;
}

function resolveRequestErrorClient(options, runtime) {
  if (typeof options.client === "function") {
    return { client: options.client(runtime), owned: true };
  }
  if (options.client) {
    return { client: options.client, owned: false };
  }
  return { client: createLogBrewNextClient(options), owned: true };
}

function rememberRouteError(error, route) {
  if ((typeof error === "object" && error !== null) || typeof error === "function") {
    routeErrors.set(error, route);
  }
}

function routeErrorState(error) {
  return (typeof error === "object" && error !== null) || typeof error === "function"
    ? routeErrors.get(error)
    : undefined;
}

// The user hook returns an opaque app-owned ID, or { id, kind }, or nothing for an unknown visitor.
function setRequestUser(user, trace) {
  if (user === undefined || user === null) {
    return;
  }
  if (typeof user === "object") {
    setLogBrewUser(user.id, { kind: user.kind, trace });
  } else {
    setLogBrewUser(user, { trace });
  }
}

function createRouteHelpers(client, transport, route) {
  const { trace } = route;
  return {
    client,
    logbrew: client,
    // Tags every later event of this request, its logs and error issue included, with an opaque app-owned user ID.
    setUser: (id, { kind = "user" } = {}) => {
      const set = setLogBrewUser(id, { kind, trace });
      route.user = { id, kind };
      return set;
    },
    trace,
    previewJson: () => client.previewJson(),
    flush: () => client.flush(transport),
    shutdown: () => client.shutdown(transport)
  };
}

// Next.js answers these thrown digests itself: redirect() and permanentRedirect() with a 3xx, and
// notFound(), forbidden(), and unauthorized() with a 4xx. The redirect destination is never read.
function nextResponseStatus(error, { captureClientErrors }) {
  const digest = typeof error?.digest === "string" ? error.digest : "";
  const redirect = /^NEXT_REDIRECT;(?:push|replace);.*;(30[378]);$/su.exec(digest);
  if (redirect) {
    return Number(redirect[1]);
  }
  if (captureClientErrors === true) {
    return undefined;
  }
  if (digest === "NEXT_NOT_FOUND") {
    return 404;
  }
  const clientError = /^NEXT_HTTP_ERROR_FALLBACK;(4\d\d)$/u.exec(digest);
  return clientError ? Number(clientError[1]) : undefined;
}

function ensureResponse(response) {
  if (!(response instanceof Response)) {
    throw new SdkError("route_handler_error", "Next.js route handler must return a Response");
  }
}

async function notifyFlush(options, flushResponse, context) {
  if (typeof options.onFlush === "function") {
    await options.onFlush(flushResponse, context);
  }
}

async function notifyFailure(options, error, context) {
  if (typeof options.onCaptureError === "function") {
    try {
      await options.onCaptureError(error, context);
    } catch {
      // A capture callback must not change the application's response or error.
    }
  }
}

async function captureRouteResponse(options, runtime) {
  const { request, response, context, client, startedAt, trace } = runtime;
  try {
    const durationMs = (options.captureRequests !== false || options.captureRequestMetrics === true)
      ? routeDurationMs(options, startedAt)
      : 0;
    if (options.captureRequests !== false) {
      recordRouteRequest(options, { request, response, context, client, durationMs, trace });
    }
    if (options.captureRequestMetrics === true) {
      recordRouteMetric(options, { request, response, context, client, durationMs, trace });
    }
  } catch (error) {
    await notifyFailure(options, error, { request, context, client, trace });
  }
  await finalizeRouteCapture(options, runtime);
}

async function finalizeRouteCapture(options, { request, context, client, owned, transport, trace }) {
  try {
    const flushResponse = owned
      ? await client.shutdown(transport)
      : await client.flush(transport);
    await notifyFlush(options, flushResponse, { request, context, client, trace });
  } catch (error) {
    await notifyFailure(options, error, { request, context, client, trace });
  }
}

function recordRouteRequest(options, { request, response, context, client, durationMs, trace }) {
  const event = typeof options.requestEvent === "function"
    ? options.requestEvent(request, response, { client, context, durationMs, request, response, trace })
    : createRouteRequestEvent(request, response, {
      ...options,
      durationMs,
      idFactory: options.requestIdFactory,
      routeTemplate: resolveRouteTemplate(options, request, context),
      trace
    });
  captureRouteRequestEvent(client, event);
}

function recordRouteMetric(options, { request, response, context, client, durationMs, trace }) {
  const routeTemplate = resolveRouteTemplate(options, request, context);
  const event = typeof options.requestMetricEvent === "function"
    ? options.requestMetricEvent(request, response, { client, context, durationMs, request, response, trace })
    : createRequestMetricEvent(request, response, {
      ...options,
      durationMs,
      idFactory: options.metricIdFactory,
      routeTemplate
    });
  captureRouteMetricEvent(client, event);
}

async function recordRouteError(options, error, { request, context, client, trace }) {
  if (options.captureErrors === false) {
    return;
  }
  try {
    const event = typeof options.errorEvent === "function"
      ? options.errorEvent(error, { request, context, client, trace })
      : createRouteErrorEvent(error, request, {
        ...options,
        routeTemplate: resolveRouteTemplate(options, request, context),
        trace
      });
    client.issue(event.id, event.timestamp, event.attributes);
  } catch (captureError) {
    await notifyFailure(options, captureError, { request, context, client, trace });
  }
}

function captureRouteRequestEvent(client, event) {
  if (event.type === "span") {
    client.span(event.id, event.timestamp, event.attributes);
    return;
  }
  client.log(event.id, event.timestamp, event.attributes);
}

function captureRouteMetricEvent(client, event) {
  client.metric(event.id, event.timestamp, event.attributes);
}

function defaultRouteRequestId() {
  return `evt_next_request_${randomHex(8)}`;
}

function defaultSpanIdFactory() {
  return randomHex(8);
}

function defaultRouteErrorId() {
  return `evt_next_error_${randomHex(8)}`;
}

function defaultRouteMetricId() {
  return `evt_next_metric_${randomHex(8)}`;
}

function safeUrl(request) {
  try {
    return new URL(request?.url ?? "http://localhost/");
  } catch {
    return new URL("http://localhost/");
  }
}

function resolveRouteTemplate(options, request, context) {
  const value = typeof options.routeTemplate === "function"
    ? options.routeTemplate(request, context)
    : options.routeTemplate;
  return routeTemplateOnly(value);
}

function routeTemplateOnly(value) {
  return nextRoutePath(value ?? nextMatchedRoute());
}

// Next.js keeps the route that the running request matched, for example /api/orders/[orderId], in
// this store. This package never reads the request path, because a rewrite can serve a path that
// holds identifiers from a route that has no dynamic segment.
function nextMatchedRoute() {
  try {
    return require("next/dist/server/app-render/work-async-storage.external.js").workAsyncStorage.getStore()?.route;
  } catch {
    return undefined;
  }
}

function statusCodeClass(statusCode) {
  if (!Number.isFinite(statusCode) || statusCode <= 0) {
    return "unknown";
  }
  return `${Math.floor(statusCode / 100)}xx`;
}

function createRouteTraceContext(request, response, {
  spanIdFactory = defaultSpanIdFactory
} = {}) {
  const traceparent = getTraceparentHeader(request);
  if (!traceparent) {
    return undefined;
  }

  try {
    const context = parseTraceparent(traceparent);
    const spanId = normalizeSpanId(spanIdFactory(request, response));
    if (!spanId) {
      return undefined;
    }
    return {
      traceId: context.traceId,
      spanId,
      parentSpanId: context.parentSpanId,
      sampled: context.sampled
    };
  } catch {
    return undefined;
  }
}

function normalizeSpanId(value) {
  if (typeof value !== "string") {
    return undefined;
  }
  const spanId = value.toLowerCase();
  if (!/^[0-9a-f]{16}$/u.test(spanId) || spanId === "0000000000000000") {
    return undefined;
  }
  return spanId;
}

function traceMetadata(trace) {
  if (!trace) {
    return {};
  }
  return {
    parentSpanId: trace.parentSpanId,
    sampled: trace.sampled,
    spanId: trace.spanId,
    traceId: trace.traceId
  };
}

function createTraceparentRouteSpan(traceContext, {
  durationMs,
  id,
  method,
  now,
  routeTemplate,
  statusCode
}) {
  if (!traceContext) {
    return undefined;
  }

  return {
    id,
    timestamp: now(),
    type: "span",
    attributes: {
      name: `${method} ${routeTemplate}`,
      traceId: traceContext.traceId,
      spanId: traceContext.spanId,
      parentSpanId: traceContext.parentSpanId,
      status: statusCode >= 500 ? "error" : "ok",
      durationMs,
      metadata: {
        framework: "nextjs",
        method,
        operation: "http.server",
        routeTemplate,
        sampled: traceContext.sampled,
        statusCode
      }
    }
  };
}

function routeDurationMs(options, startedAt) {
  return Math.max(0, Math.round(nowMs(options) - startedAt));
}

function nowMs(options) {
  if (typeof options.nowMs === "function") {
    return options.nowMs();
  }
  return performance.now();
}

module.exports = {
  createLogBrewNextClient,
  createLogBrewNextRequestErrorHandler,
  createNextRequestErrorEvent,
  createRequestMetricEvent,
  createRouteErrorEvent,
  createRouteRequestEvent,
  getActiveLogBrewTrace,
  withLogBrewRouteHandler
};
