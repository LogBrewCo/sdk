import * as esm from "@logbrew/prisma";
import { RecordingTransport } from "@logbrew/sdk";
import assert from "node:assert/strict";
import { createLogBrewNodeClient } from "@logbrew/node";
import { createRequire } from "node:module";
import test from "node:test";

/**
 * @typedef {Pick<typeof esm, "prismaOperationWithLogBrewSpan">} Entry
 */

/** @type {Entry} */
const commonJs = createRequire(import.meta.url)("@logbrew/prisma");

/**
 * @param {Entry} entry
 * @returns {Promise<string>} the recorded batch with random event ID suffixes masked
 */
async function recordFindMany(entry) {
  const client = createLogBrewNodeClient({ apiKey: "TEST_API_KEY", automaticDelivery: false, captureRuntimeContext: false, transport: RecordingTransport.alwaysAccept() });
  await entry.prismaOperationWithLogBrewSpan(
    { args: { where: { id: 1 } }, model: "Order", operation: "findMany", query: async () => [] },
    { client, databaseName: "app", id: "span_prisma_entries", now: () => "2026-06-02T10:00:00.000Z", nowMs: () => 0, spanIdFactory: () => "b7ad6b7169203331", traceIdFactory: () => "4bf92f3577b34da6a3ce929d0e0e4736" }
  );
  return client.previewJson().replaceAll(/_[0-9a-f]{32}"/gu, '_RANDOM"');
}

await test("CommonJS and ES module entries record the same Prisma span", async () => {
  const json = await recordFindMany(esm);
  assert.match(json, /"span_prisma_entries"/u);
  assert.equal(await recordFindMany(commonJs), json);
});
