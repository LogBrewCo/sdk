import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const packageDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const jsDir = path.resolve(packageDir, "..");

function runInstalledConsumer(source, { executable = process.execPath, extension = "mjs", linkDependencies = true, linkNode = linkDependencies } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "logbrew-next-request-errors-"));
  try {
    const scopeDir = path.join(root, "node_modules", "@logbrew");
    fs.mkdirSync(scopeDir, { recursive: true });
    if (linkDependencies) {
      fs.symlinkSync(path.join(jsDir, "logbrew-js"), path.join(scopeDir, "sdk"), "dir");
    }
    if (linkNode) {
      fs.symlinkSync(path.join(jsDir, "logbrew-node"), path.join(scopeDir, "node"), "dir");
    }
    fs.symlinkSync(packageDir, path.join(scopeDir, "next"), "dir");

    const consumerPath = path.join(root, `consumer.${extension}`);
    fs.writeFileSync(consumerPath, source, "utf8");
    return spawnSync(executable, ["--preserve-symlinks", consumerPath], {
      cwd: root,
      encoding: "utf8",
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("Route Handler telemetry failures preserve application outcomes and restore trace context", () => {
  const result = runInstalledConsumer(`
    import assert from "node:assert/strict";
    import { RecordingTransport } from "@logbrew/sdk";
    import { getActiveLogBrewTrace, withLogBrewRouteHandler } from "@logbrew/next";

    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const spanId = "b7ad6b7169203331";
    const request = new Request("https://example.com/api/orders/private-value?private-query=value", {
      headers: { traceparent: "00-" + traceId + "-1111111111111111-01" }
    });
    const applicationError = new Error("route failed");
    const captureError = new Error("capture failed");
    const callbackError = new Error("callback failed");
    const options = {
      serverApiKey: "local-preview-key",
      routeTemplate: "/api/orders/[id]",
      spanIdFactory: () => spanId,
      transport: RecordingTransport.alwaysAccept()
    };
    const applicationFailure = async () => {
      await Promise.resolve();
      assert.equal(getActiveLogBrewTrace().traceId, traceId);
      throw applicationError;
    };

    for (const failureOptions of [
      { errorEvent() { throw captureError; } },
      { onFlush() { throw captureError; } },
      { transport: { async send() { throw captureError; } }, maxRetries: 0 }
    ]) {
      let reported;
      const route = withLogBrewRouteHandler(applicationFailure, {
        ...options, ...failureOptions,
        async onCaptureError(error, context) {
          reported = error;
          assert.equal(context.trace.spanId, spanId);
          assert.equal(getActiveLogBrewTrace().spanId, spanId);
          await Promise.resolve();
          throw callbackError;
        }
      });
      await assert.rejects(route(request), (error) => error === applicationError);
      if (failureOptions.transport) {
        assert.ok(reported instanceof Error);
      } else {
        assert.equal(reported, captureError);
      }
      assert.equal(getActiveLogBrewTrace(), undefined);
    }

    const response = new Response("ok", { status: 202 });
    let reports = 0;
    const success = withLogBrewRouteHandler(async () => response, {
      ...options,
      requestEvent() { throw captureError; },
      async onCaptureError(error) {
        reports += 1;
        assert.equal(error, captureError);
        throw callbackError;
      }
    });
    assert.equal(await success(request), response);
    assert.equal(reports, 1);
    assert.equal(getActiveLogBrewTrace(), undefined);

    const transport = RecordingTransport.alwaysAccept();
    const normal = withLogBrewRouteHandler(async () => response, { ...options, transport });
    assert.equal(await normal(request), response);
    const payload = JSON.parse(transport.lastBody());
    assert.equal(payload.events[0].attributes.traceId, traceId);
    assert.equal(payload.events[0].attributes.spanId, spanId);
    assert.equal(payload.events[0].attributes.metadata.routeTemplate, "/api/orders/[id]");
    assert.equal(transport.lastBody().includes("private-value"), false);
    assert.equal(transport.lastBody().includes("private-query"), false);
    assert.equal(getActiveLogBrewTrace(), undefined);
  `);

  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("Route Handler manual events are delivered when automatic error capture is disabled", () => {
  const result = runInstalledConsumer(`
    import assert from "node:assert/strict";
    import { RecordingTransport } from "@logbrew/sdk";
    import { getActiveLogBrewTrace, withLogBrewRouteHandler } from "@logbrew/next";

    const applicationError = new Error("route failed");
    const request = new Request("https://example.com/api/orders/private-value?private-query=value", {
      method: "POST", body: "private-payload",
      headers: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-1111111111111111-01" }
    });
    for (const failApplication of [false, true]) {
      for (const failDelivery of [false, true]) {
        const transport = RecordingTransport.alwaysAccept();
        let attempts = 0;
        let failures = 0;
        let flushes = 0;
        const route = withLogBrewRouteHandler(async (_request, _context, { client, trace }) => {
          client.log("evt_manual", "2026-08-01T10:00:00Z", {
            message: "work started", level: "info",
            metadata: { traceId: trace.traceId, spanId: trace.spanId }
          });
          if (failApplication) { throw applicationError; }
          return new Response("ok", { status: 202 });
        }, {
          serverApiKey: "local-preview-key", maxRetries: 0,
          captureErrors: false, captureRequests: false,
          routeTemplate: "/api/orders/[id]", spanIdFactory: () => "b7ad6b7169203331",
          transport: {
            async send(key, body) {
              attempts += 1;
              await transport.send(key, body);
              if (failDelivery) { throw new Error("delivery failed"); }
              return { statusCode: 202 };
            }
          },
          errorEvent() { throw new Error("automatic error capture must stay disabled"); },
          onFlush() { flushes += 1; },
          async onCaptureError(_error, context) {
            failures += 1;
            assert.equal(context.trace.spanId, "b7ad6b7169203331");
            throw new Error("callback failed");
          }
        });
        if (failApplication) {
          await assert.rejects(route(request), error => error === applicationError);
        } else {
          assert.equal((await route(request)).status, 202);
        }
        assert.equal(attempts, 1);
        assert.equal(flushes, failDelivery ? 0 : 1);
        assert.equal(failures, failDelivery ? 1 : 0);
        assert.equal(getActiveLogBrewTrace(), undefined);
        const body = transport.lastBody();
        const payload = JSON.parse(body);
        assert.deepEqual(payload.events.map(event => event.type), ["log"]);
        assert.equal(payload.events[0].attributes.metadata.traceId, "4bf92f3577b34da6a3ce929d0e0e4736");
        for (const value of ["private-value", "private-query", "private-payload"]) {
          assert.equal(body.includes(value), false);
        }
      }
    }
  `);

  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("Route Handlers keep fixed clients caller-owned and finalize factory clients", () => {
  const result = runInstalledConsumer(`
    import assert from "node:assert/strict";
    import { RecordingTransport } from "@logbrew/sdk";
    import { createLogBrewNextClient, getActiveLogBrewTrace, withLogBrewRouteHandler } from "@logbrew/next";

    const applicationError = new Error("route failed");
    const request = new Request("https://example.com/api/orders/private-value?private-query=value", {
      headers: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-1111111111111111-01" }
    });
    const shared = createLogBrewNextClient({ serverApiKey: "local-preview-key", maxRetries: 0 });
    const transport = RecordingTransport.alwaysAccept();
    const factoryClients = [];
    for (const clientOption of [shared, () => {
      const client = createLogBrewNextClient({ serverApiKey: "local-preview-key" });
      factoryClients.push(client);
      return client;
    }]) {
      let failApplication = false;
      const route = withLogBrewRouteHandler(async (_request, _context, { client, trace }) => {
        client.log("evt_manual", "2026-08-01T10:00:00Z", {
          message: "work started", level: "info", metadata: { traceId: trace.traceId, spanId: trace.spanId }
        });
        if (failApplication) { throw applicationError; }
        return new Response("ok", { status: 202 });
      }, { client: clientOption, transport, routeTemplate: "/api/orders/[id]", spanIdFactory: () => "b7ad6b7169203331" });
      for (const fails of [false, true, false]) {
        failApplication = fails;
        if (fails) { await assert.rejects(route(request), error => error === applicationError); }
        else { assert.equal((await route(request)).status, 202); }
        assert.equal(getActiveLogBrewTrace(), undefined);
        assert.equal(shared.closed, false);
        const body = transport.lastBody();
        assert.equal(body.includes("private-value"), false);
        assert.equal(body.includes("private-query"), false);
        const events = JSON.parse(body).events;
        assert.deepEqual(events.map(event => event.type), fails ? ["log", "issue", "span"] : ["log", "span"]);
      }
    }
    assert.equal(factoryClients.length, 3);
    assert.ok(factoryClients.every(client => client.closed));
    assert.equal(transport.sentBodies.length, 6);
    shared.log("evt_after", "2026-08-01T10:00:00Z", { message: "caller still owns client", level: "info" });
    await shared.shutdown(transport);
    assert.equal(shared.closed, true);
  `);

  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("Route Handler event factory failures still finalize buffered manual events", () => {
  const result = runInstalledConsumer(`
    import assert from "node:assert/strict";
    import { RecordingTransport } from "@logbrew/sdk";
    import { createLogBrewNextClient, getActiveLogBrewTrace, withLogBrewRouteHandler } from "@logbrew/next";

    const request = new Request("https://example.com/api/orders/private-value?private-query=value", {
      method: "POST", body: "private-payload",
      headers: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-1111111111111111-01" }
    });
    for (const factory of ["requestEvent", "errorEvent", "requestMetricEvent"]) {
      for (const callerOwned of [false, true]) {
        for (const failDelivery of [false, true]) {
          const original = new Error("route failed");
          const factoryError = new Error("event factory failed");
          const transport = RecordingTransport.alwaysAccept();
          const failures = [];
          let client = callerOwned ? createLogBrewNextClient({ serverApiKey: "local-preview-key", maxRetries: 0 }) : undefined;
          const route = withLogBrewRouteHandler(async (_request, _context, helpers) => {
            client = helpers.client;
            client.log("evt_manual", "2026-08-01T10:00:00Z", { message: "work started", level: "info" });
            if (factory === "errorEvent") { throw original; }
            return new Response("ok", { status: 202 });
          }, {
            serverApiKey: "local-preview-key", maxRetries: 0, client,
            routeTemplate: "/api/orders/[id]", spanIdFactory: () => "b7ad6b7169203331",
            captureRequests: factory === "requestEvent", captureRequestMetrics: factory === "requestMetricEvent",
            [factory]() { throw factoryError; },
            transport: { async send(key, body) {
              await transport.send(key, body);
              if (failDelivery) { throw new Error("delivery failed"); }
              return { statusCode: 202 };
            } },
            async onCaptureError(error) { failures.push(error); throw new Error("callback failed"); }
          });
          if (factory === "errorEvent") { await assert.rejects(route(request), error => error === original); }
          else { assert.equal((await route(request)).status, 202); }
          assert.equal(transport.sentBodies.length, 1);
          assert.equal(failures[0], factoryError);
          assert.equal(failures.length, failDelivery ? 2 : 1);
          assert.equal(client.closed, !callerOwned && !failDelivery);
          assert.equal(getActiveLogBrewTrace(), undefined);
          const body = transport.lastBody();
          assert.deepEqual(JSON.parse(body).events.map(event => event.id), ["evt_manual"]);
          for (const value of ["private-value", "private-query", "private-payload"]) { assert.equal(body.includes(value), false); }
          if (failDelivery || callerOwned) {
            const recovery = RecordingTransport.alwaysAccept();
            await client.shutdown(recovery);
            assert.equal(client.closed, true);
            if (failDelivery) { assert.equal(JSON.parse(recovery.lastBody()).events[0].id, "evt_manual"); }
          }
        }
      }
    }
  `);

  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("Next request-error issues correlate normalized incoming trace context without raw headers", () => {
  const result = runInstalledConsumer(`
    import assert from "node:assert/strict";
    import { RecordingTransport } from "@logbrew/sdk";
    import { createNextRequestErrorEvent } from "@logbrew/next";
    import { createLogBrewNextRequestErrorHandler } from "@logbrew/next/instrumentation";

    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const parentSpanId = "1111111111111111";
    const value = "00-" + traceId + "-" + parentSpanId + "-01";
    const context = { routerKind: "App Router", routePath: "/api/orders/[id]", routeType: "route" };
    const transport = RecordingTransport.alwaysAccept();
    const handler = createLogBrewNextRequestErrorHandler({ serverApiKey: "local-preview-key", transport });
    for (const headers of [
      { traceparent: value, authorization: "private-authorization", cookie: "private-cookie", baggage: "private-baggage" },
      { TrAcEpArEnT: value },
      { traceparent: value, get authorization() { throw new Error("authorization must not be read"); } },
      new Headers({ traceparent: value }),
      { traceparent: value.slice(0, -2) + "00" }
    ]) {
      const request = { method: "POST", path: "/api/orders/private-value?private-query=value", headers };
      const event = createNextRequestErrorEvent(new Error("route failed"), request, context);
      assert.equal(event.attributes.metadata.traceId, traceId);
      assert.equal(event.attributes.metadata.parentSpanId, parentSpanId);
      assert.equal(event.attributes.metadata.sampled, !(headers.traceparent?.endsWith("00")));
      assert.equal("spanId" in event.attributes.metadata, false);
      await handler(new Error("route failed"), request, context);
      const body = transport.lastBody();
      const issue = JSON.parse(body).events[0];
      assert.equal(issue.type, "issue");
      assert.equal(issue.attributes.metadata.traceId, traceId);
      for (const marker of ["traceparent", "private-authorization", "private-cookie", "private-baggage", "private-value", "private-query"]) {
        assert.equal(body.includes(marker), false);
      }
    }
    for (const headers of [
      {}, { traceparent: "private-malformed-value" },
      { traceparent: "00-00000000000000000000000000000000-1111111111111111-01" },
      { traceparent: "00-" + traceId + "-0000000000000000-01" },
      { traceparent: [value, value] },
      { traceparent: value, TRACEPARENT: value },
      { get traceparent() { throw new Error("header unavailable"); } }
    ]) {
      await handler(new Error("route failed"), { method: "POST", path: "/api/orders/private-value", headers }, context);
      const issue = JSON.parse(transport.lastBody()).events[0];
      assert.equal(issue.type, "issue");
      assert.equal("traceId" in issue.attributes.metadata, false);
      assert.equal("parentSpanId" in issue.attributes.metadata, false);
      assert.equal("sampled" in issue.attributes.metadata, false);
    }
    assert.equal(transport.sentBodies.length, 12);
    const peerTraceId = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    await Promise.all([
      handler(new Error("first route failed"), { method: "POST", path: "/api/orders/sample", headers: { traceparent: value } }, context),
      handler(new Error("second route failed"), { method: "POST", path: "/api/orders/sample", headers: { traceparent: "00-" + peerTraceId + "-bbbbbbbbbbbbbbbb-01" } }, context)
    ]);
    const correlated = transport.sentBodies.slice(-2).map(body => JSON.parse(body).events[0].attributes.metadata);
    assert.deepEqual(correlated.map(metadata => metadata.traceId).sort(), [traceId, peerTraceId].sort());
    assert.equal(correlated.find(metadata => metadata.traceId === peerTraceId).parentSpanId, "bbbbbbbbbbbbbbbb");
  `);

  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("Next request-error instrumentation captures stable context without request data", () => {
  const result = runInstalledConsumer(`
    import assert from "node:assert/strict";
    import { LogBrewClient, RecordingTransport } from "@logbrew/sdk";
    import { createNextRequestErrorEvent } from "@logbrew/next";
    import { createLogBrewNextRequestErrorHandler } from "@logbrew/next/instrumentation";

    const error = Object.assign(new Error("checkout render failed"), {
      digest: "next_digest_123"
    });
    const request = {
      path: "/orders/order-42?debug=sample#receipt",
      method: "POST",
      headers: {
        authorization: "Bearer sample",
        cookie: "session=sample"
      }
    };
    const context = {
      routerKind: "App Router",
      routePath: "/app/orders/[orderId]/page",
      routeType: "render",
      renderSource: "react-server-components",
      revalidateReason: "stale",
      renderType: "dynamic"
    };

    const event = createNextRequestErrorEvent(error, request, context, {
      idFactory: () => "evt_next_request_error_001",
      now: () => "2026-08-01T10:00:00Z"
    });
    assert.equal(event.id, "evt_next_request_error_001");
    assert.equal(event.attributes.title, "POST /app/orders/[orderId]/page failed");
    assert.equal(event.attributes.message, "checkout render failed");
    const {
      errorFrameColumn,
      errorFrameFile,
      errorFrameLine,
      issueGroupingKey,
      ...stableMetadata
    } = event.attributes.metadata;
    assert.deepEqual(stableMetadata, {
      framework: "nextjs",
      method: "POST",
      routePath: "/app/orders/[orderId]/page",
      routerKind: "App Router",
      routeType: "render",
      renderSource: "react-server-components",
      revalidateReason: "stale",
      renderType: "dynamic",
      errorDigest: "next_digest_123",
      source: "nextjs.on_request_error",
      errorName: "Error",
      issueGroupingSource: "error_type_and_frame"
    });
    assert.equal(errorFrameFile, "consumer.mjs");
    assert.equal(typeof errorFrameLine, "number");
    assert.equal(typeof errorFrameColumn, "number");
    assert.equal(typeof issueGroupingKey, "string");
    assert.deepEqual(event.attributes.exception, {
      type: "Error",
      mechanism: { type: "nextjs.on_request_error", handled: false }
    });
    assert.equal(event.attributes.stackFrames[0].filename, "consumer.mjs");
    assert.equal(event.attributes.metadata.errorStack, undefined);
    const serializedEvent = JSON.stringify(event);
    for (const unsafeValue of ["order-42", "debug=", "Bearer", "session=", "#receipt"]) {
      assert.equal(serializedEvent.includes(unsafeValue), false, unsafeValue);
    }

    const defaultEventOne = createNextRequestErrorEvent(error, request, context);
    const defaultEventTwo = createNextRequestErrorEvent(error, request, context);
    assert.match(defaultEventOne.id, /^evt_next_request_error_[0-9a-f]{16}$/);
    assert.notEqual(defaultEventOne.id, defaultEventTwo.id);
    assert.equal(defaultEventOne.id.includes("order"), false);

    const transport = RecordingTransport.alwaysAccept();
    let flushes = 0;
    const onRequestError = createLogBrewNextRequestErrorHandler({
      serverApiKey: "LOGBREW_SERVER_API_KEY",
      transport,
      idFactory: () => "evt_next_request_error_002",
      now: () => "2026-08-01T10:00:01Z",
      onFlush(response, runtime) {
        flushes += 1;
        assert.equal(response.statusCode, 202);
        assert.equal(runtime.context.routeType, "render");
      }
    });
    await onRequestError(error, request, context);
    assert.equal(flushes, 1);
    const payload = JSON.parse(transport.lastBody());
    assert.equal(payload.events.length, 1);
    assert.equal(payload.events[0].type, "issue");
    assert.equal(payload.events[0].id, "evt_next_request_error_002");
    assert.equal(JSON.stringify(payload).includes("order-42"), false);

    const reusableClient = LogBrewClient.create({
      apiKey: "LOGBREW_SERVER_API_KEY",
      sdkName: "next-request-error-test",
      sdkVersion: "0.1.0",
      maxRetries: 0
    });
    const acceptedBodies = [];
    const reusableTransport = {
      async send(_apiKey, body) {
        acceptedBodies.push(body);
        return { statusCode: 202, attempts: 1 };
      }
    };
    const reusableHandler = createLogBrewNextRequestErrorHandler({
      client: reusableClient,
      transport: reusableTransport,
      now: () => "2026-08-01T10:00:02Z"
    });
    await reusableHandler(error, request, context);
    await reusableHandler(error, request, context);
    assert.equal(acceptedBodies.length, 2);
    assert.equal((await reusableClient.flush(reusableTransport)).batches, 0);

    let captureFailures = 0;
    const resilientHandler = createLogBrewNextRequestErrorHandler({
      serverApiKey: "LOGBREW_SERVER_API_KEY",
      maxRetries: 0,
      transport: {
        async send() {
          throw new Error("telemetry offline");
        }
      },
      async onCaptureError(captureError, runtime) {
        captureFailures += 1;
        assert.equal(captureError.message, "telemetry offline");
        assert.equal(runtime.error, error);
      }
    });
    await resilientHandler(error, request, context);
    assert.equal(captureFailures, 1);

    let edgeSends = 0;
    process.env.NEXT_RUNTIME = "edge";
    const edgeHandler = createLogBrewNextRequestErrorHandler({
      serverApiKey: "LOGBREW_SERVER_API_KEY",
      transport: {
        async send() {
          edgeSends += 1;
          return { statusCode: 202, attempts: 1 };
        }
      }
    });
    await edgeHandler(error, request, context);
    delete process.env.NEXT_RUNTIME;
    assert.equal(edgeSends, 1);
  `);

  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("Next request-error instrumentation exposes the CommonJS package entry", () => {
  const result = runInstalledConsumer(`
    const assert = require("node:assert/strict");
    const next = require("@logbrew/next");
    const instrumentation = require("@logbrew/next/instrumentation");

    assert.equal(typeof next.createNextRequestErrorEvent, "function");
    assert.equal(typeof next.createLogBrewNextRequestErrorHandler, "function");
    assert.equal(typeof instrumentation.createLogBrewNextRequestErrorHandler, "function");
  `, { extension: "cjs" });

  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("a Route Handler client without a key sends with the trimmed LOGBREW_SERVER_API_KEY", () => {
  const result = runInstalledConsumer(`
    import assert from "node:assert/strict";
    import { once } from "node:events";
    import { createServer } from "node:http";
    import { createNodeFetchTransport } from "@logbrew/node";
    import { createLogBrewNextClient } from "@logbrew/next";

    const authorizations = [];
    const ingest = createServer((request, response) => {
      authorizations.push(request.headers.authorization);
      response.writeHead(202).end();
    }).listen(0, "127.0.0.1");
    await once(ingest, "listening");
    process.env.LOGBREW_SERVER_API_KEY = " next-server-key\\n";
    const client = createLogBrewNextClient();
    client.log("evt_server_api_key", "2026-12-12T10:00:00Z", { level: "info", message: "first event" });
    const endpoint = "http://127.0.0.1:" + ingest.address().port + "/v1/events";
    const response = await client.flush(createNodeFetchTransport({ endpoint }));
    ingest.close();
    assert.deepEqual([response.statusCode, authorizations], [202, ["Bearer next-server-key"]]);
  `);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("Edge runtime request errors are sent with fetch and without Node.js-only packages", () => {
  for (const extension of ["mjs", "cjs"]) {
    const importLine = extension === "mjs"
      ? 'import { createLogBrewNextRequestErrorHandler } from "@logbrew/next/instrumentation";'
      : 'const { createLogBrewNextRequestErrorHandler } = require("@logbrew/next/instrumentation");';
    const result = runInstalledConsumer(`
      ${importLine}
      const assert = require_assert();
      function require_assert() { return globalThis.process.getBuiltinModule("node:assert/strict"); }
      process.env.NEXT_RUNTIME = "edge";
      process.env.LOGBREW_SERVER_API_KEY = " edge-server-key\\n";
      process.env.VERCEL_GIT_COMMIT_SHA = "4f0c2d1";
      process.env.VERCEL_ENV = "preview";
      const sent = [];
      globalThis.fetch = async (url, init) => { sent.push({ url, init }); return { status: 202 }; };
      let failures = 0;
      const onRequestError = createLogBrewNextRequestErrorHandler({ onCaptureError(error) { failures += 1; console.error(error); } });
      (async () => {
        await onRequestError(
          Object.assign(new TypeError("edge failure"), { digest: "edge_digest" }),
          { path: "/edge?debug=1", method: "GET", headers: {} },
          { routerKind: "App Router", routePath: "/app/edge/page", routeType: "middleware" }
        );
        assert.equal(failures, 0);
        assert.equal(sent.length, 1);
        assert.equal(sent[0].url, "https://api.logbrew.co/v1/events");
        assert.equal(sent[0].init.headers.authorization, "Bearer edge-server-key");
        const issue = JSON.parse(sent[0].init.body).events[0].attributes;
        assert.equal(issue.exception.type, "TypeError");
        assert.equal(issue.exception.mechanism.type, "nextjs.on_request_error");
        assert.equal(issue.metadata.routeType, "middleware");
        assert.deepEqual(issue.context.resource.deployment, { environment: "preview", release: "4f0c2d1" });
        assert.equal(JSON.stringify(issue).includes("debug=1"), false);
      })();
    `, { extension: extension === "mjs" ? "mjs" : "cjs", linkNode: false });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  }
  for (const file of ["edge.cjs", "request-error-event.cjs"]) {
    const source = fs.readFileSync(path.join(packageDir, file), "utf8");
    assert.equal(/require\("node:|@logbrew\/node/u.test(source), false, file);
  }
});

test("Instrumentation runtime detection failures stay inside the telemetry boundary", () => {
  const result = runInstalledConsumer(`
    import assert from "node:assert/strict";
    import { createLogBrewNextRequestErrorHandler } from "@logbrew/next/instrumentation";
    let failures = 0;
    const handler = createLogBrewNextRequestErrorHandler({
      async onCaptureError(error) {
        assert.ok(error instanceof TypeError);
        failures += 1;
        throw new Error("callback failed");
      }
    });
    const originalProcess = globalThis.process;
    try {
      globalThis.process = undefined;
      await handler(new Error("application failed"), {}, {});
    } finally {
      globalThis.process = originalProcess;
    }
    assert.equal(failures, 1);
  `, { linkDependencies: false });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("The register hook sends server console warnings and errors as logs and a process crash as an issue", () => {
  for (const extension of ["mjs", "cjs"]) {
    const importLine = extension === "mjs"
      ? 'import { createLogBrewNextRegister } from "@logbrew/next/instrumentation";'
      : 'const { createLogBrewNextRegister } = require("@logbrew/next/instrumentation");';
    const result = runInstalledConsumer(`
      ${importLine}
      const { writeFileSync, writeSync } = process.getBuiltinModule("node:fs");
      writeFileSync("package.json", JSON.stringify({ name: "checkout-web" }));
      for (const name of ["LOGBREW_API_KEY", "LOGBREW_ENVIRONMENT", "LOGBREW_RELEASE", "LOGBREW_SERVICE_NAME"]) {
        delete process.env[name];
      }
      process.env.NEXT_RUNTIME = "nodejs";
      process.env.LOGBREW_SERVER_API_KEY = " LOGBREW_SERVER_API_KEY\\n";
      process.env.VERCEL_GIT_COMMIT_SHA = "4f0c2d1";
      process.env.VERCEL_ENV = "preview";
      const register = createLogBrewNextRegister({
        transport: {
          async send(apiKey, body) {
            writeSync(1, JSON.stringify({ apiKey, body }) + "\\n");
            return { statusCode: 202, attempts: 1 };
          }
        },
        onCaptureError: (error) => writeSync(1, "capture failed: " + String(error) + "\\n")
      });
      (async () => {
        await register();
        await register();
        console.info("checkout started");
        console.warn("checkout slow");
        console.error("payment failed");
        setTimeout(() => {
          throw new Error("worker crashed");
        });
      })();
    `, { extension });
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout.includes("capture failed"), false, result.stdout);
    const batches = result.stdout.split("\n").filter((line) => line.startsWith('{"apiKey"')).map((line) => JSON.parse(line));
    assert.deepEqual([...new Set(batches.map((batch) => batch.apiKey))], ["LOGBREW_SERVER_API_KEY"]);
    const events = batches.flatMap((batch) => JSON.parse(batch.body).events);
    assert.deepEqual(
      events.filter((event) => event.type === "log").map((event) => [event.attributes.level, event.attributes.message]),
      [["warning", "checkout slow"], ["error", "payment failed"]]
    );
    const issues = events.filter((event) => event.type === "issue");
    assert.deepEqual(issues.map((event) => event.attributes.exception.mechanism.type), ["node.uncaught_exception"]);
    assert.deepEqual(issues[0].attributes.context.resource.deployment, { environment: "preview", release: "4f0c2d1" });
    assert.equal(issues[0].attributes.context.resource.service.name, "checkout-web");
  }
});

test("The register hook never throws and loads no module without a key or in the Edge runtime", () => {
  for (const extension of ["mjs", "cjs"]) {
    const importLine = extension === "mjs"
      ? 'const { createLogBrewNextRegister } = await import("@logbrew/next/instrumentation");'
      : 'const { createLogBrewNextRegister } = require("@logbrew/next/instrumentation");';
    const result = runInstalledConsumer(`
      const assert = process.getBuiltinModule("node:assert/strict");
      const loaded = [];
      process.getBuiltinModule("node:module").registerHooks({
        resolve(specifier, context, nextResolve) {
          loaded.push(specifier);
          return nextResolve(specifier, context);
        }
      });
      ${importLine}
      const { warn, error } = console;
      const failures = [];
      const register = createLogBrewNextRegister({ onCaptureError: (failure) => failures.push(failure) });
      process.env.LOGBREW_API_KEY = "LOGBREW_API_KEY";
      (async () => {
        const before = loaded.length;
        for (const [runtime, key] of [["nodejs", " \\n"], ["edge", "LOGBREW_SERVER_API_KEY"]]) {
          process.env.NEXT_RUNTIME = runtime;
          process.env.LOGBREW_SERVER_API_KEY = key;
          await register();
        }
        assert.deepEqual(loaded.slice(before), []);
        assert.deepEqual(failures, []);
        assert.equal(console.warn, warn);
        assert.equal(console.error, error);
        assert.equal(process.listenerCount("uncaughtException") + process.listenerCount("unhandledRejection"), 0);
        process.env.NEXT_RUNTIME = "nodejs";
        await register();
        assert.equal(failures.length, 1);
      })();
    `, { executable: process.versions.bun ? "node" : process.execPath, extension, linkDependencies: false });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  }
});

test("Request-error hooks finalize manual events after issue capture fails", () => {
  const result = runInstalledConsumer(`
    import assert from "node:assert/strict";
    import { RecordingTransport } from "@logbrew/sdk";
    import { createLogBrewNextClient, createLogBrewNextRequestErrorHandler } from "@logbrew/next";

    const applicationError = new Error("application failed");
    const captureError = new Error("event factory failed");
    const request = { method: "GET", path: "/api/orders/private-value?private-query=value", headers: {} };
    for (const callerOwned of [true, false]) {
      for (const failDelivery of [false, true]) {
        const client = createLogBrewNextClient({ serverApiKey: "local-preview-key", maxRetries: 0 });
        const recording = RecordingTransport.alwaysAccept();
        let attempts = 0;
        const accepted = [];
        const failures = [];
        const flushes = [];
        const handler = createLogBrewNextRequestErrorHandler({
          client: callerOwned ? client : () => client,
          transport: { async send(key, body) {
            attempts += 1;
            if (failDelivery) { throw new Error("delivery failed"); }
            accepted.push(JSON.parse(body));
            return recording.send(key, body);
          } },
          errorEvent(error, runtime) {
            assert.equal(error, applicationError);
            assert.equal(runtime.client, client);
            client.log("evt_manual", "2026-08-01T10:00:00Z", { message: "work started", level: "info" });
            throw captureError;
          },
          async onCaptureError(error, runtime) {
            failures.push(error);
            assert.equal(runtime.error, applicationError);
            assert.equal(runtime.request, request);
            throw new Error("callback failed");
          },
          async onFlush(response, runtime) {
            flushes.push(response);
            assert.equal(runtime.error, applicationError);
          }
        });
        assert.equal(await handler(applicationError, request, { routePath: "/api/orders/[id]", routeType: "route" }), undefined);
        assert.equal(attempts, 1);
        assert.equal(failures[0], captureError);
        assert.equal(failures.length, failDelivery ? 2 : 1);
        assert.equal(flushes.length, failDelivery ? 0 : 1);
        assert.equal(client.closed, !callerOwned && !failDelivery);
        if (failDelivery) {
          assert.equal(accepted.length, 0);
          const recovery = RecordingTransport.alwaysAccept();
          await client.shutdown(recovery);
          assert.equal(client.closed, true);
          assert.deepEqual(JSON.parse(recovery.lastBody()).events.map(event => event.id), ["evt_manual"]);
        } else {
          assert.deepEqual(accepted[0].events.map(event => event.id), ["evt_manual"]);
          for (const marker of ["private-value", "private-query", "application failed"]) {
            assert.equal(recording.lastBody().includes(marker), false);
          }
          if (callerOwned) {
            client.log("evt_later", "2026-08-01T10:00:00Z", { message: "later work", level: "info" });
            await client.shutdown(recording);
            assert.equal(client.closed, true);
          }
        }
      }
    }
  `);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});


test("Automatic route metadata keeps concrete paths out when no stable template is supplied", () => {
  const result = runInstalledConsumer(`
    import assert from "node:assert/strict";
    import { RecordingTransport } from "@logbrew/sdk";
    import { createNextRequestErrorEvent, createRequestMetricEvent, createRouteErrorEvent, createRouteRequestEvent, withLogBrewRouteHandler } from "@logbrew/next";
    const request = new Request("https://example.com/api/orders/private-value?private-query=value#private-fragment", {
      method: "POST", body: "private-body",
      headers: { authorization: "private-authorization", cookie: "private-cookie", traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-1111111111111111-01" }
    });
    const original = new Error("route failed");
    const malformed = "https://[invalid-authority]/api/orders/private-value?private-query=value#private-fragment";
    for (const routeTemplate of [undefined, null, () => undefined, () => null, malformed]) {
      for (const fail of [false, true]) {
        const transport = RecordingTransport.alwaysAccept();
        const route = withLogBrewRouteHandler(async () => {
          if (fail) throw original;
          return new Response("ok", { status: 202 });
        }, { serverApiKey: "local-preview-key", routeTemplate, transport, captureRequestMetrics: true });
        if (fail) await assert.rejects(route(request), error => error === original);
        else assert.equal((await route(request)).status, 202);
        const payload = JSON.parse(transport.lastBody());
        assert.ok(payload.events.length > 0);
        for (const event of payload.events) assert.equal(event.attributes.metadata.routeTemplate, "/");
        for (const marker of ["private-value", "private-query", "private-fragment", "private-body", "private-authorization", "private-cookie", "invalid-authority", "traceparent"]) assert.equal(transport.lastBody().includes(marker), false);
      }
    }
    for (const routeTemplate of [undefined, malformed]) {
      for (const event of [
        createRouteRequestEvent(request, new Response("ok"), { routeTemplate }),
        createRouteErrorEvent(original, request, { routeTemplate }),
        createRequestMetricEvent(request, new Response("ok"), { routeTemplate })
      ]) assert.equal(event.attributes.metadata.routeTemplate, "/");
    }
    const hookEvent = createNextRequestErrorEvent(original, {
      path: malformed, method: "POST", headers: {}
    }, { routePath: malformed, routerKind: "App Router", routeType: "route" });
    assert.equal(hookEvent.attributes.metadata.routePath, "/");
    assert.equal(JSON.stringify(hookEvent).includes("private-value"), false);

    const stable = "https://example.com/api/orders/[id]?private-query=value#private-fragment";
    const stableEvent = createRouteRequestEvent(request, new Response("ok"), { routeTemplate: stable });
    assert.equal(stableEvent.attributes.metadata.routeTemplate, "/api/orders/[id]");
    assert.equal(stableEvent.attributes.traceId, "4bf92f3577b34da6a3ce929d0e0e4736");
    assert.equal(stableEvent.attributes.parentSpanId, "1111111111111111");
    assert.equal(JSON.stringify(stableEvent).includes("private-query"), false);
  `);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("Route Handler events take the route Next.js matched when no routeTemplate is supplied", () => {
  const result = runInstalledConsumer(`
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { createRequire } from "node:module";
    import { RecordingTransport } from "@logbrew/sdk";

    // Stands in for the Next.js module that holds the route of the running request.
    const storeModule = "next/dist/server/app-render/work-async-storage.external.js";
    fs.mkdirSync("node_modules/next/dist/server/app-render", { recursive: true });
    fs.writeFileSync("node_modules/" + storeModule, 'exports.workAsyncStorage = new (require("node:async_hooks").AsyncLocalStorage)();');
    const { workAsyncStorage } = createRequire(import.meta.url)(storeModule);
    const { withLogBrewRouteHandler } = await import("@logbrew/next");

    // A rewrite serves this path from another route, so the path cannot name the route.
    const request = new Request("https://example.com/shop/private-value?private-query=value");
    const failure = new Error("route failed");
    const capture = async (store, options = {}) => {
      const transport = RecordingTransport.alwaysAccept();
      const route = withLogBrewRouteHandler(async () => {
        await Promise.resolve();
        throw failure;
      }, { serverApiKey: "local-preview-key", captureRequestMetrics: true, transport, ...options });
      const call = () => route(request, { params: Promise.resolve({ orderId: "private-value" }) });
      await assert.rejects(store ? workAsyncStorage.run(store, call) : call(), error => error === failure);
      assert.equal(transport.lastBody().includes("private-value"), false);
      const { events } = JSON.parse(transport.lastBody());
      assert.deepEqual(events.map(event => event.type).sort(), ["issue", "metric", "span"]);
      return events;
    };

    const matched = await capture({ route: "/api/orders/[orderId]" });
    for (const event of matched) assert.equal(event.attributes.metadata.routeTemplate, "/api/orders/[orderId]");
    assert.equal(matched.find(event => event.type === "span").attributes.name, "GET /api/orders/[orderId]");
    assert.equal(matched.find(event => event.type === "issue").attributes.title, "GET /api/orders/[orderId] failed");

    for (const event of await capture({ route: "/api/orders/[orderId]" }, { routeTemplate: "/api/custom" })) {
      assert.equal(event.attributes.metadata.routeTemplate, "/api/custom");
    }
    for (const event of await capture(undefined)) assert.equal(event.attributes.metadata.routeTemplate, "/");
  `);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("Route Handler setUser tags the route span and error issue of its own request only", () => {
  const result = runInstalledConsumer(`
    import assert from "node:assert/strict";
    import { RecordingTransport } from "@logbrew/sdk";
    import { withLogBrewRouteHandler } from "@logbrew/next";

    const transport = RecordingTransport.alwaysAccept();
    const options = { serverApiKey: "LOGBREW_SERVER_API_KEY", routeTemplate: "/api/account", transport };
    const failing = withLogBrewRouteHandler(async (_request, _context, helpers) => {
      assert.equal(helpers.setUser("user-42"), true);
      throw new Error("account failed");
    }, options);
    const healthy = withLogBrewRouteHandler(async () => new Response("ok"), options);

    await assert.rejects(failing(new Request("https://example.com/api/account"), {}));
    const tagged = JSON.parse(transport.lastBody());
    await healthy(new Request("https://example.com/api/account"), {});
    const untagged = transport.lastBody();

    const issue = tagged.events.find((event) => event.type === "issue");
    assert.deepEqual(issue.attributes.context.subject, { id: "user-42", kind: "user" });
    assert.equal(untagged.includes("subject"), false);
    const span = tagged.events.find((event) => event.type === "span");
    if (span) {
      assert.deepEqual(span.attributes.context.subject, { id: "user-42", kind: "user" });
    }
    const invalid = withLogBrewRouteHandler(async (_request, _context, helpers) => {
      helpers.setUser("");
      return new Response("unreachable");
    }, options);
    await assert.rejects(invalid(new Request("https://example.com/api/account"), {}), /user id/u);
  `);
  assert.equal(result.status, 0, result.stderr);
});

test("Route Handler notFound, forbidden, and unauthorized are request spans, not issues", () => {
  const result = runInstalledConsumer(`
    import assert from "node:assert/strict";
    import { RecordingTransport } from "@logbrew/sdk";
    import { withLogBrewRouteHandler } from "@logbrew/next";

    function nextError(digest) {
      return Object.assign(new Error(digest), { digest });
    }
    async function capture(error, options = {}) {
      const transport = RecordingTransport.alwaysAccept();
      const route = withLogBrewRouteHandler(async () => { throw error; }, {
        serverApiKey: "local-preview-key", routeTemplate: "/api/orders/[id]", transport, ...options
      });
      await assert.rejects(route(new Request("https://example.com/api/orders/1")), (thrown) => thrown === error);
      return JSON.parse(transport.lastBody()).events;
    }

    for (const [digest, status] of [
      ["NEXT_HTTP_ERROR_FALLBACK;404", 404],
      ["NEXT_HTTP_ERROR_FALLBACK;403", 403],
      ["NEXT_HTTP_ERROR_FALLBACK;401", 401],
      ["NEXT_NOT_FOUND", 404]
    ]) {
      const events = await capture(nextError(digest));
      assert.deepEqual(events.map((event) => event.type), ["span"], digest);
      assert.equal(events[0].attributes.metadata.statusCode, status);
      assert.equal(events[0].attributes.name, "GET /api/orders/[id]");

      const reported = await capture(nextError(digest), { captureClientErrors: true });
      assert.deepEqual(reported.map((event) => event.type), ["issue", "span"], digest);
      assert.equal(reported[1].attributes.metadata.statusCode, 500);
    }

    // Next.js answers other thrown errors with a 500, whatever status they carry.
    const statusError = await capture(Object.assign(new Error("item not found"), { statusCode: 404 }));
    assert.deepEqual(statusError.map((event) => event.type), ["issue", "span"]);
    assert.equal(statusError[1].attributes.status, "error");
  `);

  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("Route Handler redirect and permanentRedirect are request spans with the redirect status, not issues", () => {
  const result = runInstalledConsumer(`
    import assert from "node:assert/strict";
    import { RecordingTransport } from "@logbrew/sdk";
    import { withLogBrewRouteHandler } from "@logbrew/next";

    async function capture(error, options = {}) {
      const transport = RecordingTransport.alwaysAccept();
      const route = withLogBrewRouteHandler(async () => { throw error; }, {
        serverApiKey: "local-preview-key", routeTemplate: "/api/login", transport, ...options
      });
      await assert.rejects(route(new Request("https://example.com/api/login")), (thrown) => thrown === error);
      return transport.lastBody();
    }

    for (const [digest, status] of [
      ["NEXT_REDIRECT;replace;/account?invite=invite-query-value;307;", 307],
      ["NEXT_REDIRECT;replace;https://example.com/a;b?c=invite-query-value;308;", 308],
      ["NEXT_REDIRECT;push;/account;303;", 303]
    ]) {
      for (const options of [{}, { captureClientErrors: true }]) {
        const body = await capture(Object.assign(new Error("NEXT_REDIRECT"), { digest }), options);
        const events = JSON.parse(body).events;
        assert.deepEqual(events.map((event) => event.type), ["span"], digest);
        assert.equal(events[0].attributes.metadata.statusCode, status);
        assert.equal(events[0].attributes.name, "GET /api/login");
        assert.equal(body.includes("invite-query-value"), false, "redirect destination stays out of stored data");
      }
    }

    // Next.js answers a digest it cannot parse as a redirect with a 500.
    for (const digest of ["NEXT_REDIRECT;replace;/account;302;", "NEXT_REDIRECT;other;/account;307;", "NEXT_REDIRECT"]) {
      const events = JSON.parse(await capture(Object.assign(new Error("NEXT_REDIRECT"), { digest }))).events;
      assert.deepEqual(events.map((event) => event.type), ["issue", "span"], digest);
    }
  `);

  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("A failed Route Handler sends its span, and its request-error issue carries the route trace, user, and breadcrumbs", () => {
  const result = runInstalledConsumer(`
    import assert from "node:assert/strict";
    import { RecordingTransport } from "@logbrew/sdk";
    import { withLogBrewRouteHandler } from "@logbrew/next";
    import { createLogBrewNextRequestErrorHandler } from "@logbrew/next/instrumentation";

    const routeTransport = RecordingTransport.alwaysAccept();
    const issueTransport = RecordingTransport.alwaysAccept();
    const onRequestError = createLogBrewNextRequestErrorHandler({
      serverApiKey: "local-preview-key",
      transport: issueTransport,
      user: () => "hook-user"
    });
    const routeError = new Error("payment declined");
    const route = withLogBrewRouteHandler(async (_request, _context, { client, setUser }) => {
      setUser("user-42");
      console.warn("payment step failing");
      client.log("evt_route_log", "2026-08-01T10:00:00Z", { message: "charging card", level: "info" });
      throw routeError;
    }, { serverApiKey: "local-preview-key", captureErrors: false, routeTemplate: "/api/pay", transport: routeTransport });

    await assert.rejects(route(new Request("https://example.com/api/pay")), (error) => error === routeError);
    await onRequestError(routeError, { method: "GET", path: "/api/pay", headers: {} }, { routerKind: "App Router", routePath: "/api/pay", routeType: "route" });

    const routeEvents = JSON.parse(routeTransport.lastBody()).events;
    assert.deepEqual(routeEvents.map((event) => event.type), ["log", "span"]);
    const [log, span] = routeEvents;
    assert.equal(span.attributes.status, "error");
    assert.equal(span.attributes.metadata.statusCode, 500);
    assert.deepEqual(log.attributes.context.trace, { traceId: span.attributes.traceId, spanId: span.attributes.spanId, sampled: true });
    assert.deepEqual(log.attributes.context.subject, { id: "user-42", kind: "user" });

    const [issue] = JSON.parse(issueTransport.lastBody()).events;
    assert.equal(issue.type, "issue");
    assert.equal(issue.attributes.context.trace.traceId, span.attributes.traceId);
    assert.equal(issue.attributes.context.trace.spanId, span.attributes.spanId);
    assert.deepEqual(issue.attributes.context.subject, { id: "user-42", kind: "user" });
    assert.ok(issue.attributes.breadcrumbs.some((breadcrumb) => breadcrumb.message === "payment step failing"));
  `);

  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("The request-error user hook tags issues outside wrapped routes and never blocks the issue", () => {
  const result = runInstalledConsumer(`
    import assert from "node:assert/strict";
    import { RecordingTransport } from "@logbrew/sdk";
    import { createLogBrewNextRequestErrorHandler } from "@logbrew/next/instrumentation";

    const context = { routerKind: "App Router", routePath: "/cart", routeType: "render" };
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const request = { method: "GET", path: "/cart", headers: { traceparent: "00-" + traceId + "-1111111111111111-01", "x-account": "acct-7" } };
    const captureErrors = [];
    async function capture(user) {
      const transport = RecordingTransport.alwaysAccept();
      const handler = createLogBrewNextRequestErrorHandler({
        serverApiKey: "local-preview-key",
        transport,
        user,
        onCaptureError(error) { captureErrors.push(error); }
      });
      await handler(new Error("cart render failed"), request, context);
      return JSON.parse(transport.lastBody()).events[0];
    }

    const tagged = await capture((input, routeContext) => {
      assert.equal(routeContext.routePath, "/cart");
      return input.headers["x-account"];
    });
    assert.deepEqual(tagged.attributes.context.subject, { id: "acct-7", kind: "user" });
    assert.equal(tagged.attributes.context.trace.traceId, traceId);
    assert.equal(tagged.attributes.context.trace.parentSpanId, "1111111111111111");

    const anonymous = await capture(() => ({ id: "visitor-9", kind: "anonymous" }));
    assert.deepEqual(anonymous.attributes.context.subject, { id: "visitor-9", kind: "anonymous" });

    const unknown = await capture(() => undefined);
    assert.equal(unknown.type, "issue");
    assert.equal(unknown.attributes.context.subject, undefined);
    assert.equal(captureErrors.length, 0);

    for (const user of [() => { throw new Error("session store down"); }, () => ""]) {
      const issue = await capture(user);
      assert.equal(issue.type, "issue");
      assert.equal(issue.attributes.context.subject, undefined);
    }
    assert.equal(captureErrors.length, 2);
    assert.match(String(captureErrors[1].message), /user id/u);
  `);

  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("Route Handler spans and request-error issues carry the campaign values and the outside referring host only", () => {
  const result = runInstalledConsumer(`
    import assert from "node:assert/strict";
    import { RecordingTransport } from "@logbrew/sdk";
    import { withLogBrewRouteHandler } from "@logbrew/next";
    import { createLogBrewNextRequestErrorHandler } from "@logbrew/next/instrumentation";

    const source = { utm_source: "newsletter", utm_medium: "email", utm_campaign: "spring", referrer_domain: "forum.example.org" };
    const path = "/api/signup?utm_source=newsletter&utm_medium=email&utm_campaign=spring&session=private-value";
    const referer = "https://forum.example.org/thread/42";
    const routeTransport = RecordingTransport.alwaysAccept();
    const route = withLogBrewRouteHandler(async () => new Response("ok"), {
      serverApiKey: "LOGBREW_SERVER_API_KEY",
      routeTemplate: "/api/signup",
      transport: routeTransport
    });
    await route(new Request("https://example.com" + path, { headers: { referer } }), {});
    const span = JSON.parse(routeTransport.lastBody()).events.find((event) => event.type === "span");
    assert.deepEqual(span.attributes.context.tags, source);

    const issueTransport = RecordingTransport.alwaysAccept();
    const onRequestError = createLogBrewNextRequestErrorHandler({ serverApiKey: "LOGBREW_SERVER_API_KEY", transport: issueTransport });
    await onRequestError(new Error("signup failed"), { method: "GET", path, headers: { host: "example.com", referer } }, {
      routerKind: "App Router", routePath: "/api/signup", routeType: "route"
    });
    const issue = JSON.parse(issueTransport.lastBody()).events.find((event) => event.type === "issue");
    assert.deepEqual(issue.attributes.context.tags, source);
    for (const body of [routeTransport.lastBody(), issueTransport.lastBody()]) {
      assert.equal(body.includes("private-value") || body.includes("thread"), false);
    }
  `);
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
