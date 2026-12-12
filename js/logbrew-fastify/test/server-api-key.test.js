import assert from "node:assert/strict";
import { createLogBrewFastifyClient } from "@logbrew/fastify";
import { createNodeFetchTransport } from "@logbrew/node";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";

/**
 * @import { TestContext } from "node:test"
 * @typedef {{ readonly authorizations: readonly (string | undefined)[], readonly endpoint: string }} Ingest
 */

const SERVER_API_KEY = "fastify-server-key";
const ACCEPTED = 202;
const ANY_PORT = 0;
const HOST = "127.0.0.1";

/**
 * @param {TestContext} testContext
 * @returns {Promise<Ingest>}
 */
async function startIngest(testContext) {
  /** @type {(string | undefined)[]} */
  const authorizations = [];
  const ingest = createServer((req, res) => {
    authorizations.push(req.headers.authorization);
    res.writeHead(ACCEPTED).end();
  }).listen(ANY_PORT, HOST);
  testContext.after(() => {
    ingest.close();
  });
  await once(ingest, "listening");
  const address = ingest.address();
  assert.ok(address !== null && typeof address === "object");
  return { authorizations, endpoint: `http://${HOST}:${String(address.port)}/v1/events` };
}

void test("a client without a key sends with the trimmed LOGBREW_SERVER_API_KEY", async (testContext) => {
  const { authorizations, endpoint } = await startIngest(testContext);
  process.env["LOGBREW_SERVER_API_KEY"] = ` ${SERVER_API_KEY}\n`;
  testContext.after(() => {
    delete process.env["LOGBREW_SERVER_API_KEY"];
  });
  const client = createLogBrewFastifyClient();
  client.log("evt_server_api_key", "2026-12-12T10:00:00Z", { level: "info", message: "first event" });
  const response = await client.flush(createNodeFetchTransport({ endpoint }));
  assert.deepEqual([response.statusCode, authorizations], [ACCEPTED, [`Bearer ${SERVER_API_KEY}`]]);
});
