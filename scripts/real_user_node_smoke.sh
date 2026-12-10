#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$repo_root/scripts/npm_locked.sh"
source "$repo_root/scripts/native_verifier.sh"
sdk_package_version="$(node -p "require('${repo_root}/js/logbrew-js/package.json').version")"
node_package_version="$(node -p "require('${repo_root}/js/logbrew-node/package.json').version")"
tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

core_pack_json="$tmp_dir/core-pack.json"
node_pack_json="$tmp_dir/node-pack.json"
(cd "$repo_root/js/logbrew-js" && npm pack --json --pack-destination "$tmp_dir") > "$core_pack_json"
(cd "$repo_root/js/logbrew-node" && npm pack --json --pack-destination "$tmp_dir") > "$node_pack_json"

core_tgz="$(python3 - "$core_pack_json" <<'PY'
import json
import sys
from pathlib import Path

payload = json.loads(Path(sys.argv[1]).read_text())
print(payload[0]["filename"])
PY
)"
node_tgz="$(python3 - "$node_pack_json" <<'PY'
import json
import sys
from pathlib import Path

payload = json.loads(Path(sys.argv[1]).read_text())
print(payload[0]["filename"])
PY
)"
core_tgz="$tmp_dir/$core_tgz"
node_tgz="$tmp_dir/$node_tgz"
test -f "$core_tgz"
test -f "$node_tgz"

tar -tzf "$node_tgz" > "$tmp_dir/node-tarball.txt"
grep -q '^package/README.md$' "$tmp_dir/node-tarball.txt"
grep -q '^package/automatic-event-id.cjs$' "$tmp_dir/node-tarball.txt"
grep -q '^package/automatic-event-id.js$' "$tmp_dir/node-tarball.txt"
grep -q '^package/index.js$' "$tmp_dir/node-tarball.txt"
grep -q '^package/index.cjs$' "$tmp_dir/node-tarball.txt"
grep -q '^package/pg.js$' "$tmp_dir/node-tarball.txt"
grep -q '^package/pg.cjs$' "$tmp_dir/node-tarball.txt"
grep -q '^package/redis.js$' "$tmp_dir/node-tarball.txt"
grep -q '^package/redis.cjs$' "$tmp_dir/node-tarball.txt"
grep -q '^package/runtime-context.cjs$' "$tmp_dir/node-tarball.txt"
grep -q '^package/mongo.js$' "$tmp_dir/node-tarball.txt"
grep -q '^package/mongo.cjs$' "$tmp_dir/node-tarball.txt"
grep -q '^package/undici.js$' "$tmp_dir/node-tarball.txt"
grep -q '^package/undici.cjs$' "$tmp_dir/node-tarball.txt"
grep -q '^package/index.d.ts$' "$tmp_dir/node-tarball.txt"
grep -q '^package/index.d.cts$' "$tmp_dir/node-tarball.txt"
grep -q '^package/examples/first-useful-telemetry.mjs$' "$tmp_dir/node-tarball.txt"
grep -q '^package/examples/index.mjs$' "$tmp_dir/node-tarball.txt"
grep -q '^package/examples/package.json$' "$tmp_dir/node-tarball.txt"
grep -q '^package/examples/readme-example.mjs$' "$tmp_dir/node-tarball.txt"
grep -q '^package/examples/real-user-smoke.mjs$' "$tmp_dir/node-tarball.txt"
grep -q '^package/.agents/skills/logbrew-node/SKILL.md$' "$tmp_dir/node-tarball.txt"
grep -q '^package/.agents/skills/logbrew-node/references/frameworks.md$' "$tmp_dir/node-tarball.txt"
grep -q '^package/.agents/skills/logbrew-node/references/logging-rules.md$' "$tmp_dir/node-tarball.txt"
grep -q '^package/skills/logbrew-node/SKILL.md$' "$tmp_dir/node-tarball.txt"
grep -q '^package/skills/logbrew-node/references/frameworks.md$' "$tmp_dir/node-tarball.txt"
grep -q '^package/skills/logbrew-node/references/logging-rules.md$' "$tmp_dir/node-tarball.txt"
if grep -q '^package/test/' "$tmp_dir/node-tarball.txt"; then
  echo "@logbrew/node must not ship its tests" >&2
  exit 1
fi
node_unpacked="$tmp_dir/node-unpacked"
mkdir -p "$node_unpacked"
tar -xzf "$node_tgz" -C "$node_unpacked"
if grep -rl 'child_process' "$node_unpacked/package" >&2; then
  echo "@logbrew/node must not use node:child_process" >&2
  exit 1
fi
tar -xOf "$node_tgz" package/README.md > "$tmp_dir/node-readme.md"
grep -q 'npm install @logbrew/sdk @logbrew/node' "$tmp_dir/node-readme.md"
grep -q 'pnpm add @logbrew/sdk @logbrew/node' "$tmp_dir/node-readme.md"
grep -q 'LOGBREW_API_KEY' "$tmp_dir/node-readme.md"
grep -q 'LOGBREW_SERVER_API_KEY' "$tmp_dir/node-readme.md"
grep -q 'cacheOperationWithLogBrewSpan' "$tmp_dir/node-readme.md"
grep -q 'serverApiKey' "$tmp_dir/node-readme.md"
grep -q 'queueOperationWithLogBrewSpan' "$tmp_dir/node-readme.md"
grep -q 'createNodeFetchTransport' "$tmp_dir/node-readme.md"
grep -q 'databaseOperationWithLogBrewSpan' "$tmp_dir/node-readme.md"
grep -q 'fetchWithLogBrewSpan' "$tmp_dir/node-readme.md"
grep -q 'installLogBrewFetchInstrumentation' "$tmp_dir/node-readme.md"
grep -q 'installLogBrewUndiciInstrumentation' "$tmp_dir/node-readme.md"
grep -q 'instrumentLogBrewPgClient' "$tmp_dir/node-readme.md"
grep -q 'instrumentLogBrewRedisClient' "$tmp_dir/node-readme.md"
grep -q 'instrumentLogBrewMongoCollection' "$tmp_dir/node-readme.md"
grep -q 'withLogBrewHttpHandler' "$tmp_dir/node-readme.md"
grep -q 'node:http' "$tmp_dir/node-readme.md"
grep -q 'traceparent' "$tmp_dir/node-readme.md"
grep -q 'spanIdFactory' "$tmp_dir/node-readme.md"
grep -q 'captureRuntimeContext' "$tmp_dir/node-readme.md"

node --input-type=module - \
  "$repo_root/fixtures/valid-batch.json" \
  "$tmp_dir/node-valid-batch.json" \
  "$tmp_dir/node-example-valid-batch.json" <<'EOF'
import { readFileSync, writeFileSync } from "node:fs";
import { arch, release, type } from "node:os";

const [sourcePath, appDestinationPath, exampleDestinationPath] = process.argv.slice(2);
const resource = {
  runtime: { name: "node", version: process.versions.node },
  operatingSystem: { name: type(), version: release() },
  device: { architecture: arch() }
};
const trace = {
  traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
  spanId: "b7ad6b7169203330",
  sampled: true
};
function writeExpected(destinationPath, expectedResource) {
  const payload = JSON.parse(readFileSync(sourcePath, "utf8"));
  for (const event of payload.events) {
    event.attributes.context = { schemaVersion: 1, resource: expectedResource, trace };
  }
  writeFileSync(destinationPath, JSON.stringify(payload));
}
// npm init names the app "smoke-app", and a client run from the app reports it as the service.
writeExpected(appDestinationPath, { service: { name: "smoke-app" }, ...resource });
// The examples package.json has no name, so a run from that folder reports no service.
writeExpected(exampleDestinationPath, resource);
EOF

app_dir="$tmp_dir/node-smoke-app"
mkdir -p "$app_dir"
cd "$app_dir"
npm init -y >/dev/null
npm pkg set type=module >/dev/null
npm_ci_locked node >/dev/null
npm_add_logbrew \
  "$core_tgz" \
  "$node_tgz" >/dev/null

grep -q '"@logbrew/sdk": "file:' package.json
grep -q '"@logbrew/node": "file:' package.json
grep -q '"@logbrew/node"' package-lock.json
grep -q '"@logbrew/sdk"' package-lock.json
npm ls @logbrew/sdk @logbrew/node >/dev/null
npm explain @logbrew/node > "$tmp_dir/npm-explain-node.txt"
grep -q "@logbrew/node@${node_package_version}" "$tmp_dir/npm-explain-node.txt"
npm list --depth=0 > "$tmp_dir/npm-list-depth0.txt"
grep -q "@logbrew/node@${node_package_version}" "$tmp_dir/npm-list-depth0.txt"
grep -q "@logbrew/sdk@${sdk_package_version}" "$tmp_dir/npm-list-depth0.txt"
npm list --json --depth=0 > "$tmp_dir/npm-list-depth0.json"
python3 - "$tmp_dir/npm-list-depth0.json" <<'PY'
import json
import sys
from pathlib import Path

payload = json.loads(Path(sys.argv[1]).read_text())
deps = payload.get("dependencies", {})
for name in ("@logbrew/node", "@logbrew/sdk"):
    if name not in deps:
        raise SystemExit(f"missing npm dependency entry: {name}")
PY

cat > smoke.mjs <<'EOF'
import { createServer } from "node:http";
import { once } from "node:events";
import { arch, release, type } from "node:os";
import { RecordingTransport } from "@logbrew/sdk";
import {
  cacheOperationWithLogBrewSpan,
  captureHttpError,
  createNodeFetchTransport,
  createHttpErrorEvent,
  createHttpRequestEvent,
  createLogBrewNodeClient,
  createLogBrewNodeContext,
  databaseOperationWithLogBrewSpan,
  fetchWithLogBrewSpan,
  getActiveLogBrewTrace,
  installLogBrewFetchInstrumentation,
  installLogBrewUndiciInstrumentation,
  instrumentLogBrewMongoCollection,
  instrumentLogBrewPgClient,
  instrumentLogBrewRedisClient,
  queueOperationWithLogBrewSpan,
  withLogBrewHttpHandler
} from "@logbrew/node";
import { newDb } from "pg-mem";

const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
const requestTransport = new RecordingTransport([{ statusCode: 503 }, { statusCode: 202 }]);
const client = createLogBrewNodeClient({
  serverApiKey: "LOGBREW_SERVER_API_KEY",
  maxRetries: 1,
  sdkName: "node-smoke-app",
  sdkVersion: "0.1.0"
});
const legacyClient = createLogBrewNodeClient({
  apiKey: "LOGBREW_API_KEY",
  sdkName: "node-legacy-api-key-smoke",
  sdkVersion: "0.1.0"
});
if (legacyClient.pendingEvents() !== 0) {
  throw new Error("expected empty legacy client");
}
const previousServerApiKey = process.env.LOGBREW_SERVER_API_KEY;
process.env.LOGBREW_SERVER_API_KEY = "LOGBREW_SERVER_API_KEY";
const envClient = createLogBrewNodeClient({
  sdkName: "node-env-smoke",
  sdkVersion: "0.1.0"
});
if (previousServerApiKey === undefined) {
  delete process.env.LOGBREW_SERVER_API_KEY;
} else {
  process.env.LOGBREW_SERVER_API_KEY = previousServerApiKey;
}
if (envClient.pendingEvents() !== 0) {
  throw new Error("expected empty env fallback client");
}

const automaticEventIds = [];
const automaticCaptureClient = {
  span(id) {
    automaticEventIds.push(id);
  }
};
for (let index = 0; index < 2; index += 1) {
  automaticEventIds.push(createHttpRequestEvent(
    { method: "GET", url: "/automatic/42?ignored=1" },
    { statusCode: 200 }
  ).id);
  automaticEventIds.push(createHttpErrorEvent(
    new Error("automatic failure detail"),
    { method: "GET", url: "/automatic/42?ignored=1" }
  ).id);
  await fetchWithLogBrewSpan("https://example.invalid/automatic/42?ignored=1", undefined, {
    client: automaticCaptureClient,
    fetchImpl: async () => new Response("accepted", { status: 202 }),
    routeTemplate: "/automatic/:id"
  });
  await databaseOperationWithLogBrewSpan("automatic.find", {
    client: automaticCaptureClient,
    operation: async () => index,
    operationKind: "SELECT",
    system: "postgresql"
  });
  await cacheOperationWithLogBrewSpan("automatic.get", {
    client: automaticCaptureClient,
    operation: async () => index,
    operationKind: "GET",
    system: "redis"
  });
  await queueOperationWithLogBrewSpan("automatic.publish", {
    client: automaticCaptureClient,
    operation: async () => index,
    operationKind: "publish",
    system: "amqp"
  });
}
if (automaticEventIds.length !== 12 || new Set(automaticEventIds).size !== automaticEventIds.length) {
  throw new Error("automatic Node event ids must be unique for repeated operations");
}
for (const id of automaticEventIds) {
  if (id.length > 200 || !/_[a-f0-9]{32}$/.test(id)) {
    throw new Error("automatic Node event ids must be bounded and end in 128 random bits");
  }
}
const longAutomaticId = createHttpRequestEvent(
  { method: "GET", url: `/automatic/${"x".repeat(400)}` },
  { statusCode: 200 }
).id;
if (longAutomaticId.length !== 200 || !/^evt_node_request_get_automatic_x+_[a-f0-9]{32}$/.test(longAutomaticId)) {
  throw new Error("long automatic Node event ids must preserve their semantic prefix within the limit");
}

const server = createServer(withLogBrewHttpHandler((req, res, logbrew) => {
  addFullBatch(logbrew.client);
  const event = createHttpRequestEvent(req, res, {
    idFactory: () => "evt_node_request_001",
    now: () => "2026-06-02T10:00:06Z"
  });
  if (event.attributes.metadata.path !== "/smoke") {
    throw new Error(`unexpected request event: ${JSON.stringify(event)}`);
  }
  res.end("ok");
}, {
  captureRequests: false,
  client,
  spanIdFactory: () => "b7ad6b7169203330",
  traceIdFactory: () => "4bf92f3577b34da6a3ce929d0e0e4736",
  transport: requestTransport
}));

server.listen(0);
await once(server, "listening");
const port = server.address().port;
const response = await fetch(`http://127.0.0.1:${port}/smoke`);
if (response.status !== 200) {
  throw new Error(`unexpected status: ${response.status}`);
}
const payload = client.previewJson();
const capturedEvents = JSON.parse(payload).events;
if (capturedEvents.length === 0) {
  throw new Error("expected installed Node smoke events");
}
for (const event of capturedEvents) {
  const runtimeContext = event.attributes?.context;
  if (
    runtimeContext?.schemaVersion !== 1 ||
    runtimeContext.resource?.runtime?.name !== "node" ||
    runtimeContext.resource?.runtime?.version !== process.versions.node ||
    runtimeContext.resource?.operatingSystem?.name !== type() ||
    runtimeContext.resource?.operatingSystem?.version !== release() ||
    runtimeContext.resource?.device?.architecture !== arch()
  ) {
    throw new Error(
      `unexpected default Node runtime context for ${event.type}: ${JSON.stringify(runtimeContext)}`
    );
  }
}
const contextOptOutClient = createLogBrewNodeClient({
  serverApiKey: "LOGBREW_SERVER_API_KEY",
  automaticDelivery: false,
  captureRuntimeContext: false
});
contextOptOutClient.log("evt_context_opt_out", "2026-06-02T10:00:06Z", {
  level: "info",
  message: "context opt out"
});
if (JSON.parse(contextOptOutClient.previewJson()).events[0]?.attributes?.context !== undefined) {
  throw new Error("captureRuntimeContext false did not remove automatic context");
}
await contextOptOutClient.shutdown(RecordingTransport.alwaysAccept());
await client.shutdown(requestTransport);
await closeServer(server);

const captureTransport = RecordingTransport.alwaysAccept();
const captureClient = createLogBrewNodeClient({
  serverApiKey: "LOGBREW_SERVER_API_KEY",
  sdkName: "node-request-capture-smoke",
  sdkVersion: "0.1.0"
});
let activeTraceFromAsync;
const downstreamRequests = [];
const downstreamServer = createServer((req, res) => {
  downstreamRequests.push({
    traceparent: req.headers.traceparent,
    url: req.url
  });
  res.statusCode = 202;
  res.end("accepted");
});
downstreamServer.listen(0);
await once(downstreamServer, "listening");
const downstreamPort = downstreamServer.address().port;
const captureServer = createServer(withLogBrewHttpHandler(async (req, res, logbrew) => {
  Promise.resolve().then(() => {
    activeTraceFromAsync = getActiveLogBrewTrace();
  });
  if (logbrew.trace?.traceId !== "4bf92f3577b34da6a3ce929d0e0e4736") {
    throw new Error(`missing request trace context: ${JSON.stringify(logbrew.trace)}`);
  }
  const callerTraceparent = "00-11111111111111111111111111111111-2222222222222222-01";
  const fetchInit = {
    method: "POST",
    headers: { traceparent: callerTraceparent, accept: "application/json" }
  };
  const fetchClock = [10, 43];
  const downstreamResponse = await fetchWithLogBrewSpan(
    `http://127.0.0.1:${downstreamPort}/payments/123?coupon=summer#frag`,
    fetchInit,
    {
      client: logbrew.client,
      trace: logbrew.trace,
      id: "evt_node_fetch_span_001",
      routeTemplate: "/payments/:paymentId",
      now: () => "2026-06-02T10:00:07Z",
      nowMs: () => fetchClock.shift() ?? 43,
      spanIdFactory: () => "c7ad6b7169203331",
      timings: {
        connectMs: 2,
        encodedBodySize: 600,
        nameLookupMs: 1.25,
        redirectMs: -1,
        requestBodyBytes: 128,
        requestMs: 4,
        responseBodyBytes: 512,
        responseMs: 6,
        tlsMs: 3,
        droppedMarker: "not retained",
        waitMs: 11.5
      }
    }
  );
  if (downstreamResponse.status !== 202) {
    throw new Error(`unexpected downstream status: ${downstreamResponse.status}`);
  }
  if (fetchInit.headers.traceparent !== callerTraceparent) {
    throw new Error("fetchWithLogBrewSpan mutated caller headers");
  }
  res.statusCode = req.url?.startsWith("/captured") ? 204 : 404;
  res.end();
}, {
  client: captureClient,
  idFactory: () => "evt_node_request_auto",
  now: () => "2026-06-02T10:00:07Z",
  spanIdFactory: () => "b7ad6b7169203331",
  transport: captureTransport
}));
captureServer.listen(0);
await once(captureServer, "listening");
const capturePort = captureServer.address().port;
const captureResponse = await fetch(`http://127.0.0.1:${capturePort}/captured?coupon=summer`, {
  headers: {
    traceparent
  }
});
if (captureResponse.status !== 204) {
  throw new Error(`unexpected capture status: ${captureResponse.status}`);
}
await waitFor(() => captureTransport.sentBodies.length === 1 && activeTraceFromAsync);
await closeServer(captureServer);
await closeServer(downstreamServer);

let captureFailureCallbackRan = false;
const nonFatalCaptureResponse = await fetchWithLogBrewSpan("https://payments.example.invalid/capture-failure", undefined, {
  client: {
    span() {
      throw new Error("telemetry capture failed");
    }
  },
  fetchImpl: async () => new Response("accepted", { status: 203 }),
  onCaptureError(error) {
    captureFailureCallbackRan = error instanceof Error && error.message === "telemetry capture failed";
    throw new Error("callback failure should not replace fetch response");
  },
  spanIdFactory: () => "c7ad6b7169203332",
  trace: {
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    spanId: "b7ad6b7169203331",
    parentSpanId: "00f067aa0ba902b7",
    sampled: true
  }
});
if (nonFatalCaptureResponse.status !== 203 || !captureFailureCallbackRan) {
  throw new Error("fetch span capture failures should not replace the fetch response");
}

const globalFetchClient = createLogBrewNodeClient({
  serverApiKey: "LOGBREW_SERVER_API_KEY",
  sdkName: "node-global-fetch-instrumentation-smoke",
  sdkVersion: "0.1.0"
});
const globalFetchCalls = [];
const originalGlobalFetch = async (input, init = {}) => {
  globalFetchCalls.push({
    input,
    init,
    traceparent: headerValue(init.headers, "traceparent")
  });
  if (String(input).includes("/fail")) {
    throw new TypeError("downstream detail");
  }
  return new Response("accepted", { status: String(input).includes("/cdn/") ? 200 : 201 });
};
const globalObject = { fetch: originalGlobalFetch };
const globalFetchInstrumentation = installLogBrewFetchInstrumentation({
  client: globalFetchClient,
  globalObject,
  metadata: {
    service: "checkout-api",
    body: "must not leak",
    release: "checkout-api@1.2.3"
  },
  now: () => "2026-06-02T10:00:09Z",
  nowMs: (() => {
    const values = [100, 139, 200, 250];
    return () => values.shift() ?? 250;
  })(),
  routeTemplateFactory({ path }) {
    return path.replace(/\/\d+/gu, "/:id");
  },
  spanIdFactory: (() => {
    const values = ["d7ad6b7169203331", "d7ad6b7169203332"];
    return () => values.shift() ?? "d7ad6b7169203333";
  })(),
  timings({ durationMs, error, path, response }) {
    if (error) {
      return { requestMs: durationMs };
    }
    if (path === "/orders/:id" && response?.status === 201) {
      return { responseBodyBytes: 8, responseMs: 7, tlsMs: Number.NaN, waitMs: durationMs - 7 };
    }
    return undefined;
  },
  captureTargets: ["https://batch.example.test/"],
  trace: {
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    spanId: "b7ad6b7169203331",
    parentSpanId: "00f067aa0ba902b7",
    sampled: true
  },
  tracePropagationTargets: ["https://api.example.test/"]
});
if (!globalFetchInstrumentation.isInstalled()) {
  throw new Error("expected global fetch instrumentation to report installed");
}
const callerHeaders = {
  accept: "application/json",
  traceparent: "00-11111111111111111111111111111111-2222222222222222-01"
};
const globalFetchResponse = await globalObject.fetch("https://api.example.test/orders/42?email=dev@example.test#frag", {
  headers: callerHeaders,
  method: "POST"
});
if (globalFetchResponse.status !== 201) {
  throw new Error(`unexpected global fetch status: ${globalFetchResponse.status}`);
}
if (callerHeaders.traceparent !== "00-11111111111111111111111111111111-2222222222222222-01") {
  throw new Error("global fetch instrumentation mutated caller headers");
}
await globalObject.fetch("https://cdn.example.test/cdn/logo.png?debug=hidden");
try {
  await globalObject.fetch("https://api.example.test/fail?debug=hidden");
  throw new Error("expected instrumented global fetch failure");
} catch (error) {
  if (!(error instanceof TypeError)) {
    throw error;
  }
}
globalFetchInstrumentation.uninstall();
if (globalFetchInstrumentation.isInstalled() || globalObject.fetch !== originalGlobalFetch) {
  throw new Error("expected global fetch instrumentation to restore original fetch");
}
await globalObject.fetch("https://api.example.test/orders/99");
if (globalFetchCalls.length !== 4) {
  throw new Error(`unexpected global fetch call count: ${globalFetchCalls.length}`);
}
if (!globalFetchCalls[0].traceparent?.startsWith("00-4bf92f3577b34da6a3ce929d0e0e4736-d7ad6b7169203331-")) {
  throw new Error(`expected propagated traceparent for target fetch, got ${globalFetchCalls[0].traceparent}`);
}
if (globalFetchCalls[1].traceparent !== undefined) {
  throw new Error("non-target global fetch received traceparent");
}
if (!globalFetchCalls[2].traceparent?.startsWith("00-4bf92f3577b34da6a3ce929d0e0e4736-d7ad6b7169203332-")) {
  throw new Error(`expected propagated traceparent for failed target fetch, got ${globalFetchCalls[2].traceparent}`);
}
if (globalFetchCalls[3].traceparent !== undefined) {
  throw new Error("fetch after uninstall should not receive traceparent");
}
const globalFetchPayload = JSON.parse(globalFetchClient.previewJson());
if (globalFetchPayload.events.length !== 2) {
  throw new Error(`expected two captured global fetch spans, got ${globalFetchPayload.events.length}`);
}
const globalFetchSpan = globalFetchPayload.events[0].attributes;
if (
  globalFetchSpan.name !== "POST /orders/:id" ||
  globalFetchSpan.parentSpanId !== "b7ad6b7169203331" ||
  globalFetchSpan.status !== "ok" ||
  globalFetchSpan.metadata.framework !== "node:fetch" ||
  globalFetchSpan.metadata["http.route"] !== "/orders/:id" ||
  globalFetchSpan.metadata["url.path"] !== "/orders/:id" ||
  globalFetchSpan.metadata.service !== "checkout-api" ||
  globalFetchSpan.metadata.release !== "checkout-api@1.2.3"
) {
  throw new Error(`unexpected global fetch span: ${JSON.stringify(globalFetchSpan)}`);
}
assertMetadata(globalFetchSpan.metadata, {
  "http.phase.response_ms": 7,
  "http.phase.wait_ms": 32,
  "http.response_content_length": 8
}, "global fetch instrumentation should preserve bounded app-owned timing metadata", JSON.stringify(globalFetchPayload));
const globalFetchFailureSpan = globalFetchPayload.events[1].attributes;
if (
  globalFetchFailureSpan.status !== "error" ||
  globalFetchFailureSpan.metadata.errorType !== "TypeError" ||
  globalFetchFailureSpan.metadata.errorMessage !== undefined ||
  !Array.isArray(globalFetchFailureSpan.events) ||
  globalFetchFailureSpan.events[0]?.metadata?.exceptionType !== "TypeError"
) {
  throw new Error(`unexpected global fetch failure span: ${JSON.stringify(globalFetchFailureSpan)}`);
}
assertMetadata(globalFetchFailureSpan.metadata, {
  "http.phase.request_ms": 50
}, "global fetch failure timing metadata should use sanitized timing context", JSON.stringify(globalFetchPayload));
assertNoUnsafeContent(JSON.stringify(globalFetchPayload));

const undiciClient = createLogBrewNodeClient({
  serverApiKey: "LOGBREW_SERVER_API_KEY",
  sdkName: "node-undici-smoke",
  sdkVersion: "0.1.0"
});
const undiciRequests = [];
const undiciServer = createServer((req, res) => {
  undiciRequests.push({
    traceparent: req.headers.traceparent,
    url: req.url
  });
  if (req.url?.startsWith("/fail/")) {
    res.statusCode = 503;
    res.setHeader("content-length", "9");
    res.end("try later");
    return;
  }
  res.statusCode = req.url?.startsWith("/cdn/") ? 200 : 202;
  res.setHeader("content-length", "8");
  res.end("accepted");
});
undiciServer.listen(0);
await once(undiciServer, "listening");
const undiciPort = undiciServer.address().port;
const undiciClock = [1000, 1004, 1020, 1035, 2000, 2003, 2020, 2030];
const undiciSpanIds = ["e7ad6b7169203331", "e7ad6b7169203332"];
const undiciInstrumentation = installLogBrewUndiciInstrumentation({
  captureTargets({ path }) {
    return path.startsWith("/orders/") || path.startsWith("/fail/");
  },
  client: undiciClient,
  metadata: {
    release: "checkout-api@1.2.3",
    service: "checkout-api",
    headers: "must not leak"
  },
  now: () => "2026-06-02T10:00:09Z",
  nowMs: () => undiciClock.shift() ?? 2030,
  routeTemplateFactory({ path }) {
    return path.replace(/\/\d+/gu, "/:id");
  },
  spanIdFactory: () => undiciSpanIds.shift() ?? "e7ad6b7169203333",
  trace: {
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    spanId: "b7ad6b7169203331",
    parentSpanId: "00f067aa0ba902b7",
    sampled: true
  }
});
if (!undiciInstrumentation.isInstalled()) {
  throw new Error("expected undici diagnostics instrumentation to report installed");
}
const undiciSuccessResponse = await fetch(`http://127.0.0.1:${undiciPort}/orders/42?debug=hidden`, {
  method: "POST"
});
await undiciSuccessResponse.text();
await fetch(`http://127.0.0.1:${undiciPort}/cdn/logo.png?debug=hidden`);
const undiciFailureResponse = await fetch(`http://127.0.0.1:${undiciPort}/fail/42?debug=hidden`);
await undiciFailureResponse.text();
undiciInstrumentation.uninstall();
if (undiciInstrumentation.isInstalled()) {
  throw new Error("expected undici diagnostics instrumentation to uninstall");
}
await fetch(`http://127.0.0.1:${undiciPort}/orders/99?debug=hidden`);
await closeServer(undiciServer);
if (!undiciRequests[0]?.traceparent?.startsWith("00-4bf92f3577b34da6a3ce929d0e0e4736-e7ad6b7169203331-")) {
  throw new Error(`expected propagated undici traceparent for target fetch, got ${undiciRequests[0]?.traceparent}`);
}
if (undiciRequests[1]?.traceparent !== undefined) {
  throw new Error("non-target undici fetch received traceparent");
}
if (!undiciRequests[2]?.traceparent?.startsWith("00-4bf92f3577b34da6a3ce929d0e0e4736-e7ad6b7169203332-")) {
  throw new Error(`expected propagated undici traceparent for failed target fetch, got ${undiciRequests[2]?.traceparent}`);
}
if (undiciRequests[3]?.traceparent !== undefined) {
  throw new Error("undici fetch after uninstall should not receive traceparent");
}
const undiciPayload = JSON.parse(undiciClient.previewJson());
if (undiciPayload.events.length !== 2) {
  throw new Error(`expected two captured undici spans, got ${undiciPayload.events.length}`);
}
const undiciSpan = undiciPayload.events[0].attributes;
if (
  undiciSpan.name !== "POST /orders/:id" ||
  undiciSpan.parentSpanId !== "b7ad6b7169203331" ||
  undiciSpan.status !== "ok" ||
  undiciSpan.durationMs !== 35 ||
  undiciSpan.metadata.framework !== "node:undici" ||
  undiciSpan.metadata["http.route"] !== "/orders/:id" ||
  undiciSpan.metadata["url.path"] !== "/orders/:id" ||
  undiciSpan.metadata.service !== "checkout-api" ||
  undiciSpan.metadata.release !== "checkout-api@1.2.3"
) {
  throw new Error(`unexpected undici span: ${JSON.stringify(undiciSpan)}`);
}
assertMetadata(undiciSpan.metadata, {
  "http.phase.request_ms": 4,
  "http.phase.response_ms": 15,
  "http.phase.wait_ms": 16,
  "http.response_content_length": 8
}, "undici diagnostics instrumentation should preserve bounded automatic phase metadata", JSON.stringify(undiciPayload));
const undiciFailureSpan = undiciPayload.events[1].attributes;
if (
  undiciFailureSpan.name !== "GET /fail/:id" ||
  undiciFailureSpan.status !== "error" ||
  undiciFailureSpan.durationMs !== 30 ||
  undiciFailureSpan.metadata.framework !== "node:undici" ||
  undiciFailureSpan.metadata["http.response.status_code"] !== 503 ||
  undiciFailureSpan.metadata.errorMessage !== undefined
) {
  throw new Error(`unexpected undici failure span: ${JSON.stringify(undiciFailureSpan)}`);
}
assertMetadata(undiciFailureSpan.metadata, {
  "http.phase.request_ms": 3,
  "http.phase.response_ms": 10,
  "http.phase.wait_ms": 17,
  "http.response_content_length": 9
}, "undici diagnostics failure span should include bounded phase metadata", JSON.stringify(undiciPayload));
assertNoUnsafeContent(JSON.stringify(undiciPayload));

const errorTransport = RecordingTransport.alwaysAccept();
const errorClient = createLogBrewNodeClient({
  serverApiKey: "LOGBREW_SERVER_API_KEY",
  sdkName: "node-error-smoke",
  sdkVersion: "0.1.0"
});
const errorServer = createServer(withLogBrewHttpHandler(() => {
  throw new Error("node handler exploded");
}, {
  client: errorClient,
  errorEvent(error, { req, trace }) {
    if (trace?.spanId !== "b7ad6b7169203332") {
      throw new Error(`missing error callback trace: ${JSON.stringify(trace)}`);
    }
    return createHttpErrorEvent(error, req, {
      idFactory: () => "evt_node_error_001",
      now: () => "2026-06-02T10:00:08Z"
    });
  },
  spanIdFactory: () => "b7ad6b7169203332",
  transport: errorTransport
}));
errorServer.listen(0);
await once(errorServer, "listening");
const errorPort = errorServer.address().port;
const errorResponse = await fetch(`http://127.0.0.1:${errorPort}/explode?coupon=summer`, {
  headers: {
    traceparent
  }
});
if (errorResponse.status !== 500) {
  throw new Error(`unexpected error status: ${errorResponse.status}`);
}
await waitFor(() => errorTransport.sentBodies.length === 1);
await closeServer(errorServer);

const manualErrorTransport = RecordingTransport.alwaysAccept();
const manualErrorClient = createLogBrewNodeClient({
  serverApiKey: "LOGBREW_SERVER_API_KEY",
  sdkName: "node-manual-error-smoke",
  sdkVersion: "0.1.0"
});
const manualServer = createServer(async (req, res) => {
  const context = createLogBrewNodeContext(manualErrorClient, manualErrorTransport);
  await captureHttpError(new Error("manual node failure"), req, res, context, {
    idFactory: () => "evt_node_error_manual",
    now: () => "2026-06-02T10:00:09Z"
  });
  res.end("captured");
});
manualServer.listen(0);
await once(manualServer, "listening");
const manualPort = manualServer.address().port;
const manualResponse = await fetch(`http://127.0.0.1:${manualPort}/manual?coupon=summer`);
if (manualResponse.status !== 200) {
  throw new Error(`unexpected manual status: ${manualResponse.status}`);
}
await waitFor(() => manualErrorTransport.sentBodies.length === 1);
await closeServer(manualServer);

const operationTrace = { traceId: "4bf92f3577b34da6a3ce929d0e0e4736", spanId: "b7ad6b7169203331", sampled: true };
const databaseClient = createLogBrewNodeClient({
  serverApiKey: "LOGBREW_SERVER_API_KEY",
  sdkName: "node-database-span-smoke",
  sdkVersion: "0.1.0"
});
const databaseClock = [50, 87, 100, 119];
const databaseResult = await databaseOperationWithLogBrewSpan("orders.select_by_id", {
  client: databaseClient,
  databaseName: "checkout",
  id: "evt_node_database_span_001",
  events: [{ name: "db.pool.wait", timestamp: "2026-06-02T10:00:09Z", metadata: { ignoredObject: { nested: true }, phase: "before_query", retryable: false } }],
  links: [{ traceId: "11111111111111111111111111111111", spanId: "2222222222222222", sampled: true, metadata: { ignoredObject: { nested: true }, relation: "batch_item" } }],
  metadata: {
    "db.statement": "SELECT * FROM orders WHERE id = 42",
    params: "sensitive-id",
    safeFeature: "checkout"
  },
  now: () => "2026-06-02T10:00:09Z",
  nowMs: () => databaseClock.shift() ?? 87,
  operation: async () => [{ id: 42 }],
  operationKind: "SELECT",
  rowCount: 1,
  spanIdFactory: () => "d7ad6b7169203331",
  statementTemplate: "SELECT * FROM orders WHERE id = ?",
  system: "postgresql",
  trace: operationTrace
});
if (databaseResult[0]?.id !== 42) {
  throw new Error(`database span helper changed the operation result: ${JSON.stringify(databaseResult)}`);
}
let databaseErrorRethrown = false;
await databaseOperationWithLogBrewSpan("orders.insert", {
  client: databaseClient,
  databaseName: "checkout",
  id: "evt_node_database_span_error",
  now: () => "2026-06-02T10:00:10Z",
  nowMs: () => databaseClock.shift() ?? 119,
  operation: async () => {
    throw new TypeError("duplicate key for email value@example.com");
  },
  operationKind: "INSERT",
  spanIdFactory: () => "d7ad6b7169203332",
  system: "postgresql",
  trace: operationTrace
}).catch((error) => {
  databaseErrorRethrown = error instanceof TypeError;
});
if (!databaseErrorRethrown) {
  throw new Error("database span helper should rethrow operation errors");
}
const databasePayload = JSON.parse(databaseClient.previewJson());
const databaseSpanEvent = databasePayload.events.find((event) => event.id === "evt_node_database_span_001");
const databaseErrorSpanEvent = databasePayload.events.find((event) => event.id === "evt_node_database_span_error");
if (!databaseSpanEvent || databaseSpanEvent.type !== "span") {
  throw new Error(`missing database span payload: ${databaseClient.previewJson()}`);
}
if (databaseSpanEvent.attributes.name !== "postgresql SELECT orders.select_by_id") {
  throw new Error(`unexpected database span name: ${databaseClient.previewJson()}`);
}
if (
  databaseSpanEvent.attributes.traceId !== "4bf92f3577b34da6a3ce929d0e0e4736" ||
  databaseSpanEvent.attributes.parentSpanId !== "b7ad6b7169203331" ||
  databaseSpanEvent.attributes.spanId !== "d7ad6b7169203331"
) {
  throw new Error(`database span did not correlate with request trace: ${databaseClient.previewJson()}`);
}
if (
  databaseSpanEvent.attributes.metadata.framework !== "node:database" ||
  databaseSpanEvent.attributes.metadata.dbSystem !== "postgresql" ||
  databaseSpanEvent.attributes.metadata.dbOperation !== "orders.select_by_id" ||
  databaseSpanEvent.attributes.metadata.dbOperationKind !== "SELECT" ||
  databaseSpanEvent.attributes.metadata.dbName !== "checkout" ||
  databaseSpanEvent.attributes.metadata.dbStatementTemplate !== "SELECT * FROM orders WHERE id = ?" ||
  databaseSpanEvent.attributes.metadata.rowCount !== 1 ||
  databaseSpanEvent.attributes.metadata.safeFeature !== "checkout"
) {
  throw new Error(`database span metadata was not useful and privacy bounded: ${databaseClient.previewJson()}`);
}
assertMetadata(databaseSpanEvent.attributes.metadata, { "db.system.name": "postgresql", "db.namespace": "checkout", "db.operation.name": "SELECT" }, "database span missing portable DB semantic metadata", databaseClient.previewJson());
assertJsonEqual(databaseSpanEvent.attributes.events, [{ name: "db.pool.wait", timestamp: "2026-06-02T10:00:09Z", metadata: { phase: "before_query", retryable: false } }], "database span should include bounded user span events", databaseClient.previewJson());
assertJsonEqual(databaseSpanEvent.attributes.links, [{ traceId: "11111111111111111111111111111111", spanId: "2222222222222222", sampled: true, metadata: { relation: "batch_item" } }], "database span should include bounded span links", databaseClient.previewJson());
if (!databaseErrorSpanEvent || databaseErrorSpanEvent.attributes.status !== "error") {
  throw new Error(`database error span missing: ${databaseClient.previewJson()}`);
}
if (databaseErrorSpanEvent.attributes.metadata.errorType !== "TypeError") {
  throw new Error(`database error should include error type only: ${databaseClient.previewJson()}`);
}
assertJsonEqual(databaseErrorSpanEvent.attributes.events, exceptionEvents("TypeError"), "database error span should include a bounded exception span event", databaseClient.previewJson());
const databasePayloadJson = JSON.stringify(databasePayload);
if (
  databasePayloadJson.includes("sens" + "itive-id") ||
  databasePayloadJson.includes("email") ||
  databasePayloadJson.includes("id = 42") ||
  databasePayloadJson.includes("params") ||
  databasePayloadJson.includes("db.statement")
) {
  throw new Error(`database span leaked query details or unsafe metadata: ${databaseClient.previewJson()}`);
}

const pgClient = createLogBrewNodeClient({
  serverApiKey: "LOGBREW_SERVER_API_KEY",
  sdkName: "node-pg-instrumentation-smoke",
  sdkVersion: "0.1.0"
});
const pgDb = newDb();
pgDb.public.none("create table orders(id integer primary key, name text); insert into orders values (42, 'Ada');");
const pgAdapter = pgDb.adapters.createPg();
const pgPool = new pgAdapter.Pool();
const pgClock = [400, 417, 420, 441, 450, 456];
const pgSpanIds = ["a7ad6b7169203331", "a7ad6b7169203332", "a7ad6b7169203333"];
const pgInstrumentation = instrumentLogBrewPgClient(pgPool, {
  client: pgClient,
  databaseName: "checkout",
  metadata: {
    connectionString: "postgres://user:pass@localhost:5432/checkout",
    safeFeature: "checkout"
  },
  now: () => "2026-06-02T10:00:15Z",
  nowMs: () => pgClock.shift() ?? 441,
  spanIdFactory: () => pgSpanIds.shift() ?? "a7ad6b7169203333",
  trace: operationTrace
});
if (!pgInstrumentation.isInstalled()) {
  throw new Error("expected pg instrumentation to report installed");
}
const pgResult = await pgPool.query({
  name: "orders.select_by_id",
  text: "select * from orders where id=$1",
  values: [42]
});
if (pgResult.rowCount !== 1 || pgResult.rows[0]?.name !== "Ada") {
  throw new Error(`pg instrumentation changed query result: ${JSON.stringify(pgResult)}`);
}
let pgErrorRethrown = false;
await pgPool.query("select * from missing_table where email=$1", ["user@example.com"]).catch((error) => {
  pgErrorRethrown = error instanceof Error;
});
if (!pgErrorRethrown) {
  throw new Error("pg instrumentation should rethrow query errors");
}
const pgCallbackResult = await new Promise((resolve, reject) => {
  pgPool.query({
    name: "orders.callback_select",
    text: "select * from orders where id=$1",
    values: [42]
  }, (error, result) => {
    if (error) {
      reject(error);
      return;
    }
    resolve(result);
  });
});
if (pgCallbackResult.rowCount !== 1 || pgCallbackResult.rows[0]?.name !== "Ada") {
  throw new Error(`pg instrumentation changed callback query result: ${JSON.stringify(pgCallbackResult)}`);
}
pgInstrumentation.uninstall();
if (pgInstrumentation.isInstalled()) {
  throw new Error("expected pg instrumentation to report uninstalled");
}
await pgPool.end();
const pgPayload = JSON.parse(pgClient.previewJson());
const pgSpanEvent = findAutomaticEvent(pgPayload.events, "evt_node_pg_select_orders_select_by_id");
const pgCallbackSpanEvent = findAutomaticEvent(pgPayload.events, "evt_node_pg_select_orders_callback_select");
const pgErrorSpanEvent = findAutomaticEvent(pgPayload.events, "evt_node_pg_query_error");
if (!pgSpanEvent || pgSpanEvent.type !== "span") {
  throw new Error(`missing pg query span payload: ${pgClient.previewJson()}`);
}
if (pgSpanEvent.attributes.name !== "postgresql SELECT orders.select_by_id") {
  throw new Error(`unexpected pg query span name: ${pgClient.previewJson()}`);
}
if (
  pgSpanEvent.attributes.traceId !== operationTrace.traceId ||
  pgSpanEvent.attributes.parentSpanId !== operationTrace.spanId ||
  pgSpanEvent.attributes.spanId !== "a7ad6b7169203331"
) {
  throw new Error(`pg query span did not correlate with active trace: ${pgClient.previewJson()}`);
}
assertMetadata(pgSpanEvent.attributes.metadata, {
  "db.namespace": "checkout",
  "db.operation.name": "SELECT",
  "db.system.name": "postgresql",
  dbName: "checkout",
  dbOperation: "orders.select_by_id",
  dbOperationKind: "SELECT",
  dbSystem: "postgresql",
  framework: "node:pg",
  rowCount: 1,
  safeFeature: "checkout"
}, "pg query span missing useful metadata", pgClient.previewJson());
if (!pgErrorSpanEvent || pgErrorSpanEvent.attributes.status !== "error") {
  throw new Error(`missing pg error span payload: ${pgClient.previewJson()}`);
}
if (!pgCallbackSpanEvent || pgCallbackSpanEvent.attributes.spanId !== "a7ad6b7169203333") {
  throw new Error(`missing pg callback span payload: ${pgClient.previewJson()}`);
}
if (!pgErrorSpanEvent.attributes.metadata.errorType) {
  throw new Error(`pg error span should include error type only: ${pgClient.previewJson()}`);
}
assertJsonEqual(pgErrorSpanEvent.attributes.events, exceptionEvents(pgErrorSpanEvent.attributes.metadata.errorType), "pg error span should include a bounded exception span event", pgClient.previewJson());
const pgPayloadJson = JSON.stringify(pgPayload);
if (
  pgPayloadJson.includes("user@example.com") ||
  pgPayloadJson.includes("missing_table") ||
  pgPayloadJson.includes("select *") ||
  pgPayloadJson.includes("connectionString") ||
  pgPayloadJson.includes("localhost") ||
  pgPayloadJson.includes("pass@")
) {
  throw new Error(`pg instrumentation leaked query or connection details: ${pgClient.previewJson()}`);
}

const redisClient = createLogBrewNodeClient({ serverApiKey: "LOGBREW_SERVER_API_KEY", sdkName: "node-redis-span-smoke", sdkVersion: "0.1.0" });
const fakeRedisClient = {
  connected: false,
  async connect() {
    this.connected = true;
    return "connected";
  },
  multi() {
    const commands = [];
    return {
      addCommand(command) {
        commands.push(command);
        return this;
      },
      get(key) {
        commands.push(["GET", key]);
        return this;
      },
      set(key, value) {
        commands.push(["SET", key, value]);
        return this;
      },
      async exec() {
        if (commands.some((command) => String(Array.isArray(command) ? command[0] : command?.name).toUpperCase() === "FAIL")) {
          throw new RangeError("redis pipeline failed");
        }
        return commands.map((command) => String(Array.isArray(command) ? command[0] : command?.name).toUpperCase() === "GET" ? "Ada" : "OK");
      },
      async execAsPipeline() {
        return this.exec();
      }
    };
  },
  async sendCommand(command) {
    const name = Array.isArray(command) ? command[0] : command?.name;
    if (String(name).toUpperCase() === "FAIL") {
      throw new RangeError("redis command failed");
    }
    if (String(name).toUpperCase() === "GET") {
      return "Ada";
    }
    return "OK";
  }
};
const redisClock = [500, 509, 510, 522, 530, 536, 540, 547, 550, 563, 570, 581];
const redisSpanIds = [
  "d7ad6b7169203331",
  "d7ad6b7169203332",
  "d7ad6b7169203333",
  "d7ad6b7169203334",
  "d7ad6b7169203335",
  "d7ad6b7169203336"
];
const redisInstrumentation = instrumentLogBrewRedisClient(fakeRedisClient, {
  cacheName: "profiles",
  client: redisClient,
  metadata: {
    url: "redis://example.invalid:6379/0",
    safeFeature: "profile"
  },
  now: () => "2026-06-02T10:00:16Z",
  nowMs: () => redisClock.shift() ?? 547,
  spanIdFactory: () => redisSpanIds.shift() ?? "d7ad6b7169203334",
  trace: operationTrace,
  tracePipelines: true
});
if (!redisInstrumentation.isInstalled()) {
  throw new Error("expected redis instrumentation to report installed");
}
const redisConnectResult = await fakeRedisClient.connect();
if (redisConnectResult !== "connected" || fakeRedisClient.connected !== true) {
  throw new Error(`redis instrumentation changed connect result: ${redisConnectResult}`);
}
const redisGetResult = await fakeRedisClient.sendCommand(["GET", "profile:42"]);
if (redisGetResult !== "Ada") {
  throw new Error(`redis instrumentation changed GET result: ${redisGetResult}`);
}
const redisSetResult = await fakeRedisClient.sendCommand({ name: "SET", args: ["profile:private", "Ada"] });
if (redisSetResult !== "OK") {
  throw new Error(`redis instrumentation changed ioredis-style SET result: ${redisSetResult}`);
}
let redisErrorRethrown = false;
await fakeRedisClient.sendCommand(["FAIL", "fixture-private-value"]).catch((error) => {
  redisErrorRethrown = error instanceof RangeError;
});
if (!redisErrorRethrown) {
  throw new Error("redis instrumentation should rethrow command errors");
}
const redisPipelineResult = await fakeRedisClient.multi()
  .set("profile:private", "Ada")
  .get("profile:42")
  .execAsPipeline();
if (JSON.stringify(redisPipelineResult) !== JSON.stringify(["OK", "Ada"])) {
  throw new Error(`redis instrumentation changed pipeline result: ${JSON.stringify(redisPipelineResult)}`);
}
let redisPipelineErrorRethrown = false;
await fakeRedisClient.multi().addCommand(["FAIL", "fixture-private-value"]).exec().catch((error) => {
  redisPipelineErrorRethrown = error instanceof RangeError;
});
if (!redisPipelineErrorRethrown) {
  throw new Error("redis instrumentation should rethrow pipeline errors");
}
let duplicateRedisRejected = false;
try {
  instrumentLogBrewRedisClient(fakeRedisClient, { client: redisClient });
} catch (error) {
  duplicateRedisRejected = error instanceof Error && error.message.includes("uninstrumented redis client");
}
if (!duplicateRedisRejected) {
  throw new Error("redis instrumentation should reject duplicate installs");
}
redisInstrumentation.uninstall();
if (redisInstrumentation.isInstalled()) {
  throw new Error("expected redis instrumentation to report uninstalled");
}
const redisPayload = JSON.parse(redisClient.previewJson());
const redisConnectSpanEvent = findAutomaticEvent(redisPayload.events, "evt_node_redis_connect");
const redisGetSpanEvent = findAutomaticEvent(redisPayload.events, "evt_node_redis_get_redis_command");
const redisSetSpanEvent = findAutomaticEvent(redisPayload.events, "evt_node_redis_set_redis_command");
const redisErrorSpanEvent = findAutomaticEvent(redisPayload.events, "evt_node_redis_fail_error");
const redisPipelineSpanEvent = findAutomaticEvent(redisPayload.events, "evt_node_redis_pipeline");
const redisPipelineErrorSpanEvent = findAutomaticEvent(redisPayload.events, "evt_node_redis_multi_error");
if (!redisConnectSpanEvent || redisConnectSpanEvent.attributes.name !== "redis CONNECT redis.connect") {
  throw new Error(`missing redis connect span payload: ${redisClient.previewJson()}`);
}
if (!redisGetSpanEvent || redisGetSpanEvent.type !== "span") {
  throw new Error(`missing redis GET span payload: ${redisClient.previewJson()}`);
}
if (
  redisGetSpanEvent.attributes.traceId !== operationTrace.traceId ||
  redisGetSpanEvent.attributes.parentSpanId !== operationTrace.spanId ||
  redisGetSpanEvent.attributes.spanId !== "d7ad6b7169203332"
) {
  throw new Error(`redis span did not correlate with active trace: ${redisClient.previewJson()}`);
}
assertMetadata(redisGetSpanEvent.attributes.metadata, {
  "db.namespace": "profiles",
  "db.operation.name": "GET",
  "db.system.name": "redis",
  cacheHit: true,
  dbName: "profiles",
  dbOperation: "redis.command",
  dbOperationKind: "GET",
  dbSystem: "redis",
  framework: "node:redis",
  safeFeature: "profile"
}, "redis GET span missing useful metadata", redisClient.previewJson());
if (!redisSetSpanEvent || redisSetSpanEvent.attributes.metadata.dbOperationKind !== "SET") {
  throw new Error(`missing redis SET span payload: ${redisClient.previewJson()}`);
}
if (!redisErrorSpanEvent || redisErrorSpanEvent.attributes.status !== "error") {
  throw new Error(`missing redis error span payload: ${redisClient.previewJson()}`);
}
if (redisErrorSpanEvent.attributes.metadata.errorType !== "RangeError") {
  throw new Error(`redis error span should include error type only: ${redisClient.previewJson()}`);
}
assertJsonEqual(redisErrorSpanEvent.attributes.events, exceptionEvents("RangeError"), "redis error span should include a bounded exception span event", redisClient.previewJson());
if (!redisPipelineSpanEvent || redisPipelineSpanEvent.attributes.name !== "redis PIPELINE redis.pipeline") {
  throw new Error(`missing redis pipeline span payload: ${redisClient.previewJson()}`);
}
assertMetadata(redisPipelineSpanEvent.attributes.metadata, {
  "db.namespace": "profiles",
  "db.operation.name": "PIPELINE",
  "db.system.name": "redis",
  dbName: "profiles",
  dbOperation: "redis.pipeline",
  dbOperationKind: "PIPELINE",
  dbSystem: "redis",
  framework: "node:redis",
  redisPipelineCommandCount: 2,
  redisPipelineCommands: "SET,GET",
  safeFeature: "profile"
}, "redis pipeline span missing useful aggregate metadata", redisClient.previewJson());
if (
  redisPipelineSpanEvent.attributes.traceId !== operationTrace.traceId ||
  redisPipelineSpanEvent.attributes.parentSpanId !== operationTrace.spanId ||
  redisPipelineSpanEvent.attributes.spanId !== "d7ad6b7169203335"
) {
  throw new Error(`redis pipeline span did not correlate with active trace: ${redisClient.previewJson()}`);
}
if (!redisPipelineErrorSpanEvent || redisPipelineErrorSpanEvent.attributes.status !== "error") {
  throw new Error(`missing redis pipeline error span payload: ${redisClient.previewJson()}`);
}
assertMetadata(redisPipelineErrorSpanEvent.attributes.metadata, {
  "db.operation.name": "MULTI",
  dbOperation: "redis.multi",
  dbOperationKind: "MULTI",
  errorType: "RangeError",
  redisPipelineCommandCount: 1,
  redisPipelineCommands: "FAIL"
}, "redis pipeline error span missing type-only failure metadata", redisClient.previewJson());
assertJsonEqual(redisPipelineErrorSpanEvent.attributes.events, exceptionEvents("RangeError"), "redis pipeline error span should include a bounded exception span event", redisClient.previewJson());
const redisPayloadJson = JSON.stringify(redisPayload);
if (
  redisPayloadJson.includes("profile:42") ||
  redisPayloadJson.includes("profile:private") ||
  redisPayloadJson.includes("Ada") ||
  redisPayloadJson.includes("example.invalid") ||
  redisPayloadJson.includes("fixture-private-value") ||
  redisPayloadJson.includes("redis pipeline failed") ||
  redisPayloadJson.includes("FAIL fixture-private-value")
) {
  throw new Error(`redis instrumentation leaked command, key, value, endpoint, or sensitive details: ${redisClient.previewJson()}`);
}

const mongoClient = createLogBrewNodeClient({ serverApiKey: "LOGBREW_SERVER_API_KEY", sdkName: "node-mongo-span-smoke", sdkVersion: "0.1.0" });
const fakeMongoCollection = {
  collectionName: "profiles",
  namespace: "app.profiles",
  async findOne(filter) {
    if (this.collectionName !== "profiles") {
      throw new Error("mongo collection receiver was not preserved");
    }
    if (filter?.email === "fail@example.com") {
      throw new TypeError("mongodb lookup failed");
    }
    return { name: "Ada" };
  },
  find() {
    return {
      source: "profiles-cursor",
      async toArray() {
        if (this.source !== "profiles-cursor") {
          throw new Error("mongo cursor receiver was not preserved");
        }
        return [{ name: "Ada" }];
      },
      async next() {
        if (this.source !== "profiles-cursor") {
          throw new Error("mongo cursor receiver was not preserved");
        }
        return { name: "Grace" };
      }
    };
  },
  async updateOne() {
    throw new TypeError("mongodb update failed");
  }
};
const mongoClock = [600, 611, 620, 636, 640, 649, 650, 660];
const mongoSpanIds = ["f7ad6b7169203331", "f7ad6b7169203332", "f7ad6b7169203333", "f7ad6b7169203334"];
const mongoInstrumentation = instrumentLogBrewMongoCollection(fakeMongoCollection, {
  client: mongoClient,
  databaseName: "app",
  metadata: {
    filter: { email: "ada@example.com" },
    safeFeature: "profile"
  },
  now: () => "2026-06-02T10:00:17Z",
  nowMs: () => mongoClock.shift() ?? 660,
  spanIdFactory: () => mongoSpanIds.shift() ?? "f7ad6b7169203334",
  trace: operationTrace
});
if (!mongoInstrumentation.isInstalled()) {
  throw new Error("expected mongo instrumentation to report installed");
}
const mongoFindOneResult = await fakeMongoCollection.findOne({ email: "ada@example.com" });
if (mongoFindOneResult.name !== "Ada") {
  throw new Error(`mongo instrumentation changed findOne result: ${JSON.stringify(mongoFindOneResult)}`);
}
const mongoFindCursor = fakeMongoCollection.find({ email: "ada@example.com" });
const mongoCursorRows = await mongoFindCursor.toArray();
if (mongoCursorRows[0]?.name !== "Ada") {
  throw new Error(`mongo instrumentation changed cursor toArray result: ${JSON.stringify(mongoCursorRows)}`);
}
const mongoNextResult = await fakeMongoCollection.find({ email: "grace@example.com" }).next();
if (mongoNextResult.name !== "Grace") {
  throw new Error(`mongo instrumentation changed cursor next result: ${JSON.stringify(mongoNextResult)}`);
}
let mongoErrorRethrown = false;
await fakeMongoCollection.updateOne({ email: "fail@example.com" }, { $set: { name: "Lovelace" } }).catch((error) => {
  mongoErrorRethrown = error instanceof TypeError;
});
if (!mongoErrorRethrown) {
  throw new Error("mongo instrumentation should rethrow operation errors");
}
let duplicateMongoRejected = false;
try {
  instrumentLogBrewMongoCollection(fakeMongoCollection, { client: mongoClient });
} catch (error) {
  duplicateMongoRejected = error instanceof Error && error.message.includes("uninstrumented mongo collection");
}
if (!duplicateMongoRejected) {
  throw new Error("mongo instrumentation should reject duplicate installs");
}
mongoInstrumentation.uninstall();
if (mongoInstrumentation.isInstalled()) {
  throw new Error("expected mongo instrumentation to report uninstalled");
}
const mongoPayload = JSON.parse(mongoClient.previewJson());
const mongoFindOneSpanEvent = findAutomaticEvent(mongoPayload.events, "evt_node_mongodb_findone_mongodb_collection");
const mongoFindSpanEvent = findAutomaticEvent(mongoPayload.events, "evt_node_mongodb_find_toarray_mongodb_cursor");
const mongoNextSpanEvent = findAutomaticEvent(mongoPayload.events, "evt_node_mongodb_find_next_mongodb_cursor");
const mongoErrorSpanEvent = findAutomaticEvent(mongoPayload.events, "evt_node_mongodb_updateone_error");
if (!mongoFindOneSpanEvent || mongoFindOneSpanEvent.type !== "span") {
  throw new Error(`missing mongo findOne span payload: ${mongoClient.previewJson()}`);
}
if (
  mongoFindOneSpanEvent.attributes.traceId !== operationTrace.traceId ||
  mongoFindOneSpanEvent.attributes.parentSpanId !== operationTrace.spanId ||
  mongoFindOneSpanEvent.attributes.spanId !== "f7ad6b7169203331"
) {
  throw new Error(`mongo span did not correlate with active trace: ${mongoClient.previewJson()}`);
}
assertMetadata(mongoFindOneSpanEvent.attributes.metadata, {
  "db.collection.name": "profiles",
  "db.mongodb.collection": "profiles",
  "db.namespace": "app",
  "db.operation.name": "findOne",
  "db.system.name": "mongodb",
  dbCollection: "profiles",
  dbName: "app",
  dbOperation: "mongodb.collection",
  dbOperationKind: "findOne",
  dbSystem: "mongodb",
  framework: "node:mongodb",
  safeFeature: "profile"
}, "mongo findOne span missing useful metadata", mongoClient.previewJson());
if (!mongoFindSpanEvent || mongoFindSpanEvent.attributes.metadata.dbOperation !== "mongodb.cursor") {
  throw new Error(`missing mongo cursor toArray span payload: ${mongoClient.previewJson()}`);
}
if (!mongoNextSpanEvent || mongoNextSpanEvent.attributes.metadata.dbOperationKind !== "find") {
  throw new Error(`missing mongo cursor next span payload: ${mongoClient.previewJson()}`);
}
if (!mongoErrorSpanEvent || mongoErrorSpanEvent.attributes.status !== "error") {
  throw new Error(`missing mongo error span payload: ${mongoClient.previewJson()}`);
}
if (mongoErrorSpanEvent.attributes.metadata.errorType !== "TypeError") {
  throw new Error(`mongo error span should include error type only: ${mongoClient.previewJson()}`);
}
assertJsonEqual(mongoErrorSpanEvent.attributes.events, exceptionEvents("TypeError"), "mongo error span should include a bounded exception span event", mongoClient.previewJson());
const mongoPayloadJson = JSON.stringify(mongoPayload);
if (
  mongoPayloadJson.includes("ada@example.com") ||
  mongoPayloadJson.includes("grace@example.com") ||
  mongoPayloadJson.includes("Lovelace") ||
  mongoPayloadJson.includes("$set") ||
  mongoPayloadJson.includes("mongodb lookup failed") ||
  mongoPayloadJson.includes("mongodb update failed")
) {
  throw new Error(`mongo instrumentation leaked query, document, update, or error details: ${mongoClient.previewJson()}`);
}

const cacheClient = createLogBrewNodeClient({ serverApiKey: "LOGBREW_SERVER_API_KEY", sdkName: "node-cache-span-smoke", sdkVersion: "0.1.0" });
const cacheClock = [200, 214, 220, 235];
const cacheResult = await cacheOperationWithLogBrewSpan("profile.get", {
  cacheName: "profiles",
  client: cacheClient,
  hit: true,
  id: "evt_node_cache_span_001",
  itemCount: 1,
  itemSizeBytes: 128,
  metadata: {
    cacheKey: "user:42",
    safeFeature: "profile"
  },
  now: () => "2026-06-02T10:00:11Z",
  nowMs: () => cacheClock.shift() ?? 214,
  operation: async () => ({ name: "Ada" }),
  operationKind: "GET",
  spanIdFactory: () => "e7ad6b7169203331",
  system: "redis",
  trace: operationTrace
});
if (cacheResult.name !== "Ada") {
  throw new Error(`cache span helper changed the operation result: ${JSON.stringify(cacheResult)}`);
}
let cacheErrorRethrown = false;
await cacheOperationWithLogBrewSpan("profile.set", {
  client: cacheClient,
  id: "evt_node_cache_span_error",
  now: () => "2026-06-02T10:00:12Z",
  nowMs: () => cacheClock.shift() ?? 235,
  operation: async () => {
    throw new RangeError("redis value for user@example.com was too large");
  },
  operationKind: "SET",
  spanIdFactory: () => "e7ad6b7169203332",
  system: "redis",
  trace: operationTrace
}).catch((error) => {
  cacheErrorRethrown = error instanceof RangeError;
});
if (!cacheErrorRethrown) {
  throw new Error("cache span helper should rethrow operation errors");
}
const cachePayload = JSON.parse(cacheClient.previewJson());
const cacheSpanEvent = cachePayload.events.find((event) => event.id === "evt_node_cache_span_001");
const cacheErrorSpanEvent = cachePayload.events.find((event) => event.id === "evt_node_cache_span_error");
if (!cacheSpanEvent || cacheSpanEvent.type !== "span") {
  throw new Error(`missing cache span payload: ${cacheClient.previewJson()}`);
}
if (cacheSpanEvent.attributes.name !== "redis GET profile.get") {
  throw new Error(`unexpected cache span name: ${cacheClient.previewJson()}`);
}
if (
  cacheSpanEvent.attributes.metadata.framework !== "node:cache" ||
  cacheSpanEvent.attributes.metadata.cacheSystem !== "redis" ||
  cacheSpanEvent.attributes.metadata.cacheOperation !== "profile.get" ||
  cacheSpanEvent.attributes.metadata.cacheOperationKind !== "GET" ||
  cacheSpanEvent.attributes.metadata.cacheName !== "profiles" ||
  cacheSpanEvent.attributes.metadata.cacheHit !== true ||
  cacheSpanEvent.attributes.metadata.itemSizeBytes !== 128 ||
  cacheSpanEvent.attributes.metadata.itemCount !== 1 ||
  cacheSpanEvent.attributes.metadata.safeFeature !== "profile"
) {
  throw new Error(`cache span metadata was not useful and privacy bounded: ${cacheClient.previewJson()}`);
}
assertMetadata(cacheSpanEvent.attributes.metadata, { "db.system.name": "redis", "db.namespace": "profiles", "db.operation.name": "GET" }, "cache span missing portable DB semantic metadata", cacheClient.previewJson());
if (!cacheErrorSpanEvent || cacheErrorSpanEvent.attributes.metadata.errorType !== "RangeError") {
  throw new Error(`cache error should include error type only: ${cacheClient.previewJson()}`);
}
assertJsonEqual(cacheErrorSpanEvent.attributes.events, exceptionEvents("RangeError"), "cache error span should include a bounded exception span event", cacheClient.previewJson());
const cachePayloadJson = JSON.stringify(cachePayload);
if (
  cachePayloadJson.includes("user:42") ||
  cachePayloadJson.includes("user@example.com") ||
  cachePayloadJson.includes("cacheKey")
) {
  throw new Error(`cache span leaked key or value details: ${cacheClient.previewJson()}`);
}
const queueClient = createLogBrewNodeClient({ serverApiKey: "LOGBREW_SERVER_API_KEY", sdkName: "node-queue-span-smoke", sdkVersion: "0.1.0" });
const queueClock = [300, 329, 340, 377];
const queueResult = await queueOperationWithLogBrewSpan("email.publish", {
  client: queueClient,
  id: "evt_node_queue_span_001",
  messageCount: 2,
  metadata: {
    body: "hello user@example.com",
    safeFeature: "notifications"
  },
  now: () => "2026-06-02T10:00:13Z",
  nowMs: () => queueClock.shift() ?? 329,
  operation: async () => "queued",
  operationKind: "publish",
  queueName: "email",
  spanIdFactory: () => "f7ad6b7169203331",
  system: "amqp",
  taskName: "send_welcome_email",
  trace: operationTrace
});
if (queueResult !== "queued") {
  throw new Error(`queue span helper changed the operation result: ${JSON.stringify(queueResult)}`);
}
let queueErrorRethrown = false;
await queueOperationWithLogBrewSpan("email.process", {
  client: queueClient,
  id: "evt_node_queue_span_error",
  now: () => "2026-06-02T10:00:14Z",
  nowMs: () => queueClock.shift() ?? 377,
  operation: async () => {
    throw new SyntaxError("bad payload for user@example.com");
  },
  operationKind: "process",
  queueName: "email",
  spanIdFactory: () => "f7ad6b7169203332",
  system: "amqp",
  trace: operationTrace
}).catch((error) => {
  queueErrorRethrown = error instanceof SyntaxError;
});
if (!queueErrorRethrown) {
  throw new Error("queue span helper should rethrow operation errors");
}
const queuePayload = JSON.parse(queueClient.previewJson());
const queueSpanEvent = queuePayload.events.find((event) => event.id === "evt_node_queue_span_001");
const queueErrorSpanEvent = queuePayload.events.find((event) => event.id === "evt_node_queue_span_error");
if (!queueSpanEvent || queueSpanEvent.type !== "span") {
  throw new Error(`missing queue span payload: ${queueClient.previewJson()}`);
}
if (queueSpanEvent.attributes.name !== "amqp publish email.publish") {
  throw new Error(`unexpected queue span name: ${queueClient.previewJson()}`);
}
if (
  queueSpanEvent.attributes.metadata.framework !== "node:queue" ||
  queueSpanEvent.attributes.metadata.queueSystem !== "amqp" ||
  queueSpanEvent.attributes.metadata.queueOperation !== "email.publish" ||
  queueSpanEvent.attributes.metadata.queueOperationKind !== "publish" ||
  queueSpanEvent.attributes.metadata.queueName !== "email" ||
  queueSpanEvent.attributes.metadata.taskName !== "send_welcome_email" ||
  queueSpanEvent.attributes.metadata.messageCount !== 2 ||
  queueSpanEvent.attributes.metadata.safeFeature !== "notifications"
) {
  throw new Error(`queue span metadata was not useful and privacy bounded: ${queueClient.previewJson()}`);
}
assertMetadata(queueSpanEvent.attributes.metadata, { "messaging.system": "amqp", "messaging.destination.name": "email", "messaging.operation.name": "publish", "messaging.operation.type": "publish", "messaging.batch.message_count": 2 }, "queue span missing portable messaging semantic metadata", queueClient.previewJson());
if (!queueErrorSpanEvent || queueErrorSpanEvent.attributes.metadata.errorType !== "SyntaxError") {
  throw new Error(`queue error should include error type only: ${queueClient.previewJson()}`);
}
assertJsonEqual(queueErrorSpanEvent.attributes.events, exceptionEvents("SyntaxError"), "queue error span should include a bounded exception span event", queueClient.previewJson());
const queuePayloadJson = JSON.stringify(queuePayload);
if (
  queuePayloadJson.includes("hello user@example.com") ||
  queuePayloadJson.includes("bad payload") ||
  queuePayloadJson.includes("body")
) {
  throw new Error(`queue span leaked message details: ${queueClient.previewJson()}`);
}

const intakeRequests = [];
const intakeServer = createServer((req, res) => {
  let body = "";
  req.setEncoding("utf8");
  req.on("data", (chunk) => {
    body += chunk;
  });
  req.on("end", () => {
    intakeRequests.push({
      authorization: req.headers.authorization,
      body,
      contentType: req.headers["content-type"],
      method: req.method,
      source: req.headers["x-logbrew-source"],
      url: req.url
    });
    res.statusCode = intakeRequests.length === 1 ? 503 : 202;
    res.end("accepted");
  });
});
intakeServer.listen(0);
await once(intakeServer, "listening");
const intakePort = intakeServer.address().port;
const httpClient = createLogBrewNodeClient({
  serverApiKey: "LOGBREW_SERVER_API_KEY",
  maxRetries: 1,
  sdkName: "node-fetch-transport-smoke",
  sdkVersion: "0.1.0"
});
const httpTransport = createNodeFetchTransport({
  endpoint: `http://127.0.0.1:${intakePort}/v1/events`,
  headers: {
    "x-logbrew-source": "node-smoke"
  }
});
httpClient.log("evt_node_fetch_transport", "2026-06-02T10:00:10Z", {
  message: "node fetch transport sent",
  level: "info",
  logger: "node"
});
const httpResponse = await httpClient.flush(httpTransport);
await closeServer(intakeServer);
if (httpResponse.statusCode !== 202 || httpResponse.attempts !== 2) {
  throw new Error(`unexpected fetch transport response: ${JSON.stringify(httpResponse)}`);
}
if (httpClient.pendingEvents() !== 0 || intakeRequests.length !== 2) {
  throw new Error(`unexpected fetch transport state: ${JSON.stringify({ pending: httpClient.pendingEvents(), requests: intakeRequests.length })}`);
}
const expectedAuthorization = ["Bearer", "LOGBREW_SERVER_API_KEY"].join(" ");
if (intakeRequests[0].authorization !== expectedAuthorization) {
  throw new Error(`unexpected authorization header: ${intakeRequests[0].authorization}`);
}
if (intakeRequests[0].source !== "node-smoke" || intakeRequests[0].method !== "POST" || intakeRequests[0].url !== "/v1/events") {
  throw new Error(`unexpected intake request metadata: ${JSON.stringify(intakeRequests[0])}`);
}
const intakePayload = JSON.parse(intakeRequests[1].body);
if (intakePayload.events[0].id !== "evt_node_fetch_transport") {
  throw new Error(`unexpected fetch transport payload: ${intakeRequests[1].body}`);
}

const capturePayload = JSON.parse(captureTransport.lastBody());
const errorPayload = JSON.parse(errorTransport.lastBody());
const manualErrorPayload = JSON.parse(manualErrorTransport.lastBody());
const captureRequestEvent = capturePayload.events.find((event) => event.id === "evt_node_request_auto");
const fetchSpanEvent = capturePayload.events.find((event) => event.id === "evt_node_fetch_span_001");
if (!captureRequestEvent) {
  throw new Error(`unexpected request capture payload: ${captureTransport.lastBody()}`);
}
if (captureRequestEvent.attributes.metadata.path !== "/captured") {
  throw new Error(`request capture should omit query text: ${captureTransport.lastBody()}`);
}
if (captureRequestEvent.type !== "span") {
  throw new Error(`expected node request span payload: ${captureTransport.lastBody()}`);
}
if (captureRequestEvent.attributes.traceId !== "4bf92f3577b34da6a3ce929d0e0e4736") {
  throw new Error(`unexpected node trace id: ${captureTransport.lastBody()}`);
}
if (captureRequestEvent.attributes.parentSpanId !== "00f067aa0ba902b7") {
  throw new Error(`unexpected node parent span id: ${captureTransport.lastBody()}`);
}
if (captureRequestEvent.attributes.spanId !== "b7ad6b7169203331") {
  throw new Error(`unexpected node request span id: ${captureTransport.lastBody()}`);
}
if (captureRequestEvent.attributes.metadata.framework !== "node:http") {
  throw new Error(`missing node span metadata: ${captureTransport.lastBody()}`);
}
assertMetadata(captureRequestEvent.attributes.metadata, { "http.request.method": "GET", "http.response.status_code": 204, "url.path": "/captured" }, "request span missing portable HTTP semantic metadata", captureTransport.lastBody());
if (captureRequestEvent.attributes.metadata.sampled !== true) {
  throw new Error(`missing sampled request metadata: ${captureTransport.lastBody()}`);
}
if (activeTraceFromAsync?.spanId !== "b7ad6b7169203331") {
  throw new Error(`async trace context was not preserved: ${JSON.stringify(activeTraceFromAsync)}`);
}
if (!fetchSpanEvent) {
  throw new Error(`missing outbound fetch span: ${captureTransport.lastBody()}`);
}
if (fetchSpanEvent.type !== "span" || fetchSpanEvent.attributes.name !== "POST /payments/:paymentId") {
  throw new Error(`unexpected fetch span shape: ${captureTransport.lastBody()}`);
}
if (
  fetchSpanEvent.attributes.traceId !== "4bf92f3577b34da6a3ce929d0e0e4736" ||
  fetchSpanEvent.attributes.parentSpanId !== "b7ad6b7169203331" ||
  fetchSpanEvent.attributes.spanId !== "c7ad6b7169203331"
) {
  throw new Error(`fetch span did not correlate with active request trace: ${captureTransport.lastBody()}`);
}
if (fetchSpanEvent.attributes.durationMs !== 33 || fetchSpanEvent.attributes.status !== "ok") {
  throw new Error(`fetch span did not capture response timing/status: ${captureTransport.lastBody()}`);
}
if (
  fetchSpanEvent.attributes.metadata.framework !== "node:fetch" ||
  fetchSpanEvent.attributes.metadata.method !== "POST" ||
  fetchSpanEvent.attributes.metadata.path !== "/payments/:paymentId" ||
  fetchSpanEvent.attributes.metadata.statusCode !== 202
) {
  throw new Error(`fetch span metadata was not useful and privacy bounded: ${captureTransport.lastBody()}`);
}
assertMetadata(fetchSpanEvent.attributes.metadata, { "http.request.method": "POST", "http.response.status_code": 202, "http.route": "/payments/:paymentId", "url.path": "/payments/:paymentId" }, "fetch span missing portable HTTP semantic metadata", captureTransport.lastBody());
assertMetadata(fetchSpanEvent.attributes.metadata, {
  "http.phase.connect_ms": 2,
  "http.phase.request_ms": 4,
  "http.phase.name_lookup_ms": 1.25,
  "http.phase.response_ms": 6,
  "http.phase.tls_ms": 3,
  "http.phase.wait_ms": 11.5,
  "http.request_content_length": 128,
  "http.response_content_length": 512,
  "http.response.encoded_size": 600
}, "fetch span should include bounded app-owned phase timing metadata", captureTransport.lastBody());
if (
  "http.phase.redirect_ms" in fetchSpanEvent.attributes.metadata ||
  JSON.stringify(fetchSpanEvent.attributes.metadata).includes("not retained")
) {
  throw new Error(`fetch span timing metadata should drop invalid values and unknown keys: ${captureTransport.lastBody()}`);
}
if (downstreamRequests[0]?.traceparent !== "00-4bf92f3577b34da6a3ce929d0e0e4736-c7ad6b7169203331-01") {
  throw new Error(`fetch span did not inject one normalized traceparent: ${JSON.stringify(downstreamRequests)}`);
}
const capturePayloadJson = JSON.stringify(capturePayload);
if (capturePayloadJson.includes("coupon=summer") || capturePayloadJson.includes("11111111111111111111111111111111")) {
  throw new Error(`fetch span leaked query text or caller propagation headers: ${captureTransport.lastBody()}`);
}
if (errorPayload.events[0].id !== "evt_node_error_001") {
  throw new Error(`unexpected error payload: ${errorTransport.lastBody()}`);
}
if (errorPayload.events[0].attributes.metadata.path !== "/explode") {
  throw new Error(`error capture should omit query text: ${errorTransport.lastBody()}`);
}
if (errorPayload.events[0].attributes.metadata.traceId !== "4bf92f3577b34da6a3ce929d0e0e4736") {
  throw new Error(`error capture should include trace id: ${errorTransport.lastBody()}`);
}
if (errorPayload.events[0].attributes.metadata.spanId !== "b7ad6b7169203332") {
  throw new Error(`error capture should include request span id: ${errorTransport.lastBody()}`);
}
if (manualErrorPayload.events[0].id !== "evt_node_error_manual") {
  throw new Error(`unexpected manual error payload: ${manualErrorTransport.lastBody()}`);
}
if (manualErrorPayload.events[0].attributes.metadata.path !== "/manual") {
  throw new Error(`manual error capture should omit query text: ${manualErrorTransport.lastBody()}`);
}
console.log(payload);
console.error(JSON.stringify({
  ok: true,
  attempts: requestTransport.sentBodies.length,
  errorCaptured: errorPayload.events[0].attributes.title,
  events: JSON.parse(payload).events.length,
  httpAttempts: httpResponse.attempts,
  httpEvents: intakePayload.events.length,
  manualErrorCaptured: manualErrorPayload.events[0].attributes.title,
  databaseCaptured: databaseSpanEvent.attributes.name,
  fetchCaptured: fetchSpanEvent.attributes.name,
  requestCaptured: captureRequestEvent.attributes.name,
  requestTraceId: captureRequestEvent.attributes.traceId,
  requestHelper: "evt_node_request_001"
}));

function addFullBatch(logbrew) {
  logbrew.release("evt_release_001", "2026-06-02T10:00:00Z", {
    version: "1.2.3",
    commit: "abc123def456",
    notes: "Public release marker"
  });
  logbrew.environment("evt_environment_001", "2026-06-02T10:00:01Z", {
    name: "production",
    region: "global"
  });
  logbrew.issue("evt_issue_001", "2026-06-02T10:00:02Z", {
    title: "Checkout timeout",
    level: "error",
    message: "Request timed out after retry budget"
  });
  logbrew.log("evt_log_001", "2026-06-02T10:00:03Z", {
    message: "worker started",
    level: "info",
    logger: "job-runner"
  });
  logbrew.span("evt_span_001", "2026-06-02T10:00:04Z", {
    name: "GET /health",
    traceId: "trace_001",
    spanId: "span_001",
    status: "ok",
    durationMs: 12.5
  });
  logbrew.action("evt_action_001", "2026-06-02T10:00:05Z", {
    name: "deploy",
    status: "success"
  });
}

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  throw new Error("timed out waiting for Node.js capture");
}

function assertJsonEqual(actual, expected, message, preview) { if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`${message}: ${preview}`); }
function assertMetadata(actual, expected, message, preview) { for (const [key, value] of Object.entries(expected)) if (actual[key] !== value) throw new Error(`${message}: ${preview}`); }
function exceptionEvents(exceptionType) { return [{ name: "exception", metadata: { exceptionEscaped: true, exceptionType } }]; }
function assertNoUnsafeContent(value) {
  const text = String(value);
  for (const unsafe of [
    "dev@example.test",
    "email=",
    "debug=hidden",
    "downstream detail",
    "must not leak",
    "body"
  ]) {
    if (text.includes(unsafe)) {
      throw new Error(`unsafe global fetch payload leaked ${unsafe}: ${text}`);
    }
  }
}
function headerValue(headers, name) {
  if (!headers) {
    return undefined;
  }
  if (typeof headers.get === "function") {
    return headers.get(name) ?? undefined;
  }
  if (Array.isArray(headers)) {
    const match = headers.find(([key]) => String(key).toLowerCase() === name.toLowerCase());
    return match ? match[1] : undefined;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name.toLowerCase()) {
      return value;
    }
  }
  return undefined;
}

async function closeServer(server) {
  await new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

function findAutomaticEvent(events, semanticPrefix) {
  const idPattern = new RegExp(`^${semanticPrefix}_[a-f0-9]{32}$`);
  const matches = events.filter((event) => idPattern.test(event.id));
  if (matches.length !== 1) {
    throw new Error(`expected one automatic event for ${semanticPrefix}, got ${matches.length}`);
  }
  return matches[0];
}
EOF

if ! node smoke.mjs > "$tmp_dir/node-smoke.stdout.json" 2> "$tmp_dir/node-smoke.stderr.json"; then
  cat "$tmp_dir/node-smoke.stderr.json" >&2
  exit 1
fi
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/node-smoke.stdout.json" >/dev/null
python3 "$repo_root/scripts/check_sdk_parity.py" "$tmp_dir/node-valid-batch.json" "$tmp_dir/node-smoke.stdout.json" >/dev/null
grep -q '"ok":true' "$tmp_dir/node-smoke.stderr.json"
grep -q '"attempts":2' "$tmp_dir/node-smoke.stderr.json"
grep -q '"events":6' "$tmp_dir/node-smoke.stderr.json"
grep -q '"httpAttempts":2' "$tmp_dir/node-smoke.stderr.json"
grep -q '"httpEvents":1' "$tmp_dir/node-smoke.stderr.json"
grep -q 'GET /explode failed' "$tmp_dir/node-smoke.stderr.json"
grep -q 'GET /manual failed' "$tmp_dir/node-smoke.stderr.json"
grep -q 'GET /captured' "$tmp_dir/node-smoke.stderr.json"
grep -q '4bf92f3577b34da6a3ce929d0e0e4736' "$tmp_dir/node-smoke.stderr.json"
grep -q '"requestHelper":"evt_node_request_001"' "$tmp_dir/node-smoke.stderr.json"

# Seeded crash: the installed package must report it, then let Node exit with code 1.
cat > crash.mjs <<'EOF'
import { writeFileSync } from "node:fs";
import { createLogBrewNodeClient, installLogBrewProcessErrorCapture } from "@logbrew/node";

const client = createLogBrewNodeClient({
  apiKey: "LOGBREW_API_KEY",
  transport: {
    send(_apiKey, body) {
      writeFileSync(process.argv[2], body);
      return { statusCode: 202 };
    }
  }
});
installLogBrewProcessErrorCapture({ client });
setTimeout(() => {
  throw new TypeError("seeded checkout crash");
}, 0);
EOF
crash_status=0
node crash.mjs "$tmp_dir/node-crash-batch.json" 2> "$tmp_dir/node-crash.stderr.txt" || crash_status=$?
if [[ "$crash_status" != 1 ]]; then
  printf 'expected the seeded crash to exit with code 1, got %s\n' "$crash_status" >&2
  exit 1
fi
grep -q 'TypeError: seeded checkout crash' "$tmp_dir/node-crash.stderr.txt"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/node-crash-batch.json" >/dev/null
grep -q '"type":"node.uncaught_exception","handled":false' "$tmp_dir/node-crash-batch.json"
grep -q '"level":"critical"' "$tmp_dir/node-crash-batch.json"

# Automatic breadcrumbs: console and outbound HTTP inside a request reach that request's issue.
cat > breadcrumbs.mjs <<'EOF'
import { createServer } from "node:http";
import { createIssueAttributesFromError, RecordingTransport } from "@logbrew/sdk";
import { createLogBrewNodeClient, createLogBrewTraceContext, runWithLogBrewTrace } from "@logbrew/node";

const server = createServer((_req, res) => { res.writeHead(503); res.end(); });
await new Promise((resolve) => { server.listen(0, "127.0.0.1", resolve); });
const client = createLogBrewNodeClient({ apiKey: "LOGBREW_API_KEY", transport: RecordingTransport.alwaysAccept(), automaticDelivery: false });
await runWithLogBrewTrace(createLogBrewTraceContext({}), async () => {
  console.warn("inventory lookup for order %s", "order-7");
  await fetch(`http://127.0.0.1:${server.address().port}/inventory?coupon=hidden`);
  client.issue("evt_breadcrumb_issue", new Date().toISOString(), createIssueAttributesFromError(new Error("checkout failed")));
});
server.close();
process.stdout.write(client.previewJson());
EOF
node breadcrumbs.mjs > "$tmp_dir/node-breadcrumbs-batch.json" 2>/dev/null
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/node-breadcrumbs-batch.json" >/dev/null
python3 - "$tmp_dir/node-breadcrumbs-batch.json" <<'PY'
import json
import sys

crumbs = json.load(open(sys.argv[1], encoding="utf-8"))["events"][0]["attributes"]["breadcrumbs"]
assert [crumb["category"] for crumb in crumbs] == ["console", "http.client"], crumbs
assert crumbs[0]["message"] == "inventory lookup for order %s", crumbs
assert crumbs[1]["data"]["status_code"] == 503 and crumbs[1]["level"] == "error", crumbs
assert "hidden" not in json.dumps(crumbs), crumbs
PY

cat > consumer.ts <<'EOF'
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  cacheOperationWithLogBrewSpan,
  createNodeFetchTransport,
  fetchWithLogBrewSpan,
  createHttpRequestEvent,
  createLogBrewNodeClient,
  databaseOperationWithLogBrewSpan,
  getActiveLogBrewTrace,
  installLogBrewFetchInstrumentation,
  installLogBrewUndiciInstrumentation,
  instrumentLogBrewMongoCollection,
  instrumentLogBrewPgClient,
  instrumentLogBrewRedisClient,
  queueOperationWithLogBrewSpan,
  type LogBrewNodeContext,
  type LogBrewMongoCollection,
  type LogBrewMongoCollectionInstrumentation,
  type LogBrewFetchTimingContext,
  type LogBrewPgInstrumentation,
  type LogBrewPgQueryable,
  type LogBrewRedisClientInstrumentation,
  type LogBrewRedisCommandClient,
  type LogBrewTraceContext,
  withLogBrewHttpHandler
} from "@logbrew/node";

const client = createLogBrewNodeClient({
  serverApiKey: "LOGBREW_SERVER_API_KEY",
  captureRuntimeContext: true,
  sdkName: "typed-node-smoke",
  sdkVersion: "0.1.0"
});
const transport = createNodeFetchTransport({
  endpoint: "http://127.0.0.1:4318/v1/events",
  fetchImpl: async () => new Response("accepted", { status: 202 })
});
const trace = getActiveLogBrewTrace();
await fetchWithLogBrewSpan("https://payments.example.invalid/payments/123?coupon=summer", {
  method: "POST"
}, {
  client,
  fetchImpl: async () => new Response("accepted", { status: 202 }),
  routeTemplate: "/payments/:paymentId",
  timings: {
    nameLookupMs: 1,
    requestBodyBytes: 12,
    responseBodyBytes: 24,
    waitMs: 3
  },
  trace
});
const typedFetchInstrumentation = installLogBrewFetchInstrumentation({
  client,
  globalObject: {
    fetch: async () => new Response("accepted", { status: 202 })
  },
  trace,
  tracePropagationTargets: ["https://payments.example.invalid/"],
  routeTemplateFactory({ path }) {
    return path;
  },
  timings(context: LogBrewFetchTimingContext) {
    return { responseMs: context.durationMs };
  }
});
typedFetchInstrumentation.isInstalled() satisfies boolean;
typedFetchInstrumentation.uninstall();
const typedUndiciInstrumentation = installLogBrewUndiciInstrumentation({
  captureTargets: ["https://payments.example.invalid/"],
  client,
  routeTemplateFactory({ path }) {
    return path;
  },
  trace
});
typedUndiciInstrumentation.isInstalled() satisfies boolean;
typedUndiciInstrumentation.uninstall();
const databaseResult = await databaseOperationWithLogBrewSpan("orders.select_by_id", {
  client,
  databaseName: "checkout",
  events: [{ name: "db.pool.wait", metadata: { phase: "before_query" } }],
  links: [{ traceId: "11111111111111111111111111111111", spanId: "2222222222222222" }],
  operation: async () => [{ id: 42 }],
  operationKind: "SELECT",
  rowCount: 1,
  statementTemplate: "SELECT * FROM orders WHERE id = ?",
  system: "postgresql",
  trace
});
databaseResult[0]?.id.toFixed();
const typedPgClient: LogBrewPgQueryable = {
  query: async () => ({ rowCount: 1 })
};
const typedPgInstrumentation: LogBrewPgInstrumentation = instrumentLogBrewPgClient(typedPgClient, {
  client,
  databaseName: "checkout",
  metadata: { feature: "checkout" },
  trace
});
typedPgInstrumentation.uninstall();
const typedRedisClient: LogBrewRedisCommandClient = {
  sendCommand: async () => "OK",
  connect: async () => undefined
};
const typedRedisInstrumentation: LogBrewRedisClientInstrumentation = instrumentLogBrewRedisClient(typedRedisClient, {
  cacheName: "profiles",
  client,
  metadata: { feature: "profile" },
  trace,
  tracePipelines: true
});
typedRedisInstrumentation.uninstall();
const typedMongoCollection: LogBrewMongoCollection = {
  collectionName: "profiles",
  findOne: async () => ({ id: 42 }),
  find: () => ({
    toArray: async () => [{ id: 42 }]
  })
};
const typedMongoInstrumentation: LogBrewMongoCollectionInstrumentation = instrumentLogBrewMongoCollection(typedMongoCollection, {
  client,
  databaseName: "app",
  metadata: { feature: "profile" },
  trace
});
typedMongoInstrumentation.uninstall();
const cacheResult = await cacheOperationWithLogBrewSpan("profile.get", {
  client,
  hit: true,
  operation: async () => ({ name: "Ada" }),
  operationKind: "GET",
  system: "redis",
  trace
});
cacheResult.name.toUpperCase();
const queueResult = await queueOperationWithLogBrewSpan("email.publish", {
  client,
  operation: async () => "queued",
  operationKind: "publish",
  queueName: "email",
  system: "amqp",
  trace
});
queueResult.toUpperCase();

const handler = withLogBrewHttpHandler((
  req: IncomingMessage,
  res: ServerResponse,
  context: LogBrewNodeContext
): void => {
  if (!req.logbrew) {
    throw new Error("missing request context");
  }
  const activeTrace: LogBrewTraceContext | undefined = getActiveLogBrewTrace();
  activeTrace?.traceId.toUpperCase();
  context.trace?.spanId.toUpperCase();
  const event = createHttpRequestEvent(req, res, {
    now: () => "2026-06-02T10:00:06Z",
    spanIdFactory: () => "b7ad6b7169203331"
  });
  event.attributes.parentSpanId?.toUpperCase();
  context.client.span(event.id, event.timestamp, event.attributes);
  res.end(`${req.logbrew.client.pendingEvents()}`);
}, {
  client,
  captureRequests: false,
  transport
});

const server = createServer(handler);
export { handler, server };
EOF

cat > tsconfig.json <<'EOF'
{
  "compilerOptions": {
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "target": "ES2022",
    "lib": ["ES2022", "DOM"],
    "strict": true,
    "types": ["node"],
    "esModuleInterop": true,
    "skipLibCheck": false,
    "noEmit": true
  },
  "include": ["consumer.ts"]
}
EOF
npx tsc --project tsconfig.json

node -e 'const node = require("@logbrew/node"); if (typeof node.withLogBrewHttpHandler !== "function") process.exit(1)'
node -e 'const node = require("@logbrew/node"); if (typeof node.createNodeFetchTransport !== "function") process.exit(1)'
node -e 'const node = require("@logbrew/node"); if (typeof node.instrumentLogBrewPgClient !== "function") process.exit(1)'
node -e 'const node = require("@logbrew/node"); if (typeof node.instrumentLogBrewRedisClient !== "function") process.exit(1)'
node -e 'const node = require("@logbrew/node"); if (typeof node.instrumentLogBrewMongoCollection !== "function") process.exit(1)'
node -e 'const node = require("@logbrew/node"); if (typeof node.installLogBrewFetchInstrumentation !== "function") process.exit(1)'
node -e 'const node = require("@logbrew/node"); if (typeof node.installLogBrewUndiciInstrumentation !== "function") process.exit(1)'
node -e 'const node = require("@logbrew/node"); if (typeof node.installLogBrewProcessErrorCapture !== "function") process.exit(1)'
node -e 'const node = require("@logbrew/node"); if (typeof node.addLogBrewBreadcrumb !== "function") process.exit(1)'

node node_modules/@logbrew/node/examples/index.mjs --help > "$tmp_dir/launcher-help.txt"
grep -q 'node node_modules/@logbrew/node/examples/index.mjs first-useful-telemetry' "$tmp_dir/launcher-help.txt"
grep -q 'node node_modules/@logbrew/node/examples/index.mjs readme-example' "$tmp_dir/launcher-help.txt"
node node_modules/@logbrew/node/examples/index.mjs --list > "$tmp_dir/launcher-list.txt"
grep -q 'first-useful-telemetry -> node node_modules/@logbrew/node/examples/index.mjs first-useful-telemetry' "$tmp_dir/launcher-list.txt"
grep -q 'real-user-smoke -> node node_modules/@logbrew/node/examples/index.mjs real-user-smoke' "$tmp_dir/launcher-list.txt"
node node_modules/@logbrew/node/examples/index.mjs first-useful-telemetry > "$tmp_dir/example-first-useful.stdout.json" 2> "$tmp_dir/example-first-useful.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/example-first-useful.stdout.json" >/dev/null
python3 - "$tmp_dir/example-first-useful.stdout.json" "$tmp_dir/example-first-useful.stderr.json" <<'PY'
import json, sys
payload = json.load(open(sys.argv[1], encoding="utf-8"))
summary = json.load(open(sys.argv[2], encoding="utf-8"))
events = payload.get("events", [])
ids = {event.get("id") for event in events}
required_ids = {"evt_release_checkout_api", "evt_environment_checkout_api", "evt_log_checkout_received", "evt_action_checkout_started", "evt_network_payment_authorized", "evt_metric_checkout_duration", "evt_span_checkout_request"}
missing = sorted(required_ids - ids)
if missing:
    raise SystemExit(f"missing first useful telemetry ids: {missing}")
request_span = next(event for event in events if event["id"] == "evt_span_checkout_request")
if request_span["type"] != "span":
    raise SystemExit(f"expected request span, got {request_span}")
metadata = request_span["attributes"]["metadata"]
if metadata["path"] != "/checkout/:id" or "coupon" in json.dumps(metadata) or "123" in json.dumps(metadata):
    raise SystemExit(f"request span should omit query text and record IDs: {metadata}")
network = next(event for event in events if event["id"] == "evt_network_payment_authorized")
if network["attributes"]["metadata"]["routeTemplate"] != "/payments/:paymentId":
    raise SystemExit(f"missing network route template: {network}")
if summary.get("events") != 7 or summary.get("traceId") != request_span["attributes"]["traceId"]:
    raise SystemExit(f"unexpected first useful summary: {summary}")
PY
node node_modules/@logbrew/node/examples/index.mjs readme-example > "$tmp_dir/example-readme.stdout.json" 2> "$tmp_dir/example-readme.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/example-readme.stdout.json" >/dev/null
python3 "$repo_root/scripts/check_sdk_parity.py" "$tmp_dir/node-valid-batch.json" "$tmp_dir/example-readme.stdout.json" >/dev/null
grep -q '"attempts":1' "$tmp_dir/example-readme.stderr.json"
grep -q '"requestHelper":"evt_node_request_001"' "$tmp_dir/example-readme.stderr.json"
node node_modules/@logbrew/node/examples/index.mjs > "$tmp_dir/example-default.stdout.json" 2> "$tmp_dir/example-default.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/example-default.stdout.json" >/dev/null
python3 "$repo_root/scripts/check_sdk_parity.py" "$tmp_dir/node-valid-batch.json" "$tmp_dir/example-default.stdout.json" >/dev/null
grep -q '"attempts":2' "$tmp_dir/example-default.stderr.json"
grep -q 'GET /explode failed' "$tmp_dir/example-default.stderr.json"
npm --prefix node_modules/@logbrew/node/examples run list > "$tmp_dir/npm-helper-list.txt"
grep -q 'first-useful-telemetry -> node node_modules/@logbrew/node/examples/index.mjs first-useful-telemetry' "$tmp_dir/npm-helper-list.txt"
grep -q 'readme-example -> node node_modules/@logbrew/node/examples/index.mjs readme-example' "$tmp_dir/npm-helper-list.txt"
npm --prefix node_modules/@logbrew/node/examples run help > "$tmp_dir/npm-helper-help.txt"
grep -q 'npm --prefix node_modules/@logbrew/node/examples run first-useful-telemetry' "$tmp_dir/npm-helper-help.txt"
grep -q 'npm --prefix node_modules/@logbrew/node/examples run real-user-smoke' "$tmp_dir/npm-helper-help.txt"
npm --prefix node_modules/@logbrew/node/examples run --silent first-useful-telemetry > "$tmp_dir/npm-helper-first-useful.stdout.json" 2> "$tmp_dir/npm-helper-first-useful.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/npm-helper-first-useful.stdout.json" >/dev/null
grep -q '"events":7' "$tmp_dir/npm-helper-first-useful.stderr.json"
npm --prefix node_modules/@logbrew/node/examples run --silent real-user-smoke > "$tmp_dir/npm-helper-smoke.stdout.json" 2> "$tmp_dir/npm-helper-smoke.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/npm-helper-smoke.stdout.json" >/dev/null
python3 "$repo_root/scripts/check_sdk_parity.py" "$tmp_dir/node-example-valid-batch.json" "$tmp_dir/npm-helper-smoke.stdout.json" >/dev/null
grep -q '"attempts":2' "$tmp_dir/npm-helper-smoke.stderr.json"

echo "node real-user smoke passed with $(node --version)"
