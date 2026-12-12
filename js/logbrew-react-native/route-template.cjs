"use strict";

const { readField } = require("./index-values.cjs");

/**
 * @typedef {{ readonly origin: string, readonly pathname: string, toString(): string }} ParsedUrl
 * @typedef {new (input: unknown, base: string) => ParsedUrl} UrlConstructor
 */

const QUERY_OR_HASH = /[?#]/u;
const PATH_PART = 1;
const URL_BASE = "https://logbrew.local";
const ABSOLUTE_URL_RE = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]+)(\/[^?#]*)?/iu;

/**
 * @param {unknown} value
 * @returns {value is UrlConstructor}
 */
function isUrlConstructor(value) {
  return typeof value === "function";
}

/**
 * @returns {UrlConstructor | undefined}
 */
function urlConstructor() {
  const constructor = readField(globalThis, "URL");
  return isUrlConstructor(constructor) ? constructor : undefined;
}

/**
 * @param {unknown} value
 * @returns {ParsedUrl | undefined}
 */
function parseFallbackUrl(value) {
  const text = stripQueryAndHash(toText(value));
  const match = ABSOLUTE_URL_RE.exec(text);
  if (match === null) {
    return undefined;
  }
  const [, origin = "", pathname = "/"] = match;
  return { origin, pathname, toString: () => text };
}

/**
 * @param {unknown} value
 * @returns {ParsedUrl | undefined}
 */
function parseUrl(value) {
  const URLConstructor = urlConstructor();
  if (URLConstructor !== undefined) {
    try {
      const parsed = new URLConstructor(value, URL_BASE);
      if (typeof parsed.origin === "string" && typeof parsed.pathname === "string") {
        return { origin: parsed.origin, pathname: parsed.pathname, toString: () => parsed.toString() };
      }
    } catch {
      return parseFallbackUrl(value);
    }
  }
  return parseFallbackUrl(value);
}

/**
 * @param {string} value
 * @returns {string}
 */
function stripQueryAndHash(value) {
  return value.split(QUERY_OR_HASH, PATH_PART).join("");
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function toText(value) {
  return typeof value === "string" ? value : String(value);
}

const RECORD_ID_SEGMENT = /^(?:\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,})$/iu;

/**
 * Names a request by its path with numeric, UUID, and long hex segments replaced by `:id`, so the
 * name holds no record ID and stays low-cardinality.
 * @param {{ readonly url: unknown }} context
 * @returns {string}
 */
function defaultRouteTemplateFactory({ url }) {
  const parsedUrl = parseUrl(url);
  const pathname = parsedUrl === undefined ? stripQueryAndHash(toText(url)) : parsedUrl.pathname;
  return pathname
    .split("/")
    .map((segment) => (RECORD_ID_SEGMENT.test(segment) ? ":id" : segment))
    .join("/");
}

module.exports = { defaultRouteTemplateFactory, parseUrl, stripQueryAndHash, toText, urlConstructor };
