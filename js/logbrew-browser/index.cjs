"use strict";

const {
  addBrowserAttributionContext,
  LogBrewClient,
  PRODUCT_ANALYTICS_SCHEMA_VERSION,
  RecordingTransport,
  SdkError,
  TransportError,
  createIssueAttributesFromError,
  createLogBrewSession,
  installBrowserBreadcrumbs,
  isAutomatedBrowser
} = require("@logbrew/sdk");
const { transportResponse } = require("./rate-limit-response.cjs");
const { createAnonymousSubject } = require("./anonymous-subject.cjs");
const { createBeaconTransport } = require("./beacon-transport.cjs");
const { automatedBrowserContexts } = require("./browser-events.cjs");
const { addBrowserRuntimeContext } = require("./runtime-context.cjs");
const {
  captureBrowserFetchSpan,
  createBrowserFetchSpanEvent,
  createLogBrewBrowserFetch,
  installLogBrewBrowserFetchInstrumentation
} = require("./fetch-spans.cjs");
const {
  captureBrowserInteractionTiming,
  captureBrowserInteractionToNextPaint,
  createBrowserInteractionTimingEvent,
  createBrowserInteractionToNextPaintEvent,
  installLogBrewBrowserInteractionTimingInstrumentation
} = require("./interaction-timing.cjs");
const {
  captureBrowserNavigationTiming,
  createBrowserNavigationTimingEvent,
  installLogBrewBrowserNavigationTimingInstrumentation
} = require("./navigation-timing.cjs");
const { installBrowserLifecycleDelivery } = require("./lifecycle-delivery.cjs");
const { markLifecycleTransport } = require("./lifecycle-transport.cjs");
const { createBrowserClientReportStore, createPersistentBrowserTransport } = require("./persistence.cjs");
const {
  captureBrowserResourceTiming,
  createBrowserResourceTimingEvent,
  installLogBrewBrowserResourceTimingInstrumentation
} = require("./resource-timing.cjs");
const {
  browserTraceTelemetryContext,
  createAutomaticBrowserEventId,
  createBrowserTraceContext,
  createBrowserTraceparent,
  optionalBrowserTraceContext
} = require("./trace-context.cjs");
const { createTraceparentFetch, shouldPropagateTraceparent } = require("./traceparent-fetch.cjs");
const {
  captureBrowserWebVital,
  createBrowserWebVitalEvent,
  installLogBrewBrowserWebVitalsInstrumentation
} = require("./web-vitals.cjs");
const {
  captureBrowserXhrSpan,
  createBrowserXhrSpanEvent,
  installLogBrewBrowserXhrInstrumentation
} = require("./xhr-spans.cjs");

const DEFAULT_SDK_NAME = "logbrew-browser";
const CLIENT_REPORT_STORE = Symbol.for("@logbrew/sdk.clientReportStore");
const CONTEXT_PROVIDER = Symbol.for("@logbrew/sdk.contextProvider");
const CONTEXT_SCHEMA_VERSION = 1;
const DEFAULT_SDK_VERSION = "0.1.35";
const DEFAULT_ENDPOINT = "https://api.logbrew.co/v1/events";
const DEFAULT_MAX_KEEPALIVE_BODY_BYTES = 64 * 1024;
const MAX_PRODUCT_ANALYTICS_SURFACE_LENGTH = 256;
const BROWSER_ERROR_SUMMARY = Object.freeze({
  kind: "error",
  message: "Unhandled browser error",
  title: "Browser error"
});
const BROWSER_REJECTION_SUMMARY = Object.freeze({
  kind: "unhandledrejection",
  message: "Unhandled promise rejection",
  title: "Unhandled promise rejection"
});

function createLogBrewBrowserClient({
  apiKey,
  browserNavigator,
  captureRuntimeContext = true,
  clientKey,
  context,
  environment,
  maxBatchBytes = DEFAULT_MAX_KEEPALIVE_BODY_BYTES,
  maxBatchEvents,
  maxQueueBytes,
  maxQueueSize,
  maxRetries = 2,
  onEventDropped,
  release,
  service,
  sdkName = DEFAULT_SDK_NAME,
  sdkVersion = DEFAULT_SDK_VERSION,
  [CLIENT_REPORT_STORE]: clientReportStore,
  [CONTEXT_PROVIDER]: contextProvider
} = {}) {
  const authKey = clientKey ?? apiKey;
  if (!authKey) {
    throw new SdkError("configuration_error", "createLogBrewBrowserClient requires clientKey or apiKey");
  }
  if (typeof captureRuntimeContext !== "boolean") {
    throw new SdkError("configuration_error", "captureRuntimeContext must be a boolean");
  }
  const resource = {
    ...(environment === undefined && release === undefined ? {} : { deployment: { environment, release } }),
    ...(service === undefined ? {} : { service: { name: service } })
  };
  const clientContext = addBrowserRuntimeContext(context, captureRuntimeContext ? browserNavigator : false, resource);
  return LogBrewClient.create({
    apiKey: authKey,
    context: clientContext,
    maxBatchBytes,
    maxBatchEvents,
    maxQueueBytes,
    maxQueueSize,
    maxRetries,
    onEventDropped,
    sdkName,
    sdkVersion,
    [CLIENT_REPORT_STORE]: clientReportStore,
    [CONTEXT_PROVIDER]: contextProvider
  });
}

function createFetchTransport({
  endpoint = DEFAULT_ENDPOINT,
  fetchImpl = defaultFetch(),
  headers = {},
  keepalive = true,
  maxKeepaliveBodyBytes = DEFAULT_MAX_KEEPALIVE_BODY_BYTES
} = {}) {
  if (typeof endpoint !== "string" || endpoint.trim() === "") {
    throw new SdkError("configuration_error", "createFetchTransport requires a non-empty endpoint");
  }
  if (typeof fetchImpl !== "function") {
    throw new SdkError("configuration_error", "createFetchTransport requires fetch");
  }
  validateKeepaliveBodyLimit(maxKeepaliveBodyBytes);

  const transport = {
    async send(apiKey, body) {
      if (keepalive && utf8ByteLength(body) > maxKeepaliveBodyBytes) {
        throw new TransportError(
          "keepalive_body_too_large",
          `keepalive request body exceeds maxKeepaliveBodyBytes (${maxKeepaliveBodyBytes})`,
          false
        );
      }
      try {
        const response = await fetchImpl(endpoint, {
          body,
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
            ...headers
          },
          keepalive,
          method: "POST"
        });
        return await transportResponse(response);
      } catch (error) {
        throw TransportError.network(`fetch failed: ${errorMessage(error)}`);
      }
    }
  };
  return keepalive ? markLifecycleTransport(transport) : transport;
}

function installLogBrewBrowser(options = {}) {
  const browserWindow = options.browserWindow ?? defaultWindow();
  if (!browserWindow || typeof browserWindow.addEventListener !== "function") {
    throw new SdkError("configuration_error", "installLogBrewBrowser requires a browser window");
  }
  if (options.client && options.anonymousSubject !== undefined && options.anonymousSubject !== false) {
    throw new SdkError("configuration_error", "anonymousSubject needs the client that installLogBrewBrowser creates");
  }
  const anonymousSubject = options.client ? undefined : createAnonymousSubject(browserWindow, options.anonymousSubject);
  // A session the app sets in its own context wins.
  const session = options.session === false || options.context?.session !== undefined
    ? undefined
    : createLogBrewSession({ storage: sessionStorageOf(browserWindow) });
  const subjectProvider = options.context?.subject === undefined ? anonymousSubject?.provider : undefined;

  const client = options.client ?? createLogBrewBrowserClient({
    ...options,
    context: options.captureAttribution === false
      ? options.context
      : addBrowserAttributionContext(options.context, browserWindow),
    browserNavigator: options.browserNavigator ?? browserWindow.navigator,
    [CLIENT_REPORT_STORE]: options.persistOffline
      ? createBrowserClientReportStore(sessionStorageOf(browserWindow), options.persistOffline.storageKey)
      : undefined,
    // Runs only for events captured after the context below exists.
    [CONTEXT_PROVIDER]: () => browserEventContext(context.traceContext, session, subjectProvider)
  });
  const transport = createBrowserTransport(options, browserWindow);
  const traceContext = resolveBrowserTraceContext(options);
  let installed = true;
  const uninstallBreadcrumbs = options.breadcrumbs === false
    ? () => undefined
    : installBrowserBreadcrumbs(browserWindow, client, {
      ignoredUrls: [options.endpoint ?? DEFAULT_ENDPOINT]
    });
  const context = createLogBrewBrowserContext(client, transport, browserWindow, () => {
    if (!installed) {
      return;
    }
    installed = false;
    uninstallBreadcrumbs();
    removeListeners(browserWindow, listeners);
    lifecycleDelivery.destroy();
  }, traceContext);
  context.anonymousSubject = anonymousSubject?.controls;
  if (options.captureAutomatedBrowsers !== true && isAutomatedBrowser(options.browserNavigator ?? browserWindow.navigator)) {
    automatedBrowserContexts.add(context);
  }

  const listeners = {
    error: (event) => {
      void captureBrowserError(event, context, options);
    },
    online: () => {
      void replayStoredBatchesThenFlush(context, options);
    },
    rejection: (event) => {
      void captureUnhandledRejection(event, context, options);
    }
  };

  if (options.captureGlobalErrors !== false) {
    browserWindow.addEventListener("error", listeners.error);
  }
  if (options.captureUnhandledRejections !== false) {
    browserWindow.addEventListener("unhandledrejection", listeners.rejection);
  }
  if (options.flushOnOnline !== false) {
    browserWindow.addEventListener("online", listeners.online);
  }
  const lifecycleDelivery = installBrowserLifecycleDelivery({
    browserWindow,
    client,
    flushOnPageHide: options.flushOnPageHide !== false,
    flushOnVisibilityHidden: options.flushOnVisibilityHidden !== false,
    report: (delivery, reason) => reportBrowserLifecycle(context, options, delivery, reason),
    transport
  });
  const flush = context.flush;
  context.flush = async () => {
    const response = await flush();
    lifecycleDelivery.recover();
    return response;
  };
  const shutdown = context.shutdown;
  context.shutdown = async () => {
    lifecycleDelivery.suspend();
    try {
      const response = await shutdown();
      lifecycleDelivery.destroy();
      return response;
    } catch (error) {
      lifecycleDelivery.resume();
      throw error;
    }
  };
  if (options.replayPersistedOnInstall !== false) {
    void replayStoredBrowserBatches(context);
  }
  if (options.capturePageViews !== false) {
    void capturePageView(context, options);
  }

  return context;
}

function installLogBrewBrowserNavigationInstrumentation(context, options = {}) {
  if (!context || typeof context !== "object" || !context.client) {
    throw new SdkError("configuration_error", "installLogBrewBrowserNavigationInstrumentation requires a browser context");
  }
  const browserWindow = options.browserWindow ?? context.browserWindow ?? defaultWindow();
  if (!browserWindow || typeof browserWindow.addEventListener !== "function") {
    throw new SdkError("configuration_error", "installLogBrewBrowserNavigationInstrumentation requires a browser window");
  }

  const includeHash = options.includeHash === true;
  const includeQueryString = options.includeQueryString === true;
  let currentPath = browserPath(browserWindow, { includeHash, includeQueryString });
  let installed = true;
  const history = browserWindow.history;
  const originalPushState = typeof history?.pushState === "function" ? history.pushState : undefined;
  const originalReplaceState = typeof history?.replaceState === "function" ? history.replaceState : undefined;
  let wrappedPushState;
  let wrappedReplaceState;
  const updateCurrentPath = (nextPath) => {
    currentPath = nextPath;
  };
  const popstate = () => {
    captureNavigationPageView(context, browserWindow, currentPath, "popstate", options, updateCurrentPath);
  };

  if (options.captureInitial === true) {
    captureNavigationPageView(context, browserWindow, undefined, "initial", options, updateCurrentPath);
  }

  if (originalPushState) {
    wrappedPushState = function logbrewPushState(...args) {
      const result = Reflect.apply(originalPushState, history, args);
      captureNavigationPageView(context, browserWindow, currentPath, "pushState", options, updateCurrentPath);
      return result;
    };
    history.pushState = wrappedPushState;
  }

  if (originalReplaceState) {
    wrappedReplaceState = function logbrewReplaceState(...args) {
      const result = Reflect.apply(originalReplaceState, history, args);
      captureNavigationPageView(context, browserWindow, currentPath, "replaceState", options, updateCurrentPath);
      return result;
    };
    history.replaceState = wrappedReplaceState;
  }

  browserWindow.addEventListener("popstate", popstate);

  return {
    uninstall() {
      if (!installed) {
        return;
      }
      installed = false;
      browserWindow.removeEventListener?.("popstate", popstate);
      if (wrappedPushState && history.pushState === wrappedPushState) {
        history.pushState = originalPushState;
      }
      if (wrappedReplaceState && history.replaceState === wrappedReplaceState) {
        history.replaceState = originalReplaceState;
      }
    }
  };
}

function createLogBrewBrowserContext(
  client,
  transport,
  browserWindow = defaultWindow(),
  uninstall = () => undefined,
  traceContext
) {
  return {
    browserWindow,
    client,
    flush: () => client.flush(transport),
    logbrew: client,
    previewJson: () => client.previewJson(),
    replayStoredBatches: () => replayStoredBrowserBatches({ client, transport }),
    shutdown: () => client.shutdown(transport),
    traceContext: optionalBrowserTraceContext(traceContext),
    transport,
    uninstall
  };
}

async function capturePageView(context, options = {}) {
  if (automatedBrowserContexts.has(context)) {
    return undefined;
  }
  const eventOptions = eventOptionsWithContext(context, options);
  const event = typeof options.pageViewEvent === "function"
    ? options.pageViewEvent(eventCallbackContext(context))
    : createPageViewEvent(context.browserWindow, eventOptions);

  context.client.span(event.id, event.timestamp, event.attributes);
  recordIssueBreadcrumb(context.client, event, "navigation", "navigation");
  return flushAfterCapture(context, options);
}

function captureBrowserError(error, context, options = {}) {
  return captureBrowserIssue(error, context, options, "errorEvent", errorDetails, BROWSER_ERROR_SUMMARY);
}

function captureUnhandledRejection(rejection, context, options = {}) {
  return captureBrowserIssue(
    rejection,
    context,
    options,
    "rejectionEvent",
    rejectionReason,
    BROWSER_REJECTION_SUMMARY
  );
}

async function captureBrowserIssue(input, context, options, callback, inspect, summary) {
  const eventOptions = eventOptionsWithContext(context, options);
  const details = inspect(input);
  const event = typeof options[callback] === "function"
    ? options[callback](input, eventCallbackContext(context))
    : createBrowserIssueEvent(input, context.browserWindow, eventOptions, details, summary);
  const suppression = await suppressBrowserIssue(event, context, eventOptions, details.message);
  if (suppression) {
    maybePreventDefault(input, options);
    return suppression;
  }

  context.client.issue(event.id, event.timestamp, event.attributes);
  maybePreventDefault(input, options);
  return flushAfterCapture(context, options);
}

async function captureBrowserAction(action, context, options = {}) {
  const eventOptions = eventOptionsWithContext(context, options);
  const event = typeof options.actionEvent === "function"
    ? options.actionEvent(action, eventCallbackContext(context))
    : createBrowserActionEvent(action, context.browserWindow, eventOptions);

  context.client.action(event.id, event.timestamp, event.attributes);
  recordIssueBreadcrumb(context.client, event, "ui.action", "user");
  return flushAfterCapture(context, options);
}

async function captureBrowserNetwork(request, context, options = {}) {
  const eventOptions = eventOptionsWithContext(context, options);
  const event = typeof options.networkEvent === "function"
    ? options.networkEvent(request, eventCallbackContext(context))
    : createBrowserNetworkEvent(request, context.browserWindow, eventOptions);

  context.client.action(event.id, event.timestamp, event.attributes);
  recordIssueBreadcrumb(context.client, event, "http", "http");
  return flushAfterCapture(context, options);
}

function captureNavigationPageView(context, browserWindow, previousPath, navigationType, options, updateCurrentPath) {
  const includeHash = options.includeHash === true;
  const includeQueryString = options.includeQueryString === true;
  const nextPath = browserPath(browserWindow, { includeHash, includeQueryString });
  if (previousPath !== undefined && nextPath === previousPath) {
    return;
  }

  updateCurrentPath(nextPath);
  context.traceContext = createBrowserTraceContext({
    randomValues: options.randomValues,
    sampled: options.sampled,
    traceFlags: options.traceFlags
  });
  const navigationMetadata = compactMetadata({
    navigationType,
    previousPath,
    routeChange: true
  });
  const captureOptions = {
    ...options,
    metadata: mergeMetadata(options.metadata, navigationMetadata),
    traceContext: context.traceContext
  };
  try {
    void capturePageView(context, captureOptions);
  } catch (error) {
    if (typeof options.onCaptureError === "function") {
      void options.onCaptureError(error, context, { reason: "capture" });
    }
    if (options.raiseCaptureErrors === true) {
      throw error;
    }
  }
}

function createPageViewEvent(browserWindow = defaultWindow(), {
  idFactory = defaultPageViewEventId,
  includeDocumentTitle = false,
  includeHash = false,
  includeQueryString = false,
  includeUserAgent = false,
  metadata,
  now = () => new Date().toISOString(),
  sanitizeMetadata = defaultSanitizeMetadata,
  traceContext
} = {}) {
  const path = browserPath(browserWindow, { includeHash, includeQueryString });
  const browserTraceContext = optionalBrowserTraceContext(traceContext);
  const baseMetadata = browserMetadata(browserWindow, {
    includeDocumentTitle,
    includeUserAgent,
    path,
    source: "browser.page_view"
  });
  const safeMetadata = sanitizeMetadata(mergeMetadata(baseMetadata, metadata), "page_view");
  const analyticsMetadata = productAnalyticsMetadata(
    "page_view",
    safeMetadata.routeTemplate || path
  );
  return {
    id: idFactory({ browserWindow, path }),
    timestamp: now(),
    attributes: {
      durationMs: 0,
      metadata: mergeMetadata(safeMetadata, analyticsMetadata),
      name: `page_view ${path}`,
      spanId: browserTraceContext?.spanId ?? `span_browser_${slugify(path)}`,
      status: "ok",
      traceId: browserTraceContext?.traceId ?? `trace_browser_${slugify(path)}`
    }
  };
}

function createBrowserActionEvent(action, browserWindow = defaultWindow(), {
  idFactory = defaultActionEventId,
  includeDocumentTitle = false,
  includeHash = false,
  includeQueryString = false,
  includeUserAgent = false,
  metadata,
  now = () => new Date().toISOString(),
  sanitizeMetadata = defaultSanitizeMetadata,
  traceContext
} = {}) {
  const details = actionDetails(action);
  const path = browserPath(browserWindow, { includeHash, includeQueryString });
  const browserTraceContext = optionalBrowserTraceContext(traceContext);
  const baseMetadata = browserMetadata(browserWindow, {
    includeDocumentTitle,
    includeUserAgent,
    path,
    source: "browser.action"
  });
  const sanitizedMetadata = sanitizeMetadata(mergeMetadata(mergeMetadata(baseMetadata, metadata), details.metadata), "action");
  const safeMetadata = mergeMetadata(
    sanitizedMetadata,
    productAnalyticsMetadata("interaction", details.metadata?.routeTemplate || path)
  );
  return {
    id: idFactory({ action, browserWindow, message: details.name, path, source: "action" }),
    timestamp: now(),
    attributes: {
      ...traceContextAttribute(browserTraceContext),
      metadata: safeMetadata,
      name: details.name,
      status: details.status
    }
  };
}

function createBrowserNetworkEvent(request, browserWindow = defaultWindow(), {
  idFactory = defaultNetworkEventId,
  includeDocumentTitle = false,
  includeHash = false,
  includeQueryString = false,
  includeUserAgent = false,
  metadata,
  now = () => new Date().toISOString(),
  sanitizeMetadata = defaultSanitizeMetadata,
  traceContext
} = {}) {
  const details = networkDetails(request);
  const path = browserPath(browserWindow, { includeHash, includeQueryString });
  const browserTraceContext = optionalBrowserTraceContext(traceContext);
  const baseMetadata = browserMetadata(browserWindow, {
    includeDocumentTitle,
    includeUserAgent,
    path,
    source: "browser.network"
  });
  const networkMetadata = compactMetadata({
    durationMs: details.durationMs,
    method: details.method,
    routeTemplate: details.routeTemplate,
    sessionId: details.sessionId,
    statusCode: details.statusCode,
    traceId: details.traceId
  });
  const safeMetadata = sanitizeMetadata(
    mergeMetadata(mergeMetadata(mergeMetadata(baseMetadata, metadata), networkMetadata), details.metadata),
    "network"
  );
  return {
    id: idFactory({ browserWindow, message: details.name, path, request, source: "network" }),
    timestamp: now(),
    attributes: {
      ...traceContextAttribute(browserTraceContext),
      metadata: safeMetadata,
      name: details.name,
      status: details.status
    }
  };
}

function createBrowserErrorEvent(error, browserWindow = defaultWindow(), options = {}) {
  return createBrowserIssueEvent(error, browserWindow, options, errorDetails(error), BROWSER_ERROR_SUMMARY);
}

function createUnhandledRejectionEvent(rejection, browserWindow = defaultWindow(), options = {}) {
  return createBrowserIssueEvent(rejection, browserWindow, options, rejectionReason(rejection), BROWSER_REJECTION_SUMMARY);
}

function createBrowserIssueEvent(input, browserWindow, {
  debugIdMap,
  environment,
  fingerprint,
  idFactory = defaultErrorEventId,
  includeErrorStack = false,
  includeDocumentTitle = false,
  includeHash = false,
  includeQueryString = false,
  includeUserAgent = false,
  metadata,
  now = () => new Date().toISOString(),
  platform,
  release,
  sanitizeMetadata = defaultSanitizeMetadata,
  runtime,
  service,
  traceContext
}, details, summary) {
  const path = browserPath(browserWindow, { includeHash, includeQueryString });
  const browserTraceContext = optionalBrowserTraceContext(traceContext);
  const source = `browser.${summary.kind}`;
  const baseMetadata = browserMetadata(browserWindow, {
    columnNumber: details.columnNumber,
    errorName: details.name,
    includeDocumentTitle,
    includeUserAgent,
    lineNumber: details.lineNumber,
    path,
    source,
    sourcePath: sanitizeSourcePath(details.source)
  });
  const attributes = browserIssueAttributes(details.candidate, summary.message, {
    debugIdMap,
    environment,
    fingerprint,
    includeErrorStack,
    metadata: mergeMetadata(baseMetadata, metadata),
    platform,
    release,
    runtime,
    service,
    source,
    handled: false,
    mechanism: source
  });
  const safeMetadata = sanitizeMetadata(
    sanitizeBrowserIssueMetadata(attributes.metadata),
    summary.kind
  );
  const stackFrames = sanitizeBrowserIssueStackFrames(attributes.stackFrames);
  const exceptionChain = sanitizeBrowserIssueExceptionChain(attributes.exceptionChain);
  return {
    id: idFactory({ error: input, message: details.message, path, source: summary.kind }),
    timestamp: now(),
    attributes: {
      ...attributes,
      ...traceContextAttribute(browserTraceContext),
      title: `${summary.title}: ${attributes.exception.type}`,
      ...(exceptionChain ? { exceptionChain } : {}),
      ...(stackFrames ? { stackFrames } : {}),
      metadata: safeMetadata
    }
  };
}

async function flushAfterCapture(context, options) {
  if (options.flushOnCapture === false) {
    return undefined;
  }

  return flushWithCallbacks(context, options, { reason: "capture" });
}

async function flushForLifecycle(context, options, reason) {
  if (context.client.pendingEvents() === 0) {
    return undefined;
  }
  return flushWithCallbacks(context, options, { reason });
}

async function reportBrowserLifecycle(context, options, delivery, reason) {
  try {
    const response = await delivery;
    await callBrowserLifecycleCallback(options.onFlush, response, context, { reason });
    return response;
  } catch (error) {
    await callBrowserLifecycleCallback(options.onCaptureError, error, context, { reason });
    throw error;
  }
}

async function callBrowserLifecycleCallback(callback, value, context, details) {
  if (typeof callback !== "function") {
    return;
  }
  try {
    await callback(value, context, details);
  } catch {
    // Lifecycle delivery and callbacks must never interrupt the host page.
  }
}

async function replayStoredBatchesThenFlush(context, options) {
  await replayStoredBrowserBatches(context);
  return flushForLifecycle(context, options, "online");
}

async function replayStoredBrowserBatches(context) {
  if (typeof context.transport?.replayStoredBatches !== "function") {
    return { attempted: 0, delivered: 0, retained: 0 };
  }
  return context.transport.replayStoredBatches(context.client.apiKey, {
    skipOwnBatches: context.client.pendingEvents() > 0
  });
}

async function flushWithCallbacks(context, options, details) {
  try {
    const response = await context.client.flush(context.transport);
    if (typeof options.onFlush === "function") {
      await options.onFlush(response, context, details);
    }
    return response;
  } catch (error) {
    if (typeof options.onCaptureError === "function") {
      await options.onCaptureError(error, context, details);
    }
    if (options.raiseCaptureErrors === true) {
      throw error;
    }
    return undefined;
  }
}

function removeListeners(browserWindow, listeners) {
  if (typeof browserWindow.removeEventListener !== "function") {
    return;
  }
  browserWindow.removeEventListener("error", listeners.error);
  browserWindow.removeEventListener("unhandledrejection", listeners.rejection);
  browserWindow.removeEventListener("online", listeners.online);
}

function maybePreventDefault(event, options) {
  if (options.preventDefault !== true || typeof event?.preventDefault !== "function") {
    return;
  }
  event.preventDefault();
}

function eventOptionsWithContext(context, options) {
  if (options.traceContext !== undefined || context.traceContext === undefined) {
    return options;
  }
  return {
    ...options,
    traceContext: context.traceContext
  };
}

function eventCallbackContext(context) {
  return {
    browserWindow: context.browserWindow,
    client: context.client,
    traceContext: context.traceContext
  };
}

async function suppressBrowserIssue(event, context, options, localMessage) {
  const summary = browserIssueSuppressionSummary(event);
  const ruleReason = matchedSuppressionRuleReason(options.errorSuppressionRules, summary, localMessage);
  if (ruleReason) {
    return notifyBrowserIssueSuppressed(summary, context, options, ruleReason);
  }
  if (typeof options.shouldCaptureError !== "function") {
    return undefined;
  }
  try {
    if (options.shouldCaptureError(event, summary) === false) {
      return notifyBrowserIssueSuppressed(summary, context, options, "should_capture_error");
    }
  } catch (error) {
    if (typeof options.onCaptureError === "function") {
      await options.onCaptureError(error, context, { reason: "capture" });
    }
    if (options.raiseCaptureErrors === true) {
      throw error;
    }
  }
  return undefined;
}

async function notifyBrowserIssueSuppressed(summary, context, options, reason) {
  const safeSummary = { ...summary, reason: safeSuppressionReason(reason) };
  try {
    if (typeof options.onIssueSuppressed === "function") {
      await options.onIssueSuppressed(safeSummary, context, { reason: "capture" });
    }
  } catch (error) {
    if (typeof options.onCaptureError === "function") {
      await options.onCaptureError(error, context, { reason: "capture" });
    }
    if (options.raiseCaptureErrors === true) {
      throw error;
    }
  }
  return Object.freeze({ reason: safeSummary.reason, suppressed: true });
}

function browserIssueSuppressionSummary(event) {
  const metadata = safeMetadata(event?.attributes?.metadata);
  return compactMetadata({
    errorName: metadata.errorName,
    errorFrameFile: metadata.errorFrameFile,
    issueFingerprint: metadata.issueFingerprint,
    issueGroupingKey: metadata.issueGroupingKey,
    path: metadata.path,
    reason: "matched_rule",
    source: metadata.source
  });
}

function matchedSuppressionRuleReason(rules, summary, localMessage) {
  if (rules === undefined) {
    return undefined;
  }
  if (!Array.isArray(rules)) {
    throw new SdkError("configuration_error", "errorSuppressionRules must be an array");
  }
  for (const rule of rules) {
    if (matchesSuppressionRule(rule, summary, localMessage)) {
      return typeof rule.reason === "string" && rule.reason.trim() !== "" ? rule.reason : "matched_rule";
    }
  }
  return undefined;
}

function matchesSuppressionRule(rule, summary, localMessage) {
  if (!rule || Array.isArray(rule) || typeof rule !== "object") {
    return false;
  }
  const matchers = [
    ["source", summary.source],
    ["errorName", summary.errorName],
    ["path", summary.path],
    ["frameFile", summary.errorFrameFile],
    ["groupingKey", summary.issueGroupingKey],
    ["fingerprint", summary.issueFingerprint]
  ];
  let hasMatcher = false;
  for (const [field, value] of matchers) {
    if (rule[field] === undefined) {
      continue;
    }
    hasMatcher = true;
    if (!matchesSuppressionMatcher(value, rule[field])) {
      return false;
    }
  }
  if (rule.message !== undefined) {
    hasMatcher = true;
    if (!matchesSuppressionMatcher(localMessage, rule.message)) {
      return false;
    }
  }
  return hasMatcher;
}

function matchesSuppressionMatcher(value, matcher) {
  if (typeof value !== "string" || value.trim() === "") {
    return false;
  }
  if (typeof matcher === "string") {
    return value === matcher;
  }
  if (matcher instanceof RegExp) {
    matcher.lastIndex = 0;
    const matched = matcher.test(value);
    matcher.lastIndex = 0;
    return matched;
  }
  if (Array.isArray(matcher)) {
    return matcher.some((entry) => matchesSuppressionMatcher(value, entry));
  }
  return false;
}

function safeSuppressionReason(reason) {
  const value = typeof reason === "string" && reason.trim() !== "" ? reason.trim() : "matched_rule";
  return trimUnderscores(value.toLowerCase().replace(/[^a-z0-9_.:-]+/gu, "_")).slice(0, 80) || "matched_rule";
}

function trimUnderscores(value) {
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "_") {
    start += 1;
  }
  while (end > start && value[end - 1] === "_") {
    end -= 1;
  }
  return value.slice(start, end);
}

function sessionStorageOf(browserWindow) {
  try {
    return browserWindow.sessionStorage;
  } catch {
    return undefined;
  }
}

function createBrowserTransport(options, browserWindow) {
  const transport = options.transport ?? createFetchTransport(options);
  if (!options.persistOffline) {
    return transport;
  }
  const persistConfig = options.persistOffline === true ? {} : options.persistOffline;
  if (!persistConfig || typeof persistConfig !== "object" || Array.isArray(persistConfig)) {
    throw new SdkError("configuration_error", "persistOffline must be true or a configuration object");
  }
  return createPersistentBrowserTransport({
    ...persistConfig,
    storage: persistConfig.storage ?? browserWindow.localStorage,
    transport
  });
}

function browserMetadata(browserWindow, {
  columnNumber,
  errorName,
  includeDocumentTitle,
  includeUserAgent,
  lineNumber,
  path,
  source,
  sourcePath
}) {
  return compactMetadata({
    columnNumber,
    documentTitle: includeDocumentTitle ? browserWindow?.document?.title : undefined,
    errorName,
    lineNumber,
    path,
    source,
    sourcePath,
    userAgent: includeUserAgent ? browserWindow?.navigator?.userAgent : undefined,
    visibilityState: browserWindow?.document?.visibilityState
  });
}

function mergeMetadata(baseMetadata, extraMetadata) {
  return compactMetadata({
    ...baseMetadata,
    ...safeMetadata(extraMetadata)
  });
}

function safeMetadata(metadata) {
  if (metadata === undefined) {
    return {};
  }
  if (!metadata || Array.isArray(metadata) || typeof metadata !== "object") {
    return {};
  }
  return compactMetadata(metadata);
}

function compactMetadata(metadata) {
  const compacted = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (value === undefined) {
      continue;
    }
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null) {
      compacted[key] = value;
    }
  }
  return compacted;
}

function recordIssueBreadcrumb(client, event, category, type) {
  if (typeof client?.addBreadcrumb !== "function") {
    return;
  }
  const status = typeof event?.attributes?.status === "string"
    ? event.attributes.status
    : undefined;
  const message = boundedBreadcrumbMessage(event?.attributes?.name);
  client.addBreadcrumb({
    category,
    type,
    level: status === "failure" || status === "error" ? "error" : "info",
    ...(message === undefined ? {} : { message }),
    ...(status === undefined ? {} : { data: { status } })
  }, event.timestamp);
}

function boundedBreadcrumbMessage(value) {
  if (typeof value !== "string" || value.trim() === "") {
    return undefined;
  }
  const characters = Array.from(value);
  if (
    characters.length > 512
    || characters.some((character) => {
      const code = character.codePointAt(0);
      return code !== undefined && (code <= 31 || (code >= 127 && code <= 159));
    })
  ) {
    return undefined;
  }
  return value;
}

function defaultSanitizeMetadata(metadata) {
  return safeMetadata(metadata);
}

function browserIssueAttributes(candidate, message, {
  debugIdMap,
  environment,
  fingerprint,
  includeErrorStack,
  handled,
  mechanism,
  metadata,
  platform,
  release,
  runtime,
  service,
  source
}) {
  return createIssueAttributesFromError(candidate, {
    debugIdMap,
    environment,
    fingerprint,
    handled,
    includeErrorStack,
    level: "error",
    message,
    metadata,
    mechanism,
    platform,
    release,
    runtime,
    service,
    source
  });
}

function traceContextAttribute(traceContext) {
  const context = browserTraceTelemetryContext(traceContext);
  return context === undefined ? {} : { context };
}

function browserEventContext(traceContext, session, subjectProvider) {
  const eventContext = {
    ...subjectProvider?.(),
    ...browserTraceTelemetryContext(traceContext),
    ...(session === undefined ? {} : { session: { id: session.id() } })
  };
  return Object.keys(eventContext).length === 0 ? undefined : { ...eventContext, schemaVersion: CONTEXT_SCHEMA_VERSION };
}

function sanitizeBrowserIssueMetadata(metadata) {
  const sanitized = { ...safeMetadata(metadata) };
  delete sanitized.errorMessage;
  const frameFile = browserCodePath(sanitized.errorFrameFile);
  if (frameFile) {
    sanitized.errorFrameFile = frameFile;
  }
  const codeFile = browserCodePath(sanitized.releaseArtifactCodeFile);
  if (codeFile) {
    sanitized.releaseArtifactCodeFile = codeFile;
  }
  const groupingKey = browserIssueGroupingKey(sanitized.issueGroupingKey);
  if (groupingKey) {
    sanitized.issueGroupingKey = groupingKey;
  }
  return compactMetadata(sanitized);
}

function sanitizeBrowserIssueStackFrames(stackFrames) {
  if (!Array.isArray(stackFrames)) {
    return undefined;
  }
  return stackFrames.map((frame) => ({
    ...frame,
    filename: browserCodePath(frame.filename) ?? frame.filename
  }));
}

function sanitizeBrowserIssueExceptionChain(exceptionChain) {
  if (!exceptionChain || !Array.isArray(exceptionChain.entries)) {
    return undefined;
  }
  return {
    ...exceptionChain,
    entries: exceptionChain.entries.map((entry) => {
      const stackFrames = sanitizeBrowserIssueStackFrames(entry.stackFrames);
      return {
        ...entry,
        ...(stackFrames ? { stackFrames } : {})
      };
    })
  };
}

function browserIssueGroupingKey(value) {
  if (typeof value !== "string" || value.trim() === "") {
    return undefined;
  }
  const trimmed = value.trim();
  const firstSeparator = trimmed.indexOf(":");
  const secondSeparator = firstSeparator === -1 ? -1 : trimmed.indexOf(":", firstSeparator + 1);
  if (secondSeparator === -1) {
    return trimmed;
  }
  const frameFile = browserCodePath(trimmed.slice(secondSeparator + 1));
  return frameFile ? `${trimmed.slice(0, secondSeparator + 1)}${frameFile}` : trimmed;
}

const BROWSER_EXTENSION_PROTOCOLS = new Set([
  "chrome-extension:",
  "moz-extension:",
  "safari-extension:",
  "safari-web-extension:",
  "ms-browser-extension:"
]);

function browserCodePath(value) {
  if (typeof value !== "string" || value.trim() === "") {
    return undefined;
  }
  const trimmed = value.trim();
  if (/^[a-z][a-z0-9+.-]*:/iu.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (BROWSER_EXTENSION_PROTOCOLS.has(url.protocol)) {
        return `${url.protocol}//${url.host}${url.pathname}`;
      }
      return url.pathname || undefined;
    } catch {
      return pathBasename(trimmed);
    }
  }
  const path = trimmed.split(/[?#]/u, 1)[0].replace(/\\/gu, "/");
  if (/^[A-Za-z]:\//u.test(path) || /^\/(?:Users|home|private|tmp|var)\//u.test(path)) {
    return pathBasename(path);
  }
  return path || undefined;
}

function pathBasename(path) {
  return path.split("/").filter(Boolean).pop();
}

function resolveBrowserTraceContext(options) {
  if (options.traceContext === false) {
    return undefined;
  }
  if (options.traceContext !== undefined) {
    return optionalBrowserTraceContext(options.traceContext);
  }
  return createBrowserTraceContext({
    randomValues: options.randomValues,
    sampled: options.sampled,
    spanId: options.spanId,
    traceFlags: options.traceFlags,
    traceId: options.traceId
  });
}

function browserPath(browserWindow, { includeHash = false, includeQueryString = false } = {}) {
  const location = browserWindow?.location;
  if (!location) {
    return "/";
  }
  const href = typeof location.href === "string" ? location.href : String(location);
  try {
    const url = new URL(href, "https://logbrew.example");
    return `${url.pathname || "/"}${includeQueryString ? url.search : ""}${includeHash ? url.hash : ""}`;
  } catch {
    return "/";
  }
}

function actionDetails(action) {
  if (typeof action === "string") {
    return { metadata: undefined, name: action, status: "success" };
  }
  return {
    metadata: safeMetadata(action?.metadata),
    name: typeof action?.name === "string" ? action.name : String(action?.name ?? ""),
    status: typeof action?.status === "string" ? action.status : "success"
  };
}

function networkDetails(request) {
  const routeTemplate = routeTemplatePath(typeof request === "string" ? request : request?.routeTemplate);
  const method = networkMethod(request);
  const statusCode = numberOrUndefined(request?.statusCode);
  const status = typeof request?.status === "string"
    ? request.status
    : statusCode !== undefined && statusCode >= 400 ? "failure" : "success";
  const name = typeof request?.name === "string" && request.name.trim() !== ""
    ? request.name
    : `network.${method.toLowerCase()} ${routeTemplate}`;
  return {
    durationMs: nonNegativeNumberOrUndefined(request?.durationMs),
    metadata: safeMetadata(request?.metadata),
    method,
    name,
    routeTemplate,
    sessionId: stringOrUndefined(request?.sessionId),
    status,
    statusCode,
    traceId: stringOrUndefined(request?.traceId)
  };
}

function errorDetails(error) {
  const candidate = error?.error ?? error;
  const message = error?.message ?? errorMessage(candidate);
  return {
    candidate,
    columnNumber: numberOrUndefined(error?.colno ?? error?.columnNumber),
    lineNumber: numberOrUndefined(error?.lineno ?? error?.lineNumber),
    message,
    name: candidate instanceof Error ? candidate.name : undefined,
    source: error?.filename ?? error?.source
  };
}

function rejectionReason(rejection) {
  const reason = rejection?.reason ?? rejection;
  return {
    candidate: reason,
    message: errorMessage(reason),
    name: reason instanceof Error ? reason.name : undefined
  };
}

function errorMessage(error) {
  if (error instanceof Error && typeof error.message === "string" && error.message.trim() !== "") {
    return error.message;
  }
  if (typeof error === "string" && error.trim() !== "") {
    return error;
  }
  return String(error ?? "unknown error");
}

function sanitizeSourcePath(source) {
  if (typeof source !== "string" || source.trim() === "") {
    return undefined;
  }
  try {
    return new URL(source, "https://logbrew.example").pathname || "/";
  } catch {
    return undefined;
  }
}

function numberOrUndefined(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonNegativeNumberOrUndefined(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function stringOrUndefined(value) {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function networkMethod(request) {
  const method = typeof request?.method === "string" && request.method.trim() !== ""
    ? request.method
    : "GET";
  return method.trim().toUpperCase();
}

function routeTemplatePath(routeTemplate) {
  if (typeof routeTemplate !== "string" || routeTemplate.trim() === "") {
    return "/";
  }
  try {
    const url = new URL(routeTemplate, "https://logbrew.example");
    return url.pathname || "/";
  } catch {
    return "/";
  }
}

function productAnalyticsMetadata(kind, surface) {
  return {
    analyticsSchemaVersion: PRODUCT_ANALYTICS_SCHEMA_VERSION,
    analyticsKind: kind,
    analyticsSurface: boundedProductAnalyticsSurface(surface),
    operation: kind === "page_view" ? "browser.navigation" : undefined
  };
}

function boundedProductAnalyticsSurface(surface) {
  if (typeof surface !== "string") {
    return undefined;
  }
  const normalized = routeTemplatePath(surface).trim();
  const characters = Array.from(normalized);
  if (
    normalized === ""
    || characters.length > MAX_PRODUCT_ANALYTICS_SURFACE_LENGTH
    || characters.some((character) => {
      const code = character.codePointAt(0);
      return code !== undefined && (code <= 31 || (code >= 127 && code <= 159));
    })
  ) {
    return undefined;
  }
  return normalized;
}

function defaultPageViewEventId({ path }) {
  return createAutomaticBrowserEventId("evt_browser_page", path);
}

function defaultErrorEventId({ source }) {
  return createAutomaticBrowserEventId("evt_browser", source);
}

function defaultActionEventId({ message }) {
  return createAutomaticBrowserEventId("evt_browser_action", message);
}

function defaultNetworkEventId({ message }) {
  return createAutomaticBrowserEventId("evt_browser_network", message);
}

function defaultFetch() {
  return typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : undefined;
}

function defaultWindow() {
  return typeof globalThis.window === "object" ? globalThis.window : undefined;
}

function validateKeepaliveBodyLimit(value) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new SdkError("configuration_error", "maxKeepaliveBodyBytes must be a positive integer");
  }
}

function utf8ByteLength(value) {
  const text = typeof value === "string" ? value : String(value);
  const TextEncoderConstructor = globalThis.TextEncoder;
  if (typeof TextEncoderConstructor === "function") {
    return new TextEncoderConstructor().encode(text).byteLength;
  }
  return fallbackUtf8ByteLength(text);
}

function fallbackUtf8ByteLength(text) {
  let bytes = 0;
  for (let index = 0; index < text.length; index += 1) {
    const codePoint = text.codePointAt(index);
    if (codePoint === undefined) {
      continue;
    }
    if (codePoint > 0xffff) {
      index += 1;
    }
    if (codePoint <= 0x7f) {
      bytes += 1;
    } else if (codePoint <= 0x7ff) {
      bytes += 2;
    } else if (codePoint <= 0xffff) {
      bytes += 3;
    } else {
      bytes += 4;
    }
  }
  return bytes;
}

function slugify(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "event";
}

module.exports = {
  RecordingTransport,
  captureBrowserAction,
  captureBrowserError,
  captureBrowserFetchSpan,
  captureBrowserInteractionTiming,
  captureBrowserInteractionToNextPaint,
  captureBrowserNetwork,
  captureBrowserNavigationTiming,
  captureBrowserResourceTiming,
  captureBrowserWebVital,
  captureBrowserXhrSpan,
  capturePageView,
  captureUnhandledRejection,
  createBrowserTraceContext,
  createBrowserTraceparent,
  createBrowserActionEvent,
  createBrowserErrorEvent,
  createBrowserFetchSpanEvent,
  createBrowserInteractionTimingEvent,
  createBrowserInteractionToNextPaintEvent,
  createBrowserNavigationTimingEvent,
  createBrowserResourceTimingEvent,
  createBrowserWebVitalEvent,
  createBrowserXhrSpanEvent,
  createAutomaticBrowserEventId,
  createBeaconTransport,
  createFetchTransport,
  createLogBrewBrowserFetch,
  createLogBrewBrowserClient,
  createLogBrewBrowserContext,
  createBrowserNetworkEvent,
  createPageViewEvent,
  createPersistentBrowserTransport,
  createTraceparentFetch,
  createUnhandledRejectionEvent,
  default: {
    captureBrowserAction,
    captureBrowserError,
    captureBrowserFetchSpan,
    captureBrowserInteractionTiming,
    captureBrowserInteractionToNextPaint,
    captureBrowserNetwork,
    captureBrowserNavigationTiming,
    captureBrowserResourceTiming,
    captureBrowserWebVital,
    captureBrowserXhrSpan,
    capturePageView,
    captureUnhandledRejection,
    createBrowserTraceContext,
    createBrowserTraceparent,
    createBrowserActionEvent,
    createBrowserErrorEvent,
    createBrowserFetchSpanEvent,
    createBrowserInteractionTimingEvent,
    createBrowserInteractionToNextPaintEvent,
    createBrowserNavigationTimingEvent,
    createBrowserResourceTimingEvent,
    createBrowserWebVitalEvent,
    createBrowserXhrSpanEvent,
    createAutomaticBrowserEventId,
    createBeaconTransport,
    createFetchTransport,
    createLogBrewBrowserFetch,
    createLogBrewBrowserClient,
    createLogBrewBrowserContext,
    createBrowserNetworkEvent,
    createPageViewEvent,
    createPersistentBrowserTransport,
    createTraceparentFetch,
    createUnhandledRejectionEvent,
    installLogBrewBrowserNavigationInstrumentation,
    installLogBrewBrowserFetchInstrumentation,
    installLogBrewBrowserInteractionTimingInstrumentation,
    installLogBrewBrowserNavigationTimingInstrumentation,
    installLogBrewBrowserResourceTimingInstrumentation,
    installLogBrewBrowserWebVitalsInstrumentation,
    installLogBrewBrowserXhrInstrumentation,
    installLogBrewBrowser,
    isAutomatedBrowser,
    shouldPropagateTraceparent
  },
  installLogBrewBrowserNavigationInstrumentation,
  installLogBrewBrowserFetchInstrumentation,
  installLogBrewBrowserInteractionTimingInstrumentation,
  installLogBrewBrowserNavigationTimingInstrumentation,
  installLogBrewBrowserResourceTimingInstrumentation,
  installLogBrewBrowserWebVitalsInstrumentation,
  installLogBrewBrowserXhrInstrumentation,
  installLogBrewBrowser,
  isAutomatedBrowser,
  shouldPropagateTraceparent
};
