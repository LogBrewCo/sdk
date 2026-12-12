import { createClient, fieldOfEach, pick, previewEvents } from "./capture-helpers.js";
import { SdkError } from "@logbrew/sdk";
import assert from "node:assert/strict";
import test from "node:test";

/**
 * @import { LogBrewClient } from "@logbrew/sdk"
 */

const TIMESTAMP = "2026-06-02T10:00:03Z";
const NO_EVENTS = 0;
const NO_DURATION_MS = 0;
const SPAN_DURATION_MS = 60_000;
const SHORT_FORM_TYPES = ["release", "environment", "issue", "log", "span", "action", "metric", "issue"];
const RANDOM_HEX_ID = /^[\da-f]{32}$/u;

/** @type {readonly (readonly [string, string])[]} */
const CAPTURE_METHODS = [
  ["release", "release"],
  ["environment", "environment"],
  ["issue", "issue"],
  ["issueWithAdmission", "issue"],
  ["log", "log"],
  ["span", "span"],
  ["action", "action"],
  ["metric", "metric"]
];

/** @type {readonly (readonly unknown[])[]} */
const WRONG_SHAPES = [
  [],
  ["worker started"],
  [{ level: "info", message: "worker started" }, TIMESTAMP],
  ["evt_log_001", TIMESTAMP],
  ["evt_log_001", TIMESTAMP, "worker started"],
  ["evt_log_001", TIMESTAMP, ["worker started"]]
];

/**
 * @param {LogBrewClient} client
 * @returns {void}
 */
function captureShortForms(client) {
  client.release({ version: "1.2.3" });
  client.environment({ name: "production" });
  client.issue({ level: "error", title: "Checkout timeout" });
  client.log({ level: "info", logger: "job-runner", message: "worker started" });
  client.span({ durationMs: SPAN_DURATION_MS, name: "GET /health", spanId: "span_001", status: "ok", traceId: "trace_001" });
  client.action({ name: "deploy", status: "success" });
  client.metric({ kind: "counter", name: "checkout.requests", temporality: "delta", unit: "{request}", value: 42 });
  assert.deepEqual(client.issueWithAdmission({ level: "error", title: "Checkout timeout" }), { status: "admitted" });
}

/**
 * @param {unknown} id
 * @param {number} index
 * @returns {boolean}
 */
function hasSdkEventId(id, index) {
  const prefix = `evt_${SHORT_FORM_TYPES[index] ?? ""}_`;
  return typeof id === "string" && id.startsWith(prefix) && RANDOM_HEX_ID.test(id.slice(prefix.length));
}

/**
 * @param {unknown} event
 * @param {number} before
 * @param {number} after
 * @returns {boolean}
 */
function startsInWindow(event, before, after) {
  const timestamp = pick(event, "timestamp");
  const duration = Number(pick(event, "attributes.durationMs") ?? NO_DURATION_MS);
  const time = Date.parse(String(timestamp)) + duration;
  return time >= before && time <= after && new Date(time - duration).toISOString() === timestamp;
}

await test("capture methods given only attributes add an SDK-made event ID and the event start time", () => {
  const client = createClient();
  const before = Date.now();
  captureShortForms(client);
  const after = Date.now();
  const events = previewEvents(client);
  const ids = fieldOfEach(events, "id");
  assert.deepEqual(fieldOfEach(events, "type"), SHORT_FORM_TYPES);
  assert.ok(ids.every((id, index) => hasSdkEventId(id, index)) && new Set(ids).size === ids.length, JSON.stringify(ids));
  assert.ok(events.every((event) => startsInWindow(event, before, after)), JSON.stringify(fieldOfEach(events, "timestamp")));
});

await test("capture calls with a wrong argument shape throw a validation error that names both forms", () => {
  const client = createClient();
  for (const [method, type] of CAPTURE_METHODS) {
    /** @type {unknown} */
    const capture = Reflect.get(client, method);
    assert.ok(typeof capture === "function");
    for (const args of WRONG_SHAPES) {
      assert.throws(() => Reflect.apply(capture, client, args), new SdkError("validation_error", `${type} takes (attributes) or (id, timestamp, attributes)`));
    }
  }
  assert.equal(client.pendingEvents(), NO_EVENTS);
});
