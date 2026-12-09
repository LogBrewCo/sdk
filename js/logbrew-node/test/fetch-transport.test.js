import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { createNodeFetchTransport } from "../index.js";

test("429 responses parse Retry-After headers and bounded rate-limit codes", async (t) => {
  const date = new Date(Date.now() + 120_000).toUTCString();
  assert.match(date, /GMT$/u);
  const replies = [
    {
      headers: { "Retry-After": "30" },
      body: JSON.stringify({ code: "rate_limited" }),
      verify(response) {
        assert.deepEqual(response, { statusCode: 429, attempts: 1, retryAfterMs: 30_000, errorCode: "rate_limited" });
      }
    },
    {
      headers: { "Retry-After": date },
      body: "",
      verify(response) {
        assert.ok(response.retryAfterMs > 110_000 && response.retryAfterMs <= 120_000);
        assert.equal(Object.hasOwn(response, "errorCode"), false);
      }
    },
    {
      headers: { "Retry-After": "soon" },
      body: JSON.stringify({ code: "usage_limit_exceeded" }),
      verify(response) {
        assert.deepEqual(response, { statusCode: 429, attempts: 1, errorCode: "usage_limit_exceeded" });
      }
    },
    {
      headers: {},
      body: JSON.stringify({ code: "rate_limited", pad: "x".repeat(5000) }),
      verify(response) {
        assert.deepEqual(response, { statusCode: 429, attempts: 1 });
      }
    },
    {
      headers: {},
      body: JSON.stringify({ code: "private detail" }),
      verify(response) {
        assert.deepEqual(response, { statusCode: 429, attempts: 1 });
      }
    }
  ];
  let index = 0;
  const server = createServer((req, res) => {
    const reply = replies[index];
    index += 1;
    req.resume();
    req.on("end", () => {
      res.writeHead(429, { "content-type": "application/json", ...reply.headers });
      res.end(reply.body);
    });
  });
  await new Promise((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
  }));
  const transport = createNodeFetchTransport({ endpoint: `http://127.0.0.1:${server.address().port}/v1/events` });

  for (const reply of replies) {
    reply.verify(await transport.send("lb_test_key", "{}"));
  }
});
