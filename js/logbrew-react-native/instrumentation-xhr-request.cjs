"use strict";

const {
  elapsedMs,
  errorName,
  indexRuntime,
  isCallable,
  isWritableRecord,
  metadataRuntime,
  readField,
  stringValue,
  toText,
  utf8ByteLength
} = require("./instrumentation-values.cjs");

/**
 * @import { LogBrewClient, Metadata, SpanAttributes } from "@logbrew/sdk"
 * @import { TracePropagationTarget } from "./index.cjs"
 * @import { AppStateInput, Callable, PlatformInput, TraceInput } from "./instrumentation-values.cjs"
 */

/**
 * @typedef {{
 *   readonly appState: AppStateInput | undefined,
 *   readonly client: LogBrewClient,
 *   readonly doneState: unknown,
 *   readonly headersReceivedState: unknown,
 *   readonly measureXhrResponseBodySize: boolean,
 *   readonly metadata: Readonly<Metadata>,
 *   readonly metadataFactory: unknown,
 *   readonly nowMs: () => number,
 *   readonly platform: PlatformInput | undefined,
 *   readonly routeTemplate: string | undefined,
 *   readonly routeTemplateFactory: (context: { readonly url: unknown }) => unknown,
 *   readonly screen: string | undefined,
 *   readonly sessionId: string | undefined,
 *   readonly status: SpanAttributes["status"] | undefined,
 *   readonly trace: TraceInput
 * }} XhrCaptureSettings
 * @typedef {{ readonly open: Callable, readonly send: Callable, readonly setRequestHeader: Callable }} XhrMethods
 * @typedef {{
 *   readonly capture: XhrCaptureSettings,
 *   readonly ignoredEndpoints: ReadonlySet<string>,
 *   readonly now: () => string,
 *   readonly tracePropagationTargets: readonly TracePropagationTarget[]
 * }} XhrWrapperSettings
 * @typedef {{ readonly args: readonly unknown[], readonly methods: XhrMethods, readonly settings: XhrWrapperSettings }} XhrSend
 */

const MIN_BYTES = 0;
const NO_STATUS = 0;
const DECIMAL = 10;
const FAILURE_EVENTS = ["error", "abort", "timeout"];
const COMPLETION_EVENTS = ["load", "loadend"];

/**
 * @param {unknown} xhr
 * @param {string} property
 * @returns {unknown}
 */
function readXhrResponseValue(xhr, property) {
  try {
    return readField(xhr, property);
  } catch {
    return undefined;
  }
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function isByteCount(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= MIN_BYTES;
}

/**
 * @param {unknown} response
 * @returns {number | undefined}
 */
function binaryResponseBytes(response) {
  if (response instanceof ArrayBuffer) {
    return response.byteLength;
  }
  if (ArrayBuffer.isView(response)) {
    return response.byteLength;
  }
  const size = readField(response, "size");
  return isByteCount(size) ? size : undefined;
}

/**
 * @param {unknown} xhr
 * @returns {number | undefined}
 */
function xhrResponseBodySizeBytes(xhr) {
  const responseType = readXhrResponseValue(xhr, "responseType");
  if (responseType === undefined || responseType === "" || responseType === "text") {
    const responseText = stringValue(readXhrResponseValue(xhr, "responseText"));
    if (responseText !== undefined) {
      return utf8ByteLength(responseText);
    }
  }
  const response = readXhrResponseValue(xhr, "response");
  const responseString = stringValue(response);
  return responseString === undefined ? binaryResponseBytes(response) : utf8ByteLength(responseString);
}

/**
 * @param {unknown} xhr
 * @param {boolean} measureXhrResponseBodySize
 * @returns {number | undefined}
 */
function xhrResponseSizeBytes(xhr, measureXhrResponseBodySize) {
  const getResponseHeader = readField(xhr, "getResponseHeader");
  if (!isCallable(getResponseHeader)) {
    return measureXhrResponseBodySize ? xhrResponseBodySizeBytes(xhr) : undefined;
  }
  try {
    const contentLength = Number.parseInt(toText(Reflect.apply(getResponseHeader, xhr, ["Content-Length"]) ?? ""), DECIMAL);
    if (Number.isFinite(contentLength) && contentLength >= MIN_BYTES) {
      return contentLength;
    }
  } catch {
    return undefined;
  }
  return measureXhrResponseBodySize ? xhrResponseBodySizeBytes(xhr) : undefined;
}

/**
 * @param {unknown} xhr
 * @returns {number | undefined}
 */
function xhrStatusCode(xhr) {
  const status = readXhrResponseValue(xhr, "status");
  return typeof status === "number" && Number.isFinite(status) ? status : undefined;
}

/**
 * @param {unknown} xhr
 * @param {unknown} openUrl
 * @returns {unknown}
 */
function resolveXhrUrl(xhr, openUrl) {
  if (typeof openUrl === "string" && openUrl.trim() !== "") {
    return openUrl;
  }
  const responseUrl = readXhrResponseValue(xhr, "responseURL");
  return typeof responseUrl === "string" && responseUrl.trim() !== "" ? responseUrl : openUrl;
}

/**
 * @param {XhrCaptureSettings} capture
 * @param {string} name
 * @param {string | undefined} valueType
 * @returns {XhrCaptureSettings}
 */
function xhrFailureSettings(capture, name, valueType) {
  return {
    ...capture,
    measureXhrResponseBodySize: false,
    metadata: {
      ...capture.metadata,
      xhrErrorName: name,
      ...(valueType === undefined ? {} : { xhrErrorValueType: valueType })
    },
    status: "error"
  };
}

/**
 * @param {unknown} xhr
 * @param {unknown} url
 * @param {XhrSend} request
 * @returns {void}
 */
function propagateTraceparent(xhr, url, { methods, settings }) {
  if (!indexRuntime.shouldPropagateTraceparent(url, settings.tracePropagationTargets)) {
    return;
  }
  try {
    Reflect.apply(methods.setRequestHeader, xhr, ["traceparent", indexRuntime.createReactNativeTraceHeaders(settings.capture.trace).traceparent]);
  } catch {
    return;
  }
}

/**
 * @param {Record<PropertyKey, unknown>} xhr
 * @param {string} property
 * @param {() => void} onTrigger
 * @returns {() => void}
 */
function wrapHandlerProperty(xhr, property, onTrigger) {
  const original = readField(xhr, property);
  /**
   * @this {unknown}
   * @param {readonly unknown[]} args
   * @returns {unknown}
   */
  function wrapped(...args) {
    onTrigger();
    return isCallable(original) ? Reflect.apply(original, this, args) : undefined;
  }
  xhr[property] = wrapped;
  return () => {
    if (xhr[property] === wrapped) {
      xhr[property] = original;
    }
  };
}

class XhrRequestState {
  /**
   * @param {string} method
   * @param {unknown} url
   */
  constructor(method, url) {
    this.method = method;
    this.reported = false;
    this.url = url;
    /** @type {string | undefined} */
    this.body = undefined;
    this.startedAtMs = Number.NaN;
    this.timestamp = "";
    /** @type {number | undefined} */
    this.responseStartAtMs = undefined;
    /** @type {(() => void)[]} */
    this.listenerRemovers = [];
  }

  /**
   * @returns {void}
   */
  detachListeners() {
    for (const remove of this.listenerRemovers.splice(MIN_BYTES)) {
      try {
        remove();
      } catch {
        continue;
      }
    }
  }

  /**
   * @param {unknown} xhr
   * @param {XhrSend} request
   * @returns {unknown}
   */
  send(xhr, { args, methods, settings }) {
    const [body] = args;
    this.body = stringValue(body);
    this.startedAtMs = settings.capture.nowMs();
    this.timestamp = settings.now();
    this.trackCompletion(xhr, settings.capture);
    propagateTraceparent(xhr, this.url, { args, methods, settings });
    try {
      const result = Reflect.apply(methods.send, xhr, args);
      if (!this.reported && readXhrResponseValue(xhr, "readyState") === settings.capture.doneState) {
        this.capture(xhr, settings.capture);
      }
      return result;
    } catch (error) {
      this.capture(xhr, xhrFailureSettings(settings.capture, errorName(error), typeof error));
      throw error;
    }
  }

  /**
   * @returns {number | undefined}
   */
  responseStartDurationMs() {
    const { responseStartAtMs } = this;
    return responseStartAtMs === undefined ? undefined : elapsedMs(this.startedAtMs, () => responseStartAtMs);
  }

  /**
   * @param {unknown} xhr
   * @param {XhrCaptureSettings} settings
   * @returns {void}
   */
  capture(xhr, settings) {
    if (this.reported) {
      return;
    }
    this.reported = true;
    this.detachListeners();
    const durationMs = elapsedMs(this.startedAtMs, settings.nowMs);
    const responseStartDurationMs = this.responseStartDurationMs();
    const responseSizeBytes = xhrResponseSizeBytes(xhr, settings.measureXhrResponseBodySize);
    const url = resolveXhrUrl(xhr, this.url);
    const routeTemplate = settings.routeTemplate ?? settings.routeTemplateFactory({ url });
    const statusCode = xhrStatusCode(xhr);
    const status = settings.status ?? (statusCode === NO_STATUS ? "error" : undefined);
    indexRuntime.captureReactNativeResourceSpan(settings.client, {
      appState: settings.appState,
      durationMs,
      metadata: {
        ...metadataRuntime.createSafeReactNativeMetadata(settings.metadata, settings.metadataFactory, {
          durationMs,
          init: this.body === undefined ? undefined : { body: this.body },
          input: url,
          method: this.method,
          routeTemplate,
          status,
          statusCode,
          url
        }),
        responseStartDurationMs,
        transport: "xhr"
      },
      method: this.method,
      platform: settings.platform,
      responseSizeBytes,
      routeTemplate,
      screen: settings.screen,
      sessionId: settings.sessionId,
      status,
      statusCode,
      timestamp: this.timestamp,
      trace: settings.trace
    });
  }

  /**
   * @param {unknown} xhr
   * @param {XhrCaptureSettings} settings
   * @returns {void}
   */
  readyStateChanged(xhr, settings) {
    const readyState = readXhrResponseValue(xhr, "readyState");
    if (readyState === settings.headersReceivedState && this.responseStartAtMs === undefined) {
      this.responseStartAtMs = settings.nowMs();
      return;
    }
    if (readyState === settings.doneState && !this.reported) {
      this.capture(xhr, settings);
    }
  }

  /**
   * @param {unknown} xhr
   * @param {XhrCaptureSettings} settings
   * @returns {void}
   */
  trackCompletion(xhr, settings) {
    const handlers = {
      onComplete: () => { this.capture(xhr, settings); },
      onReadyStateChange: () => { this.readyStateChanged(xhr, settings); }
    };
    const addEventListener = readField(xhr, "addEventListener");
    if (isCallable(addEventListener)) {
      const removeEventListener = readField(xhr, "removeEventListener");
      const { listenerRemovers } = this;
      /**
       * @param {string} type
       * @param {() => void} listener
       * @returns {void}
       */
      function subscribe(type, listener) {
        Reflect.apply(addEventListener, xhr, [type, listener]);
        if (isCallable(removeEventListener)) {
          listenerRemovers.push(() => { Reflect.apply(removeEventListener, xhr, [type, listener]); });
        }
      }
      subscribe("readystatechange", handlers.onReadyStateChange);
      for (const eventType of COMPLETION_EVENTS) {
        subscribe(eventType, handlers.onComplete);
      }
      for (const eventType of FAILURE_EVENTS) {
        subscribe(eventType, () => { this.capture(xhr, xhrFailureSettings(settings, eventType, undefined)); });
      }
      return;
    }
    if (!isWritableRecord(xhr)) {
      return;
    }
    this.listenerRemovers.push(wrapHandlerProperty(xhr, "onreadystatechange", handlers.onReadyStateChange));
    for (const eventType of COMPLETION_EVENTS) {
      this.listenerRemovers.push(wrapHandlerProperty(xhr, `on${eventType}`, handlers.onComplete));
    }
    for (const eventType of FAILURE_EVENTS) {
      this.listenerRemovers.push(wrapHandlerProperty(xhr, `on${eventType}`, () => {
        this.capture(xhr, xhrFailureSettings(settings, eventType, undefined));
      }));
    }
  }
}

module.exports = { XhrRequestState };
