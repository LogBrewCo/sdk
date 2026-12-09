import "reflect-metadata";
import { Controller, Get, Logger, Module, NotFoundException, Param, ParseIntPipe, UseGuards } from "@nestjs/common";
import { createLogBrewNestClient, createLogBrewNestLogger, LogBrewInterceptor } from "@logbrew/nestjs";
import { NestFactory } from "@nestjs/core";
import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";

/**
 * @import { TestContext } from "node:test"
 * @import { ExecutionContext, INestApplication } from "@nestjs/common"
 * @typedef {{ readonly events: readonly unknown[], readonly statusCode: number }} Delivery
 * @import { LogBrewNestOptions } from "@logbrew/nestjs"
 * @typedef {{ readonly app: INestApplication, readonly bodies: readonly string[], readonly flushed: Promise<unknown> }} Run
 */

const SERVER_API_KEY = "LOGBREW_SERVER_API_KEY";
const FLUSHED = "flushed";
const HOST = "127.0.0.1";
const ANY_PORT = 0;
const ID_ARGUMENT = 0;
const ACCEPTED = 202;
const BAD_REQUEST = 400;
const NOT_FOUND = 404;
const SERVER_ERROR = 500;
const NONE = 0;
const ONE = 1;
const itemsLogger = new Logger("Items");

class ItemsController {
  /**
   * @returns {never}
   */
  missing() {
    throw new NotFoundException("Item not found");
  }

  /**
   * @param {number} id
   * @returns {{ readonly id: number }}
   */
  item(id) {
    return { id };
  }

  /**
   * @returns {never}
   */
  broken() {
    itemsLogger.warn("route failing");
    throw new Error("route exploded");
  }

  /**
   * @returns {never}
   */
  order() {
    throw new TypeError("card declined", { cause: new RangeError("limit exceeded") });
  }
}

/** Authenticates every request the way a Nest guard does, before any interceptor runs. */
class SignedInGuard {
  /**
   * @param {ExecutionContext} context
   * @returns {boolean}
   */
  canActivate(context) {
    Object.assign(context.switchToHttp().getRequest(), { user: { accountId: "user_123" } });
    return true;
  }
}

/**
 * @param {string} method
 * @param {string} path
 * @returns {void}
 */
function route(method, path) {
  const descriptor = Object.getOwnPropertyDescriptor(ItemsController.prototype, method);
  assert.notEqual(descriptor, undefined);
  if (descriptor !== undefined) {
    Get(path)(ItemsController.prototype, method, descriptor);
  }
}

Controller()(ItemsController);
route("missing", "/missing");
route("item", "/items/:id");
route("broken", "/broken");
route("order", "/orders/:orderId");
UseGuards(new SignedInGuard())(ItemsController);
Param("id", ParseIntPipe)(ItemsController.prototype, "item", ID_ARGUMENT);

class ItemsModule {}
Module({ controllers: [ItemsController] })(ItemsModule);

/**
 * @param {unknown} value
 * @returns {value is Readonly<Record<string, unknown>>}
 */
function isRecord(value) {
  return typeof value === "object" && value !== null;
}

/**
 * @param {unknown} value
 * @returns {value is readonly unknown[]}
 */
function isList(value) {
  return Array.isArray(value);
}

/**
 * @param {unknown} value
 * @param {readonly string[]} names
 * @returns {unknown}
 */
function readPath(value, names) {
  const [name, ...rest] = names;
  if (name === undefined) {
    return value;
  }
  return readPath(isRecord(value) ? value[name] : undefined, rest);
}

/**
 * @param {readonly string[]} bodies
 * @returns {readonly unknown[]}
 */
function eventsOf(bodies) {
  return bodies.flatMap((body) => {
    /** @type {unknown} */
    const batch = JSON.parse(body);
    const events = readPath(batch, ["events"]);
    return isList(events) ? events : [];
  });
}

/**
 * @param {Delivery} delivery
 * @param {string} type
 * @returns {readonly unknown[]}
 */
function eventsOfType(delivery, type) {
  return delivery.events.filter((event) => readPath(event, ["type"]) === type);
}

/**
 * @param {boolean} captureClientErrors
 * @param {LogBrewNestOptions} [extra]
 * @returns {Promise<Run>}
 */
async function createRun(captureClientErrors, extra = {}) {
  /** @type {string[]} */
  const bodies = [];
  const flushes = new EventTarget();
  const flushed = once(flushes, FLUSHED);
  const app = await NestFactory.create(ItemsModule, { logger: false });
  app.useGlobalInterceptors(new LogBrewInterceptor({
    ...extra,
    captureClientErrors,
    onFlush: () => {
      flushes.dispatchEvent(new Event(FLUSHED));
    },
    serverApiKey: SERVER_API_KEY,
    transport: {
      send: async (_key, body) => {
        bodies.push(body);
        return { attempts: ONE, statusCode: ACCEPTED };
      }
    }
  }));
  return { app, bodies, flushed };
}

/**
 * @param {TestContext} testContext
 * @param {boolean} captureClientErrors
 * @param {string} path
 * @param {LogBrewNestOptions} [extra]
 * @returns {Promise<Delivery>}
 */
async function send(testContext, captureClientErrors, path, extra = {}) {
  const run = await createRun(captureClientErrors, extra);
  testContext.after(async () => {
    await run.app.close();
  });
  await run.app.listen(ANY_PORT, HOST);
  const response = await fetch(`${await run.app.getUrl()}${path}`);
  await response.arrayBuffer();
  await run.flushed;
  return { events: eventsOf(run.bodies), statusCode: response.status };
}

/**
 * @param {Delivery} delivery
 * @param {number} statusCode
 * @returns {void}
 */
function assertRequestSpanOnly(delivery, statusCode) {
  const [span] = eventsOfType(delivery, "span");
  assert.equal(delivery.statusCode, statusCode);
  assert.equal(eventsOfType(delivery, "issue").length, NONE);
  assert.equal(readPath(span, ["attributes", "metadata", "statusCode"]), statusCode);
}

void test("a NotFoundException stays a request span, not an issue", async (testContext) => {
  assertRequestSpanOnly(await send(testContext, false, "/missing"), NOT_FOUND);
});

void test("a failed validation pipe stays a request span, not an issue", async (testContext) => {
  assertRequestSpanOnly(await send(testContext, false, "/items/abc"), BAD_REQUEST);
});

void test("captureClientErrors reports errors with a 4xx status as issues", async (testContext) => {
  const missing = await send(testContext, true, "/missing");
  const invalid = await send(testContext, true, "/items/abc");
  assert.equal(eventsOfType(missing, "issue").length, ONE);
  assert.equal(eventsOfType(invalid, "issue").length, ONE);
});

void test("a server error still becomes an issue", async (testContext) => {
  const broken = await send(testContext, false, "/broken");
  assert.equal(broken.statusCode, SERVER_ERROR);
  assert.equal(eventsOfType(broken, "issue").length, ONE);
});

void test("a server error issue carries the exception type, stack frames, cause, and route template", async (testContext) => {
  const [issue] = eventsOfType(await send(testContext, false, "/orders/42?coupon=spring"), "issue");
  const frames = readPath(issue, ["attributes", "stackFrames"]);
  assert.equal(readPath(issue, ["attributes", "title"]), "GET /orders/:orderId failed");
  assert.equal(readPath(issue, ["attributes", "exception", "type"]), "TypeError");
  assert.equal(readPath(issue, ["attributes", "exception", "mechanism", "handled"]), false);
  assert.equal(readPath(issue, ["attributes", "exception", "mechanism", "type"]), "nestjs.interceptor");
  assert.ok(isList(frames) && frames.length > NONE);
  assert.equal(readPath(issue, ["attributes", "exceptionChain", "entries", "1", "type"]), "RangeError");
  assert.equal(readPath(issue, ["attributes", "metadata", "routeTemplate"]), "/orders/:orderId");
  assert.equal(JSON.stringify(issue).includes("coupon"), false);
});

void test("the user hook names the user a guard authenticated on the request span and issue", async (testContext) => {
  /** @type {LogBrewNestOptions} */
  const options = {
    user: (request) => {
      const accountId = readPath(request, ["user", "accountId"]);
      return typeof accountId === "string" ? accountId : undefined;
    }
  };
  const [issue] = eventsOfType(await send(testContext, false, "/orders/42", options), "issue");
  const [span] = eventsOfType(await send(testContext, false, "/items/7", options), "span");
  assert.equal(readPath(issue, ["attributes", "context", "subject", "id"]), "user_123");
  assert.equal(readPath(span, ["attributes", "context", "subject", "id"]), "user_123");
});

void test("the logger keeps the reported error as a log and its lines as breadcrumbs on the one issue", async (testContext) => {
  /** @type {string[]} */
  const bodies = [];
  const flushes = new EventTarget();
  const flushed = once(flushes, FLUSHED);
  const transport = {
    send: async (/** @type {string} */ _key, /** @type {string} */ body) => {
      bodies.push(body);
      return { attempts: ONE, statusCode: ACCEPTED };
    }
  };
  const client = createLogBrewNestClient({ serverApiKey: SERVER_API_KEY });
  const logger = createLogBrewNestLogger({ client, transport });
  const app = await NestFactory.create(ItemsModule, { logger: false });
  app.useLogger(logger);
  app.useGlobalInterceptors(new LogBrewInterceptor({
    client,
    onFlush: () => {
      flushes.dispatchEvent(new Event(FLUSHED));
    },
    transport
  }));
  testContext.after(async () => {
    await app.close();
  });
  await app.listen(ANY_PORT, HOST);
  await (await fetch(`${await app.getUrl()}/broken`)).arrayBuffer();
  await flushed;
  await logger.flush();
  const delivery = { events: eventsOf(bodies), statusCode: SERVER_ERROR };
  const handlerLog = eventsOfType(delivery, "log").find(
    (event) => readPath(event, ["attributes", "metadata", "context"]) === "ExceptionsHandler"
  );
  const issues = eventsOfType(delivery, "issue");
  const breadcrumbs = readPath(issues[NONE], ["attributes", "breadcrumbs"]);
  assert.equal(issues.length, ONE);
  assert.equal(readPath(handlerLog, ["attributes", "level"]), "error");
  assert.ok(isList(breadcrumbs) && breadcrumbs.some((breadcrumb) => readPath(breadcrumb, ["message"]) === "route failing"));
});
