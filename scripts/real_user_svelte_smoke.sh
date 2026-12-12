#!/usr/bin/env bash
set -Eeuo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$repo_root/scripts/npm_locked.sh"
source "$repo_root/scripts/native_verifier.sh"
sdk_package_version="$(bun -p "require('${repo_root}/js/logbrew-js/package.json').version")"
svelte_package_version="$(bun -p "require('${repo_root}/js/logbrew-svelte/package.json').version")"
tmp_dir="$(mktemp -d)"

remove_tmp_dir() {
  rm -rf "$tmp_dir"
}

trap remove_tmp_dir EXIT

pack_filename() {
  node -e 'const fs=require("node:fs"); process.stdout.write(JSON.parse(fs.readFileSync(process.argv[1], "utf8"))[0].filename)' "$1"
}

core_pack_json="$tmp_dir/core-pack.json"
browser_pack_json="$tmp_dir/browser-pack.json"
svelte_pack_json="$tmp_dir/svelte-pack.json"
(cd "$repo_root/js/logbrew-js" && npm pack --json --pack-destination "$tmp_dir") > "$core_pack_json"
(cd "$repo_root/js/logbrew-browser" && npm pack --json --pack-destination "$tmp_dir") > "$browser_pack_json"
(cd "$repo_root/js/logbrew-svelte" && npm pack --json --pack-destination "$tmp_dir") > "$svelte_pack_json"

core_tgz="$tmp_dir/$(pack_filename "$core_pack_json")"
browser_tgz="$tmp_dir/$(pack_filename "$browser_pack_json")"
svelte_tgz="$tmp_dir/$(pack_filename "$svelte_pack_json")"
test -f "$core_tgz"
test -f "$browser_tgz"
test -f "$svelte_tgz"

tar -tzf "$svelte_tgz" > "$tmp_dir/svelte-tarball.txt"
npm_refuse_child_process "$svelte_tgz"
for packaged_file in README.md index.js index.cjs index.d.ts index.d.cts capture.js capture.cjs sveltekit.js sveltekit.cjs examples/index.mjs examples/package.json examples/readme-example.mjs examples/real-user-smoke.mjs examples/support.mjs; do
  grep -q "^package/$packaged_file$" "$tmp_dir/svelte-tarball.txt"
done
tar -xOf "$svelte_tgz" package/README.md > "$tmp_dir/svelte-readme.md"
grep -q 'npm install @logbrew/sdk @logbrew/browser @logbrew/svelte svelte' "$tmp_dir/svelte-readme.md"
grep -q 'pnpm add @logbrew/sdk @logbrew/browser @logbrew/svelte svelte' "$tmp_dir/svelte-readme.md"
grep -q 'LOGBREW_BROWSER_KEY' "$tmp_dir/svelte-readme.md"
grep -q 'LOGBREW_SERVER_API_KEY' "$tmp_dir/svelte-readme.md"
grep -q 'createTraceparentFetch' "$tmp_dir/svelte-readme.md"
grep -q 'createSvelteTraceparent' "$tmp_dir/svelte-readme.md"
grep -q 'tracePropagationTargets' "$tmp_dir/svelte-readme.md"
grep -q 'setLogBrewContext' "$tmp_dir/svelte-readme.md"
grep -q 'useLogBrew' "$tmp_dir/svelte-readme.md"
grep -q 'captureSvelteError' "$tmp_dir/svelte-readme.md"
grep -q 'createLogBrewSvelteKitHooks' "$tmp_dir/svelte-readme.md"
grep -q 'service: { name: "storefront-browser" }' "$tmp_dir/svelte-readme.md"
grep -q 'deployment: { environment: "production", release: "web@1.4.0" }' "$tmp_dir/svelte-readme.md"

app_dir="$tmp_dir/svelte-smoke-app"
mkdir -p "$app_dir"
cd "$app_dir"
npm init -y >/dev/null
npm pkg set type=module >/dev/null
locked_versions="$(npm_locked_versions svelte svelte)"
read -r svelte_version <<<"$locked_versions"
npm_ci_locked svelte >/dev/null
npm_add_logbrew \
  "$core_tgz" \
  "$browser_tgz" \
  "$svelte_tgz" >/dev/null

grep -q '"@logbrew/sdk": "file:' package.json
grep -q '"@logbrew/browser": "file:' package.json
grep -q '"@logbrew/svelte": "file:' package.json
grep -q '"svelte":' package.json
grep -q '"@logbrew/browser"' package-lock.json
grep -q '"@logbrew/svelte"' package-lock.json
grep -q '"@logbrew/sdk"' package-lock.json
npm ls @logbrew/browser @logbrew/sdk @logbrew/svelte svelte >/dev/null
npm explain @logbrew/svelte > "$tmp_dir/npm-explain-svelte.txt"
grep -q "@logbrew/svelte@${svelte_package_version}" "$tmp_dir/npm-explain-svelte.txt"
npm list --depth=0 > "$tmp_dir/npm-list-depth0.txt"
grep -q "@logbrew/svelte@${svelte_package_version}" "$tmp_dir/npm-list-depth0.txt"
grep -q "@logbrew/sdk@${sdk_package_version}" "$tmp_dir/npm-list-depth0.txt"
npm list --json --depth=0 > "$tmp_dir/npm-list-depth0.json"
python3 - "$tmp_dir/npm-list-depth0.json" <<'PY'
import json
import sys
from pathlib import Path

payload = json.loads(Path(sys.argv[1]).read_text())
deps = payload.get("dependencies", {})
for name in ("@logbrew/browser", "@logbrew/svelte", "@logbrew/sdk", "svelte"):
    if name not in deps:
        raise SystemExit(f"missing npm dependency entry: {name}")
PY

node node_modules/@logbrew/svelte/examples/index.mjs --help > "$tmp_dir/launcher-help.txt"
grep -q 'readme-example' "$tmp_dir/launcher-help.txt"
grep -q 'real-user-smoke' "$tmp_dir/launcher-help.txt"
node node_modules/@logbrew/svelte/examples/index.mjs --list > "$tmp_dir/launcher-list.txt"
grep -q 'readme-example ->' "$tmp_dir/launcher-list.txt"
grep -q 'real-user-smoke ->' "$tmp_dir/launcher-list.txt"

node node_modules/@logbrew/svelte/examples/index.mjs readme-example > "$tmp_dir/readme.stdout.json" 2> "$tmp_dir/readme.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/readme.stdout.json" >/dev/null
python3 "$repo_root/scripts/check_sdk_parity.py" "$repo_root/fixtures/valid-batch.json" "$tmp_dir/readme.stdout.json" >/dev/null
grep -q '"ok":true' "$tmp_dir/readme.stderr.json"
grep -q '"rendered":true' "$tmp_dir/readme.stderr.json"

node node_modules/@logbrew/svelte/examples/index.mjs real-user-smoke > "$tmp_dir/smoke.stdout.json" 2> "$tmp_dir/smoke.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/smoke.stdout.json" >/dev/null
python3 "$repo_root/scripts/check_sdk_parity.py" "$repo_root/fixtures/valid-batch.json" "$tmp_dir/smoke.stdout.json" >/dev/null
grep -q '"ok":true' "$tmp_dir/smoke.stderr.json"
grep -q '"attempts":2' "$tmp_dir/smoke.stderr.json"
grep -q '"defaultDelivery":1' "$tmp_dir/smoke.stderr.json"
grep -q '"issueEvidence":' "$tmp_dir/smoke.stderr.json"
grep -q '"missingContextFailed":true' "$tmp_dir/smoke.stderr.json"
grep -q '"propagatedTraceparent":"00-0102030405060708090a0b0c0d0e0f10-0102030405060708-01"' "$tmp_dir/smoke.stderr.json"
grep -q '"rendered":true' "$tmp_dir/smoke.stderr.json"

npm --prefix node_modules/@logbrew/svelte/examples --silent run list > "$tmp_dir/npm-helper-list.txt"
grep -q 'real-user-smoke ->' "$tmp_dir/npm-helper-list.txt"
npm --prefix node_modules/@logbrew/svelte/examples --silent run help > "$tmp_dir/npm-helper-help.txt"
grep -q 'npm --prefix node_modules/@logbrew/svelte/examples run real-user-smoke' "$tmp_dir/npm-helper-help.txt"
npm --prefix node_modules/@logbrew/svelte/examples --silent run readme-example > "$tmp_dir/npm-readme.stdout.json" 2> "$tmp_dir/npm-readme.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/npm-readme.stdout.json" >/dev/null
npm --prefix node_modules/@logbrew/svelte/examples --silent run real-user-smoke > "$tmp_dir/npm-smoke.stdout.json" 2> "$tmp_dir/npm-smoke.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/npm-smoke.stdout.json" >/dev/null
grep -q '"propagatedTraceparent":"00-0102030405060708090a0b0c0d0e0f10-0102030405060708-01"' "$tmp_dir/npm-smoke.stderr.json"

cat > consumer.ts <<'EOF'
import { RecordingTransport } from "@logbrew/sdk";
import {
  captureSvelteError,
  createLogBrewSvelteClient,
  createLogBrewSvelteContext,
  createLogBrewSvelteKitHooks,
  createSvelteErrorEvent,
  createSvelteTraceparent,
  createSvelteViewEvent,
  createTraceparentFetch,
  shouldPropagateTraceparent,
  type LogBrewSvelteContext,
  type TracePropagationTarget
} from "@logbrew/svelte";

const client = createLogBrewSvelteClient({
  clientKey: "LOGBREW_CLIENT_KEY",
  sdkName: "typed-svelte-smoke",
  sdkVersion: "0.1.0"
});
const traceTargets: TracePropagationTarget[] = ["https://api.example.test/", /^\/api\//u];
const tracedFetch = createTraceparentFetch({
  fetchImpl: async (_input: RequestInfo | URL, _init?: RequestInit): Promise<Response> => new Response(null, { status: 204 }),
  traceparentFactory: () => createSvelteTraceparent({
    randomValues: (length: number) => new Uint8Array(length).fill(7)
  }),
  tracePropagationTargets: traceTargets
});
if (!shouldPropagateTraceparent("https://api.example.test/ping", traceTargets)) {
  throw new Error("expected typed trace target to match");
}
if (shouldPropagateTraceparent("https://api.example.test.evil.test/ping", ["https://api.example.test"])) {
  throw new Error("lookalike origin must not receive traceparent");
}
if (!shouldPropagateTraceparent("https://api.example.test/v1/orders", ["https://api.example.test/v1"])) {
  throw new Error("expected same-origin path prefix to match trace propagation target");
}
if (shouldPropagateTraceparent("https://api.example.test/v10/orders", ["https://api.example.test/v1"])) {
  throw new Error("path prefix must respect segment boundaries");
}
void tracedFetch("/api/typed");
const context: LogBrewSvelteContext = createLogBrewSvelteContext({
  client,
  transport: RecordingTransport.alwaysAccept()
});
const hooks = createLogBrewSvelteKitHooks(context);
void hooks.handle({
  event: { request: { method: "GET" }, route: { id: "/typed" } },
  resolve: async () => ({ status: 200 })
});
void hooks.handleError({
  error: new Error("typed hook failure"),
  event: { request: { method: "GET" }, route: { id: "/typed" } },
  status: 500
});
const view = createSvelteViewEvent("TypedSvelte", {
  path: "/typed"
});
client.log(view.id, view.timestamp, view.attributes);
const event = createSvelteErrorEvent(new Error("typed failure"), {
  component: "TypedSvelte"
});
void captureSvelteError(new Error(event.attributes.message), context, {
  component: "TypedSvelte"
});
void context.flush();
EOF
cat > tsconfig.json <<'EOF'
{
  "compilerOptions": {
    "module": "NodeNext",
    "moduleResolution": "NodeNext",
    "target": "ES2022",
    "strict": true,
    "skipLibCheck": false,
    "noEmit": true
  },
  "include": ["consumer.ts"]
}
EOF
npx tsc --project tsconfig.json

node - <<'NODE'
const {
  createLogBrewSvelteClient,
  createLogBrewSvelteContext,
  createLogBrewSvelteKitHooks,
  createSvelteTraceparent,
  createSvelteViewEvent,
  createTraceparentFetch,
  LOG_BREW_SVELTE_KEY
} = require("@logbrew/svelte");
const { RecordingTransport } = require("@logbrew/sdk");
const client = createLogBrewSvelteClient({
  clientKey: "LOGBREW_CLIENT_KEY",
  sdkName: "cjs-svelte-smoke",
  sdkVersion: "0.1.0"
});
const context = createLogBrewSvelteContext({
  client,
  transport: RecordingTransport.alwaysAccept()
});
const event = createSvelteViewEvent("CommonJS", { path: "/cjs" });
const traceparent = createSvelteTraceparent({
  randomValues: (length) => new Uint8Array(length).fill(1)
});
if (!LOG_BREW_SVELTE_KEY || event.attributes.logger !== "svelte" || context.client !== client || typeof createLogBrewSvelteKitHooks !== "function" || typeof createTraceparentFetch !== "function" || !traceparent.startsWith("00-")) {
  throw new Error("CommonJS Svelte entry failed");
}
NODE

node - <<'NODE'
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createServer } = require("node:http");
const { createFetchTransport } = require("@logbrew/browser");
const { createLogBrewSvelteContext, createSvelteViewEvent } = require("@logbrew/svelte");

async function send(options) {
  const authorizations = [];
  const ingest = createServer((request, response) => {
    authorizations.push(request.headers.authorization);
    response.writeHead(202).end();
  }).listen(0, "127.0.0.1");
  await once(ingest, "listening");
  const endpoint = `http://127.0.0.1:${ingest.address().port}/v1/events`;
  const context = createLogBrewSvelteContext({ ...options, transport: createFetchTransport({ endpoint }) });
  const view = createSvelteViewEvent("ServerKey", { path: "/server-key" });
  context.client.log(view.id, view.timestamp, view.attributes);
  const response = await context.flush();
  ingest.close();
  return [response.statusCode, authorizations];
}

(async () => {
  process.env.LOGBREW_SERVER_API_KEY = " svelte-server-key\n";
  process.env.LOGBREW_CLIENT_KEY = "svelte-client-key";
  assert.deepEqual(await send({}), [202, ["Bearer svelte-server-key"]]);
  assert.deepEqual(await send({ serverApiKey: "svelte-code-key" }), [202, ["Bearer svelte-code-key"]]);
  delete process.env.LOGBREW_SERVER_API_KEY;
  delete process.env.LOGBREW_CLIENT_KEY;
  assert.throws(() => createLogBrewSvelteContext({}), (error) => (
    error.code === "configuration_error" && error.message.includes("LOGBREW_SERVER_API_KEY")
  ));
})();
NODE

echo "svelte real-user smoke passed with svelte@$svelte_version"
