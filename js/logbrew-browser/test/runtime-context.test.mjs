import assert from "node:assert/strict";
import test from "node:test";
import { loadBrowserPackage } from "./support.mjs";

const FIXED_TIMESTAMP = "2026-08-03T01:00:00Z";
const browserPackage = await loadBrowserPackage();
const { createLogBrewBrowserClient } = browserPackage.esm;

const acceptingTransport = {
  async send() {
    return { statusCode: 202 };
  }
};

function lowEntropyNavigator() {
  return {
    userAgentData: {
      brands: [
        { brand: "Not_A Brand", version: "99" },
        { brand: "Chromium", version: "126" },
        { brand: "Google Chrome", version: "126" }
      ],
      mobile: false,
      platform: "macOS"
    }
  };
}

function expectedContext(resource = {}) {
  return {
    schemaVersion: 1,
    resource: {
      runtime: { name: "Google Chrome", version: "126" },
      operatingSystem: { name: "macOS" },
      device: { family: "desktop" },
      ...resource
    }
  };
}

async function capturedAttributes(createClient, config = {}) {
  const client = createClient({
    browserNavigator: lowEntropyNavigator(),
    clientKey: "TEST_BROWSER_KEY",
    ...config
  });
  client.log("browser-runtime-context", FIXED_TIMESTAMP, {
    level: "info",
    message: "runtime context"
  });
  const attributes = JSON.parse(client.previewJson()).events[0].attributes;
  await client.shutdown(acceptingTransport);
  return attributes;
}

test("browser client applies configured scope and runtime context to every signal type", async () => {
  const client = createLogBrewBrowserClient({
    browserNavigator: lowEntropyNavigator(),
    clientKey: "TEST_BROWSER_KEY",
    environment: "staging",
    release: "checkout@1.4.0",
    service: "checkout-web"
  });
  const signals = {
    release: { version: "1.0.0" },
    environment: { name: "test" },
    issue: { title: "Browser runtime context issue", level: "error", message: "runtime context" },
    log: { level: "info", message: "runtime context" },
    span: {
      name: "runtime context",
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      status: "ok"
    },
    action: { name: "runtime context", status: "success" },
    metric: { name: "runtime.context", kind: "gauge", value: 1, unit: "1", temporality: "instant" }
  };
  for (const [type, attributes] of Object.entries(signals)) {
    client[type](`browser-${type}`, FIXED_TIMESTAMP, attributes);
  }

  const preview = JSON.parse(client.previewJson());
  assert.deepEqual(preview.events.map((event) => event.type), Object.keys(signals));
  for (const event of preview.events) {
    assert.deepEqual(event.attributes.context, expectedContext({
      deployment: { environment: "staging", release: "checkout@1.4.0" },
      service: { name: "checkout-web" }
    }));
  }
  await client.shutdown(acceptingTransport);
});

test("browser defaults never read legacy or high-entropy navigator fields", async () => {
  const marker = "must-not-enter-browser-telemetry";
  let userAgentReads = 0;
  let highEntropyCalls = 0;
  let highEntropyReads = 0;
  const userAgentData = {
    brands: [{ brand: "Chromium", version: "126" }],
    mobile: true,
    platform: "Android",
    getHighEntropyValues() {
      highEntropyCalls += 1;
      return Promise.resolve({ model: marker });
    }
  };
  const readHighEntropyMarker = () => {
    highEntropyReads += 1;
    return marker;
  };
  for (const key of ["architecture", "bitness", "fullVersionList", "model", "platformVersion"]) {
    Object.defineProperty(userAgentData, key, {
      get: readHighEntropyMarker
    });
  }
  const browserNavigator = { language: marker, userAgentData };
  Object.defineProperty(browserNavigator, "userAgent", {
    get() {
      userAgentReads += 1;
      return marker;
    }
  });

  const attributes = await capturedAttributes(createLogBrewBrowserClient, { browserNavigator });
  assert.deepEqual(attributes.context, {
    schemaVersion: 1,
    resource: {
      runtime: { name: "Chromium", version: "126" },
      operatingSystem: { name: "Android" },
      device: { family: "mobile" }
    }
  });
  assert.equal(userAgentReads, 0);
  assert.equal(highEntropyCalls, 0);
  assert.equal(highEntropyReads, 0);
  assert.equal(JSON.stringify(attributes).includes(marker), false);
});

test("browser runtime context falls back without client hints and respects captureRuntimeContext false", async () => {
  const cases = [
    [{ browserNavigator: {} }, { schemaVersion: 1, resource: { runtime: { name: "browser" } } }],
    [{ captureRuntimeContext: false, context: { schemaVersion: 1, tags: { plan: "team" } } }, { schemaVersion: 1, tags: { plan: "team" } }],
    [{ captureRuntimeContext: false }, undefined]
  ];
  for (const [config, expected] of cases) {
    const attributes = await capturedAttributes(createLogBrewBrowserClient, config);
    assert.deepEqual(attributes.context, expected);
  }
});

test("explicit context overrides named browser defaults and extends device classification", async () => {
  const callerContext = Object.freeze({
    schemaVersion: 1,
    resource: Object.freeze({
      service: Object.freeze({ name: "checkout-web", version: "1.4.0" }),
      runtime: Object.freeze({ name: "WebView", version: "4.5" }),
      operatingSystem: Object.freeze({ name: "TestOS", version: "4.5" }),
      device: Object.freeze({ model: "simulator" }),
      application: Object.freeze({ name: "checkout", version: "1.4.0" })
    }),
    tags: Object.freeze({ plan: "team" })
  });
  const attributes = await capturedAttributes(createLogBrewBrowserClient, { context: callerContext });

  assert.deepEqual(attributes.context, {
    schemaVersion: 1,
    resource: {
      service: { name: "checkout-web", version: "1.4.0" },
      runtime: { name: "WebView", version: "4.5" },
      operatingSystem: { name: "TestOS", version: "4.5" },
      device: { family: "desktop", model: "simulator" },
      application: { name: "checkout", version: "1.4.0" }
    },
    tags: { plan: "team" }
  });
  assert.equal(callerContext.resource.device.family, undefined);
});

test("browser runtime controls do not hide invalid explicit configuration", () => {
  assert.throws(
    () => createLogBrewBrowserClient({
      browserNavigator: lowEntropyNavigator(),
      captureRuntimeContext: "yes",
      clientKey: "TEST_BROWSER_KEY"
    }),
    /captureRuntimeContext must be a boolean/
  );
  assert.throws(
    () => createLogBrewBrowserClient({
      browserNavigator: lowEntropyNavigator(),
      clientKey: "TEST_BROWSER_KEY",
      context: { resource: { runtime: { name: "browser" } } }
    }),
    /schemaVersion must be 1/
  );
});

test("CommonJS and ESM browser clients expose the same default runtime context", async () => {
  const esm = await capturedAttributes(createLogBrewBrowserClient);
  const cjs = await capturedAttributes(browserPackage.commonJs.createLogBrewBrowserClient);

  assert.deepEqual(cjs.context, esm.context);
  assert.deepEqual(cjs.context, expectedContext());
});
