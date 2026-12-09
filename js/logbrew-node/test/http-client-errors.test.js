import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { withLogBrewHttpHandler } from "@logbrew/node";

function statusError(message, fields) {
  return Object.assign(new Error(message), fields);
}

async function serve(t, handler, options = {}) {
  const batches = [];
  let resolveFlushed;
  const flushed = new Promise((resolve) => { resolveFlushed = resolve; });
  const server = createServer(withLogBrewHttpHandler(handler, {
    serverApiKey: "LOGBREW_SERVER_API_KEY",
    transport: {
      async send(_key, body) {
        batches.push(JSON.parse(body));
        return { statusCode: 202 };
      }
    },
    onFlush() { resolveFlushed(); },
    ...options
  }));
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const response = await fetch(`http://127.0.0.1:${server.address().port}/items/42`);
  const text = await response.text();
  await flushed;
  const events = batches.flatMap(({ events: captured }) => captured);
  return { events, status: response.status, text };
}

function issues(events) {
  return events.filter(({ type }) => type === "issue");
}

function requestStatus(events) {
  const span = events.find(({ type }) => type === "span");
  assert.ok(span, "the request span was recorded");
  return span.attributes.metadata.statusCode;
}

test("HTTP handler leaves default 4xx errors on the request span and reports 5xx, statusless, and opted-in 4xx errors", async (t) => {
  const cases = [
    {
      handler: () => { throw statusError("item not found", { statusCode: 404 }); },
      options: {},
      expectedIssues: 0,
      expectedStatus: 404,
      expectedText: "Not Found",
      expectedSpanStatus: 404
    },
    {
      handler: async () => {
        await Promise.resolve();
        throw statusError("name is required", { status: 400 });
      },
      options: {
        onError(error, { res }) {
          res.statusCode = error.status;
          res.end("bad request");
        }
      },
      expectedIssues: 0,
      expectedStatus: 400,
      expectedSpanStatus: 400
    },
    {
      handler: () => { throw statusError("item not found", { statusCode: 404 }); },
      options: { captureClientErrors: true },
      expectedIssues: 1,
      expectedMessage: "item not found",
      expectedStatus: 404
    },
    {
      handler: () => { throw statusError("database offline", { statusCode: 503 }); },
      options: {},
      expectedIssues: 1,
      expectedMessage: "database offline",
      expectedStatus: 500
    },
    {
      handler: () => { throw new Error("unexpected"); },
      options: {},
      expectedIssues: 1,
      expectedMessage: "unexpected",
      expectedStatus: 500
    }
  ];

  for (const scenario of cases) {
    const { events, status, text } = await serve(t, scenario.handler, scenario.options);

    assert.equal(issues(events).length, scenario.expectedIssues);
    assert.equal(status, scenario.expectedStatus);
    if (scenario.expectedText !== undefined) {
      assert.equal(text, scenario.expectedText);
    }
    if (scenario.expectedSpanStatus !== undefined) {
      assert.equal(requestStatus(events), scenario.expectedSpanStatus);
    }
    if (scenario.expectedMessage !== undefined) {
      assert.equal(issues(events)[0].attributes.message, scenario.expectedMessage);
    }
  }
});
