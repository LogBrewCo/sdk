import test from "node:test";
import assert from "node:assert/strict";
import { loadBrowserPackage } from "./support.mjs";

const STORAGE_KEY = "logbrew:browser:anonymous-subject";
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_AGE_MS = 395 * DAY_MS;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const QUEUE = { flushOnCapture: false };

function createStorage() {
  const values = new Map();
  const writes = [];
  return {
    values,
    writes,
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => {
      writes.push(key);
      values.set(key, String(value));
    }
  };
}

function createWindow(localStorage = createStorage()) {
  const browserWindow = {
    document: { referrer: "", visibilityState: "visible" },
    location: { href: "https://shop.example.test/", pathname: "/" },
    navigator: { userAgent: "test" },
    sessionStorage: createStorage(),
    addEventListener() {},
    removeEventListener() {}
  };
  Object.defineProperty(browserWindow, "localStorage", { configurable: true, get: () => localStorage });
  return browserWindow;
}

function visit(browser, browserWindow, options = {}) {
  return browser.installLogBrewBrowser({
    browserWindow,
    capturePageViews: false,
    clientKey: "LOGBREW_BROWSER_KEY",
    flushOnCapture: false,
    transport: { async send() { return { statusCode: 202 }; } },
    ...options
  });
}

async function subjects(browser, context, count = 1) {
  for (let index = 0; index < count; index += 1) {
    await browser.captureBrowserAction({ name: `step_${index}` }, context, QUEUE);
  }
  return JSON.parse(context.client.previewJson()).events.map((event) => event.attributes.context?.subject);
}

function storedRecord(storage) {
  return JSON.parse(storage.values.get(STORAGE_KEY));
}

const packages = await loadBrowserPackage();

test("without the option no ID is stored or sent", async () => {
  for (const [format, browser] of Object.entries(packages)) {
    const storage = createStorage();
    const context = visit(browser, createWindow(storage));
    assert.deepEqual(await subjects(browser, context), [undefined], format);
    assert.deepEqual(storage.writes, [], format);
  }
});

test("with the option every event of two visits carries one stored ID", async () => {
  for (const [format, browser] of Object.entries(packages)) {
    const storage = createStorage();
    const before = Date.now();
    const first = await subjects(browser, visit(browser, createWindow(storage), { anonymousSubject: true }), 2);
    const second = await subjects(browser, visit(browser, createWindow(storage), { anonymousSubject: true }), 2);
    const [subject] = first;
    assert.match(subject.id, UUID, format);
    assert.equal(subject.kind, "anonymous", format);
    assert.deepEqual([...first, ...second], [subject, subject, subject, subject], format);
    const record = storedRecord(storage);
    assert.equal(record.id, subject.id, format);
    assert.ok(record.createdAt >= before && record.createdAt <= Date.now(), format);
    assert.equal(record.expiresAt, record.createdAt + MAX_AGE_MS, format);
  }
});

test("expired, over-limit, and malformed stored anonymous IDs are replaced", async () => {
  for (const [format, browser] of Object.entries(packages)) {
    const expired = { version: 1, id: "00000000-0000-4000-8000-000000000000", createdAt: Date.now() - MAX_AGE_MS - 1, expiresAt: Date.now() - 1 };
    const longLived = { version: 1, id: "00000000-0000-4000-8000-000000000001", createdAt: Date.now(), expiresAt: Date.now() + MAX_AGE_MS };
    const cases = [
      { expectedAgeMs: MAX_AGE_MS, oldId: expired.id, options: { anonymousSubject: true }, raw: JSON.stringify(expired) },
      { expectedAgeMs: 30 * DAY_MS, oldId: longLived.id, options: { anonymousSubject: { maxAgeDays: 30 } }, raw: JSON.stringify(longLived) },
      { expectedAgeMs: MAX_AGE_MS, options: { anonymousSubject: true }, raw: "not json" },
      { expectedAgeMs: MAX_AGE_MS, options: { anonymousSubject: true }, raw: "{}" },
      { expectedAgeMs: MAX_AGE_MS, options: { anonymousSubject: true }, raw: JSON.stringify({ version: 1, id: "", createdAt: 0, expiresAt: Date.now() + DAY_MS }) }
    ];
    for (const entry of cases) {
      const storage = createStorage();
      storage.values.set(STORAGE_KEY, entry.raw);
      const [subject] = await subjects(browser, visit(browser, createWindow(storage), entry.options));
      if (entry.oldId !== undefined) {
        assert.notEqual(subject.id, entry.oldId, format);
      }
      assert.match(subject.id, UUID, format);
      const record = storedRecord(storage);
      assert.equal(record.id, subject.id, format);
      assert.equal(record.expiresAt - record.createdAt, entry.expectedAgeMs, format);
    }
  }
});

test("enable, reset, and disable control the stored anonymous ID lifecycle", async () => {
  for (const [format, browser] of Object.entries(packages)) {
    const storage = createStorage();
    const context = visit(browser, createWindow(storage));
    context.anonymousSubject.enable();
    await browser.captureBrowserAction({ name: "consent_given" }, context, QUEUE);
    const firstStoredId = storedRecord(storage).id;
    context.anonymousSubject.reset();
    assert.equal(storage.values.has(STORAGE_KEY), false, format);
    await browser.captureBrowserAction({ name: "after_reset" }, context, QUEUE);
    const resetStoredId = storedRecord(storage).id;
    context.anonymousSubject.disable();
    assert.equal(storage.values.has(STORAGE_KEY), false, format);
    await browser.captureBrowserAction({ name: "consent_withdrawn" }, context, QUEUE);

    const [given, afterReset, withdrawn] = JSON.parse(context.client.previewJson())
      .events.map((event) => event.attributes.context?.subject);
    assert.equal(given.kind, "anonymous", format);
    assert.equal(given.id, firstStoredId, format);
    assert.equal(afterReset.kind, "anonymous", format);
    assert.equal(afterReset.id, resetStoredId, format);
    assert.notEqual(afterReset.id, given.id, format);
    assert.equal(withdrawn, undefined, format);
    assert.equal(storage.values.has(STORAGE_KEY), false, format);
  }
});

test("a subject the app sets wins over the anonymous ID", async () => {
  for (const [format, browser] of Object.entries(packages)) {
    const storage = createStorage();
    const userSubject = { id: "user_42", kind: "user" };
    const clientWide = visit(browser, createWindow(storage), {
      anonymousSubject: true,
      context: { schemaVersion: 1, subject: userSubject }
    });
    assert.deepEqual(await subjects(browser, clientWide), [userSubject], format);

    const perEvent = visit(browser, createWindow(storage), { anonymousSubject: true });
    perEvent.client.action("act_signed_in", new Date().toISOString(), {
      context: { schemaVersion: 1, subject: userSubject },
      name: "signed_in",
      status: "success"
    });
    const [eventSubject] = JSON.parse(perEvent.client.previewJson()).events.map((event) => event.attributes.context?.subject);
    assert.deepEqual(eventSubject, userSubject, format);
  }
});

test("when storage throws the ID lasts for the page only", async () => {
  for (const [format, browser] of Object.entries(packages)) {
    const blocked = createWindow();
    Object.defineProperty(blocked, "localStorage", { get: () => { throw new Error("SecurityError"); } });
    const first = await subjects(browser, visit(browser, blocked, { anonymousSubject: true }), 2);
    const second = await subjects(browser, visit(browser, blocked, { anonymousSubject: true }));
    assert.match(first[0].id, UUID, format);
    assert.deepEqual(first[1], first[0], format);
    assert.notEqual(second[0].id, first[0].id, format);

    const full = createStorage();
    full.setItem = () => { throw new Error("QuotaExceededError"); };
    const page = await subjects(browser, visit(browser, createWindow(full), { anonymousSubject: true }), 2);
    assert.deepEqual(page[1], page[0], format);
  }
});

test("pages without randomUUID build the ID from getRandomValues", async () => {
  for (const [format, browser] of Object.entries(packages)) {
    const insecure = createWindow();
    insecure.crypto = { getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes) };
    const [subject] = await subjects(browser, visit(browser, insecure, { anonymousSubject: true }));
    assert.match(subject.id, UUID, format);

    const storage = createStorage();
    const noRandom = createWindow(storage);
    noRandom.crypto = {};
    assert.deepEqual(await subjects(browser, visit(browser, noRandom, { anonymousSubject: true })), [undefined], format);
    assert.deepEqual(storage.writes, [], format);
  }
});

test("maxAgeDays must be a whole number from 1 to 395", () => {
  for (const [, browser] of Object.entries(packages)) {
    for (const anonymousSubject of [{ maxAgeDays: 0 }, { maxAgeDays: 396 }, { maxAgeDays: 1.5 }, "yes", []]) {
      assert.throws(() => visit(browser, createWindow(), { anonymousSubject }), { code: "configuration_error" });
    }
    assert.throws(
      () => visit(browser, createWindow(), { anonymousSubject: true, client: visit(browser, createWindow()).client }),
      { code: "configuration_error" }
    );
  }
});
