import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { LogBrewClient } from "@logbrew/sdk";
import { createLogBrewNodeClient, withLogBrewHttpHandler } from "@logbrew/node";

function recordingFetch() {
  const bodies = [];
  const fetchImpl = async (_endpoint, init) => {
    bodies.push(JSON.parse(String(init.body)));
    return new Response("{}", { status: 202 });
  };
  return { bodies, fetchImpl };
}

async function serve(t, handler) {
  const flushes = new EventTarget();
  const server = createServer(handler(() => flushes.dispatchEvent(new Event("flushed"))));
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return async (path) => {
    const flushed = once(flushes, "flushed");
    await (await fetch(`http://127.0.0.1:${server.address().port}${path}`)).text();
    await flushed;
  };
}

const eventTypes = (bodies) => bodies.flatMap((body) => body.events.map(({ type }) => type));

test("HTTP handler without a transport delivers through the default HTTP transport", { timeout: 10_000 }, async (t) => {
  const { bodies, fetchImpl } = recordingFetch();
  const request = await serve(t, (onFlush) => withLogBrewHttpHandler((_req, res) => { res.end("ok"); }, {
    serverApiKey: "LOGBREW_SERVER_API_KEY",
    fetchImpl,
    onFlush
  }));

  await request("/ok");

  assert.deepEqual(eventTypes(bodies), ["span"]);
});

test("HTTP handler without a transport delivers through the shared client's own transport", { timeout: 10_000 }, async (t) => {
  const { bodies, fetchImpl } = recordingFetch();
  const client = createLogBrewNodeClient({ serverApiKey: "LOGBREW_SERVER_API_KEY", automaticDelivery: false, fetchImpl });
  const request = await serve(t, (onFlush) => withLogBrewHttpHandler((_req, res) => { res.end("ok"); }, { client, onFlush }));

  await request("/ok");

  assert.deepEqual(eventTypes(bodies), ["span"]);
});

test("HTTP handler setup fails when neither the handler nor its client has a transport", () => {
  const client = LogBrewClient.create({
    apiKey: "LOGBREW_SERVER_API_KEY",
    sdkName: "http-server-delivery-test",
    sdkVersion: "0.1.0"
  });

  assert.throws(
    () => withLogBrewHttpHandler((_req, res) => { res.end("ok"); }, { client }),
    { code: "configuration_error" }
  );
});

test("HTTP handler sends a request duration metric when captureRequestMetrics is on", { timeout: 10_000 }, async (t) => {
  const { bodies, fetchImpl } = recordingFetch();
  const request = await serve(t, (onFlush) => withLogBrewHttpHandler((_req, res) => {
    res.statusCode = 201;
    res.end("ok");
  }, {
    serverApiKey: "LOGBREW_SERVER_API_KEY",
    captureRequestMetrics: true,
    fetchImpl,
    onFlush
  }));

  await request("/orders/8412?coupon=SPRING");

  const events = bodies.flatMap((body) => body.events);
  const span = events.find(({ type }) => type === "span");
  const metric = events.find(({ type }) => type === "metric");
  assert.deepEqual(eventTypes(bodies), ["span", "metric"]);
  assert.match(metric.id, /^evt_node_metric_get_orders_id_201_/u);
  assert.equal(metric.attributes.name, "http.server.duration");
  assert.equal(metric.attributes.kind, "histogram");
  assert.equal(metric.attributes.unit, "ms");
  assert.ok(metric.attributes.value >= 0);
  assert.deepEqual(metric.attributes.metadata, {
    framework: "node:http",
    method: "GET",
    routeTemplate: "/orders/:id",
    statusCode: 201,
    statusCodeClass: "2xx"
  });
  assert.equal(metric.attributes.context.trace.traceId, span.attributes.traceId);
  assert.equal(JSON.stringify(metric).includes("SPRING"), false);
});

test("HTTP handler sends only the metric when request spans are off", { timeout: 10_000 }, async (t) => {
  const { bodies, fetchImpl } = recordingFetch();
  const request = await serve(t, (onFlush) => withLogBrewHttpHandler((_req, res) => { res.end("ok"); }, {
    serverApiKey: "LOGBREW_SERVER_API_KEY",
    captureRequests: false,
    captureRequestMetrics: true,
    metricName: "checkout.request.duration",
    fetchImpl,
    onFlush
  }));

  await request("/ok");

  assert.deepEqual(eventTypes(bodies), ["metric"]);
  assert.equal(bodies[0].events[0].attributes.name, "checkout.request.duration");
});
