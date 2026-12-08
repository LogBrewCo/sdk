import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { RecordingTransport } from "@logbrew/sdk";
import { createLogBrewNodeClient, withLogBrewHttpHandler } from "@logbrew/node";

const CAMPAIGN = "/signup?utm_source=newsletter&utm_medium=email&utm_campaign=spring&session=private-value";
const SOURCE_TAGS = { referrer_domain: "forum.example.org", utm_campaign: "spring", utm_medium: "email", utm_source: "newsletter" };

async function requestSpans(t, requests) {
  const client = createLogBrewNodeClient({ serverApiKey: "LOGBREW_SERVER_API_KEY", automaticDelivery: false });
  const transport = RecordingTransport.alwaysAccept();
  const flushes = new EventTarget();
  const server = createServer(withLogBrewHttpHandler((_req, res) => {
    res.end("ok");
  }, { client, transport, onFlush: () => flushes.dispatchEvent(new Event("flushed")) }));
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  for (const [path, referer] of requests) {
    const flushed = once(flushes, "flushed");
    await (await fetch(`${origin}${path}`, { headers: referer === undefined ? {} : { referer: referer.replace("{origin}", origin) } })).text();
    await flushed;
  }
  const bodies = transport.sentBodies.join("\n");
  const spans = transport.sentBodies.flatMap((body) => JSON.parse(body).events.filter(({ type }) => type === "span"));
  return { bodies, tags: spans.map((span) => span.attributes.context?.tags) };
}

test("a request span carries the campaign values and the outside referring host only", { timeout: 10_000 }, async (t) => {
  const { bodies, tags } = await requestSpans(t, [[CAMPAIGN, "https://forum.example.org/thread/42?ref=private-value"]]);

  assert.deepEqual(tags, [SOURCE_TAGS]);
  assert.equal(bodies.includes("private-value"), false);
  assert.equal(bodies.includes("thread"), false);
});

test("a request without a campaign, from its own site, or with long values carries no source tags", { timeout: 10_000 }, async (t) => {
  const { tags } = await requestSpans(t, [
    ["/signup", undefined],
    ["/signup?utm_source=", "{origin}/pricing"],
    [`/signup?utm_source=${"a".repeat(101)}`, `https://${"b".repeat(101)}.example.org/`]
  ]);

  assert.deepEqual(tags, [undefined, undefined, undefined]);
});
