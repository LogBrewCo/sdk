import { RecordingTransport, createIssueAttributesFromError, installBrowserBreadcrumbs, installLogBrewConsoleCapture } from "@logbrew/sdk";
import { eventById, items, lastPayload, pick, sampleClient } from "./tracing-helpers.js";
import assert from "node:assert/strict";
import { createClient } from "./capture-helpers.js";
import test from "node:test";

/**
 * @import { LogBrewClient } from "@logbrew/sdk"
 * @typedef {(...args: readonly unknown[]) => void} ConsoleMethod
 * @typedef {{ readonly error: ConsoleMethod, readonly info: ConsoleMethod, readonly warn: ConsoleMethod }} ConsoleTarget
 */

const TIMESTAMP = "2026-06-02T10:00:07.000Z";
const BREADCRUMB_LIMIT = 64;
const CONSOLE_CALLS = 70;
const FIRST_CALL = 1;
const CALL_DIGITS = 2;
const FIRST_KEPT_CALL = 7;
const MESSAGE_LIMIT = 512;
const LONG_TEMPLATE_LENGTH = 600;

/**
 * @returns {undefined}
 */
function ignoreConsoleCall() {
  return undefined;
}

/**
 * @returns {ConsoleTarget}
 */
function silentConsole() {
  return { error: ignoreConsoleCall, info: ignoreConsoleCall, warn: ignoreConsoleCall };
}

/**
 * @param {LogBrewClient} client
 * @param {ConsoleTarget} targetConsole
 * @param {Readonly<Record<string, unknown>>} [options]
 * @returns {ReturnType<typeof installLogBrewConsoleCapture>}
 */
function captureConsole(client, targetConsole, options = {}) {
  return installLogBrewConsoleCapture({ client, console: targetConsole, timestamp: () => TIMESTAMP, ...options });
}

/**
 * @param {LogBrewClient} client
 * @returns {Promise<unknown>}
 */
async function sentIssue(client) {
  client.issue("evt_issue_breadcrumbs", TIMESTAMP, createIssueAttributesFromError(new Error("payment declined")));
  const transport = RecordingTransport.alwaysAccept();
  await client.flush(transport);
  return pick(eventById(lastPayload(transport), "evt_issue_breadcrumbs"), "attributes");
}

/**
 * @param {LogBrewClient} client
 * @param {ConsoleTarget} targetConsole
 * @returns {ReturnType<typeof installBrowserBreadcrumbs>}
 */
function watchConsole(client, targetConsole) {
  return installBrowserBreadcrumbs({ console: targetConsole }, client, { navigation: false, network: false });
}

/**
 * @param {unknown} attributes
 * @returns {void}
 */
function assertOneConsoleBreadcrumb(attributes) {
  const breadcrumbs = items(pick(attributes, "breadcrumbs"));
  assert.deepEqual(breadcrumbs.map((breadcrumb) => pick(breadcrumb, "message")), ["inventory low"]);
  assert.equal(pick(breadcrumbs, "0.category"), "console");
}

/**
 * @param {ConsoleTarget} targetConsole
 * @returns {(event: unknown) => boolean}
 */
function filterThatLogs(targetConsole) {
  return (event) => {
    if (pick(event, "attributes.message") === "inventory low") {
      targetConsole.info("filter ran");
    }
    return true;
  };
}

/**
 * @returns {Promise<unknown>}
 */
async function mixedTrailAttributes() {
  const client = sampleClient();
  const targetConsole = silentConsole();
  const capture = captureConsole(client, targetConsole);
  targetConsole.info("checkout %s started", "buyer@example.com");
  client.log("evt_log_retry", TIMESTAMP, { level: "warn", logger: "payments", message: "payment\nretry scheduled" });
  client.log("evt_log_plain", TIMESTAMP, { level: "info", message: "cart loaded" });
  targetConsole.error(new TypeError("card 4242 declined"));
  capture.uninstall();
  return sentIssue(client);
}

/**
 * @returns {Promise<unknown>}
 */
async function overflowAttributes() {
  const client = sampleClient();
  const targetConsole = silentConsole();
  captureConsole(client, targetConsole, { levels: ["warn"] });
  for (const index of Array.from({ length: CONSOLE_CALLS }).keys()) {
    targetConsole.warn(`${String(index + FIRST_CALL).padStart(CALL_DIGITS, "0")} ${"x".repeat(LONG_TEMPLATE_LENGTH)}`, { cardNumber: "4242" });
  }
  return sentIssue(client);
}

await test("console capture and client logs become ordered breadcrumbs on the next issue", async () => {
  const attributes = await mixedTrailAttributes();
  assert.deepEqual(pick(attributes, "breadcrumbs"), [
    { category: "console", level: "info", message: "checkout %s started", timestamp: TIMESTAMP, type: "debug" },
    { category: "log.payments", level: "warning", message: "payment retry scheduled", timestamp: TIMESTAMP, type: "debug" },
    { category: "log.app", level: "info", message: "cart loaded", timestamp: TIMESTAMP, type: "debug" },
    { category: "console", level: "error", message: "TypeError", timestamp: TIMESTAMP, type: "debug" }
  ]);
  assert.equal(pick(attributes, "breadcrumbsTruncated"), undefined);
});

await test("log breadcrumbs keep the newest 64 entries and 512 characters each", async () => {
  const attributes = await overflowAttributes();
  const breadcrumbs = items(pick(attributes, "breadcrumbs"));
  assert.equal(breadcrumbs.length, BREADCRUMB_LIMIT);
  assert.equal(pick(attributes, "breadcrumbsTruncated"), true);
  assert.ok(String(pick(breadcrumbs, "0.message")).startsWith(`0${FIRST_KEPT_CALL} `));
  assert.ok(breadcrumbs.every((breadcrumb) => String(pick(breadcrumb, "message")).length === MESSAGE_LIMIT));
  assert.equal(JSON.stringify(breadcrumbs).includes("4242"), false);
});

await test("console capture adds no second breadcrumb when browser breadcrumbs already watch the console", async () => {
  const client = sampleClient();
  const targetConsole = silentConsole();
  const restore = watchConsole(client, targetConsole);
  const capture = captureConsole(client, targetConsole);
  targetConsole.warn("inventory low");
  capture.uninstall();
  restore();
  assertOneConsoleBreadcrumb(await sentIssue(client));
});

await test("console capture adds no second breadcrumb when browser breadcrumbs watch the console later", async () => {
  const client = sampleClient();
  const targetConsole = silentConsole();
  const capture = captureConsole(client, targetConsole);
  const restore = watchConsole(client, targetConsole);
  targetConsole.warn("inventory low");
  capture.uninstall();
  restore();
  assertOneConsoleBreadcrumb(await sentIssue(client));
});

await test("a console call inside an event filter adds no log breadcrumb for the outer call", async () => {
  const targetConsole = silentConsole();
  const client = createClient({ eventFilter: filterThatLogs(targetConsole) });
  captureConsole(client, targetConsole);
  targetConsole.warn("inventory low");
  const breadcrumbs = items(pick(await sentIssue(client), "breadcrumbs"));
  assert.deepEqual(breadcrumbs.map((breadcrumb) => pick(breadcrumb, "category")), ["console", "console"]);
  assert.deepEqual(breadcrumbs.map((breadcrumb) => pick(breadcrumb, "message")), ["filter ran", "inventory low"]);
});

await test("log breadcrumbs stay off when turned off", async () => {
  const client = sampleClient();
  const targetConsole = silentConsole();
  captureConsole(client, targetConsole, { breadcrumbs: false });
  targetConsole.warn("inventory low");
  assert.equal(pick(await sentIssue(client), "breadcrumbs"), undefined);
});

await test("log breadcrumbs stay off when an integration owns the trail", async () => {
  const client = sampleClient();
  Reflect.set(client, "breadcrumbProvider", () => ({ breadcrumbs: [], truncated: false }));
  const targetConsole = silentConsole();
  captureConsole(client, targetConsole);
  targetConsole.warn("inventory low");
  client.log("evt_log_owned", TIMESTAMP, { level: "info", message: "cart loaded" });
  assert.equal(pick(await sentIssue(client), "breadcrumbs"), undefined);
});
