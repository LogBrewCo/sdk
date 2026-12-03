#!/usr/bin/env node
const commands = {
  "first-useful-telemetry": () => import("./first-useful-telemetry.mjs"),
  "persistent-delivery": () => import("./persistent-delivery.mjs"),
  "readme-example": () => import("./readme-example.mjs"),
  "real-user-smoke": () => import("./real-user-smoke.mjs")
};

const command = process.argv[2] ?? "real-user-smoke";

if (command === "--help" || command === "-h") {
  console.log("Usage: node node_modules/@logbrew/node/examples/index.mjs [command]");
  console.log("");
  console.log("Commands:");
  console.log("  first-useful-telemetry  Run the first useful Node.js telemetry example");
  console.log("  persistent-delivery    Run the opt-in encrypted restart-recovery example");
  console.log("  readme-example    Run the README-sized Node.js example");
  console.log("  real-user-smoke   Run the full Node.js real-user smoke example");
  console.log("");
  console.log("npm --prefix node_modules/@logbrew/node/examples run first-useful-telemetry");
  console.log("npm --prefix node_modules/@logbrew/node/examples run persistent-delivery");
  console.log("npm --prefix node_modules/@logbrew/node/examples run readme-example");
  console.log("npm --prefix node_modules/@logbrew/node/examples run real-user-smoke");
  console.log("node node_modules/@logbrew/node/examples/index.mjs first-useful-telemetry");
  console.log("node node_modules/@logbrew/node/examples/index.mjs persistent-delivery");
  console.log("node node_modules/@logbrew/node/examples/index.mjs readme-example");
  console.log("node node_modules/@logbrew/node/examples/index.mjs real-user-smoke");
  process.exit(0);
}

if (command === "--list") {
  for (const name of Object.keys(commands)) {
    console.log(`${name} -> node node_modules/@logbrew/node/examples/index.mjs ${name} (${name}.mjs)`);
  }
  process.exit(0);
}

const runExample = commands[command];
if (!runExample) {
  console.error(`Unknown command: ${command}`);
  process.exit(1);
}

await runExample();
