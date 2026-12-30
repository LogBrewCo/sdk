"use client";

import React from "react";
import {
  LogBrewClient,
  SdkError,
  createIssueAttributesFromError,
  installBrowserBreadcrumbs,
  isAutomatedBrowser,
  parseTraceparent
} from "@logbrew/sdk";

const DEFAULT_ENDPOINT = "https://api.logbrew.co/v1/events";
// Send 1 second after the first queued event; pagehide flushes the rest when the page closes.
const DEFAULT_BROWSER_DELIVERY_INTERVAL_MS = 1000;
const CONTEXT_SECTIONS = new Set(["resource", "trace", "session", "subject", "tags"]);
const clientEndpoints = new WeakMap();
const clientNavigators = new WeakMap();
const clientRuntimeDisabled = new WeakSet();
const clientCallerResourceKeys = new WeakMap();
const browserTelemetryEnabled = new WeakMap();
// The first route template each client's navigation hook saw: the route the page loaded on.
const landingRouteTemplates = new WeakMap();
// The route template of each client's latest page view: the route a later browser error happened on.
const currentRouteTemplates = new WeakMap();
// Good and poor limits from https://web.dev/articles/vitals.
const WEB_VITALS = {
  cls: { description: "Cumulative Layout Shift of one page load.", good: 0.1, poor: 0.25, unit: "1" },
  fcp: { description: "First Contentful Paint of one page load.", good: 1800, poor: 3000, unit: "ms" },
  inp: { description: "Interaction to Next Paint of one page load.", good: 200, poor: 500, unit: "ms" },
  lcp: { description: "Largest Contentful Paint of one page load.", good: 2500, poor: 4000, unit: "ms" },
  ttfb: { description: "Time to First Byte of one page load.", good: 800, poor: 1800, unit: "ms" }
};

export function createLogBrewNextBrowserClient({
  apiKey,
  browserNavigator,
  captureAutomatedBrowsers = false,
  captureRuntimeContext = true,
  clientKey,
  context,
  deliveryIntervalMs = DEFAULT_BROWSER_DELIVERY_INTERVAL_MS,
  endpoint = DEFAULT_ENDPOINT,
  eventFilter,
  sdkName = "logbrew-next-client",
  sdkVersion = "0.1.33",
  maxQueueSize,
  maxRetries = 2,
  onEventDropped,
  transport
} = {}) {
  const authKey = clientKey ?? apiKey;
  if (!authKey) {
    throw new SdkError("configuration_error", "createLogBrewNextBrowserClient requires clientKey or apiKey");
  }
  if (typeof captureRuntimeContext !== "boolean") {
    throw new SdkError("configuration_error", "captureRuntimeContext must be a boolean");
  }
  const clientContext = addBrowserRuntimeContext(
    context,
    captureRuntimeContext ? browserNavigator : false,
    publicDeploymentResource()
  );
  const client = LogBrewClient.create({
    apiKey: authKey,
    context: clientContext,
    deliveryIntervalMs,
    eventFilter,
    maxQueueSize,
    maxRetries,
    onEventDropped,
    sdkName,
    sdkVersion,
    // Sends on its own; pass transport: null to keep the client manual.
    ...(transport === null ? {} : { transport: transport ?? createNextBrowserTransport(endpoint) })
  });
  clientEndpoints.set(client, endpoint);
  if (captureAutomatedBrowsers === true) {
    browserTelemetryEnabled.set(client, true);
  }
  if (!captureRuntimeContext) {
    clientRuntimeDisabled.add(client);
  }
  if (browserNavigator !== undefined) {
    clientNavigators.set(client, browserNavigator);
  }
  if (isRecord(context?.resource)) {
    clientCallerResourceKeys.set(client, new Set(Object.keys(context.resource)));
  }
  return client;
}

// Check once, on the first route or Web Vitals request. Error capture alone needs no user agent.
function shouldCaptureBrowserTelemetry(client, browserWindow) {
  if (!browserTelemetryEnabled.has(client)) {
    const navigator = clientNavigators.get(client) ?? safeProperty(browserWindow, "navigator");
    browserTelemetryEnabled.set(client, !isAutomatedBrowser(navigator));
  }
  return browserTelemetryEnabled.get(client);
}

// Report an error from app/error.tsx or app/global-error.tsx, then deliver it.
export function captureNextClientError(
  client,
  error,
  { browserWindow = globalThis.window, digest, flush = true, includeUserAgent = false, routeTemplate } = {}
) {
  const safeDigest = typeof digest === "string" && /^[a-zA-Z0-9._:-]{1,128}$/u.test(digest)
    ? digest
    : typeof error?.digest === "string" && /^[a-zA-Z0-9._:-]{1,128}$/u.test(error.digest) ? error.digest : undefined;
  const route = normalizeRouteTemplate(routeTemplate);
  const runtimeContext = issueRuntimeContext(client, browserWindow);
  client.issue(`evt_next_client_error_${randomHex(8)}`, new Date().toISOString(), {
    ...createIssueAttributesFromError(error, {
      handled: false,
      mechanism: "nextjs.error_boundary",
      runtime: "browser",
      source: "nextjs.error_boundary",
      metadata: compactMetadata({
        framework: "nextjs",
        errorDigest: safeDigest,
        routeTemplate: route,
        userAgent: includeUserAgent === true ? optionalUserAgent(browserWindow, client) : undefined
      })
    }),
    ...(runtimeContext ? { context: runtimeContext } : {})
  });
  return flush && client.transport ? client.flush().catch(() => undefined) : Promise.resolve(undefined);
}

// Report uncaught browser errors and unhandled rejections, and flush queued events on pagehide.
// Console, fetch, XHR, and route-change breadcrumbs ride along with each issue; breadcrumbs: false turns them off.
// Each issue carries the route template of the latest page view, or the one routeTemplate(pathname) returns.
// Web Vitals go out as metrics when the page is first hidden; webVitals: false turns them off.
// A client made in an automated browser sends no Web Vitals unless it sets captureAutomatedBrowsers: true.
export function installLogBrewNextClientErrorCapture({
  breadcrumbs = true,
  browserWindow = globalThis.window,
  client,
  includeUserAgent = false,
  routeTemplate,
  webVitals = true
} = {}) {
  if (!client || !browserWindow || typeof browserWindow.addEventListener !== "function") {
    throw new SdkError("configuration_error", "installLogBrewNextClientErrorCapture requires a client and a browser window");
  }
  const capture = (error, mechanism) => {
    try {
      const runtimeContext = issueRuntimeContext(client, browserWindow);
      client.issue(`evt_next_client_error_${randomHex(8)}`, new Date().toISOString(), {
        ...createIssueAttributesFromError(error, {
          handled: false,
          mechanism,
          runtime: "browser",
          source: mechanism,
          metadata: compactMetadata({
            framework: "nextjs",
            routeTemplate: browserErrorRouteTemplate(client, browserWindow, routeTemplate),
            userAgent: includeUserAgent === true ? optionalUserAgent(browserWindow, client) : undefined
          })
        }),
        ...(runtimeContext ? { context: runtimeContext } : {})
      });
    } catch {
      // Capture failures never reach the page.
    }
  };
  const listeners = {
    error: (event) => { capture(event?.error ?? event?.message ?? "Uncaught browser error", "nextjs.window_error"); },
    unhandledrejection: (event) => { capture(event?.reason, "nextjs.unhandled_rejection"); },
    pagehide: () => { void client.flush?.().catch(() => undefined); }
  };
  for (const [type, listener] of Object.entries(listeners)) {
    browserWindow.addEventListener(type, listener);
  }
  const uninstallBreadcrumbs = breadcrumbs === false
    ? () => undefined
    : installBrowserBreadcrumbs(browserWindow, client, { ignoredUrls: [clientEndpoints.get(client) ?? DEFAULT_ENDPOINT] });
  const uninstallWebVitals = webVitals === false || !shouldCaptureBrowserTelemetry(client, browserWindow)
    ? () => undefined
    : installWebVitals(browserWindow, client);
  return {
    uninstall() {
      uninstallBreadcrumbs();
      uninstallWebVitals();
      for (const [type, listener] of Object.entries(listeners)) {
        browserWindow.removeEventListener?.(type, listener);
      }
    }
  };
}

// Observe the page's performance entries the way https://github.com/GoogleChrome/web-vitals does,
// without the library, and record each Web Vital once, when the page is first hidden.
function installWebVitals(browserWindow, client) {
  const { PerformanceObserver: Observer, document, performance } = browserWindow;
  if (typeof Observer !== "function" || !document || typeof document.addEventListener !== "function") {
    return () => undefined;
  }
  const navigation = performance?.getEntriesByType?.("navigation")?.[0];
  const sinceActivation = (time) => Math.max(time - (navigation?.activationStart ?? 0), 0);
  const values = {};
  const layoutShift = { first: 0, last: 0, session: 0 };
  const interactions = new Map();
  const observers = [];
  const observe = (type, onEntry, options) => {
    try {
      const observer = new Observer((list) => { list.getEntries().forEach(onEntry); });
      observer.observe({ type, buffered: true, ...options });
      observers.push([observer, onEntry]);
      return true;
    } catch {
      return false;
    }
  };
  if (navigation?.responseStart > 0) {
    values.ttfb = sinceActivation(navigation.responseStart);
  }
  // A page that loads in the background has no meaningful paint timings.
  if (document.visibilityState !== "hidden") {
    observe("paint", (entry) => {
      if (entry.name === "first-contentful-paint") {
        values.fcp = sinceActivation(entry.startTime);
      }
    });
    observe("largest-contentful-paint", (entry) => { values.lcp = sinceActivation(entry.startTime); });
  }
  // CLS is the largest session window: shifts less than 1 s apart, at most 5 s long.
  if (observe("layout-shift", (entry) => {
    if (entry.hadRecentInput) {
      return;
    }
    if (layoutShift.session > 0 && (entry.startTime - layoutShift.last >= 1000 || entry.startTime - layoutShift.first >= 5000)) {
      layoutShift.session = 0;
    }
    if (layoutShift.session === 0) {
      layoutShift.first = entry.startTime;
    }
    layoutShift.session += entry.value;
    layoutShift.last = entry.startTime;
    values.cls = Math.max(values.cls ?? 0, layoutShift.session);
  })) {
    values.cls = 0;
  }
  observe("event", (entry) => {
    if (entry.interactionId > 0) {
      interactions.set(entry.interactionId, Math.max(interactions.get(entry.interactionId) ?? 0, entry.duration));
    }
  }, { durationThreshold: 40 });

  let reported = false;
  const report = (event) => {
    if (reported || (document.visibilityState !== "hidden" && event?.type !== "pagehide")) {
      return;
    }
    reported = true;
    uninstall();
    // INP skips 1 slowest interaction per 50, as the web-vitals library does.
    const durations = [...interactions.values()].sort((left, right) => right - left);
    if (durations.length > 0) {
      const interactionCount = performance?.interactionCount ?? durations.length;
      values.inp = durations[Math.min(durations.length - 1, Math.floor(interactionCount / 50))];
    }
    const routeTemplate = landingRouteTemplates.get(client);
    for (const [vital, rawValue] of Object.entries(values)) {
      const { description, good, poor, unit } = WEB_VITALS[vital];
      const value = vital === "cls" ? Number(rawValue.toFixed(4)) : Math.round(rawValue);
      try {
        client.metric(`evt_next_web_vital_${randomHex(8)}`, new Date().toISOString(), {
          description,
          kind: "histogram",
          metadata: compactMetadata({
            framework: "nextjs",
            navigationType: navigation?.type,
            rating: value <= good ? "good" : value <= poor ? "needs-improvement" : "poor",
            routeTemplate
          }),
          name: `browser.web_vital.${vital}`,
          temporality: "delta",
          unit,
          value
        });
      } catch {
        // Capture failures never reach the page.
      }
    }
    void client.flush?.().catch(() => undefined);
  };
  document.addEventListener("visibilitychange", report);
  browserWindow.addEventListener("pagehide", report);
  function uninstall() {
    for (const [observer, onEntry] of observers) {
      observer.takeRecords?.().forEach(onEntry);
      observer.disconnect();
    }
    observers.length = 0;
    document.removeEventListener?.("visibilitychange", report);
    browserWindow.removeEventListener?.("pagehide", report);
  }
  return uninstall;
}

function createNextBrowserTransport(endpoint) {
  return {
    async send(apiKey, body) {
      const response = await globalThis.fetch(endpoint, {
        body,
        headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
        keepalive: body.length <= 60000,
        method: "POST"
      });
      return { statusCode: response.status, attempts: 1 };
    }
  };
}

// Next.js inlines NEXT_PUBLIC_* values at build time when they appear literally like this.
function publicDeploymentResource() {
  let release;
  let environment;
  try {
    release = process.env.NEXT_PUBLIC_LOGBREW_RELEASE || process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA;
    environment = process.env.NEXT_PUBLIC_LOGBREW_ENVIRONMENT || process.env.NEXT_PUBLIC_VERCEL_ENV;
  } catch {
    return {};
  }
  const deployment = {
    ...(boundedValue(environment) ? { environment: boundedValue(environment) } : {}),
    ...(boundedValue(release) ? { release: boundedValue(release) } : {})
  };
  return Object.keys(deployment).length > 0 ? { deployment } : {};
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isEmptyRecord(value) {
  return isRecord(value) && Object.keys(value).length === 0;
}

function safeProperty(value, key) {
  try {
    return isRecord(value) ? value[key] : undefined;
  } catch {
    return undefined;
  }
}

function defaultNavigator() {
  try {
    return globalThis.navigator;
  } catch {
    return undefined;
  }
}

function isGreaseBrand(value) {
  const normalized = value.toLowerCase().replaceAll(/[^a-z0-9]/gu, "");
  return normalized.startsWith("not") && normalized.endsWith("brand");
}

function selectBrowserBrand(userAgentData) {
  const brands = safeProperty(userAgentData, "brands");
  if (!Array.isArray(brands)) {
    return undefined;
  }
  const candidates = [];
  for (const entry of brands) {
    if (!isRecord(entry)) {
      continue;
    }
    const name = boundedValue(safeProperty(entry, "brand"));
    if (name === undefined || isGreaseBrand(name)) {
      continue;
    }
    const version = boundedValue(safeProperty(entry, "version"));
    candidates.push(version === undefined ? { name } : { name, version });
  }
  return candidates.find(({ name }) => name.toLowerCase() !== "chromium") ?? candidates[0];
}

function createBrowserRuntimeResource(browserNavigator) {
  const userAgentData = safeProperty(browserNavigator, "userAgentData");
  const resource = { runtime: selectBrowserBrand(userAgentData) ?? { name: "browser" } };
  const platform = boundedValue(safeProperty(userAgentData, "platform"));
  if (platform !== undefined) {
    resource.operatingSystem = { name: platform };
  }
  const mobile = safeProperty(userAgentData, "mobile");
  if (typeof mobile === "boolean") {
    resource.device = { family: mobile ? "mobile" : "desktop" };
  }
  return resource;
}

function acceptsRuntimeContext(context) {
  return isRecord(context)
    && context.schemaVersion === 1
    && Object.keys(context).some((key) => CONTEXT_SECTIONS.has(key));
}

function addBrowserRuntimeContext(context, browserNavigator = defaultNavigator(), scopeResource = {}) {
  const defaultResource = {
    ...(browserNavigator === false ? {} : createBrowserRuntimeResource(browserNavigator)),
    ...scopeResource
  };
  const hasDefaults = Object.keys(defaultResource).length > 0;
  if (context === undefined) {
    return hasDefaults ? { schemaVersion: 1, resource: defaultResource } : undefined;
  }
  if (!acceptsRuntimeContext(context)) {
    return context;
  }
  const contextResource = context.resource;
  if (contextResource === undefined) {
    return hasDefaults ? { ...context, resource: defaultResource } : context;
  }
  if (!isRecord(contextResource) || isEmptyRecord(contextResource) || isEmptyRecord(contextResource.device) || isEmptyRecord(contextResource.deployment)) {
    return context;
  }
  const resource = { ...defaultResource, ...contextResource };
  if (defaultResource.deployment && isRecord(contextResource.deployment)) {
    resource.deployment = { ...defaultResource.deployment, ...contextResource.deployment };
  }
  if (defaultResource.device && isRecord(contextResource.device)) {
    resource.device = { ...defaultResource.device, ...contextResource.device };
  }
  return { ...context, resource };
}

function issueRuntimeContext(client, browserWindow) {
  if (clientRuntimeDisabled.has(client) || clientNavigators.has(client)) {
    return undefined;
  }
  const existingResource = client.context?.resource;
  const windowNavigator = safeProperty(browserWindow, "navigator");
  if (existingResource?.runtime !== undefined && windowNavigator === undefined) {
    return undefined;
  }
  const candidate = createBrowserRuntimeResource(windowNavigator ?? defaultNavigator());
  const callerKeys = clientCallerResourceKeys.get(client);
  const resource = {};
  if (!callerKeys?.has("runtime") && (existingResource?.runtime === undefined || (existingResource.runtime.name === "browser" && candidate.runtime.name !== "browser"))) {
    resource.runtime = candidate.runtime;
  }
  if (candidate.operatingSystem && !callerKeys?.has("operatingSystem") && existingResource?.operatingSystem === undefined) {
    resource.operatingSystem = candidate.operatingSystem;
  }
  if (candidate.device && existingResource?.device?.family === undefined) {
    resource.device = candidate.device;
  }
  return Object.keys(resource).length > 0 ? { schemaVersion: 1, resource } : undefined;
}

function optionalUserAgent(browserWindow, client) {
  const value = safeProperty(
    safeProperty(browserWindow, "navigator") ?? clientNavigators.get(client) ?? defaultNavigator(),
    "userAgent"
  );
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function boundedValue(value) {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim();
  const characters = Array.from(normalized);
  const hasControl = characters.some((character) => {
    const code = character.codePointAt(0);
    return code <= 31 || (code >= 127 && code <= 159);
  });
  return characters.length > 0 && characters.length <= 256 && !hasControl ? normalized : undefined;
}

export function createNextRouteTemplate({
  pathname,
  routePatterns = [],
  routeTemplate
} = {}) {
  const safeRouteTemplate = normalizeRouteTemplate(routeTemplate);
  if (safeRouteTemplate) {
    return safeRouteTemplate;
  }

  const safePathname = pathnameOnly(pathname);
  if (!safePathname || !Array.isArray(routePatterns)) {
    return undefined;
  }

  const matches = routePatterns
    .map((pattern) => normalizeRouteTemplate(pattern))
    .filter((pattern) => pattern && routePatternMatchesPathname(pattern, safePathname));

  return matches.sort(compareRouteSpecificity)[0];
}

export function createNextNavigationSpanEvent({
  capturePageViews,
  durationMs,
  id,
  idFactory = defaultNextNavigationSpanId,
  metadata = {},
  navigationIndex,
  navigationType,
  now = () => new Date().toISOString(),
  parentSpanId,
  pathname,
  routePatterns,
  routeTemplate,
  spanId,
  spanIdFactory = defaultSpanIdFactory,
  status = "ok",
  timestamp,
  traceId,
  traceparent
} = {}) {
  const safeRouteTemplate = createNextRouteTemplate({ pathname, routePatterns, routeTemplate });
  if (!safeRouteTemplate) {
    return undefined;
  }
  const trace = traceContextFromInput({ parentSpanId, spanId, spanIdFactory, traceId, traceparent });
  return {
    id: id ?? idFactory({ navigationIndex, navigationType, routeTemplate: safeRouteTemplate }),
    timestamp: timestamp ?? now(),
    type: "span",
    attributes: {
      durationMs,
      name: `next.route ${safeRouteTemplate}`,
      parentSpanId: trace.parentSpanId,
      spanId: trace.spanId,
      status,
      traceId: trace.traceId,
      metadata: compactMetadata({
        ...(capturePageViews === false ? {} : {
          analyticsKind: "page_view",
          analyticsSchemaVersion: 1,
          analyticsSurface: safeRouteTemplate
        }),
        framework: "nextjs",
        navigationIndex,
        navigationType,
        operation: "browser.navigation",
        routeTemplate: safeRouteTemplate,
        source: "next.client.route",
        ...metadata
      })
    }
  };
}

export function captureNextNavigation(client, input = {}) {
  if (!client) {
    throw new SdkError("configuration_error", "captureNextNavigation requires a client");
  }
  const event = createNextNavigationSpanEvent(input);
  if (!event) {
    return undefined;
  }
  currentRouteTemplates.set(client, event.attributes.metadata.routeTemplate);
  if (!landingRouteTemplates.has(client)) {
    landingRouteTemplates.set(client, event.attributes.metadata.routeTemplate);
  }
  // Errors in an automated browser still name the route, but its page views stay out of analytics.
  if (!shouldCaptureBrowserTelemetry(client)) {
    return undefined;
  }
  client.span(event.id, event.timestamp, event.attributes);
  return event;
}

export function useLogBrewNextNavigation(options = {}) {
  const lastNavigationKey = React.useRef(null);
  const navigationIndex = React.useRef(0);

  React.useEffect(() => {
    try {
      if (!options.client) {
        throw new SdkError("configuration_error", "useLogBrewNextNavigation requires client");
      }
      const routeTemplate = createNextRouteTemplate(options);
      if (!routeTemplate) {
        return;
      }
      const navigationKey = `${routeTemplate}|${pathnameOnly(options.pathname) ?? ""}`;
      if (navigationKey === lastNavigationKey.current) {
        return;
      }
      lastNavigationKey.current = navigationKey;
      navigationIndex.current += 1;
      const event = captureNextNavigation(options.client, {
        ...options,
        navigationIndex: navigationIndex.current,
        routeTemplate
      });
      if (event && typeof options.onNavigation === "function") {
        options.onNavigation(event);
      }
    } catch (error) {
      // Telemetry never breaks the page: report the failure to the app if it asked, then drop the event.
      if (typeof options.onCaptureError === "function") {
        options.onCaptureError(error);
      }
    }
  });
}

// The app's resolver reads the current path, so it also names errors raised before the first
// page view, such as hydration errors. Otherwise the latest page view names the route.
function browserErrorRouteTemplate(client, browserWindow, resolveRouteTemplate) {
  if (typeof resolveRouteTemplate === "function") {
    try {
      const pathname = pathnameOnly(browserWindow.location?.pathname);
      const resolved = pathname ? normalizeRouteTemplate(resolveRouteTemplate(pathname)) : undefined;
      if (resolved) {
        return resolved;
      }
    } catch {
      // A failing resolver never stops the error report.
    }
  }
  return currentRouteTemplates.get(client);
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

function traceContextFromInput({ parentSpanId, spanId, spanIdFactory, traceId, traceparent }) {
  const parsed = typeof traceparent === "string" ? parseTraceparent(traceparent) : undefined;
  return {
    parentSpanId: parentSpanId ?? parsed?.parentSpanId,
    spanId: spanId ?? spanIdFactory(),
    traceId: traceId ?? parsed?.traceId ?? randomHex(16)
  };
}

function normalizeRouteTemplate(value) {
  const pathname = pathnameOnly(value);
  if (!pathname) {
    return undefined;
  }
  const segments = pathname
    .split("/")
    .filter((segment) => segment && !(segment.startsWith("(") && segment.endsWith(")")) && !segment.startsWith("@"));
  if (segments.length === 0) {
    return "/";
  }
  return `/${segments.join("/")}`;
}

function pathnameOnly(value) {
  if (value === undefined || value === null) {
    return undefined;
  }
  const trimmed = String(value).trim();
  if (trimmed === "") {
    return undefined;
  }
  const withoutQueryOrHash = trimmed.split(/[?#]/u, 1)[0];
  let pathname = withoutQueryOrHash;
  if (/^[a-z][a-z0-9+.-]*:/iu.test(withoutQueryOrHash)) {
    try {
      pathname = new URL(withoutQueryOrHash).pathname;
    } catch {
      return undefined;
    }
  }
  if (!pathname.startsWith("/")) {
    pathname = `/${pathname}`;
  }
  return pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
}

function routePatternMatchesPathname(routePattern, pathname) {
  const patternSegments = routePattern.split("/").filter(Boolean);
  const pathSegments = pathname.split("/").filter(Boolean);
  if (patternSegments.length === 0) {
    return pathSegments.length === 0;
  }

  let pathIndex = 0;
  for (let patternIndex = 0; patternIndex < patternSegments.length; patternIndex += 1) {
    const segment = patternSegments[patternIndex];
    if (isOptionalCatchAllSegment(segment)) {
      return patternIndex === patternSegments.length - 1;
    }
    if (isCatchAllSegment(segment)) {
      return patternIndex === patternSegments.length - 1 && pathIndex < pathSegments.length;
    }
    if (pathIndex >= pathSegments.length) {
      return false;
    }
    if (isDynamicSegment(segment)) {
      pathIndex += 1;
      continue;
    }
    if (segment !== pathSegments[pathIndex]) {
      return false;
    }
    pathIndex += 1;
  }
  return pathIndex === pathSegments.length;
}

function compareRouteSpecificity(left, right) {
  const scoreDelta = routeSpecificityScore(left) - routeSpecificityScore(right);
  if (scoreDelta !== 0) {
    return scoreDelta;
  }
  return right.split("/").length - left.split("/").length;
}

function routeSpecificityScore(routePattern) {
  return routePattern
    .split("/")
    .filter(Boolean)
    .reduce((score, segment) => {
      if (isOptionalCatchAllSegment(segment)) {
        return score + 1000;
      }
      if (isCatchAllSegment(segment)) {
        return score + 100;
      }
      if (isDynamicSegment(segment)) {
        return score + 10;
      }
      return score;
    }, 0);
}

function isDynamicSegment(segment) {
  return /^\[[^[\]]+\]$/u.test(segment);
}

function isCatchAllSegment(segment) {
  return /^\[\.\.\.[^[\]]+\]$/u.test(segment);
}

function isOptionalCatchAllSegment(segment) {
  return /^\[\[\.\.\.[^[\]]+\]\]$/u.test(segment);
}

function defaultNextNavigationSpanId() {
  return `evt_next_route_${randomHex(8)}`;
}

function defaultSpanIdFactory() {
  return randomHex(8);
}

function randomHex(bytes) {
  const randomValues = new Uint8Array(bytes);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(randomValues);
  } else {
    for (let index = 0; index < bytes; index += 1) {
      randomValues[index] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(randomValues, (value) => value.toString(16).padStart(2, "0")).join("");
}

const defaultExport = {
  captureNextClientError,
  captureNextNavigation,
  createLogBrewNextBrowserClient,
  createNextNavigationSpanEvent,
  createNextRouteTemplate,
  installLogBrewNextClientErrorCapture,
  useLogBrewNextNavigation
};

export default defaultExport;
