import assert from "node:assert/strict";
import { createRequestEvent } from "@logbrew/express";
import test from "node:test";

const OK = 200;
const REQUEST_MS = 173;
const ENDED_AT = "2026-06-02T10:00:00.173Z";
const STARTED_AT = "2026-06-02T10:00:00.000Z";

void test("a request span starts when the request starts", () => {
  const span = createRequestEvent({ method: "GET", url: "/orders" }, { statusCode: OK }, {
    durationMs: REQUEST_MS,
    now: () => ENDED_AT
  });
  assert.equal(span.timestamp, STARTED_AT);
  assert.equal(span.attributes.durationMs, REQUEST_MS);
});
