"use strict";

/**
 * @import { IssueBreadcrumbLevel } from "./index.cjs"
 * @import { CaptureClient } from "./capture-support.cjs"
 * @typedef {"debug" | "error" | "info" | "log" | "warn"} ConsoleMethod
 * @typedef {Readonly<{ type: "debug", category: string, level: IssueBreadcrumbLevel, message?: string }>} LogBreadcrumb
 * @typedef {Readonly<{ breadcrumbProvider: unknown, addBreadcrumb: (breadcrumb: unknown, timestamp?: unknown) => unknown }>} BreadcrumbTarget
 */

const MAX_MESSAGE_LENGTH = 512;
const TEXT_START = 0;
const LAST_C0_CONTROL = 31;
const FIRST_C1_CONTROL = 127;
const LAST_C1_CONTROL = 159;
const WHITESPACE_PATTERN = /\s+/gu;
const LOGGER_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.:-]{0,59}$/u;
/** @type {ReadonlyMap<ConsoleMethod, IssueBreadcrumbLevel>} */
const CONSOLE_LEVELS = new Map([
  ["debug", "debug"],
  ["error", "error"],
  ["info", "info"],
  ["log", "info"],
  ["warn", "warning"]
]);
/** @type {ReadonlyMap<unknown, IssueBreadcrumbLevel>} */
const LOG_LEVELS = new Map([
  ["info", "info"],
  ["warning", "warning"],
  ["error", "error"],
  ["critical", "critical"]
]);
/** @type {WeakSet<object>} */
const consoleWatchers = new WeakSet();
/** @type {WeakSet<object>} */
const capturingClients = new WeakSet();

/**
 * @param {unknown} value
 * @param {number} limit
 * @returns {string}
 */
function boundedText(value, limit) {
  const characters = Array.from(String(value), (character) => {
    const code = character.codePointAt(TEXT_START);
    return code !== undefined && (code <= LAST_C0_CONTROL || (code >= FIRST_C1_CONTROL && code <= LAST_C1_CONTROL))
      ? " "
      : character;
  });
  return [...characters.join("").replaceAll(WHITESPACE_PATTERN, " ").trim()].slice(TEXT_START, limit).join("");
}

/**
 * @param {readonly unknown[]} args
 * @returns {string}
 */
function consoleTemplate(args) {
  const [first] = args;
  if (typeof first === "string") {
    return first;
  }
  return first instanceof Error ? first.name || "Error" : "";
}

/**
 * @param {ConsoleMethod} method
 * @param {readonly unknown[]} args
 * @returns {LogBreadcrumb | undefined}
 */
function consoleBreadcrumb(method, args) {
  const message = boundedText(consoleTemplate(args), MAX_MESSAGE_LENGTH);
  return message === "" ? undefined : { category: "console", level: CONSOLE_LEVELS.get(method) ?? "info", message, type: "debug" };
}

/**
 * @param {Readonly<Record<string, unknown>>} log
 * @returns {LogBreadcrumb}
 */
function logBreadcrumb({ level, logger, message }) {
  const name = typeof logger === "string" && LOGGER_NAME_PATTERN.test(logger) ? logger : "app";
  const text = boundedText(message, MAX_MESSAGE_LENGTH);
  return { category: `log.${name}`, level: LOG_LEVELS.get(level) ?? "info", type: "debug", ...(text === "" ? {} : { message: text }) };
}

/**
 * @param {BreadcrumbTarget} client
 * @param {Readonly<Record<string, unknown>>} log
 * @param {unknown} timestamp
 * @returns {void}
 */
function keepLogBreadcrumb(client, log, timestamp) {
  if (client.breadcrumbProvider === undefined && !capturingClients.has(client)) {
    client.addBreadcrumb(logBreadcrumb(log), timestamp);
  }
}

/**
 * @param {CaptureClient} client
 * @param {Readonly<Parameters<CaptureClient["log"]>>} log
 * @returns {void}
 */
function logWithoutBreadcrumb(client, log) {
  const nested = capturingClients.has(client);
  capturingClients.add(client);
  try {
    client.log(...log);
  } finally {
    if (!nested) {
      capturingClients.delete(client);
    }
  }
}

/**
 * @param {object} client
 * @param {boolean} watching
 * @returns {void}
 */
function watchConsole(client, watching) {
  if (watching) {
    consoleWatchers.add(client);
  } else {
    consoleWatchers.delete(client);
  }
}

/**
 * @param {object} client
 * @returns {boolean}
 */
function watchesConsole(client) {
  return consoleWatchers.has(client);
}

module.exports = { CONSOLE_LEVELS, boundedText, consoleBreadcrumb, keepLogBreadcrumb, logWithoutBreadcrumb, watchConsole, watchesConsole };
