#!/usr/bin/env node
import process from "node:process";

const COMMAND_ARGUMENT = 2;
const FAILURE = 1;
const commands = new Map([
  ["readme-example", async () => import("./readme-example.mjs")],
  ["real-user-smoke", async () => import("./real-user-smoke.mjs")]
]);
const help = [
  "Usage: node node_modules/@logbrew/angular/examples/index.mjs [command]",
  "",
  "Commands:",
  "  readme-example    Run the README-sized Angular example",
  "  real-user-smoke   Run the full Angular real-user smoke example",
  "",
  "npm --prefix node_modules/@logbrew/angular/examples run readme-example",
  "npm --prefix node_modules/@logbrew/angular/examples run real-user-smoke",
  "node node_modules/@logbrew/angular/examples/index.mjs readme-example",
  "node node_modules/@logbrew/angular/examples/index.mjs real-user-smoke"
];

/**
 * @param {readonly string[]} lines
 * @returns {void}
 */
function printLines(lines) {
  process.stdout.write(`${lines.join("\n")}\n`);
}

const command = process.argv[COMMAND_ARGUMENT] ?? "real-user-smoke";
const runExample = commands.get(command);

if (command === "--help" || command === "-h") {
  printLines(help);
} else if (command === "--list") {
  /** @type {string[]} */
  const lines = [];
  for (const name of commands.keys()) {
    lines.push(`${name} -> node node_modules/@logbrew/angular/examples/index.mjs ${name} (${name}.mjs)`);
  }
  printLines(lines);
} else if (runExample === undefined) {
  process.stderr.write(`Unknown command: ${command}\n`);
  process.exitCode = FAILURE;
} else {
  await runExample();
}
