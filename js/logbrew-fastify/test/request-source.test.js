import { RecordingTransport } from "@logbrew/sdk";
import assert from "node:assert/strict";
import fastify from "fastify";
import { logbrewFastifyPlugin } from "@logbrew/fastify";
import { once } from "node:events";
import test from "node:test";

/**
 * @import { FastifyInstance } from "fastify"
 */

const FLUSHED = "flushed";
const SOURCE_TAGS = { referrer_domain: "forum.example.org", utm_campaign: "spring", utm_medium: "email", utm_source: "newsletter" };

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
 * @param {readonly string[]} names
 * @returns {unknown}
 */
function readPath(value, names) {
  const [name, ...rest] = names;
  if (name === undefined) {
    return value;
  }
  return readPath(isRecord(value) ? value[name] : undefined, rest);
}

/**
 * @param {string} body
 * @returns {unknown}
 */
function spanTags(body) {
  /** @type {unknown} */
  const batch = JSON.parse(body);
  const events = readPath(batch, ["events"]);
  const span = isList(events) ? events.find((event) => readPath(event, ["type"]) === "span") : undefined;
  return readPath(span, ["attributes", "context", "tags"]);
}

/**
 * @returns {Promise<{ readonly app: FastifyInstance, readonly flushed: Promise<unknown>, readonly transport: RecordingTransport }>}
 */
async function createApp() {
  const transport = RecordingTransport.alwaysAccept();
  const flushes = new EventTarget();
  const flushed = once(flushes, FLUSHED);
  const app = fastify();
  await app.register(logbrewFastifyPlugin, {
    onFlush: () => {
      flushes.dispatchEvent(new Event(FLUSHED));
    },
    serverApiKey: "LOGBREW_SERVER_API_KEY",
    transport
  });
  app.get("/signup", async () => ({ ok: true }));
  return { app, flushed, transport };
}

void test("a request span carries the campaign values and the outside referring host only", async () => {
  const { app, flushed, transport } = await createApp();
  await app.inject({
    headers: { referer: "https://forum.example.org/thread/42" },
    method: "GET",
    url: "/signup?utm_source=newsletter&utm_medium=email&utm_campaign=spring&session=private-value"
  });
  await flushed;
  await app.close();
  const body = transport.sentBodies.join("\n");

  assert.deepEqual(spanTags(body), SOURCE_TAGS);
  assert.equal(body.includes("private-value") || body.includes("thread"), false);
});
