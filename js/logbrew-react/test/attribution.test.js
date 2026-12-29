import assert from "node:assert/strict";
import test from "node:test";
import { runConsumer } from "./consumer.js";

const scenario = `
(async () => {
  const values = new Map();
  const landing = {
    addEventListener() {},
    document: { referrer: "https://forum.example.org/t/gardens/4821?page=2", visibilityState: "visible" },
    location: { href: "https://shop.example.test/checkout?utm_source=newsletter&utm_medium=email&utm_campaign=spring&googsrc=ai-uk&email=a%40b.test", pathname: "/checkout" },
    navigator: { userAgent: "test" },
    removeEventListener() {},
    sessionStorage: { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, String(value)); } }
  };
  const tagsOf = (client) => JSON.parse(client.previewJson()).events.map(({ attributes }) => attributes.context?.tags);
  const visit = { googsrc: "ai-uk", referrer_domain: "forum.example.org", utm_campaign: "spring", utm_medium: "email", utm_source: "newsletter" };
  const sources = (client) => [...new Set(tagsOf(client).map((tags) => JSON.stringify(tags)))];

  const server = createLogBrewReactClient({ clientKey: "LOGBREW_CLIENT_KEY", session: false });
  captureReactAction(server, { name: "server_render" });
  assert.deepEqual(tagsOf(server), [undefined], "a server render has no visit source");

  globalThis.window = landing;
  const client = createLogBrewReactClient({ clientKey: "LOGBREW_CLIENT_KEY", session: false });
  captureReactAction(client, { name: "checkout_click" });
  assert.deepEqual(tagsOf(client), [visit]);
  const preview = client.previewJson();
  assert.equal(preview.includes("a@b.test"), false);
  assert.equal(preview.includes("gardens"), false);
  assert.equal(preview.includes("page=2"), false);

  const browser = installLogBrewBrowser({ client, flushOnCapture: false, session: false });
  await captureBrowserAction({ name: "signup_completed" }, browser);
  assert.equal(tagsOf(client).length, 3, "the React action, the page view, and the browser action");
  assert.deepEqual(sources(client), [JSON.stringify(visit)], "installLogBrewBrowser keeps the React client's source as it is");

  globalThis.window = {
    ...landing,
    document: { ...landing.document, referrer: "https://shop.example.test/checkout" },
    location: { href: "https://shop.example.test/thanks?utm_source=receipt", pathname: "/thanks" }
  };
  const laterPage = createLogBrewReactClient({ clientKey: "LOGBREW_CLIENT_KEY", session: false });
  const ownBrowser = installLogBrewBrowser({ clientKey: "LOGBREW_CLIENT_KEY", flushOnCapture: false, session: false });
  captureReactAction(laterPage, { name: "order_viewed" });
  await captureBrowserAction({ name: "order_viewed" }, ownBrowser);
  assert.deepEqual([...sources(laterPage), ...sources(ownBrowser.client)], [JSON.stringify(visit), JSON.stringify(visit)], "every client in the tab reports the first source");

  const tagged = createLogBrewReactClient({
    clientKey: "LOGBREW_CLIENT_KEY",
    context: { schemaVersion: 1, tags: { plan: "free", utm_source: "partner" } },
    session: false
  });
  captureReactAction(tagged, { name: "checkout_click" });
  assert.deepEqual(tagsOf(tagged), [{ ...visit, plan: "free", utm_source: "partner" }], "app tags win");

  const off = createLogBrewReactClient({ captureAttribution: false, clientKey: "LOGBREW_CLIENT_KEY", session: false });
  captureReactAction(off, { name: "checkout_click" });
  assert.deepEqual(tagsOf(off), [undefined]);
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
`;

test("the React client tags every event with the visit source, once per tab session (ESM)", () => {
  const result = runConsumer(`
    import assert from "node:assert/strict";
    import { captureBrowserAction, installLogBrewBrowser } from "@logbrew/browser";
    import { captureReactAction, createLogBrewReactClient } from "@logbrew/react";
    ${scenario}
  `, "mjs");
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("the React client tags every event with the visit source, once per tab session (CommonJS)", () => {
  const result = runConsumer(`
    const assert = require("node:assert/strict");
    const { captureBrowserAction, installLogBrewBrowser } = require("@logbrew/browser");
    const { captureReactAction, createLogBrewReactClient } = require("@logbrew/react");
    ${scenario}
  `, "cjs");
  assert.equal(result.status, 0, result.stderr || result.stdout);
});
