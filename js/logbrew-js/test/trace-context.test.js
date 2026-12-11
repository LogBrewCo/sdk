import { CHILD_SPAN_ID, PARENT_SPAN_ID, TRACE_ID, callUnchecked, parseJson } from "./tracing-helpers.js";
import {
  SdkError,
  createBaggage,
  createTraceContextHeaders,
  createTraceparent,
  createTraceparentHeaders,
  createTracestate,
  parseBaggage,
  parseTraceparent,
  parseTracestate,
  spanAttributesFromTraceparent
} from "@logbrew/sdk";
import assert from "node:assert/strict";
import test from "node:test";

const UPPERCASE_TRACEPARENT = "00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01";
const HIGH_SURROGATE_CODE_UNIT = 0xD8_00;
const LOW_SURROGATE_CODE_UNIT = 0xDC_00;

/**
 * @param {unknown} reason
 * @returns {boolean}
 */
function isValidationError(reason) {
  return reason instanceof SdkError && reason.code === "validation_error";
}

await test("traceparent helpers parse, create, and continue W3C trace context", () => {
  const context = parseTraceparent(UPPERCASE_TRACEPARENT);

  assert.deepEqual(context, {
    parentSpanId: PARENT_SPAN_ID,
    sampled: true,
    traceFlags: "01",
    traceId: TRACE_ID,
    version: "00"
  });
  assert.equal(
    createTraceparent({ spanId: CHILD_SPAN_ID, traceFlags: "00", traceId: context.traceId }),
    "00-4bf92f3577b34da6a3ce929d0e0e4736-b7ad6b7169203331-00"
  );
  assert.deepEqual(
    createTraceparentHeaders({ spanId: CHILD_SPAN_ID, traceFlags: "00", traceId: context.traceId }),
    { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-b7ad6b7169203331-00" }
  );
  assert.deepEqual(
    callUnchecked(spanAttributesFromTraceparent, [
      UPPERCASE_TRACEPARENT,
      {
        durationMs: 12.5,
        metadata: { service: "checkout", skipped: { nested: true } },
        name: "GET /checkout",
        spanId: CHILD_SPAN_ID,
        status: "ok"
      }
    ]),
    {
      durationMs: 12.5,
      metadata: { service: "checkout" },
      name: "GET /checkout",
      parentSpanId: PARENT_SPAN_ID,
      spanId: CHILD_SPAN_ID,
      status: "ok",
      traceId: TRACE_ID
    }
  );
});

await test("trace context helpers create explicit tracestate and baggage carriers", () => {
  assert.deepEqual(parseTracestate("rojo=00f067aa0ba902b7, congo=t61rcWkgMzE"), [
    { key: "rojo", value: "00f067aa0ba902b7" },
    { key: "congo", value: "t61rcWkgMzE" }
  ]);
  assert.equal(
    createTracestate([
      { key: "rojo", value: "00f067aa0ba902b7" },
      { key: "congo", value: "t61rcWkgMzE" }
    ]),
    "rojo=00f067aa0ba902b7,congo=t61rcWkgMzE"
  );
  assert.deepEqual(parseBaggage("release=checkout%401.2.3, region = eu-west ; sampled=true"), [
    { key: "release", value: "checkout@1.2.3" },
    { key: "region", properties: ["sampled=true"], value: "eu-west" }
  ]);
  assert.equal(
    createBaggage([
      { key: "release", value: "checkout@1.2.3" },
      { key: "region", properties: ["sampled=true"], value: "eu-west" }
    ]),
    "release=checkout%401.2.3,region=eu-west;sampled=true"
  );
  assert.deepEqual(
    createTraceContextHeaders({
      baggage: [{ key: "release", value: "checkout@1.2.3" }],
      spanId: CHILD_SPAN_ID,
      traceFlags: "01",
      traceId: TRACE_ID,
      tracestate: [{ key: "rojo", value: "00f067aa0ba902b7" }]
    }),
    {
      baggage: "release=checkout%401.2.3",
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-b7ad6b7169203331-01",
      tracestate: "rojo=00f067aa0ba902b7"
    }
  );
});

await test("trace context helpers reject oversized or malformed carriers", () => {
  assert.throws(() => createTracestate([{ key: "Vendor", value: "opaque" }]), /tracestate key must be lowercase/u);
  assert.throws(
    () => createTracestate(Array.from({ length: 33 }, (_entry, index) => ({ key: `v${index}`, value: "opaque" }))),
    /tracestate must contain at most 32 entries/u
  );
  assert.throws(() => createBaggage([{ key: "bad key", value: "value" }]), /baggage key must use RFC header-name characters/u);
  assert.throws(
    () => createBaggage(Array.from({ length: 65 }, (_entry, index) => ({ key: `k${index}`, value: "v" }))),
    /baggage must contain at most 64 entries/u
  );
});

await test("traceparent helpers reject malformed W3C trace context", () => {
  assert.throws(
    () => parseTraceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01"),
    /traceparent traceId must not be all zeros/u
  );
  assert.throws(
    () => parseTraceparent("ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"),
    /traceparent version ff is not allowed/u
  );
  assert.throws(
    () => createTraceparent({ spanId: "0000000000000000", traceId: TRACE_ID }),
    /spanId must not be all zeros/u
  );
  assert.throws(
    () => spanAttributesFromTraceparent("not-a-traceparent", { name: "GET /checkout", spanId: CHILD_SPAN_ID, status: "ok" }),
    /traceparent must use W3C/u
  );
});

await test("traceparent helpers reject non-object inputs and null traceFlags with SdkError", () => {
  const nullValue = parseJson("null");
  for (const invalidInput of [nullValue, undefined, [], "traceparent"]) {
    assert.throws(() => callUnchecked(createTraceparent, [invalidInput]), isValidationError);
    assert.throws(() => callUnchecked(createTraceparentHeaders, [invalidInput]), isValidationError);
  }
  assert.throws(
    () => callUnchecked(createTraceparent, [{ spanId: CHILD_SPAN_ID, traceFlags: nullValue, traceId: TRACE_ID }]),
    isValidationError
  );
});

await test("baggage rejects lone UTF-16 surrogates with SdkError", () => {
  const loneHigh = String.fromCodePoint(HIGH_SURROGATE_CODE_UNIT);
  const loneLow = String.fromCodePoint(LOW_SURROGATE_CODE_UNIT);
  for (const badValue of [loneHigh, loneLow, `prefix-${loneHigh}-suffix`]) {
    assert.throws(() => createBaggage([{ key: "k", value: badValue }]), isValidationError);
    assert.throws(
      () => createTraceContextHeaders({ baggage: [{ key: "k", value: badValue }], spanId: CHILD_SPAN_ID, traceId: TRACE_ID }),
      isValidationError
    );
  }
});

await test("tracestate and baggage reject comma-only headers and control whitespace with SdkError", () => {
  for (const emptyHeader of [",", " , , ", ",,,"]) {
    assert.throws(() => parseTracestate(emptyHeader), isValidationError);
    assert.throws(() => parseBaggage(emptyHeader), isValidationError);
    assert.throws(
      () => createTraceContextHeaders({ spanId: CHILD_SPAN_ID, traceId: TRACE_ID, tracestate: emptyHeader }),
      isValidationError
    );
    assert.throws(
      () => createTraceContextHeaders({ baggage: emptyHeader, spanId: CHILD_SPAN_ID, traceId: TRACE_ID }),
      isValidationError
    );
  }
  assert.throws(() => parseTracestate("vendor=\tvalue"), isValidationError);
});

await test("tracestate and baggage preserve round-trip equality across leading whitespace and edge values", () => {
  const tracestateCases = [
    [{ key: "vendor", value: " leading" }],
    [{ key: "vendor", value: "   multiple leading spaces" }, { key: "tenant@v", value: "a b c" }],
    [{ key: "v1", value: "!#$%&'()*+-./:;<>?@[]^_{|}~" }]
  ];
  for (const entries of tracestateCases) {
    assert.deepEqual(parseTracestate(createTracestate(entries)), entries);
  }

  const baggageCases = [
    [{ key: "k", value: " leading and trailing " }],
    [{ key: "empty", value: "" }, { key: "emoji", properties: ["k=v"], value: "ok😀,;=%" }]
  ];
  for (const entries of baggageCases) {
    assert.deepEqual(parseBaggage(createBaggage(entries)), entries);
  }
});
