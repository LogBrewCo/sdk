"use strict";

const { readField } = require("./index-values.cjs");
const { defaultRouteTemplateFactory } = require("./route-template.cjs");

/**
 * @typedef {{
 *   readonly method?: string | undefined,
 *   readonly routeTemplate?: string | undefined,
 *   readonly statusCode?: number | undefined
 * }} AxiosRequestMetadata
 */

const HTTP_METHODS = new Set(["CONNECT", "DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT", "TRACE"]);
const ABSOLUTE_URL = /^(?:[a-z][a-z0-9+.-]*:)?\/\//iu;
const TRAILING_SLASH = /\/?\/$/u;
const LEADING_SLASHES = /^\/+/u;
const MIN_STATUS = 100;
const MAX_STATUS = 599;

/**
 * @param {unknown} config
 * @returns {string | undefined}
 */
function requestMethod(config) {
  const method = readField(config, "method");
  const name = typeof method === "string" ? method.toUpperCase() : "";
  return HTTP_METHODS.has(name) ? name : undefined;
}

/**
 * @param {unknown} config
 * @returns {string | undefined}
 */
function requestUrl(config) {
  const url = readField(config, "url");
  const baseUrl = readField(config, "baseURL");
  if (typeof url !== "string") {
    return typeof baseUrl === "string" ? baseUrl : undefined;
  }
  if (typeof baseUrl !== "string" || ABSOLUTE_URL.test(url)) {
    return url;
  }
  return `${baseUrl.replace(TRAILING_SLASH, "")}/${url.replace(LEADING_SLASHES, "")}`;
}

/**
 * @param {unknown} config
 * @returns {string | undefined}
 */
function requestRouteTemplate(config) {
  const url = requestUrl(config);
  if (url === undefined) {
    return undefined;
  }
  return defaultRouteTemplateFactory({ url: url.startsWith("//") ? `https:${url}` : url });
}

/**
 * @param {unknown} error
 * @returns {number | undefined}
 */
function responseStatus(error) {
  const status = readField(readField(error, "response"), "status");
  return typeof status === "number" && Number.isInteger(status) && status >= MIN_STATUS && status <= MAX_STATUS
    ? status
    : undefined;
}

/**
 * @param {unknown} error
 * @returns {AxiosRequestMetadata}
 */
function axiosRequestMetadata(error) {
  if (readField(error, "isAxiosError") !== true) {
    return {};
  }
  const config = readField(error, "config");
  return {
    method: requestMethod(config),
    routeTemplate: requestRouteTemplate(config),
    statusCode: responseStatus(error)
  };
}

module.exports = { axiosRequestMetadata };
