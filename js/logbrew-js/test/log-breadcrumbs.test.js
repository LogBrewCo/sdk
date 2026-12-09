import { RecordingTransport, createIssueAttributesFromError, installBrowserBreadcrumbs, installLogBrewConsoleCapture } from "@logbrew/sdk";
import { eventById, lastPayload, pick, sampleClient } from "./tracing-helpers.js";
import assert from "node:assert/strict";
import test from "node:test";

/**
 * @import { LogBrewClient } from "@logbrew/sdk"
 * @typedef {(...args: readonly unknown[]) => void} ConsoleMethod
 * @typedef {{ readonly error: ConsoleMethod, readonly info: ConsoleMethod, readonly warn: ConsoleMethod }} ConsoleTarget
 */

const TIMESTAMP = "2026-06-02T10:00:07.000Z";
const BREADCRUMB_LIMIT = 64;
const CONSOLE_CALLS = 70;
const FIRST_KEPT_CALL = 7;
const MESSAGE_LIMIT = 512;
const LONG_TEMPLATE_LENGTH = 600;

/**
 * @returns {ConsoleTarget}
 */
function silentConsole() {
  return { error() {}, info() {}, warn() {} };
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

await test("console capture and client logs become ordered breadcrumbs on the next issue", async () => {
  const client = sampleClient();
  const targetConsole = silentConsole();
  const capture = captureConsole(client, targetConsole);
  targetConsole.info("checkout %s started", "buyer@example.com");
  client.log("evt_log_retry", TIMESTAMP, { level: "warn", logger: "payments", message: "payment\nretry scheduled" });
  client.log("evt_log_plain", TIMESTAMP, { level: "info", message: "cart loaded" });
  targetConsole.error(new TypeError("card 4242 declined"));
  capture.uninstall();
  const attributes = await sentIssue(client);
  assert.deepEqual(pick(attributes, "breadcrumbs"), [
    { category: "console", level: "info", message: "checkout %s started", timestamp: TIMESTAMP, type: "debug" },
    { category: "log.payments", level: "warning", message: "payment retry scheduled", timestamp: TIMESTAMP, type: "debug" },
    { category: "log.app", level: "info", message: "cart loaded", timestamp: TIMESTAMP, type: "debug" },
    { category: "console", level: "error", message: "TypeError", timestamp: TIMESTAMP, type: "debug" }
  ]);
  assert.equal(pick(attributes, "breadcrumbsTruncated"), undefined);
});

await test("log breadcrumbs keep the newest 64 entries and 512 characters each", async () => {
  const client = sampleClient();
  const targetConsole = silentConsole();
  captureConsole(client, targetConsole, { levels: ["warn"] });
  for (let call = 1; call <= CONSOLE_CALLS; call += 1) {
    targetConsole.warn(`${String(call).padStart(2, "0")} ${"x".repeat(LONG_TEMPLATE_LENGTH)}`, { cardNumber: "4242" });
  }
  const attributes = await sentIssue(client);
  const breadcrumbs = /** @type {readonly unknown[]} */ (pick(attributes, "breadcrumbs"));
  assert.equal(breadcrumbs.length, BREADCRUMB_LIMIT);
  assert.equal(pick(attributes, "breadcrumbsTruncated"), true);
  assert.ok(String(pick(breadcrumbs, "0.message")).startsWith(`0${FIRST_KEPT_CALL} `));
  assert.ok(breadcrumbs.every((breadcrumb) => String(pick(breadcrumb, "message")).length === MESSAGE_LIMIT));
  assert.equal(JSON.stringify(breadcrumbs).includes("4242"), false);
});

await test("console capture adds no second breadcrumb when browser breadcrumbs watch the same console", async () => {
  for (const browserFirst of [true, false]) {
    const client = sampleClient();
    const targetConsole = silentConsole();
    const restore = browserFirst ? installBrowserBreadcrumbs({ console: targetConsole }, client, { navigation: false, network: false }) : undefined;
    const capture = captureConsole(client, targetConsole);
    const restoreLater = browserFirst ? undefined : installBrowserBreadcrumbs({ console: targetConsole }, client, { navigation: false, network: false });
    targetConsole.warn("inventory low");
    capture.uninstall();
    restore?.();
    restoreLater?.();
    const breadcrumbs = /** @type {readonly unknown[]} */ (pick(await sentIssue(client), "breadcrumbs"));
    assert.deepEqual(breadcrumbs.map((breadcrumb) => pick(breadcrumb, "message")), ["inventory low"]);
    assert.equal(pick(breadcrumbs, "0.category"), "console");
  }
});

await test("log breadcrumbs stay off when turned off or when an integration owns the trail", async () => {
  const optedOut = sampleClient();
  const optedOutConsole = silentConsole();
  captureConsole(optedOut, optedOutConsole, { breadcrumbs: false });
  optedOutConsole.warn("inventory low");
  const owned = sampleClient();
  Reflect.set(owned, "breadcrumbProvider", () => ({ breadcrumbs: [], truncated: false }));
  const ownedConsole = silentConsole();
  captureConsole(owned, ownedConsole);
  ownedConsole.warn("inventory low");
  owned.log("evt_log_owned", TIMESTAMP, { level: "info", message: "cart loaded" });
  assert.equal(pick(await sentIssue(optedOut), "breadcrumbs"), undefined);
  assert.equal(pick(await sentIssue(owned), "breadcrumbs"), undefined);
});
