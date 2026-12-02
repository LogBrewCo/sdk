import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { RecordingTransport } from "@logbrew/sdk";
import {
  addLogBrewBreadcrumb,
  createLogBrewNodeClient,
  createLogBrewTraceContext,
  getActiveLogBrewTrace,
  runWithLogBrewTrace,
  setLogBrewUser
} from "../index.js";

const TIMESTAMP = "2026-06-02T10:00:00Z";

function logContext(client) {
  client.log("evt_log", TIMESTAMP, { message: "checkout", level: "info" });
  return JSON.parse(client.previewJson()).events.at(-1).attributes.context;
}

function newClient() {
  return createLogBrewNodeClient({ apiKey: "TEST_API_KEY", transport: RecordingTransport.alwaysAccept(), automaticDelivery: false, captureRuntimeContext: false });
}

test("a user set in one request reaches that request's events only", async () => {
  const client = newClient();
  const first = await runWithLogBrewTrace(createLogBrewTraceContext({}), async () => {
    assert.equal(setLogBrewUser("user-42"), true);
    await Promise.resolve();
    return logContext(client);
  });
  const second = runWithLogBrewTrace(createLogBrewTraceContext({}), () => logContext(client));

  assert.deepEqual(first.subject, { id: "user-42", kind: "user" });
  assert.equal(second.subject, undefined);
  assert.equal(setLogBrewUser("user-42"), false, "outside a request the call does nothing");
  assert.equal(logContext(client), undefined);
});

test("anonymous users are supported and invalid ids or kinds are rejected", () => {
  const client = newClient();
  const context = runWithLogBrewTrace(createLogBrewTraceContext({}), () => {
    setLogBrewUser("visitor-7", { kind: "anonymous" });
    return logContext(client);
  });
  assert.deepEqual(context.subject, { id: "visitor-7", kind: "anonymous" });
  for (const [id, options] of [["", {}], ["x".repeat(201), {}], ["user\n1", {}], ["user-1", { kind: "admin" }]]) {
    assert.throws(() => setLogBrewUser(id, options), /LogBrew user/u);
  }
});

test("a second copy of the package, as a bundler loads one, sees the request scope, user, and breadcrumbs", () => {
  const packageDirectory = dirname(dirname(fileURLToPath(import.meta.url)));
  const copyDirectory = mkdtempSync(join(tmpdir(), "logbrew-node-copy-"));
  try {
    cpSync(packageDirectory, copyDirectory, {
      recursive: true,
      filter: (source) => !["node_modules", "test"].includes(basename(source))
    });
    mkdirSync(join(copyDirectory, "node_modules", "@logbrew"), { recursive: true });
    symlinkSync(join(packageDirectory, "..", "logbrew-js"), join(copyDirectory, "node_modules", "@logbrew", "sdk"), "dir");
    const copy = createRequire(import.meta.url)(join(copyDirectory, "index.cjs"));
    assert.notEqual(copy.getActiveLogBrewTrace, getActiveLogBrewTrace, "the copy is a separate module instance");

    const client = copy.createLogBrewNodeClient({ apiKey: "TEST_API_KEY", transport: RecordingTransport.alwaysAccept(), automaticDelivery: false, captureRuntimeContext: false });
    const trace = createLogBrewTraceContext({});
    const issue = runWithLogBrewTrace(trace, () => {
      setLogBrewUser("user-42");
      addLogBrewBreadcrumb({ type: "debug", category: "log", level: "warning", message: "payment step failing" });
      assert.equal(copy.getActiveLogBrewTrace(), trace);
      client.issue("evt_issue", TIMESTAMP, { title: "payment declined", level: "error" });
      return JSON.parse(client.previewJson()).events.at(-1).attributes;
    });

    assert.equal(issue.context.trace.traceId, trace.traceId);
    assert.deepEqual(issue.context.subject, { id: "user-42", kind: "user" });
    assert.deepEqual(issue.breadcrumbs.map((breadcrumb) => breadcrumb.message), ["payment step failing"]);
  } finally {
    rmSync(copyDirectory, { recursive: true, force: true });
  }
});
