import {
  ANY_PORT,
  HOST,
  assertExcludes,
  createFlushLatch,
  createRecorder,
  eventOfType,
  eventsOf,
  readPath,
  serve
} from "./support.js";
import assert from "node:assert/strict";
import express from "express";
import { logbrewMiddleware } from "@logbrew/express";
import test from "node:test";

/**
 * @import { TestContext } from "node:test"
 * @import { Request, Response } from "express"
 */

const SERVER_API_KEY = "LOGBREW_SERVER_API_KEY";
const ONE_REQUEST = 1;
const NO_BODY = "";
const CAMPAIGN = "/signup?utm_source=newsletter&utm_medium=email&utm_campaign=spring&session=private-value";
const REFERER = "https://forum.example.org/thread/42";
const SOURCE_TAGS = { referrer_domain: "forum.example.org", utm_campaign: "spring", utm_medium: "email", utm_source: "newsletter" };

/**
 * @param {Request} _req
 * @param {Response} res
 * @returns {void}
 */
function sendSignup(_req, res) {
  res.json({ ok: true });
}

/**
 * @param {TestContext} testContext
 * @returns {Promise<string>}
 */
async function sendCampaignRequest(testContext) {
  const recorder = createRecorder();
  const flushes = createFlushLatch(ONE_REQUEST);
  const app = express();
  app.use(logbrewMiddleware({ onFlush: flushes.onFlush, serverApiKey: SERVER_API_KEY, transport: recorder.transport }));
  app.get("/signup", sendSignup);
  const server = await serve(testContext, () => app.listen(ANY_PORT, HOST));
  await fetch(`${server.origin}${CAMPAIGN}`, { headers: { referer: REFERER } });
  await flushes.wait();
  const [body = NO_BODY] = recorder.bodies;
  return body;
}

void test("a request span carries the campaign values and the outside referring host only", async (testContext) => {
  const body = await sendCampaignRequest(testContext);
  const span = eventOfType(eventsOf(body), "span");

  assert.deepEqual(readPath(span, ["attributes", "context", "tags"]), SOURCE_TAGS);
  assertExcludes(body, ["private-value", "thread"]);
});
