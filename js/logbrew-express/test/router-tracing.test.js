import {
  ANY_PORT,
  HOST,
  SERVER_ERROR,
  assertExcludes,
  assertSameMembers,
  createFlushLatch,
  createRecorder,
  eventsOfBodies,
  eventsOfType,
  finalErrorHandler,
  readPath,
  serve
} from "./support.js";
import assert from "node:assert/strict";
import express from "express";
import { logbrewMiddleware } from "@logbrew/express";
import test from "node:test";

/**
 * @import { TestContext } from "node:test"
 * @import { Express, NextFunction, Request, Response } from "express"
 * @import { LogBrewExpressOptions } from "@logbrew/express"
 * @typedef {Readonly<{ body: string, children: readonly unknown[], request: unknown }>} Capture
 * @typedef {Readonly<{ path: string, spans: Pick<LogBrewExpressOptions, "captureHandlerSpans"> }>} Visit
 */

const SERVER_API_KEY = "LOGBREW_SERVER_API_KEY";
const ONE_REQUEST = 1;
const NAME = Object.freeze(["attributes", "name"]);
const STATUS = Object.freeze(["attributes", "status"]);
const HANDLER_TYPE = Object.freeze(["attributes", "metadata", "handlerType"]);

/**
 * @param {Request} _req
 * @param {Response} res
 * @returns {void}
 */
function sendOk(_req, res) {
  res.json({ ok: true });
}

/**
 * @param {Request} _req
 * @param {Response} _res
 * @param {NextFunction} next
 * @returns {void}
 */
function authenticate(_req, _res, next) {
  next();
}

/**
 * @returns {never}
 */
function failOrder() {
  throw new Error("order failed");
}

/**
 * @param {unknown} _error
 * @param {Response} res
 * @returns {void}
 */
function respondFailed(_error, res) {
  res.status(SERVER_ERROR).json({ ok: false });
}

/**
 * @param {LogBrewExpressOptions} options
 * @returns {Express}
 */
function createTenantApp(options) {
  const app = express();
  const tenant = express();
  tenant.get("/orders/:orderId", sendOk);
  app.use(logbrewMiddleware(options));
  app.use("/tenants/:tenantId", tenant);
  return app;
}

/**
 * @param {LogBrewExpressOptions} options
 * @returns {Express}
 */
function createAccountApp(options) {
  const app = express();
  const accounts = express.Router();
  accounts.get("/orders/:orderId", failOrder);
  app.use(logbrewMiddleware(options));
  app.use(authenticate);
  app.use("/accounts/:accountId", accounts);
  app.use(finalErrorHandler(respondFailed));
  return app;
}

/**
 * @param {unknown} span
 * @returns {string}
 */
function summary(span) {
  return `${String(readPath(span, NAME))} ${String(readPath(span, STATUS))}`;
}

/**
 * @param {readonly string[]} bodies
 * @returns {Capture}
 */
function splitSpans(bodies) {
  const spans = eventsOfType(eventsOfBodies(bodies), "span");
  const request = spans.find((span) => readPath(span, HANDLER_TYPE) === undefined);
  return { body: bodies.join("\n"), children: spans.filter((span) => span !== request), request };
}

/**
 * @param {TestContext} testContext
 * @param {(options: LogBrewExpressOptions) => Express} createApp
 * @param {Visit} visit
 * @returns {Promise<Capture>}
 */
async function capture(testContext, createApp, visit) {
  const recorder = createRecorder();
  const flushes = createFlushLatch(ONE_REQUEST);
  const app = createApp({ ...visit.spans, onFlush: flushes.onFlush, serverApiKey: SERVER_API_KEY, transport: recorder.transport });
  const server = await serve(testContext, () => app.listen(ANY_PORT, HOST));
  await fetch(`${server.origin}${visit.path}`);
  await flushes.wait();
  return splitSpans(recorder.bodies);
}

void test("a route in a mounted sub-app keeps the declared mount pattern in its template", async (testContext) => {
  const { body, request } = await capture(testContext, createTenantApp, { path: "/tenants/private-tenant/orders/private-order", spans: {} });

  assert.equal(readPath(request, NAME), "GET /tenants/:tenantId/orders/:orderId");
  assertExcludes(body, ["private-tenant", "private-order"]);
});

void test("captureHandlerSpans sends 1 child span per middleware and handler under the request span", async (testContext) => {
  const path = "/accounts/private-account/orders/private-order";
  const [traced, untraced] = await Promise.all([
    capture(testContext, createAccountApp, { path, spans: { captureHandlerSpans: true } }),
    capture(testContext, createAccountApp, { path, spans: {} })
  ]);
  const parent = readPath(traced.request, ["attributes", "spanId"]);
  const traceId = readPath(traced.request, ["attributes", "traceId"]);

  assert.equal(summary(traced.request), "GET /accounts/:accountId/orders/:orderId error");
  assertSameMembers(traced.children.map((span) => summary(span)), [
    "middleware authenticate ok",
    "middleware router ok",
    "request handler /accounts/:accountId/orders/:orderId error",
    "error handler finalError ok"
  ]);
  assert.ok(traced.children.every((span) => readPath(span, ["attributes", "parentSpanId"]) === parent));
  assert.ok(traced.children.every((span) => readPath(span, ["attributes", "traceId"]) === traceId));
  assertExcludes(traced.body, ["private-account", "private-order"]);
  assert.deepEqual(untraced.children, []);
});
