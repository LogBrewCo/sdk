"use strict";

const { readOptionalMember } = require("./internal.cjs");

const CAMPAIGN_KEYS = ["utm_source", "utm_medium", "utm_campaign"];
const MAX_VALUE_LENGTH = 100;
const FIRST_CHARACTER = 0;
const LAST_C0_CONTROL = 31;
const FIRST_C1_CONTROL = 127;
const LAST_C1_CONTROL = 159;

/**
 * @param {string} character
 * @returns {boolean}
 */
function isControlCharacter(character) {
  const code = character.codePointAt(FIRST_CHARACTER) ?? FIRST_CHARACTER;
  return code <= LAST_C0_CONTROL || (code >= FIRST_C1_CONTROL && code <= LAST_C1_CONTROL);
}

/**
 * @param {unknown} value
 * @returns {string | undefined}
 */
function cleanValue(value) {
  const characters = [...(typeof value === "string" ? value.trim() : "")];
  const valid = characters.length > FIRST_CHARACTER && characters.length <= MAX_VALUE_LENGTH && !characters.some((character) => isControlCharacter(character));
  return valid ? characters.join("") : undefined;
}

/**
 * @param {unknown} headers
 * @param {string} name
 * @returns {unknown}
 */
function header(headers, name) {
  const get = readOptionalMember(headers, "get");
  const value = typeof get === "function" ? Reflect.apply(get, headers, [name]) : readOptionalMember(headers, name);
  return Array.isArray(value) ? value.at(FIRST_CHARACTER) : value;
}

/**
 * @param {unknown} value
 * @param {string} [base]
 * @returns {URL | undefined}
 */
function parseUrl(value, base) {
  if (typeof value !== "string" || value === "") {
    return undefined;
  }
  try {
    return new URL(value, base);
  } catch {
    return undefined;
  }
}

/**
 * The visit source of an inbound request, with the browser SDK's rules: `utm_source`, `utm_medium`,
 * and `utm_campaign` from the query, and the referring host when it is not the request's own host.
 * Nothing else from the URL or the Referer header, and no value over 100 characters.
 * @param {unknown} request a Node.js, Express, Fastify, Fetch API, or Next.js request
 * @returns {Record<string, string>}
 */
function requestSourceTags(request) {
  /** @type {Record<string, string>} */
  const tags = {};
  try {
    const headers = readOptionalMember(request, "headers");
    const host = cleanValue(header(headers, "host")) ?? "localhost";
    const page = parseUrl(readOptionalMember(request, "originalUrl") ?? readOptionalMember(request, "url") ?? readOptionalMember(request, "path"), `http://${host}`);
    for (const key of CAMPAIGN_KEYS) {
      const value = cleanValue(page?.searchParams.get(key));
      if (value !== undefined) {
        tags[key] = value;
      }
    }
    const referrer = parseUrl(header(headers, "referer"));
    const domain = cleanValue(referrer?.hostname);
    if ((referrer?.protocol === "https:" || referrer?.protocol === "http:") && domain !== undefined && domain !== page?.hostname) {
      tags["referrer_domain"] = domain;
    }
  } catch {
    return tags;
  }
  return tags;
}

module.exports = { requestSourceTags };
