import { EXIT_OK, assertAgentTimelinePayload, assertAgentTimelineSummary, assertEventTypes, assertSuccessSummary, runNode } from "./example-helpers.js";
import { parseJson, pick } from "./capture-helpers.js";
import assert from "node:assert/strict";
import test from "node:test";

/**
 * @typedef {{
 *   readonly args: readonly string[],
 *   readonly kind: "standard" | "timeline",
 *   readonly sdkName?: string
 * }} ExampleCase
 */

/** @type {readonly ExampleCase[]} */
const EXAMPLE_CASES = [
  { args: ["examples/index.mjs"], kind: "standard", sdkName: "smoke-app" },
  { args: ["examples/index.mjs", "real-user-smoke:cjs"], kind: "standard", sdkName: "smoke-app-cjs" },
  { args: ["examples/index.mjs", "readme-example"], kind: "standard" },
  { args: ["examples/readme-example.cjs"], kind: "standard" },
  { args: ["examples/agent-timeline.mjs"], kind: "timeline" },
  { args: ["examples/index.mjs", "agent-timeline:cjs"], kind: "timeline" }
];

/**
 * @param {unknown} payload
 * @param {unknown} summary
 * @param {string | undefined} sdkName
 * @returns {void}
 */
function assertStandardExample(payload, summary, sdkName) {
  if (sdkName !== undefined) {
    assert.equal(pick(payload, "sdk.name"), sdkName);
  }
  assertEventTypes(payload);
  assertSuccessSummary(summary);
}

/**
 * @param {ExampleCase} example
 * @returns {Promise<void>}
 */
async function assertExampleRuns({ args, kind, sdkName }) {
  const result = await runNode(args);
  assert.equal(result.status, EXIT_OK, result.stderr);
  const payload = parseJson(result.stdout);
  const summary = parseJson(result.stderr);
  if (kind === "timeline") {
    assertAgentTimelinePayload(payload);
    assertAgentTimelineSummary(summary);
    return;
  }
  assertStandardExample(payload, summary, sdkName);
}

await test("repo checkout examples run directly and through the launcher", async () => {
  await Promise.all(EXAMPLE_CASES.map(async (example) => assertExampleRuns(example)));
});
