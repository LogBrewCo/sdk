import { RecordingTransport } from "@logbrew/sdk";
import assert from "node:assert/strict";
import commonjsAdapter from "./commonjs.cjs";
import esmAdapter from "@logbrew/fastify";
import fastify from "fastify";
import { once } from "node:events";
import test from "node:test";

/**
 * @import { FastifyInstance, FastifyPluginAsync } from "fastify"
 * @import { LogBrewFastifyOptions } from "@logbrew/fastify"
 */

const FLUSHED = "flushed";

/**
 * @param {unknown} value
 * @returns {value is Readonly<Record<string, unknown>>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null;
}

/**
 * @param {string} body
 * @returns {readonly string[]}
 */
function eventSummaries(body) {
  /** @type {unknown} */
  const batch = JSON.parse(body);
  const events = isRecord(batch) && Array.isArray(batch["events"]) ? batch["events"] : [];
  return events.map((event) => {
    const attributes = isRecord(event) && isRecord(event["attributes"]) ? event["attributes"] : {};
    return `${String(isRecord(event) ? event["type"] : undefined)} ${String(attributes["name"] ?? attributes["title"])}`;
  });
}

/**
 * @param {FastifyPluginAsync<LogBrewFastifyOptions>} plugin
 * @param {RecordingTransport} transport
 * @param {Readonly<EventTarget>} flushes
 * @returns {Promise<FastifyInstance>}
 */
async function createApp(plugin, transport, flushes) {
  const app = fastify();
  await app.register(plugin, {
    captureRequestMetrics: true,
    onFlush: () => {
      flushes.dispatchEvent(new Event(FLUSHED));
    },
    serverApiKey: "LOGBREW_SERVER_API_KEY",
    transport
  });
  app.get("/orders/:orderId", async () => ({ ok: true }));
  app.get("/fail/:orderId", async () => {
    throw new Error("payment declined");
  });
  return app;
}

/**
 * @param {FastifyInstance} app
 * @param {Readonly<EventTarget>} flushes
 * @param {string} url
 * @returns {Promise<void>}
 */
async function sendRequest(app, flushes, url) {
  const flushed = once(flushes, FLUSHED);
  await app.inject({ method: "GET", url });
  await flushed;
}

/**
 * @param {FastifyPluginAsync<LogBrewFastifyOptions>} plugin
 * @returns {Promise<readonly string[]>}
 */
async function capture(plugin) {
  const transport = RecordingTransport.alwaysAccept();
  const flushes = new EventTarget();
  const app = await createApp(plugin, transport, flushes);
  await sendRequest(app, flushes, "/orders/7");
  await sendRequest(app, flushes, "/fail/7");
  await app.close();
  const summaries = transport.sentBodies.flatMap(eventSummaries);
  summaries.sort();
  return summaries;
}

void test("the CommonJS entry sends the same request telemetry as the ES module entry", async () => {
  const imported = await capture(esmAdapter.logbrewFastifyPlugin);
  const required = await capture(commonjsAdapter.logbrewFastifyPlugin);

  assert.deepEqual(imported, [
    "issue GET /fail/:orderId failed",
    "metric http.server.duration",
    "metric http.server.duration",
    "span GET /fail/:orderId",
    "span GET /orders/:orderId"
  ]);
  assert.deepEqual(required, imported);
});
