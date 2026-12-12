"use strict";

const { SdkError } = require("@logbrew/sdk");
const { readField, requireClient, subscriptionRemover } = require("./index-values.cjs");

/**
 * @typedef {Readonly<Record<string, string>>} VisitSourceTags
 * @typedef {{ tags: VisitSourceTags }} VisitSource
 */

const CAMPAIGN_KEYS = ["utm_source", "utm_medium", "utm_campaign"];
const MAX_VALUE_LENGTH = 100;
const MAX_CONTEXT_TAGS = 32;
const LAST_CONTROL_CODE = 31;
const FIRST_DELETE_CODE = 127;
const LAST_C1_CONTROL_CODE = 159;
const PLUS = /\+/gu;
// Scheme, authority, and query. Older React Native URL classes throw when code reads the host or the query, so this reads the text.
const LINK = /^([a-z][\d+.a-z-]*):(?:\/\/([^#/?]*))?[^#?]*(?:\?([^#]*))?/iu;
const HOST = /^(?:[^@]*@)?(\[[^\]]*\]|[^:]*)/u;
const WEB_SCHEMES = new Set(["http", "https"]);

/** @type {WeakMap<object, VisitSource>} */
const sources = new WeakMap();

/**
 * @param {string} character
 * @returns {boolean}
 */
function isControlCharacter(character) {
  const code = character.codePointAt(0) ?? 0;
  return code <= LAST_CONTROL_CODE || (code >= FIRST_DELETE_CODE && code <= LAST_C1_CONTROL_CODE);
}

/**
 * @param {unknown} value
 * @returns {string | undefined}
 */
function cleanValue(value) {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  const characters = [...trimmed];
  const unsafe = characters.length === 0 || characters.length > MAX_VALUE_LENGTH || characters.some(isControlCharacter);
  return unsafe ? undefined : trimmed;
}

/**
 * Decodes a query name or value the way URLSearchParams does: `+` is a space.
 *
 * @param {string} text
 * @returns {string | undefined}
 */
function decodeQueryText(text) {
  try {
    return decodeURIComponent(text.replace(PLUS, " "));
  } catch {
    return undefined;
  }
}

/**
 * @param {unknown} value
 * @returns {{ scheme: string, host: string, query: string } | undefined}
 */
function parseLink(value) {
  const match = typeof value === "string" ? LINK.exec(value.trim()) : null;
  if (match === null) {
    return undefined;
  }
  const [, scheme = "", authority = "", query = ""] = match;
  return { scheme: scheme.toLowerCase(), host: (HOST.exec(authority)?.[1] ?? "").toLowerCase(), query };
}

/**
 * @param {string} query
 * @param {string} key
 * @returns {string | undefined}
 */
function firstQueryValue(query, key) {
  for (const pair of query.split("&")) {
    const separator = pair.indexOf("=");
    const name = separator < 0 ? pair : pair.slice(0, separator);
    if (decodeQueryText(name) === key) {
      return separator < 0 ? "" : decodeQueryText(pair.slice(separator + 1));
    }
  }
  return undefined;
}

/**
 * The visit source of a link, with the browser SDK's rules: the 3 campaign query values and the host of an
 * outside web referrer, each at most 100 characters.
 *
 * @param {unknown} url
 * @param {unknown} referrer
 * @returns {VisitSourceTags}
 */
function visitSourceTags(url, referrer) {
  /** @type {Record<string, string>} */
  const tags = {};
  const link = parseLink(url);
  for (const key of CAMPAIGN_KEYS) {
    const value = cleanValue(link === undefined ? undefined : firstQueryValue(link.query, key));
    if (value !== undefined) {
      tags[key] = value;
    }
  }
  const outside = parseLink(referrer);
  const domain = cleanValue(outside?.host);
  if (outside !== undefined && WEB_SCHEMES.has(outside.scheme) && domain !== undefined && domain !== link?.host) {
    tags["referrer_domain"] = domain;
  }
  return tags;
}

/**
 * @returns {VisitSource}
 */
function createVisitSource() {
  return { tags: {} };
}

/**
 * @param {object} client
 * @param {VisitSource} source
 * @returns {void}
 */
function registerVisitSource(client, source) {
  sources.set(client, source);
}

/**
 * The source tags an event adds under the app's own tags: none when the app sets every key, or when the
 * app's tags and the source together are more than 32.
 *
 * @param {VisitSource} source
 * @param {unknown} appTags
 * @returns {VisitSourceTags | undefined}
 */
function visitSourceContextTags(source, appTags) {
  const own = typeof appTags === "object" && appTags !== null ? Object.keys(appTags) : [];
  const added = Object.entries(source.tags).filter(([key]) => !own.includes(key));
  return added.length === 0 || own.length + added.length > MAX_CONTEXT_TAGS ? undefined : Object.fromEntries(added);
}

/**
 * @param {object} client
 * @param {string} helper
 * @returns {VisitSource}
 */
function requireVisitSource(client, helper) {
  requireClient(client);
  const source = sources.get(client);
  if (source === undefined) {
    throw new SdkError("configuration_error", `${helper} requires a client from createLogBrewReactNativeClient`);
  }
  return source;
}

/**
 * @param {object} client
 * @param {unknown} url
 * @param {{ readonly referrer?: unknown }} [options]
 * @returns {void}
 */
function setReactNativeVisitSource(client, url, options = {}) {
  requireVisitSource(client, "setReactNativeVisitSource").tags = visitSourceTags(url, readField(options, "referrer"));
}

/**
 * @param {unknown} linking
 * @returns {Promise<unknown>}
 */
async function openingLink(linking) {
  try {
    const getInitialURL = readField(linking, "getInitialURL");
    return typeof getInitialURL === "function" ? await Reflect.apply(getInitialURL, linking, []) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * @param {object} client
 * @param {unknown} linking
 * @returns {() => unknown}
 */
function createReactNativeVisitSourceListener(client, linking) {
  const source = requireVisitSource(client, "createReactNativeVisitSourceListener");
  const addEventListener = readField(linking, "addEventListener");
  if (typeof addEventListener !== "function") {
    throw new SdkError("configuration_error", "createReactNativeVisitSourceListener requires Linking.addEventListener");
  }
  let listening = true;
  let openedAgain = false;
  /** @param {unknown} url */
  const record = (url) => {
    if (listening && typeof url === "string" && url !== "") {
      source.tags = visitSourceTags(url, undefined);
    }
  };
  /** @param {unknown} event */
  const onLink = (event) => {
    openedAgain = true;
    record(readField(event, "url"));
  };
  const remove = subscriptionRemover(Reflect.apply(addEventListener, linking, ["url", onLink]));
  void openingLink(linking).then((url) => {
    if (!openedAgain) {
      record(url);
    }
  });
  return () => {
    listening = false;
    return remove();
  };
}

module.exports = {
  createReactNativeVisitSourceListener,
  createVisitSource,
  registerVisitSource,
  setReactNativeVisitSource,
  visitSourceContextTags
};
