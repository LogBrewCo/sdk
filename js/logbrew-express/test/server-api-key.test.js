import assert from "node:assert/strict";
import { createLogBrewExpressClient } from "@logbrew/express";
import { createNetworkDelivery } from "./delivery.js";
import test from "node:test";

const SERVER_API_KEY = "express-server-key";
const ACCEPTED = 202;
const ONE = 1;

void test("a client without a key sends with the trimmed LOGBREW_SERVER_API_KEY", async (testContext) => {
  const delivery = await createNetworkDelivery(testContext, SERVER_API_KEY);
  process.env["LOGBREW_SERVER_API_KEY"] = ` ${SERVER_API_KEY}\n`;
  testContext.after(() => {
    delete process.env["LOGBREW_SERVER_API_KEY"];
  });
  const client = createLogBrewExpressClient();
  client.log("evt_server_api_key", "2026-12-12T10:00:00Z", { level: "info", message: "first event" });
  const response = await client.flush(delivery.transport);
  assert.deepEqual([response.statusCode, delivery.count()], [ACCEPTED, ONE]);
});
