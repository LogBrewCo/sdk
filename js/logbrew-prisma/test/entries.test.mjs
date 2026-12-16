import { RecordingTransport } from "@logbrew/sdk";
import assert from "node:assert/strict";
import commonJs from "./commonjs.cjs";
import { createLogBrewNodeClient } from "@logbrew/node";
import { prismaOperationWithLogBrewSpan } from "@logbrew/prisma";
import test from "node:test";

/**
 * @typedef {{ readonly prismaOperationWithLogBrewSpan: typeof prismaOperationWithLogBrewSpan }} Entry
 */

const START_MS = 0;

/**
 * @param {Entry} entry
 * @returns {Promise<string>} the recorded batch with random event ID suffixes masked
 */
async function recordFindMany(entry) {
  const client = createLogBrewNodeClient({ apiKey: "TEST_API_KEY", automaticDelivery: false, captureRuntimeContext: false, transport: RecordingTransport.alwaysAccept() });
  await entry.prismaOperationWithLogBrewSpan(
    { args: { where: { id: 1 } }, model: "Order", operation: "findMany", query: async () => [] },
    { client, databaseName: "app", id: "span_prisma_entries", now: () => "2026-06-02T10:00:00.000Z", nowMs: () => START_MS, spanIdFactory: () => "b7ad6b7169203331", traceIdFactory: () => "4bf92f3577b34da6a3ce929d0e0e4736" }
  );
  return client.previewJson().replaceAll(/_[0-9a-f]{32}"/gu, '_RANDOM"');
}

await test("CommonJS and ES module entries record the same Prisma span", async () => {
  const json = await recordFindMany({ prismaOperationWithLogBrewSpan });
  assert.match(json, /"span_prisma_entries"/u);
  assert.equal(await recordFindMany(commonJs), json);
});
