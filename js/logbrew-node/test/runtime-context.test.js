import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { arch, release, tmpdir, type } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";

import { RecordingTransport } from "@logbrew/sdk";
import { addLogBrewPackageService, createLogBrewNodeClient } from "../index.js";

const FIXED_TIMESTAMP = "2026-08-02T10:00:00Z";
const startDirectory = process.cwd();
const scratchDirectory = mkdtempSync(join(tmpdir(), "logbrew-node-context-"));

before(() => { process.chdir(scratchDirectory); });
after(() => {
  process.chdir(startDirectory);
  rmSync(scratchDirectory, { recursive: true, force: true });
});

async function capturedAttributes(createClient, config = {}) {
  const client = createClient({
    apiKey: "TEST_API_KEY",
    automaticDelivery: false,
    ...config
  });
  client.log("runtime-context", FIXED_TIMESTAMP, {
    level: "info",
    message: "runtime context"
  });
  const attributes = JSON.parse(client.previewJson()).events[0].attributes;
  await client.shutdown(RecordingTransport.alwaysAccept());
  return attributes;
}

function expectedDefaultContext() {
  return {
    schemaVersion: 1,
    resource: {
      runtime: { name: "node", version: process.versions.node },
      operatingSystem: { name: type(), version: release() },
      device: { architecture: arch() }
    }
  };
}

test("Node client adds only bounded non-unique runtime context by default", async () => {
  const markerName = "LOGBREW_RUNTIME_CONTEXT_PRIVATE_MARKER";
  const markerValue = "must-not-enter-telemetry";
  process.env[markerName] = markerValue;
  let attributes;
  try {
    attributes = await capturedAttributes(createLogBrewNodeClient);
  } finally {
    delete process.env[markerName];
  }

  assert.deepEqual(attributes.context, expectedDefaultContext());
  const serialized = JSON.stringify(attributes);
  assert.equal(serialized.includes(markerName), false);
  assert.equal(serialized.includes(markerValue), false);
  assert.deepEqual(Object.keys(attributes.context.resource).sort(), [
    "device",
    "operatingSystem",
    "runtime"
  ]);
});

test("explicit context replaces named defaults and extends device classification", async () => {
  const callerContext = Object.freeze({
    schemaVersion: 1,
    resource: Object.freeze({
      service: Object.freeze({ name: "checkout-api", version: "1.4.0" }),
      runtime: Object.freeze({ name: "bun", version: "1.2.3" }),
      operatingSystem: Object.freeze({ name: "TestOS", version: "4.5" }),
      device: Object.freeze({ model: "container" }),
      application: Object.freeze({ name: "checkout", version: "1.4.0" })
    }),
    tags: Object.freeze({ plan: "team" })
  });

  const attributes = await capturedAttributes(createLogBrewNodeClient, { context: callerContext });

  assert.deepEqual(attributes.context, {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-api", version: "1.4.0" },
      runtime: { name: "bun", version: "1.2.3" },
      operatingSystem: { name: "TestOS", version: "4.5" },
      device: { model: "container", architecture: arch() },
      application: { name: "checkout", version: "1.4.0" }
    },
    tags: { plan: "team" }
  });
  assert.equal(callerContext.resource.device.architecture, undefined);
});

test("createLogBrewNodeClient rejects invalid configuration", () => {
  const invalidCases = [
    [{ captureRuntimeContext: "yes" }, /captureRuntimeContext must be a boolean/u],
    [{ breadcrumbs: "yes" }, /breadcrumbs must be a boolean/u],
    [{ context: { resource: { runtime: { name: "node" } } } }, /schemaVersion must be 1/u],
    [
      { persistentQueue: {}, persistentQueuePath: "/tmp/logbrew-mutually-exclusive-test" },
      /persistentQueue and persistentQueuePath are mutually exclusive/u
    ]
  ];
  for (const [config, pattern] of invalidCases) {
    assert.throws(
      () => createLogBrewNodeClient({ apiKey: "TEST_API_KEY", automaticDelivery: false, ...config }),
      pattern
    );
  }
});

async function withLogBrewEnvironment(values, callback) {
  const names = ["LOGBREW_SERVICE_NAME", "LOGBREW_ENVIRONMENT", "LOGBREW_RELEASE"];
  const previous = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  for (const name of names) {
    if (values[name] === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = values[name];
    }
  }
  try {
    return await callback();
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = previous[name];
      }
    }
  }
}

test("LOGBREW_* environment variables populate bounded resource fields without overriding explicit context", async () => {
  const populated = await withLogBrewEnvironment({
    LOGBREW_SERVICE_NAME: " checkout-api ",
    LOGBREW_ENVIRONMENT: "production",
    LOGBREW_RELEASE: "checkout@1.4.0"
  }, () => capturedAttributes(createLogBrewNodeClient));

  assert.deepEqual(populated.context.resource.service, { name: "checkout-api" });
  assert.deepEqual(populated.context.resource.deployment, {
    environment: "production",
    release: "checkout@1.4.0"
  });
  assert.deepEqual(populated.context.resource.runtime, expectedDefaultContext().resource.runtime);

  const merged = await withLogBrewEnvironment({
    LOGBREW_SERVICE_NAME: "from-environment",
    LOGBREW_ENVIRONMENT: "staging",
    LOGBREW_RELEASE: "checkout@9.9.9"
  }, () => capturedAttributes(createLogBrewNodeClient, {
    captureRuntimeContext: false,
    context: {
      schemaVersion: 1,
      resource: {
        service: { name: "checkout-api", version: "1.4.0" },
        deployment: { release: "checkout@1.4.0" }
      }
    }
  }));

  assert.deepEqual(merged.context, {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-api", version: "1.4.0" },
      deployment: { environment: "staging", release: "checkout@1.4.0" }
    }
  });

  const ignored = await withLogBrewEnvironment({
    LOGBREW_SERVICE_NAME: "   ",
    LOGBREW_ENVIRONMENT: "x".repeat(257),
    LOGBREW_RELEASE: "checkout\n1.4.0"
  }, () => capturedAttributes(createLogBrewNodeClient));

  assert.deepEqual(ignored.context, expectedDefaultContext());
});

async function inApp(packageJson, callback) {
  const appDirectory = mkdtempSync(join(scratchDirectory, "app-"));
  writeFileSync(join(appDirectory, "package.json"), packageJson);
  const workingDirectory = join(appDirectory, "src");
  mkdirSync(workingDirectory);
  process.chdir(workingDirectory);
  try {
    return await withLogBrewEnvironment({}, callback);
  } finally {
    process.chdir(scratchDirectory);
  }
}

test("the nearest usable package.json name fills the service unless configured or disabled", async () => {
  const discovered = await inApp(JSON.stringify({ name: "todos-api" }), () => capturedAttributes(createLogBrewNodeClient));
  assert.deepEqual(discovered.context, {
    schemaVersion: 1,
    resource: { service: { name: "todos-api" }, ...expectedDefaultContext().resource }
  });

  const disabled = await inApp(JSON.stringify({ name: "todos-api" }), () => capturedAttributes(createLogBrewNodeClient, {
    captureRuntimeContext: false
  }));
  assert.equal(disabled.context, undefined);

  const explicitDisabled = await capturedAttributes(createLogBrewNodeClient, {
    captureRuntimeContext: false,
    context: { schemaVersion: 1, tags: { plan: "team" } }
  });
  assert.deepEqual(explicitDisabled.context, { schemaVersion: 1, tags: { plan: "team" } });

  const fromEnvironment = await inApp(JSON.stringify({ name: "todos-api" }), () => withLogBrewEnvironment(
    { LOGBREW_SERVICE_NAME: "checkout-api" },
    () => capturedAttributes(createLogBrewNodeClient)
  ));
  const explicit = await inApp(JSON.stringify({ name: "todos-api" }), () => capturedAttributes(createLogBrewNodeClient, {
    context: { schemaVersion: 1, resource: { service: { name: "checkout-api" } } }
  }));
  assert.deepEqual(fromEnvironment.context.resource.service, { name: "checkout-api" });
  assert.deepEqual(explicit.context.resource.service, { name: "checkout-api" });

  for (const packageJson of [JSON.stringify({ private: true }), JSON.stringify({ name: "x".repeat(257) }), "{"]) {
    const attributes = await inApp(packageJson, () => capturedAttributes(createLogBrewNodeClient));
    assert.deepEqual(attributes.context, expectedDefaultContext());
  }
});

test("addLogBrewPackageService adds the package.json name only where no service is set", async () => {
  const deployment = { schemaVersion: 1, resource: { deployment: { environment: "production" } } };
  const named = { schemaVersion: 1, resource: { service: { name: "checkout-api" } } };
  const results = await inApp(JSON.stringify({ name: "todos-api" }), () => [undefined, deployment, named].map(addLogBrewPackageService));
  const unnamed = await inApp(JSON.stringify({ private: true }), () => addLogBrewPackageService(undefined));

  assert.deepEqual(results, [
    { schemaVersion: 1, resource: { service: { name: "todos-api" } } },
    { schemaVersion: 1, resource: { deployment: { environment: "production" }, service: { name: "todos-api" } } },
    named
  ]);
  assert.equal(unnamed, undefined);
});
