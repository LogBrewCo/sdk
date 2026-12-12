import assert from "node:assert/strict";
import test from "node:test";
import { withInstalledIndex } from "./global-errors-test-support.js";

const TIMESTAMP = "2026-12-12T10:00:00Z";

function createClient(sdk, tags) {
  return sdk.createLogBrewReactNativeClient({
    automaticDelivery: false,
    clientKey: "LOGBREW_REACT_NATIVE_KEY",
    session: false,
    transport: { send: async () => ({ statusCode: 202 }) },
    ...(tags === undefined ? {} : { context: { schemaVersion: 1, tags } })
  });
}

function log(client, id) {
  client.log(id, TIMESTAMP, { level: "info", message: "opened" });
}

function eventTags(client) {
  return JSON.parse(client.previewJson()).events.map((event) => event.attributes.context?.tags ?? {});
}

function settle() {
  return new Promise((resolve) => { setImmediate(resolve); });
}

function createLinking(initialUrl) {
  const listeners = new Set();
  return {
    getInitialURL: () => initialUrl,
    addEventListener(type, listener) {
      assert.equal(type, "url");
      listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    },
    listenerCount: () => listeners.size,
    open(url) {
      for (const listener of listeners) {
        listener({ url });
      }
    }
  };
}

test("every event carries the campaign and referring host of the link that opened the app", async () => {
  await withInstalledIndex(async (sdk) => {
    const client = createClient(sdk);
    sdk.setReactNativeVisitSource(
      client,
      "https://user@Shop.example:8443/products/42?utm_source=newsletter&utm_medium=email"
        + "&utm_campaign=spring+sale%21&utm_term=boots&email=ada%40example.com#reviews",
      { referrer: "https://reader@News.Example.org:8443/story/9?ref=1" }
    );
    log(client, "evt_log_open");
    sdk.captureReactNativeError(client, new Error("payment declined"));
    sdk.captureReactNativeNavigationSpan(client, { routeName: "Checkout", durationMs: 12 });

    const tags = eventTags(client);
    assert.equal(tags.length, 3);
    for (const eventTagSet of tags) {
      assert.deepEqual(eventTagSet, {
        utm_source: "newsletter",
        utm_medium: "email",
        utm_campaign: "spring sale!",
        referrer_domain: "news.example.org"
      });
    }
  });
});

test("tags the app sets win, and the next link replaces the source", async () => {
  await withInstalledIndex(async (sdk) => {
    const client = createClient(sdk, { utm_source: "partner" });
    sdk.setReactNativeVisitSource(client, "checkout://cart?utm_source=ads&utm_medium=cpc");
    log(client, "evt_log_campaign");
    client.log("evt_log_event_tag", TIMESTAMP, {
      level: "info",
      message: "opened",
      context: { schemaVersion: 1, tags: { utm_medium: "push" } }
    });
    sdk.setReactNativeVisitSource(client, "checkout://orders");
    log(client, "evt_log_direct");

    assert.deepEqual(eventTags(client), [
      { utm_source: "partner", utm_medium: "cpc" },
      { utm_source: "partner", utm_medium: "push" },
      { utm_source: "partner" }
    ]);
  });
});

test("long, blank, control, and malformed values, and same-site or non-web referrers are skipped", async () => {
  await withInstalledIndex(async (sdk) => {
    const client = createClient(sdk);
    const link = `https://shop.example/?utm_source=${"a".repeat(101)}&utm_source=second`
      + `&utm_medium=${"%F0%9F%8D%BA".repeat(100)}&utm_campaign=%20%0A`;
    sdk.setReactNativeVisitSource(client, link, { referrer: "https://SHOP.example/home" });
    log(client, "evt_log_same_site");
    sdk.setReactNativeVisitSource(client, link, { referrer: "android-app://com.example.reader" });
    log(client, "evt_log_app_referrer");
    sdk.setReactNativeVisitSource(client, "https://shop.example/?utm_source=%E0%A4%A&utm_medium=email", {
      referrer: { href: "https://news.example.org/" }
    });
    log(client, "evt_log_malformed");
    sdk.setReactNativeVisitSource(client, "https://shop.example/?utm_source=bell%07ring&utm_medium=email&utm_campaign=50%off");
    log(client, "evt_log_control");
    sdk.setReactNativeVisitSource(client, { href: "https://shop.example/?utm_source=ads" });
    log(client, "evt_log_not_text");

    assert.deepEqual(eventTags(client), [
      { utm_medium: "🍺".repeat(100) },
      { utm_medium: "🍺".repeat(100) },
      { utm_medium: "email" },
      { utm_medium: "email" },
      {}
    ]);
  });
});

test("a full tag set keeps the app tags and still sends the event", async () => {
  await withInstalledIndex(async (sdk) => {
    const appTags = Object.fromEntries(Array.from({ length: 30 }, (_, index) => [`tag_${index + 1}`, "value"]));
    const client = createClient(sdk, appTags);
    sdk.setReactNativeVisitSource(client, "https://shop.example/?utm_source=ads&utm_medium=cpc&utm_campaign=spring");
    log(client, "evt_log_full");

    assert.deepEqual(eventTags(client), [appTags]);
  });
});

test("the Linking listener records the opening link and each later link until it is removed", async () => {
  await withInstalledIndex(async (sdk) => {
    const client = createClient(sdk);
    const linking = createLinking(Promise.resolve("checkout://cart?utm_source=newsletter"));
    const remove = sdk.createReactNativeVisitSourceListener(client, linking);
    await settle();
    log(client, "evt_log_initial");
    linking.open("checkout://cart?utm_source=push");
    log(client, "evt_log_later");
    remove();
    assert.equal(linking.listenerCount(), 0);
    linking.open("checkout://cart?utm_source=removed");
    log(client, "evt_log_removed");

    // A link that arrives before the opening link resolves is newer, so it stays.
    const late = createClient(sdk);
    let resolveInitial = () => undefined;
    const slowLinking = createLinking(new Promise((resolve) => { resolveInitial = resolve; }));
    sdk.createReactNativeVisitSourceListener(late, slowLinking);
    slowLinking.open("checkout://cart?utm_source=push");
    resolveInitial("checkout://cart?utm_source=stale");
    await settle();
    log(late, "evt_log_late");

    // A listener that is removed before the opening link resolves records nothing.
    const stopped = createClient(sdk);
    let resolveStopped = () => undefined;
    sdk.createReactNativeVisitSourceListener(stopped, createLinking(new Promise((resolve) => { resolveStopped = resolve; })))();
    resolveStopped("checkout://cart?utm_source=removed");
    await settle();
    log(stopped, "evt_log_stopped");

    // A launcher start has no link, and a Linking module that fails changes nothing.
    const direct = createClient(sdk);
    sdk.createReactNativeVisitSourceListener(direct, createLinking(Promise.resolve(null)));
    sdk.createReactNativeVisitSourceListener(direct, createLinking(Promise.reject(new Error("no activity"))));
    sdk.createReactNativeVisitSourceListener(direct, {
      ...createLinking(),
      getInitialURL() {
        throw new Error("not linked");
      }
    });
    await settle();
    log(direct, "evt_log_direct");

    assert.deepEqual(eventTags(client), [
      { utm_source: "newsletter" },
      { utm_source: "push" },
      { utm_source: "push" }
    ]);
    assert.deepEqual(eventTags(late), [{ utm_source: "push" }]);
    assert.deepEqual(eventTags(stopped), [{}]);
    assert.deepEqual(eventTags(direct), [{}]);
    assert.throws(
      () => sdk.createReactNativeVisitSourceListener(client, {}),
      { code: "configuration_error" }
    );
  });
});
