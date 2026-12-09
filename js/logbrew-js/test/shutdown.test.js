import { deliverUnchecked, heldTransport, sampleClient } from "./batch-helpers.js";
import { RecordingTransport } from "@logbrew/sdk";
import assert from "node:assert/strict";
import test from "node:test";

/**
 * @import { LogBrewClient } from "@logbrew/sdk"
 */

const SERVER_ERROR = 500;
const NO_RETRIES = 0;
const NO_EVENTS = 0;
const ONE = 1;
const TWO = 2;

/**
 * @param {LogBrewClient} client
 * @returns {void}
 */
function assertClosedIgnoresCapture(client) {
  client.clearBreadcrumbs();
  assert.doesNotThrow(
    () => {
      client.log("evt_shutdown_closed", "2026-06-02T10:00:03Z", { level: "info", message: "closed" });
      client.addBreadcrumb({ category: "checkout", message: "late step" }, "2026-06-02T10:00:04Z");
    }
  );
  assert.equal(client.pendingEvents(), NO_EVENTS);
  assert.equal(client.clearBreadcrumbs(), NO_EVENTS);
}

/**
 * @param {LogBrewClient} client
 * @returns {Promise<void>}
 */
async function assertShutdownRetryCloses(client) {
  assert.equal(client.pendingEvents(), ONE);
  assert.equal(client.clearBreadcrumbs(), NO_EVENTS);
  client.log("evt_shutdown_retry", "2026-06-02T10:00:02Z", { level: "warning", message: "retry" });
  const response = await client.shutdown(RecordingTransport.alwaysAccept());
  assert.equal(response.batches, TWO);
  assert.equal(client.pendingEvents(), NO_EVENTS);
  assert.equal(client.pendingBytes(), NO_EVENTS);
  assertClosedIgnoresCapture(client);
}

await test("shutdown ignores capture while closing and reopens an intact queue after failure", async () => {
  const client = sampleClient({ maxRetries: NO_RETRIES });
  const held = heldTransport();
  client.log("evt_shutdown_001", "2026-06-02T10:00:00Z", { level: "info", message: "queued" });
  client.clearBreadcrumbs();

  const shutdownPromise = deliverUnchecked(client, "shutdown", held.transport);
  await held.started;
  assert.doesNotThrow(
    () => {
      client.log("evt_shutdown_blocked", "2026-06-02T10:00:01Z", { level: "info", message: "blocked" });
      client.addBreadcrumb({ category: "checkout", message: "closing step" }, "2026-06-02T10:00:01Z");
    }
  );
  held.release({ statusCode: SERVER_ERROR });
  await assert.rejects(shutdownPromise, /unexpected transport status 500/u);

  await assertShutdownRetryCloses(client);
});
