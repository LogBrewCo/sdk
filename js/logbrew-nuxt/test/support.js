import { createServer } from "node:http";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { text } from "node:stream/consumers";

/**
 * @import { IncomingMessage, ServerResponse } from "node:http"
 * @typedef {(request: IncomingMessage, response: ServerResponse) => void} Listener
 * @typedef {{ readonly close: () => void, readonly origin: string }} Listening
 * @typedef {{ readonly close: () => void, readonly endpoint: string, readonly events: readonly unknown[] }} Collector
 */

const HOST = "127.0.0.1";
const ANY_PORT = 0;
const ACCEPTED = 202;
const WAIT_MS = 5000;
const POLL_MS = 10;

/**
 * @param {unknown} value
 * @returns {value is Readonly<Record<string, unknown>>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null;
}

/**
 * @param {unknown} value
 * @returns {value is readonly unknown[]}
 */
function isList(value) {
  return Array.isArray(value);
}

/**
 * @param {unknown} value
 * @param {readonly string[]} path
 * @returns {unknown}
 */
function readPath(value, path) {
  const [key, ...rest] = path;
  if (key === undefined) {
    return value;
  }
  return readPath(isRecord(value) ? value[key] : undefined, rest);
}

/**
 * @param {Listener} listener
 * @returns {Promise<Listening>}
 */
async function serve(listener) {
  const server = createServer(listener).listen(ANY_PORT, HOST);
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the server has no port");
  }
  return {
    close: () => {
      server.close();
    },
    origin: `http://${HOST}:${String(address.port)}`
  };
}

/**
 * @param {IncomingMessage} request
 * @param {ServerResponse} response
 * @param {(event: unknown) => void} record
 * @returns {Promise<void>}
 */
async function collect(request, response, record) {
  /** @type {unknown} */
  const batch = JSON.parse(await text(request));
  const sent = readPath(batch, ["events"]);
  for (const event of isList(sent) ? sent : []) {
    record({ ...(isRecord(event) ? event : {}), key: request.headers.authorization, sdk: readPath(batch, ["sdk", "name"]) });
  }
  response.writeHead(ACCEPTED, { "content-type": "application/json" }).end("{}");
}

/**
 * @returns {Promise<Collector>}
 */
async function startCollector() {
  /** @type {unknown[]} */
  const events = [];
  /**
   * @param {unknown} event
   * @returns {void}
   */
  function record(event) {
    events.push(event);
  }
  const { close, origin } = await serve((request, response) => {
    void collect(request, response, record);
  });
  return { close, endpoint: `${origin}/v1/events`, events };
}

/**
 * @param {Collector} collector
 * @param {string} type
 * @returns {readonly unknown[]}
 */
function received(collector, type) {
  return collector.events.filter((event) => readPath(event, ["type"]) === type);
}

/**
 * @param {Collector} collector
 * @param {string} type
 * @returns {Set<unknown>}
 */
function names(collector, type) {
  return new Set(received(collector, type).map((event) => readPath(event, ["attributes", type === "issue" ? "title" : "name"])));
}

/**
 * @param {() => boolean} predicate
 * @param {number} [deadline]
 * @returns {Promise<void>}
 */
async function waitFor(predicate, deadline = Date.now() + WAIT_MS) {
  if (predicate()) {
    return;
  }
  if (Date.now() >= deadline) {
    throw new Error("delivery was not observed");
  }
  await sleep(POLL_MS);
  await waitFor(predicate, deadline);
}

export { names, readPath, received, serve, startCollector, waitFor };
