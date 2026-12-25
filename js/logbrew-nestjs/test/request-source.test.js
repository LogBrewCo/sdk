import "reflect-metadata";
import { Controller, Get, Module } from "@nestjs/common";
import { LogBrewInterceptor } from "@logbrew/nestjs";
import { NestApplicationContextOptions } from "@nestjs/common/interfaces/nest-application-context-options.interface.js";
import { NestFactory } from "@nestjs/core";
import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";

/**
 * @import { INestApplication } from "@nestjs/common"
 * @import { TestContext } from "node:test"
 */

const FLUSHED = "flushed";
const HOST = "127.0.0.1";
const ANY_PORT = 0;
const ONE = 1;
const ACCEPTED = 202;
const CAMPAIGN = "/signup?utm_source=newsletter&utm_medium=email&utm_campaign=spring&session=private-value";
const SOURCE_TAGS = { referrer_domain: "forum.example.org", utm_campaign: "spring", utm_medium: "email", utm_source: "newsletter" };

class SignupController {
  /**
   * @returns {{ readonly ok: boolean }}
   */
  item() {
    return { ok: true };
  }
}

const descriptor = Object.getOwnPropertyDescriptor(SignupController.prototype, "item");
assert.notEqual(descriptor, undefined);
if (descriptor !== undefined) {
  Get("/signup")(SignupController.prototype, "item", descriptor);
}
Controller()(SignupController);

class SignupModule {}
Module({ controllers: [SignupController] })(SignupModule);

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
 * @param {string} body
 * @returns {unknown}
 */
function spanTags(body) {
  /** @type {unknown} */
  const batch = JSON.parse(body);
  const events = readPath(batch, ["events"]);
  const span = isList(events) ? events.find((event) => readPath(event, ["type"]) === "span") : undefined;
  return readPath(span, ["attributes", "context", "tags"]);
}

/**
 * @returns {Promise<{ readonly app: INestApplication, readonly bodies: readonly string[], readonly flushed: Promise<unknown> }>}
 */
async function createApp() {
  /** @type {string[]} */
  const bodies = [];
  const flushes = new EventTarget();
  const flushed = once(flushes, FLUSHED);
  const appOptions = new NestApplicationContextOptions();
  appOptions.logger = false;
  const app = await NestFactory.create(SignupModule, appOptions);
  app.useGlobalInterceptors(new LogBrewInterceptor({
    onFlush: () => {
      flushes.dispatchEvent(new Event(FLUSHED));
    },
    serverApiKey: "LOGBREW_SERVER_API_KEY",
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
 * @returns {Promise<string>}
 */
async function sendCampaignRequest(testContext) {
  const { app, bodies, flushed } = await createApp();
  testContext.after(async () => app.close());
  await app.listen(ANY_PORT, HOST);
  const url = `${await app.getUrl()}${CAMPAIGN}`;
  const response = await fetch(url, { headers: { referer: "https://forum.example.org/thread/42" } });
  await response.arrayBuffer();
  await flushed;
  return bodies.join("\n");
}

void test("a request span carries the campaign values and the outside referring host only", async (testContext) => {
  const body = await sendCampaignRequest(testContext);

  assert.deepEqual(spanTags(body), SOURCE_TAGS);
  assert.equal(body.includes("private-value") || body.includes("thread"), false);
});
