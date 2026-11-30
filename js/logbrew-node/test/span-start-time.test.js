import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";

import { RecordingTransport } from "@logbrew/sdk";
import {
  createHttpRequestEvent,
  createLogBrewNodeClient,
  instrumentLogBrewPgClient,
  withLogBrewHttpHandler
} from "../index.js";

const START_MS = Date.parse("2026-06-02T10:00:00.000Z");

function fakeClock() {
  let elapsedMs = 0;
  return {
    advance(ms) {
      elapsedMs += ms;
    },
    now: () => new Date(START_MS + elapsedMs).toISOString(),
    nowMs: () => elapsedMs
  };
}

function newClient() {
  return createLogBrewNodeClient({
    apiKey: "TEST_API_KEY",
    automaticDelivery: false,
    captureRuntimeContext: false,
    transport: RecordingTransport.alwaysAccept()
  });
}

function spansIn(body) {
  return JSON.parse(body).events.filter((event) => event.type === "span");
}

function startMs(span) {
  return Date.parse(span.timestamp);
}

function endMs(span) {
  return startMs(span) + span.attributes.durationMs;
}

test("a request span built after the response starts at its end minus its duration", () => {
  const event = createHttpRequestEvent({ method: "GET", url: "/orders" }, { statusCode: 200 }, {
    durationMs: 173,
    now: () => "2026-06-02T10:00:00.173Z"
  });

  assert.equal(event.timestamp, "2026-06-02T10:00:00.000Z");
  assert.equal(event.attributes.durationMs, 173);
});

test("a database span starts when its query starts", async () => {
  const clock = fakeClock();
  const client = newClient();
  const pg = {
    async query() {
      clock.advance(82);
      return { rowCount: 1 };
    }
  };
  instrumentLogBrewPgClient(pg, { client, now: clock.now, nowMs: clock.nowMs });

  clock.advance(5);
  await pg.query("SELECT id FROM orders");

  const [span] = spansIn(client.previewJson());
  assert.equal(span.timestamp, "2026-06-02T10:00:00.005Z");
  assert.equal(span.attributes.durationMs, 82);
});

test("a 173 ms request with 2 queries spans 173 ms, and its spans sort in the order they ran", async (t) => {
  const clock = fakeClock();
  const client = newClient();
  const transport = RecordingTransport.alwaysAccept();
  const pg = {
    async query({ text }) {
      clock.advance(text.includes("sum") ? 89 : 82);
      return { rowCount: 1 };
    }
  };
  instrumentLogBrewPgClient(pg, { client, now: clock.now, nowMs: clock.nowMs });
  let finishFlush;
  let failFlush;
  const flushed = new Promise((resolve, reject) => {
    finishFlush = resolve;
    failFlush = reject;
  });
  const server = createServer(withLogBrewHttpHandler(async (_req, res) => {
    await pg.query({ name: "orders.recent_by_customer", text: "SELECT id FROM orders" });
    await pg.query({ name: "orders.total_by_customer", text: "SELECT sum(total) FROM orders" });
    clock.advance(2);
    res.end("ok");
  }, {
    client,
    now: clock.now,
    nowMs: clock.nowMs,
    onCaptureError: failFlush,
    onFlush: finishFlush,
    transport
  }));
  t.after(() => server.close());
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const response = await fetch(`http://127.0.0.1:${server.address().port}/customers/42/orders`);
  await response.text();
  await flushed;

  const spans = spansIn(transport.lastBody()).toSorted((left, right) =>
    startMs(left) - startMs(right) || right.attributes.durationMs - left.attributes.durationMs);
  const [request, recent, total] = spans;
  assert.equal(spans.length, 3);
  assert.equal(request.attributes.parentSpanId, undefined);
  assert.deepEqual(
    spans.map((span) => [span.timestamp, span.attributes.durationMs]),
    [
      ["2026-06-02T10:00:00.000Z", 173],
      ["2026-06-02T10:00:00.000Z", 82],
      ["2026-06-02T10:00:00.082Z", 89]
    ]
  );
  assert.equal(recent.attributes.parentSpanId, request.attributes.spanId);
  assert.equal(total.attributes.parentSpanId, request.attributes.spanId);
  const traceStartMs = Math.min(...spans.map(startMs));
  const traceEndMs = Math.max(...spans.map(endMs));
  assert.equal(traceEndMs - traceStartMs, 173, "the trace lasts as long as its root span");
});
