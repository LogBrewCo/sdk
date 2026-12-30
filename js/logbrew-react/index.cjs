const React = require("react");
const {
  addBrowserAttributionContext,
  createIssueAttributesFromError,
  createLogBrewSession,
  createTraceparent,
  LogBrewClient,
  parseTraceparent,
  SdkError
} = require("@logbrew/sdk");

const LogBrewContext = React.createContext(null);
const CONTEXT_PROVIDER = Symbol.for("@logbrew/sdk.contextProvider");
const CONTEXT_SCHEMA_VERSION = 1;
const EVENT_ID_SUFFIX_BYTES = 16;
const MAX_EVENT_ID_LENGTH = 200;
const navigationTraces = new WeakMap();

function createLogBrewReactClient({
  apiKey,
  automaticDelivery,
  captureAttribution = true,
  clientKey,
  context,
  deliveryIntervalMs,
  deliveryQueueThreshold,
  eventFilter,
  sdkName = "logbrew-react",
  sdkVersion = "0.1.14",
  maxQueueSize,
  maxRetries = 2,
  onEventDropped,
  session = true,
  transport
}) {
  const authKey = clientKey ?? apiKey;
  if (!authKey) {
    throw new SdkError("configuration_error", "createLogBrewReactClient requires clientKey or apiKey");
  }
  // A session the app sets in its own context wins.
  const appSession = session === false || context?.session !== undefined
    ? undefined
    : createLogBrewSession({ storage: defaultSessionStorage() });
  const client = LogBrewClient.create({
    apiKey: authKey,
    automaticDelivery,
    context: captureAttribution === false ? context : addBrowserAttributionContext(context, globalThis.window),
    deliveryIntervalMs,
    deliveryQueueThreshold,
    eventFilter,
    maxQueueSize,
    maxRetries,
    onEventDropped,
    sdkName,
    sdkVersion,
    transport,
    [CONTEXT_PROVIDER]: () => reactEventContext(navigationTraces.get(client), appSession)
  });
  return client;
}

// Adds the trace of the last router navigation and the tab session to every event.
function reactEventContext(trace, appSession) {
  const eventContext = {
    ...(trace === undefined ? {} : { trace }),
    ...(appSession === undefined ? {} : { session: { id: appSession.id() } })
  };
  return Object.keys(eventContext).length === 0 ? undefined : { schemaVersion: CONTEXT_SCHEMA_VERSION, ...eventContext };
}

function defaultSessionStorage() {
  try {
    return globalThis.window?.sessionStorage;
  } catch {
    return undefined;
  }
}

function createReactTraceparent({
  randomValues = defaultRandomValues,
  spanId,
  traceFlags = "01",
  traceId
} = {}) {
  return createTraceparent({
    spanId: spanId ?? randomHex(8, randomValues),
    traceFlags,
    traceId: traceId ?? randomHex(16, randomValues)
  });
}

function createTraceparentFetch({
  fetchImpl = defaultFetch(),
  randomValues = defaultRandomValues,
  traceFlags = "01",
  traceparent,
  traceparentFactory,
  tracePropagationTargets = []
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new SdkError("configuration_error", "createTraceparentFetch requires fetch");
  }
  if (!Array.isArray(tracePropagationTargets)) {
    throw new SdkError("configuration_error", "tracePropagationTargets must be an array");
  }
  if (traceparentFactory !== undefined && typeof traceparentFactory !== "function") {
    throw new SdkError("configuration_error", "traceparentFactory must be a function");
  }

  return async function tracedFetch(input, init) {
    const url = requestUrl(input);
    if (!shouldPropagateTraceparent(url, tracePropagationTargets)) {
      return init === undefined ? fetchImpl(input) : fetchImpl(input, init);
    }

    const requestInit = init ?? {};
    const nextTraceparent = traceparentForRequest({
      init,
      input,
      randomValues,
      traceFlags,
      traceparent,
      traceparentFactory,
      url
    });
    const nextInit = {
      ...requestInit,
      headers: headersWithTraceparent(requestHeaders(input, requestInit), nextTraceparent)
    };
    return fetchImpl(input, nextInit);
  };
}

function shouldPropagateTraceparent(url, tracePropagationTargets = []) {
  if (!Array.isArray(tracePropagationTargets)) {
    throw new SdkError("configuration_error", "tracePropagationTargets must be an array");
  }
  return tracePropagationTargets.some((target) => {
    if (typeof target === "string") {
      return shouldPropagateToStringTarget(url, target);
    }
    if (target instanceof RegExp) {
      target.lastIndex = 0;
      const matched = target.test(url);
      target.lastIndex = 0;
      return matched;
    }
    if (typeof target === "function") {
      return target(url) === true;
    }
    throw new SdkError("configuration_error", "tracePropagationTargets entries must be strings, RegExp values, or functions");
  });
}

function LogBrewProvider({ client, children }) {
  if (!client) {
    throw new SdkError("configuration_error", "LogBrewProvider requires a client");
  }
  return React.createElement(LogBrewContext.Provider, { value: client }, children);
}

function useLogBrew() {
  const client = React.useContext(LogBrewContext);
  if (!client) {
    throw new SdkError("configuration_error", "useLogBrew must be used inside LogBrewProvider");
  }
  return client;
}

function useLogBrewActions() {
  const client = useLogBrew();
  return {
    release: client.release.bind(client),
    environment: client.environment.bind(client),
    issue: client.issue.bind(client),
    log: client.log.bind(client),
    span: client.span.bind(client),
    action: client.action.bind(client),
    flush: client.flush.bind(client),
    shutdown: client.shutdown.bind(client),
    previewJson: client.previewJson.bind(client),
    pendingEvents: client.pendingEvents.bind(client),
    droppedEvents: client.droppedEvents.bind(client),
    addBreadcrumb: typeof client.addBreadcrumb === "function"
      ? client.addBreadcrumb.bind(client)
      : () => {},
    clearBreadcrumbs: typeof client.clearBreadcrumbs === "function"
      ? client.clearBreadcrumbs.bind(client)
      : () => 0,
    captureReactError: (error, options = {}) => captureReactError(client, error, options)
  };
}

function createReactActionEvent({
  id,
  idFactory = defaultActionEventId,
  metadata = {},
  name,
  now = () => new Date().toISOString(),
  sessionId,
  status = "success",
  timestamp,
  traceId
} = {}) {
  return {
    id: id ?? idFactory({ name }),
    timestamp: timestamp ?? now(),
    attributes: {
      name,
      status,
      metadata: compactMetadata({
        source: "react.action",
        sessionId,
        traceId,
        ...metadata
      })
    }
  };
}

function captureReactAction(client, input = {}) {
  if (!client) {
    throw new SdkError("configuration_error", "captureReactAction requires a client");
  }
  const event = createReactActionEvent(input);
  client.action(event.id, event.timestamp, event.attributes);
  recordIssueBreadcrumb(client, event, "ui.action", "user");
  return event;
}

function useLogBrewAction(defaults = {}) {
  const client = useLogBrew();
  return (input = {}) => captureReactAction(client, mergeEventInput(defaults, input));
}

function createReactNetworkEvent({
  durationMs,
  id,
  idFactory = defaultNetworkEventId,
  metadata = {},
  method,
  name,
  now = () => new Date().toISOString(),
  routeTemplate,
  sessionId,
  status,
  statusCode,
  timestamp,
  traceId
} = {}) {
  const safeRouteTemplate = stripQueryAndHash(routeTemplate);
  const safeMethod = method === undefined ? undefined : String(method).toUpperCase();
  const actionName = name ?? [safeMethod, safeRouteTemplate].filter(Boolean).join(" ");
  return {
    id: id ?? idFactory({ method: safeMethod, routeTemplate: safeRouteTemplate }),
    timestamp: timestamp ?? now(),
    attributes: {
      name: actionName,
      status: status ?? statusFromStatusCode(statusCode),
      metadata: compactMetadata({
        source: "react.network",
        durationMs,
        method: safeMethod,
        routeTemplate: safeRouteTemplate,
        sessionId,
        statusCode,
        traceId,
        ...metadata
      })
    }
  };
}

function captureReactNetwork(client, input = {}) {
  if (!client) {
    throw new SdkError("configuration_error", "captureReactNetwork requires a client");
  }
  const event = createReactNetworkEvent(input);
  client.action(event.id, event.timestamp, event.attributes);
  recordIssueBreadcrumb(client, event, "http", "http");
  return event;
}

function useLogBrewNetwork(defaults = {}) {
  const client = useLogBrew();
  return (input = {}) => captureReactNetwork(client, mergeEventInput(defaults, input));
}

function createReactRouterRouteTemplate(routeMatches, { fallback } = {}) {
  const routeTemplate = routeTemplateFromMatches(routeMatches);
  return routeTemplate ?? stripQueryAndHash(fallback);
}

function createReactRouterNavigationSpanEvent({
  durationMs,
  id,
  idFactory = defaultRouterNavigationSpanId,
  metadata = {},
  navigationType,
  now = () => new Date().toISOString(),
  parentSpanId,
  routeMatches,
  routeTemplate,
  spanId,
  status = "ok",
  timestamp,
  traceId,
  traceparent
} = {}) {
  const trace = traceContextFromInput({ parentSpanId, spanId, traceId, traceparent });
  const safeRouteTemplate = stripQueryAndHash(routeTemplate) ?? createReactRouterRouteTemplate(routeMatches);
  if (!safeRouteTemplate) {
    throw new SdkError("configuration_error", "React Router navigation requires routeTemplate or routeMatches");
  }
  return {
    id: id ?? idFactory({ routeTemplate: safeRouteTemplate }),
    timestamp: timestamp ?? now(),
    attributes: {
      durationMs,
      name: `react.route ${safeRouteTemplate}`,
      parentSpanId: trace.parentSpanId,
      spanId: trace.spanId,
      status,
      traceId: trace.traceId,
      metadata: compactMetadata({
        framework: "react-router",
        navigationType,
        routeTemplate: safeRouteTemplate,
        source: "react.router",
        ...metadata
      })
    }
  };
}

function captureReactRouterNavigation(client, input = {}) {
  if (!client) {
    throw new SdkError("configuration_error", "captureReactRouterNavigation requires a client");
  }
  const event = createReactRouterNavigationSpanEvent(input);
  client.span(event.id, event.timestamp, event.attributes);
  if (typeof client === "object") {
    navigationTraces.set(client, { traceId: event.attributes.traceId, spanId: event.attributes.spanId });
  }
  recordIssueBreadcrumb(client, event, "navigation", "navigation");
  return event;
}

function useLogBrewReactRouterNavigation(options = {}) {
  const client = useLogBrew();
  const lastNavigationKey = React.useRef(null);
  React.useEffect(() => {
    try {
      const routeMatches = options.routeMatches ?? matchReactRouterRoutes(options);
      const routeTemplate = stripQueryAndHash(options.routeTemplate) ?? createReactRouterRouteTemplate(routeMatches);
      if (!routeTemplate) {
        return;
      }
      const navigationKey = reactRouterNavigationKey(options.location, routeTemplate);
      if (navigationKey === lastNavigationKey.current) {
        return;
      }
      lastNavigationKey.current = navigationKey;
      const event = captureReactRouterNavigation(client, {
        ...options,
        routeMatches,
        routeTemplate
      });
      if (typeof options.onNavigation === "function") {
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

function createLogBrewReactRouterNavigationObserver({
  useLocation,
  useNavigationType,
  ...defaults
} = {}) {
  if (typeof useLocation !== "function") {
    throw new SdkError(
      "configuration_error",
      "createLogBrewReactRouterNavigationObserver requires useLocation"
    );
  }
  if (useNavigationType !== undefined && typeof useNavigationType !== "function") {
    throw new SdkError(
      "configuration_error",
      "useNavigationType must be a function"
    );
  }

  return function LogBrewReactRouterNavigationObserver(props = {}) {
    const location = useLocation();
    const navigationType = typeof useNavigationType === "function"
      ? useNavigationType()
      : undefined;
    useLogBrewReactRouterNavigation({
      ...defaults,
      ...props,
      location: props.location ?? location,
      navigationType: props.navigationType ?? navigationType ?? defaults.navigationType
    });
    return null;
  };
}

function createReactErrorEvent(error, {
  componentStack,
  id,
  idFactory = defaultErrorEventId,
  includeComponentStack = true,
  includeStack = false,
  handled = true,
  level = "error",
  mechanism = "react.error_boundary",
  metadata = {},
  now = () => new Date().toISOString(),
  timestamp
} = {}) {
  const details = errorDetails(error, includeStack);
  const eventMetadata = compactMetadata({
    errorValueType: details.valueType,
    ...(includeComponentStack ? { componentStack } : {}),
    ...metadata
  });
  const attributes = createIssueAttributesFromError(error, {
    handled,
    includeErrorStack: includeStack,
    level,
    mechanism,
    message: details.message,
    metadata: eventMetadata,
    source: "react.error",
    title: `React error: ${details.message}`
  });
  return {
    id: id ?? idFactory({ error, message: details.message }),
    timestamp: timestamp ?? now(),
    attributes
  };
}

function captureReactError(client, error, options = {}) {
  if (!client) {
    throw new SdkError("configuration_error", "captureReactError requires a client");
  }
  const event = createReactErrorEvent(error, options);
  client.issue(event.id, event.timestamp, event.attributes);
  return event;
}

class LogBrewErrorBoundary extends React.Component {
  static contextType = LogBrewContext;

  constructor(props) {
    super(props);
    this.state = { error: null, componentStack: "" };
    this.resetError = this.resetError.bind(this);
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    const componentStack = info?.componentStack ?? "";
    this.setState({ componentStack });
    try {
      const event = captureReactError(this.props.client ?? this.context, error, {
        componentStack,
        id: this.props.id,
        idFactory: this.props.idFactory,
        includeComponentStack: this.props.includeComponentStack,
        includeStack: this.props.includeStack,
        handled: this.props.handled,
        level: this.props.level,
        mechanism: this.props.mechanism,
        metadata: this.props.metadata,
        now: this.props.now,
        timestamp: this.props.timestamp
      });
      if (typeof this.props.onError === "function") {
        this.props.onError(error, info, event);
      }
    } catch (captureError) {
      if (typeof this.props.onCaptureError === "function") {
        this.props.onCaptureError(captureError);
      }
      if (this.props.raiseCaptureErrors === true) {
        throw captureError;
      }
    }
  }

  resetError() {
    this.setState({ error: null, componentStack: "" });
  }

  render() {
    if (this.state.error) {
      const fallback = this.props.fallback ?? null;
      if (typeof fallback === "function") {
        return fallback({
          componentStack: this.state.componentStack,
          error: this.state.error,
          resetError: this.resetError
        });
      }
      return fallback;
    }
    return this.props.children;
  }
}

const REACT_ROOT_HANDLERS = Object.freeze({
  onCaughtError: { handled: true, level: "error", mechanism: "react.caught_error" },
  onRecoverableError: { handled: true, level: "warning", mechanism: "react.recoverable_error" },
  onUncaughtError: { handled: false, level: "error", mechanism: "react.uncaught_error" }
});

// React 19 root options: pass the result to createRoot or hydrateRoot.
// Errors a LogBrewErrorBoundary already reported are skipped. React's console
// reporting stays on unless the app passes its own handler, which runs after capture.
function createLogBrewReactRootOptions(client, { metadata, ...handlers } = {}) {
  return Object.fromEntries(Object.entries(REACT_ROOT_HANDLERS).map(([name, capture]) => [
    name,
    (error, errorInfo) => {
      if (!(name === "onCaughtError" && errorInfo?.errorBoundary instanceof LogBrewErrorBoundary)) {
        try {
          captureReactError(client, error, { ...capture, componentStack: errorInfo?.componentStack, metadata });
        } catch {
          // Capture failures never change how React reports the error.
        }
      }
      if (typeof handlers[name] === "function") {
        handlers[name](error, errorInfo);
      } else {
        console.error(error);
      }
    }
  ]));
}

function defaultFetch() {
  return typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : undefined;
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

function defaultRandomValues(length) {
  if (!globalThis.crypto || typeof globalThis.crypto.getRandomValues !== "function") {
    throw new SdkError("configuration_error", "createReactTraceparent requires crypto.getRandomValues or randomValues");
  }
  const bytes = new Uint8Array(length);
  return globalThis.crypto.getRandomValues(bytes);
}

function headersWithTraceparent(headers, traceparent) {
  const nextHeaders = {};
  for (const [key, value] of headerEntries(headers)) {
    if (String(key).toLowerCase() !== "traceparent") {
      nextHeaders[key] = value;
    }
  }
  nextHeaders.traceparent = traceparent;
  return nextHeaders;
}

function headerEntries(headers) {
  if (headers === undefined || headers === null) {
    return [];
  }
  const HeadersConstructor = globalThis.Headers;
  if (typeof HeadersConstructor === "function" && headers instanceof HeadersConstructor) {
    const entries = [];
    headers.forEach((value, key) => {
      entries.push([key, value]);
    });
    return entries;
  }
  if (Array.isArray(headers)) {
    return headers;
  }
  if (typeof headers !== "string" && typeof headers[Symbol.iterator] === "function") {
    return Array.from(headers);
  }
  if (typeof headers === "object") {
    return Object.entries(headers);
  }
  return [];
}

function randomHex(length, randomValues) {
  if (typeof randomValues !== "function") {
    throw new SdkError("configuration_error", "randomValues must be a function");
  }
  const bytes = Array.from(randomValues(length));
  if (bytes.length !== length || bytes.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) {
    throw new SdkError("configuration_error", "randomValues must return byte values for the requested length");
  }
  return bytes.map((value) => value.toString(16).padStart(2, "0")).join("");
}

function shouldPropagateToStringTarget(url, target) {
  const targetText = target.trim();
  if (targetText === "") {
    return false;
  }
  if (targetText.startsWith("/")) {
    return url.startsWith(targetText);
  }

  const URLConstructor = globalThis.URL;
  if (typeof URLConstructor === "function") {
    try {
      const targetUrl = new URLConstructor(targetText);
      if (!hasUrlScheme(url)) {
        return false;
      }
      const requestUrl = new URLConstructor(url, targetUrl.origin);
      if (requestUrl.origin !== targetUrl.origin) {
        return false;
      }
      const targetPath = targetUrl.pathname || "/";
      return requestUrl.pathname === targetPath || requestUrl.pathname.startsWith(pathPrefix(targetPath));
    } catch {
      return url.startsWith(targetText);
    }
  }

  return url.startsWith(targetText);
}

function pathPrefix(pathname) {
  return pathname.endsWith("/") ? pathname : `${pathname}/`;
}

function hasUrlScheme(url) {
  return /^[a-z][a-z0-9+.-]*:/iu.test(url);
}

function requestHeaders(input, init) {
  if (init && init.headers !== undefined) {
    return init.headers;
  }
  return input?.headers;
}

function requestUrl(input) {
  if (typeof input === "string") {
    return input;
  }
  const URLConstructor = globalThis.URL;
  if (typeof URLConstructor === "function" && input instanceof URLConstructor) {
    return input.toString();
  }
  if (typeof input?.url === "string") {
    return input.url;
  }
  return String(input);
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

function mergeEventInput(defaults, input) {
  return {
    ...defaults,
    ...input,
    metadata: {
      ...(defaults.metadata ?? {}),
      ...(input.metadata ?? {})
    }
  };
}

function errorDetails(error, includeStack) {
  const message = errorMessage(error);
  return {
    message,
    name: errorName(error),
    stack: includeStack && typeof error?.stack === "string" ? error.stack : undefined,
    valueType: error === null ? "null" : typeof error
  };
}

function errorName(error) {
  if (error instanceof Error && typeof error.name === "string" && error.name.trim() !== "") {
    return error.name;
  }
  if (typeof error?.name === "string" && error.name.trim() !== "") {
    return error.name;
  }
  return undefined;
}

function errorMessage(error) {
  if (error instanceof Error && typeof error.message === "string" && error.message.trim() !== "") {
    return error.message;
  }
  if (typeof error?.message === "string" && error.message.trim() !== "") {
    return error.message;
  }
  if (typeof error === "string" && error.trim() !== "") {
    return error;
  }
  return String(error ?? "unknown error");
}

// A random suffix keeps 2 identical events apart: the API drops a batch whose event IDs it already accepted.
function uniqueEventId(prefix, semanticValue) {
  const suffix = randomHex(EVENT_ID_SUFFIX_BYTES, defaultRandomValues);
  const semantic = slugify(semanticValue).slice(0, MAX_EVENT_ID_LENGTH - prefix.length - suffix.length - 2);
  return `${prefix}_${semantic}_${suffix}`;
}

function defaultErrorEventId({ message }) {
  return uniqueEventId("evt_react_error", message);
}

function defaultActionEventId({ name }) {
  return uniqueEventId("evt_react_action", name ?? "event");
}

function defaultNetworkEventId({ method, routeTemplate }) {
  return uniqueEventId("evt_react_network", [method, routeTemplate].filter(Boolean).join("_") || "request");
}

function defaultRouterNavigationSpanId({ routeTemplate }) {
  return uniqueEventId("evt_react_router", routeTemplate ?? "route");
}

function slugify(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "event";
}

function statusFromStatusCode(statusCode) {
  if (typeof statusCode === "number" && Number.isFinite(statusCode) && statusCode >= 400) {
    return "failure";
  }
  return "success";
}

function stripQueryAndHash(value) {
  if (value === undefined || value === null) {
    return undefined;
  }
  return String(value).split(/[?#]/u, 1)[0];
}

function routeTemplateFromMatches(routeMatches) {
  if (!Array.isArray(routeMatches) || routeMatches.length === 0) {
    return undefined;
  }
  let routeTemplate = "/";
  for (const routeMatch of routeMatches) {
    const routePath = stripQueryAndHash(routeMatch?.route?.path ?? routeMatch?.path);
    if (routePath === undefined || routePath === "" || routePath === "/") {
      continue;
    }
    if (routePath.startsWith("/")) {
      routeTemplate = routePath;
      continue;
    }
    routeTemplate = joinRoutePaths(routeTemplate, routePath);
  }
  return routeTemplate;
}

function joinRoutePaths(basePath, childPath) {
  const base = basePath === "/" ? "" : withoutTrailingSlashes(basePath);
  const child = withoutTrailingSlashes(childPath.replace(/^\/+/u, ""));
  return `${base}/${child}`;
}

function withoutTrailingSlashes(path) {
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") {
    end -= 1;
  }
  return path.slice(0, end);
}

function traceContextFromInput({ parentSpanId, spanId, traceId, traceparent }) {
  const parsed = typeof traceparent === "string" ? parseTraceparent(traceparent) : undefined;
  return {
    parentSpanId,
    spanId: spanId ?? parsed?.parentSpanId ?? randomHex(8, defaultRandomValues),
    traceId: traceId ?? parsed?.traceId ?? randomHex(16, defaultRandomValues)
  };
}

function matchReactRouterRoutes({ location, matchRoutes, routes }) {
  if (typeof matchRoutes !== "function" || !Array.isArray(routes)) {
    return undefined;
  }
  const pathname = locationPathname(location);
  if (!pathname) {
    return undefined;
  }
  return matchRoutes(routes, pathname) ?? undefined;
}

function reactRouterNavigationKey(location, routeTemplate) {
  return `${routeTemplate}|${locationPathname(location) ?? ""}`;
}

function locationPathname(location) {
  if (typeof location === "string") {
    return stripQueryAndHash(location);
  }
  if (typeof location?.pathname === "string") {
    return stripQueryAndHash(location.pathname);
  }
  return undefined;
}

function traceparentForRequest({
  init,
  input,
  randomValues,
  traceFlags,
  traceparent,
  traceparentFactory,
  url
}) {
  const nextTraceparent = typeof traceparentFactory === "function"
    ? traceparentFactory({ init, input, url })
    : traceparent ?? createReactTraceparent({ randomValues, traceFlags });
  parseTraceparent(nextTraceparent);
  return nextTraceparent;
}

module.exports = {
  LogBrewErrorBoundary,
  LogBrewProvider,
  captureReactAction,
  captureReactError,
  captureReactNetwork,
  captureReactRouterNavigation,
  createLogBrewReactRouterNavigationObserver,
  createLogBrewReactClient,
  createLogBrewReactRootOptions,
  createReactActionEvent,
  createReactErrorEvent,
  createReactNetworkEvent,
  createReactRouterNavigationSpanEvent,
  createReactRouterRouteTemplate,
  createReactTraceparent,
  createTraceparentFetch,
  shouldPropagateTraceparent,
  useLogBrew,
  useLogBrewAction,
  useLogBrewActions,
  useLogBrewReactRouterNavigation,
  useLogBrewNetwork,
  default: {
    LogBrewErrorBoundary,
    LogBrewProvider,
    captureReactAction,
    captureReactError,
    captureReactNetwork,
    captureReactRouterNavigation,
    createLogBrewReactRouterNavigationObserver,
    createLogBrewReactClient,
    createLogBrewReactRootOptions,
    createReactActionEvent,
    createReactErrorEvent,
    createReactNetworkEvent,
    createReactRouterNavigationSpanEvent,
    createReactRouterRouteTemplate,
    createReactTraceparent,
    createTraceparentFetch,
    shouldPropagateTraceparent,
    useLogBrew,
    useLogBrewAction,
    useLogBrewActions,
    useLogBrewReactRouterNavigation,
    useLogBrewNetwork
  }
};
