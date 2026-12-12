import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { createLogBrewNodeClient } from "@logbrew/node";

const KEY_VARIABLES = ["LOGBREW_SERVER_API_KEY", "LOGBREW_API_KEY"];

function setKeyVariables(t, values) {
  const assign = (entries) => {
    for (const name of KEY_VARIABLES) {
      if (entries[name] === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = entries[name];
      }
    }
  };
  const previous = Object.fromEntries(KEY_VARIABLES.map((name) => [name, process.env[name]]));
  assign(values);
  t.after(() => assign(previous));
}

// Sends 1 log to a loopback ingest server that returns 202.
async function sendFirstEvent(t, keys) {
  const authorizations = [];
  const server = createServer((request, response) => {
    authorizations.push(request.headers.authorization);
    request.resume().on("end", () => response.writeHead(202).end());
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const client = createLogBrewNodeClient({
    ...keys,
    automaticDelivery: false,
    endpoint: `http://127.0.0.1:${server.address().port}/v1/events`,
    maxRetries: 0
  });
  client.log("evt_server_api_key", "2026-12-12T10:00:00Z", { message: "first event", level: "info" });
  const { statusCode } = await client.flush();
  return { authorizations, statusCode };
}

test("a client without a key sends with the trimmed LOGBREW_SERVER_API_KEY", async (t) => {
  setKeyVariables(t, { LOGBREW_SERVER_API_KEY: " env-server-key\n" });
  assert.deepEqual(await sendFirstEvent(t, {}), { authorizations: ["Bearer env-server-key"], statusCode: 202 });
});

test("a key in code wins over LOGBREW_SERVER_API_KEY, and a blank one does not", async (t) => {
  setKeyVariables(t, { LOGBREW_SERVER_API_KEY: "env-server-key" });
  assert.deepEqual(await sendFirstEvent(t, { serverApiKey: "code-key" }), { authorizations: ["Bearer code-key"], statusCode: 202 });
  assert.deepEqual(await sendFirstEvent(t, { serverApiKey: " ", apiKey: "" }), { authorizations: ["Bearer env-server-key"], statusCode: 202 });
});

test("a client without any key reports a configuration error that names LOGBREW_SERVER_API_KEY", (t) => {
  setKeyVariables(t, { LOGBREW_SERVER_API_KEY: " \n" });
  assert.throws(() => createLogBrewNodeClient({ automaticDelivery: false }), (error) => (
    error.code === "configuration_error" && error.message.includes("LOGBREW_SERVER_API_KEY")
  ));
});
