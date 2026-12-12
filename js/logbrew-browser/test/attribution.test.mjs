import test from "node:test";
import assert from "node:assert/strict";
import { createMemoryStorage, loadBrowserPackage } from "./support.mjs";

const QUEUE = { flushOnCapture: false };
const TRANSPORT = { async send() { return { statusCode: 202 }; } };

function createWindow(href, referrer, sessionStorage = createMemoryStorage()) {
  const url = new URL(href);
  return {
    document: { referrer, visibilityState: "visible" },
    location: { href, pathname: url.pathname },
    navigator: { userAgent: "test" },
    sessionStorage,
    addEventListener() {},
    removeEventListener() {}
  };
}

function eventTags(context) {
  return JSON.parse(context.client.previewJson()).events.map((event) => event.attributes.context?.tags);
}

const packages = await loadBrowserPackage();

test("landing campaign parameters and referring host tag every event across a tab session", async () => {
  for (const [format, browser] of Object.entries(packages)) {
    const storage = createMemoryStorage();
    const browserWindow = createWindow(
      "https://blog.example.test/?utm_source=newsletter&utm_medium=email&utm_campaign=october&email=a%40b.test",
      "https://forum.example.org/t/gardens/4821?page=2",
      storage
    );
    const context = browser.installLogBrewBrowser({
      browserWindow,
      clientKey: "LOGBREW_BROWSER_KEY",
      flushOnCapture: false,
      transport: TRANSPORT
    });
    await browser.captureBrowserAction({ name: "signup_completed" }, context, QUEUE);
    const expected = {
      referrer_domain: "forum.example.org",
      utm_campaign: "october",
      utm_medium: "email",
      utm_source: "newsletter"
    };
    assert.deepEqual(eventTags(context), [expected, expected], format);
    const preview = context.client.previewJson();
    assert.equal(preview.includes("a@b.test"), false, format);
    assert.equal(preview.includes("gardens"), false, format);
    assert.equal(preview.includes("page=2"), false, format);

    const later = browser.installLogBrewBrowser({
      browserWindow: createWindow("https://blog.example.test/auth/register", "https://blog.example.test/", storage),
      clientKey: "LOGBREW_BROWSER_KEY",
      flushOnCapture: false,
      transport: TRANSPORT
    });
    assert.deepEqual(eventTags(later), [expected], format);
  }
});

test("direct visits, explicit app tags, and captureAttribution false respect precedence and opt-out", () => {
  for (const [format, browser] of Object.entries(packages)) {
    const direct = browser.installLogBrewBrowser({
      browserWindow: createWindow("https://blog.example.test/", ""),
      clientKey: "LOGBREW_BROWSER_KEY",
      flushOnCapture: false,
      transport: TRANSPORT
    });
    assert.deepEqual(eventTags(direct), [undefined], format);

    const tagged = browser.installLogBrewBrowser({
      browserWindow: createWindow("https://blog.example.test/?utm_source=ads", ""),
      clientKey: "LOGBREW_BROWSER_KEY",
      context: { schemaVersion: 1, tags: { utm_source: "partner", plan: "free" } },
      flushOnCapture: false,
      transport: TRANSPORT
    });
    assert.deepEqual(eventTags(tagged), [{ plan: "free", utm_source: "partner" }], format);

    const disabled = browser.installLogBrewBrowser({
      browserWindow: createWindow("https://blog.example.test/?utm_source=ads", "https://forum.example.org/"),
      captureAttribution: false,
      clientKey: "LOGBREW_BROWSER_KEY",
      flushOnCapture: false,
      transport: TRANSPORT
    });
    assert.deepEqual(eventTags(disabled), [undefined], format);
  }
});

test("googsrc separates Google AI clicks from regular search visits across a tab session", () => {
  const cases = [
    {
      href: "https://shop.example/pricing?googsrc=ai-uk",
      referrer: "https://www.google.co.uk/",
      expected: { googsrc: "ai-uk", referrer_domain: "www.google.co.uk" },
      persist: true
    },
    {
      href: "https://shop.example/pricing",
      referrer: "https://www.google.co.uk/",
      expected: { referrer_domain: "www.google.co.uk" },
      persist: false
    },
    {
      href: "https://shop.example/pricing?utm_source=x&googsrc=ai-uk",
      referrer: "https://www.google.co.uk/",
      expected: { googsrc: "ai-uk", referrer_domain: "www.google.co.uk", utm_source: "x" },
      persist: false
    },
    {
      href: `https://shop.example/pricing?googsrc=${"a".repeat(101)}`,
      referrer: "https://www.google.co.uk/",
      expected: { referrer_domain: "www.google.co.uk" },
      persist: false
    },
    {
      href: "https://shop.example/pricing?googsrc=ai%07uk",
      referrer: "https://www.google.co.uk/",
      expected: { referrer_domain: "www.google.co.uk" },
      persist: false
    },
    {
      href: "https://shop.example/pricing?googsrc=%20",
      referrer: "https://www.google.co.uk/",
      expected: { referrer_domain: "www.google.co.uk" },
      persist: false
    }
  ];

  for (const [format, browser] of Object.entries(packages)) {
    for (const entry of cases) {
      const storage = createMemoryStorage();
      const first = browser.installLogBrewBrowser({
        browserWindow: createWindow(entry.href, entry.referrer, storage),
        clientKey: "LOGBREW_BROWSER_KEY",
        flushOnCapture: false,
        transport: TRANSPORT
      });
      assert.deepEqual(eventTags(first), [entry.expected], `${format}: ${entry.href}`);

      if (entry.persist) {
        const later = browser.installLogBrewBrowser({
          browserWindow: createWindow("https://shop.example/signup", "https://shop.example/pricing", storage),
          clientKey: "LOGBREW_BROWSER_KEY",
          flushOnCapture: false,
          transport: TRANSPORT
        });
        assert.deepEqual(eventTags(later), [entry.expected], `${format}: persisted ${entry.href}`);
      }
    }

    const overridden = browser.installLogBrewBrowser({
      browserWindow: createWindow("https://shop.example/pricing?googsrc=ai-uk", "https://www.google.co.uk/"),
      clientKey: "LOGBREW_BROWSER_KEY",
      context: { schemaVersion: 1, tags: { googsrc: "custom" } },
      flushOnCapture: false,
      transport: TRANSPORT
    });
    assert.deepEqual(
      eventTags(overridden),
      [{ googsrc: "custom", referrer_domain: "www.google.co.uk" }],
      `${format}: explicit tag wins`
    );
  }
});
