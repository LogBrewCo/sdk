/**
 * Capture React errors, page views, actions, and traced requests with LogBrew.
 *
 * @example
 * ```js
 * import { createLogBrewReactClient } from "@logbrew/react";
 *
 * const client = createLogBrewReactClient({ clientKey: "LOGBREW_BROWSER_KEY" });
 * ```
 *
 * @module
 */

import type * as React from "react";
import type {
  ActionAttributes,
  DroppedEvent,
  EnvironmentAttributes,
  EventFilter,
  IssueAttributes,
  LogAttributes,
  LogBrewClient,
  Metadata,
  ReleaseAttributes,
  SpanAttributes,
  TelemetryContext,
  Transport,
  TransportResponse
} from "@logbrew/sdk";

export type CreateLogBrewReactClientConfig = {
  apiKey?: string | undefined;
  /** Enable interval and queue-threshold delivery. Defaults to true when `transport` is supplied. */
  automaticDelivery?: boolean | undefined;
  /**
   * Tags every event with the landing URL's utm_source, utm_medium, utm_campaign, and googsrc
   * parameters and the referring site's host name, kept for the browser tab session. Defaults to
   * true. Tags in `context` win.
   */
  captureAttribution?: boolean | undefined;
  clientKey?: string | undefined;
  context?: TelemetryContext | undefined;
  deliveryIntervalMs?: number | undefined;
  deliveryQueueThreshold?: number | undefined;
  sdkName?: string | undefined;
  sdkVersion?: string | undefined;
  maxRetries?: number | undefined;
  eventFilter?: EventFilter | undefined;
  maxQueueSize?: number | undefined;
  onEventDropped?: ((drop: DroppedEvent) => void) | undefined;
  /**
   * Adds `context.session.id` to every event. The session lives in the tab's sessionStorage.
   * It ends after 30 minutes without events or 4 hours after it starts. `false` sends no session ID. A `session` in `context` replaces it.
   */
  session?: boolean | undefined;
  /** Client-owned transport used by automatic delivery and by flush/shutdown when no argument is supplied. */
  transport?: Transport | undefined;
};

export type TracePropagationTarget = string | RegExp | ((url: string) => boolean);

export type ReactTraceparentConfig = {
  traceId?: string;
  spanId?: string;
  traceFlags?: string;
  randomValues?: (length: number) => ArrayLike<number>;
};

export type TraceparentFetchLike<TResponse = unknown> = (
  input: any,
  init?: any
) => Promise<TResponse> | TResponse;

export type TraceparentFetchConfig<TResponse = unknown> = {
  fetchImpl?: TraceparentFetchLike<TResponse>;
  randomValues?: (length: number) => ArrayLike<number>;
  traceFlags?: string;
  traceparent?: string;
  traceparentFactory?: (context: {
    input: any;
    init?: any;
    url: string;
  }) => string | undefined;
  tracePropagationTargets?: TracePropagationTarget[];
};

export type LogBrewProviderProps = {
  client: LogBrewClient;
  children?: React.ReactNode;
};

export type ReactErrorEvent = {
  id: string;
  timestamp: string;
  attributes: IssueAttributes;
};

export type ReactErrorIdFactoryContext = {
  error: unknown;
  message: string;
};

export type CaptureReactErrorOptions = {
  componentStack?: string;
  id?: string;
  idFactory?: (context: ReactErrorIdFactoryContext) => string;
  includeComponentStack?: boolean;
  includeStack?: boolean;
  handled?: boolean;
  level?: IssueAttributes["level"];
  mechanism?: string;
  metadata?: Metadata;
  now?: () => string;
  timestamp?: string;
};

export type ReactActionIdFactoryContext = {
  name?: string;
};

export type ReactActionInput = {
  id?: string;
  idFactory?: (context: ReactActionIdFactoryContext) => string;
  metadata?: Metadata;
  name: string;
  now?: () => string;
  sessionId?: string;
  status?: ActionAttributes["status"];
  timestamp?: string;
  traceId?: string;
};

export type ReactNetworkIdFactoryContext = {
  method?: string;
  routeTemplate?: string;
};

export type ReactNetworkInput = {
  durationMs?: number;
  id?: string;
  idFactory?: (context: ReactNetworkIdFactoryContext) => string;
  metadata?: Metadata;
  method?: string;
  name?: string;
  now?: () => string;
  routeTemplate?: string;
  sessionId?: string;
  status?: ActionAttributes["status"];
  statusCode?: number;
  timestamp?: string;
  traceId?: string;
};

export type ReactRouterLocationLike = string | {
  pathname?: string;
};

export type ReactRouterRouteMatchLike = {
  route?: {
    path?: string;
  };
  path?: string;
  params?: Record<string, string | undefined>;
};

export type ReactRouterRouteTemplateOptions = {
  fallback?: string;
};

export type ReactRouterNavigationSpanIdFactoryContext = {
  routeTemplate?: string;
};

export type ReactRouterNavigationInput = {
  durationMs?: number;
  id?: string;
  idFactory?: (context: ReactRouterNavigationSpanIdFactoryContext) => string;
  location?: ReactRouterLocationLike;
  matchRoutes?: (
    routes: unknown[],
    pathname: string
  ) => ReactRouterRouteMatchLike[] | null | undefined;
  metadata?: Metadata;
  navigationType?: string;
  now?: () => string;
  onCaptureError?: (error: unknown) => void;
  onNavigation?: (event: ReactRouterNavigationSpanEvent) => void;
  parentSpanId?: string;
  routeMatches?: ReactRouterRouteMatchLike[];
  routes?: unknown[];
  routeTemplate?: string;
  spanId?: string;
  status?: SpanAttributes["status"];
  timestamp?: string;
  traceId?: string;
  traceparent?: string;
};

export type ReactRouterNavigationObserverConfig = ReactRouterNavigationInput & {
  useLocation: () => ReactRouterLocationLike;
  useNavigationType?: () => string | undefined;
};

export type ReactRouterNavigationObserverProps = Partial<ReactRouterNavigationInput>;

export type ReactActionEvent = {
  id: string;
  timestamp: string;
  attributes: ActionAttributes;
};

export type ReactRouterNavigationSpanEvent = {
  id: string;
  timestamp: string;
  attributes: SpanAttributes;
};

export type LogBrewErrorBoundaryFallbackProps = {
  error: unknown;
  componentStack: string;
  resetError(): void;
};

export type LogBrewErrorBoundaryProps = CaptureReactErrorOptions & {
  children?: React.ReactNode;
  client?: LogBrewClient;
  fallback?: React.ReactNode | ((props: LogBrewErrorBoundaryFallbackProps) => React.ReactNode);
  onCaptureError?: (error: unknown) => void;
  onError?: (error: unknown, info: React.ErrorInfo, event: ReactErrorEvent) => void;
  raiseCaptureErrors?: boolean;
};

export type LogBrewActions = {
  release(id: string, timestamp: string, attributes: ReleaseAttributes): void;
  environment(id: string, timestamp: string, attributes: EnvironmentAttributes): void;
  issue(id: string, timestamp: string, attributes: IssueAttributes): void;
  log(id: string, timestamp: string, attributes: LogAttributes): void;
  span(id: string, timestamp: string, attributes: SpanAttributes): void;
  action(id: string, timestamp: string, attributes: ActionAttributes): void;
  flush(transport: Transport): Promise<TransportResponse>;
  shutdown(transport: Transport): Promise<TransportResponse>;
  previewJson(): string;
  pendingEvents(): number;
  droppedEvents(): number;
  addBreadcrumb: LogBrewClient["addBreadcrumb"];
  clearBreadcrumbs: LogBrewClient["clearBreadcrumbs"];
  captureReactError(error: unknown, options?: CaptureReactErrorOptions): ReactErrorEvent;
};

export declare function createLogBrewReactClient(config: CreateLogBrewReactClientConfig): LogBrewClient;
export declare function createReactTraceparent(config?: ReactTraceparentConfig): string;
export declare function createTraceparentFetch<TResponse = unknown>(
  config?: TraceparentFetchConfig<TResponse>
): TraceparentFetchLike<TResponse>;
export declare function shouldPropagateTraceparent(
  url: string,
  tracePropagationTargets?: TracePropagationTarget[]
): boolean;
export declare function LogBrewProvider(props: LogBrewProviderProps): React.ReactElement;
export declare class LogBrewErrorBoundary extends React.Component<LogBrewErrorBoundaryProps> {}
export type ReactRootErrorInfo = {
  componentStack?: string;
  errorBoundary?: unknown;
};
export type ReactRootErrorHandler = (error: unknown, errorInfo: ReactRootErrorInfo) => void;
export type LogBrewReactRootOptions = {
  onCaughtError: ReactRootErrorHandler;
  onRecoverableError: ReactRootErrorHandler;
  onUncaughtError: ReactRootErrorHandler;
};
/** React 19 createRoot/hydrateRoot options that report root errors. App handlers run after capture. */
export declare function createLogBrewReactRootOptions(
  client: LogBrewClient,
  options?: Partial<LogBrewReactRootOptions> & { metadata?: Metadata }
): LogBrewReactRootOptions;
export declare function createReactErrorEvent(error: unknown, options?: CaptureReactErrorOptions): ReactErrorEvent;
export declare function captureReactError(
  client: LogBrewClient,
  error: unknown,
  options?: CaptureReactErrorOptions
): ReactErrorEvent;
export declare function createReactActionEvent(input: ReactActionInput): ReactActionEvent;
export declare function captureReactAction(client: LogBrewClient, input: ReactActionInput): ReactActionEvent;
export declare function useLogBrewAction(defaults?: Partial<ReactActionInput>): (input?: Partial<ReactActionInput>) => ReactActionEvent;
export declare function createReactNetworkEvent(input: ReactNetworkInput): ReactActionEvent;
export declare function captureReactNetwork(client: LogBrewClient, input: ReactNetworkInput): ReactActionEvent;
export declare function useLogBrewNetwork(
  defaults?: Partial<ReactNetworkInput>
): (input?: Partial<ReactNetworkInput>) => ReactActionEvent;
export declare function createReactRouterRouteTemplate(
  routeMatches?: ReactRouterRouteMatchLike[],
  options?: ReactRouterRouteTemplateOptions
): string | undefined;
export declare function createReactRouterNavigationSpanEvent(
  input: ReactRouterNavigationInput
): ReactRouterNavigationSpanEvent;
export declare function captureReactRouterNavigation(
  client: LogBrewClient,
  input: ReactRouterNavigationInput
): ReactRouterNavigationSpanEvent;
export declare function useLogBrewReactRouterNavigation(
  options?: ReactRouterNavigationInput
): void;
export declare function createLogBrewReactRouterNavigationObserver(
  config: ReactRouterNavigationObserverConfig
): React.ComponentType<ReactRouterNavigationObserverProps>;
export declare function useLogBrew(): LogBrewClient;
export declare function useLogBrewActions(): LogBrewActions;

declare const defaultExport: {
  LogBrewErrorBoundary: typeof LogBrewErrorBoundary;
  LogBrewProvider: typeof LogBrewProvider;
  captureReactAction: typeof captureReactAction;
  captureReactError: typeof captureReactError;
  captureReactNetwork: typeof captureReactNetwork;
  captureReactRouterNavigation: typeof captureReactRouterNavigation;
  createLogBrewReactRouterNavigationObserver: typeof createLogBrewReactRouterNavigationObserver;
  createLogBrewReactClient: typeof createLogBrewReactClient;
  createLogBrewReactRootOptions: typeof createLogBrewReactRootOptions;
  createReactActionEvent: typeof createReactActionEvent;
  createReactErrorEvent: typeof createReactErrorEvent;
  createReactNetworkEvent: typeof createReactNetworkEvent;
  createReactRouterNavigationSpanEvent: typeof createReactRouterNavigationSpanEvent;
  createReactRouterRouteTemplate: typeof createReactRouterRouteTemplate;
  createReactTraceparent: typeof createReactTraceparent;
  createTraceparentFetch: typeof createTraceparentFetch;
  shouldPropagateTraceparent: typeof shouldPropagateTraceparent;
  useLogBrew: typeof useLogBrew;
  useLogBrewAction: typeof useLogBrewAction;
  useLogBrewActions: typeof useLogBrewActions;
  useLogBrewReactRouterNavigation: typeof useLogBrewReactRouterNavigation;
  useLogBrewNetwork: typeof useLogBrewNetwork;
};

export default defaultExport;
