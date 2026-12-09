import test from "node:test";
import assert from "node:assert/strict";
import { loadBrowserPackage } from "./support.mjs";

const modules = await loadBrowserPackage();

function createWindow() {
  return {
    console: { debug() {}, error() {}, info() {}, log() {}, warn() {} },
    location: { href: "https://shop.example.test/cart", pathname: "/cart" },
    navigator: { userAgent: "test" },
    addEventListener() {},
    removeEventListener() {}
  };
}

async function sentIssue({ captureBrowserError, installLogBrewBrowser }, stack) {
  const context = installLogBrewBrowser({
    browserWindow: createWindow(),
    clientKey: "LOGBREW_BROWSER_KEY",
    flushOnCapture: false,
    transport: { async send() { return { statusCode: 202 }; } }
  });
  const error = new TypeError("Cannot read properties of undefined (reading 'id')");
  error.stack = stack;
  await captureBrowserError(error, context, { flushOnCapture: false });
  return JSON.parse(context.client.previewJson()).events.find((event) => event.type === "issue");
}

const extensionStacks = [
  {
    frame: "chrome-extension://abcdefghijklmnopabcdefghijklmnop/200.js",
    stack: [
      "TypeError: Cannot read properties of undefined (reading 'id')",
      "    at readId (chrome-extension://abcdefghijklmnopabcdefghijklmnop/200.js:1:2345)"
    ].join("\n")
  },
  {
    frame: "moz-extension://11111111-2222-4333-8444-555555555555/200.js",
    stack: "readId@moz-extension://11111111-2222-4333-8444-555555555555/200.js:1:2345"
  }
];

test("errors thrown by browser extension scripts keep the extension URL in the sent frame", async () => {
  for (const [format, browserPackage] of Object.entries(modules)) {
    for (const { frame, stack } of extensionStacks) {
      const issue = await sentIssue(browserPackage, stack);
      assert.equal(issue.attributes.stackFrames[0].filename, frame, `${format} stack frame`);
      assert.equal(issue.attributes.metadata.errorFrameFile, frame, `${format} error frame file`);
      assert.equal(issue.attributes.metadata.issueGroupingKey, `browser.error:TypeError:${frame}`, `${format} grouping key`);
    }
  }
});

test("errors thrown by page scripts keep only the script path", async () => {
  for (const [format, browserPackage] of Object.entries(modules)) {
    const issue = await sentIssue(browserPackage, [
      "TypeError: Cannot read properties of undefined (reading 'id')",
      "    at readId (https://shop.example.test/assets/app.js?v=3#top:4:5)",
      "    at load (/home/example/site/vendor.js:6:7)"
    ].join("\n"));
    assert.deepEqual(
      issue.attributes.stackFrames.map((frame) => frame.filename),
      ["/assets/app.js", "vendor.js"],
      `${format} stack frames`
    );
  }
});
