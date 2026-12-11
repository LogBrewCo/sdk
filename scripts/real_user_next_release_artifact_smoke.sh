#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$repo_root/scripts/npm_locked.sh"
source "$repo_root/scripts/native_verifier.sh"
tmp_dir="$(mktemp -d)"
export PYTHONDONTWRITEBYTECODE=1
export npm_config_cache="$tmp_dir/npm-cache"
export npm_config_update_notifier=false
export npm_config_fund=false
export npm_config_audit=false

remove_tmp_dir() {
  if [[ -n "${server_pid:-}" ]]; then
    kill "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  rm -rf "$tmp_dir"
}

trap remove_tmp_dir EXIT

app_dir="$tmp_dir/next-artifact-app"
pack_dir="$tmp_dir/packs"
mkdir -p "$app_dir/app" "$app_dir/components" "$pack_dir"

sdk_pack_json="$tmp_dir/sdk-pack.json"
next_pack_json="$tmp_dir/next-pack.json"
browser_pack_json="$tmp_dir/browser-pack.json"
(
  cd "$repo_root/js/logbrew-js"
  npm pack --pack-destination "$pack_dir" --loglevel=error --json > "$sdk_pack_json"
)
(
  cd "$repo_root/js/logbrew-next"
  npm pack --pack-destination "$pack_dir" --loglevel=error --json > "$next_pack_json"
)
(
  cd "$repo_root/js/logbrew-browser"
  npm pack --pack-destination "$pack_dir" --loglevel=error --json > "$browser_pack_json"
)
sdk_tgz="$(
  python3 - "$sdk_pack_json" <<'PY'
import json
import sys
from pathlib import Path

pack = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))[0]
files = {entry["path"] for entry in pack["files"]}
for expected in {
    "release-artifacts-build.cjs",
    "release-artifacts.js",
    "release-artifacts-symbolication.js",
    "vite-release-artifacts.cjs",
    "vite-release-artifacts.js",
}:
    assert expected in files, f"missing packed SDK release-artifact file: {expected}"
print(pack["filename"])
PY
)"
next_tgz="$(
  python3 - "$next_pack_json" <<'PY'
import json
import sys
from pathlib import Path

pack = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))[0]
files = {entry["path"] for entry in pack["files"]}
for expected in {
    "release-artifacts.cjs",
    "release-artifacts.js",
    "release-artifacts.d.ts",
    "release-artifacts.d.cts",
}:
    assert expected in files, f"missing packed Next release-artifact helper: {expected}"
print(pack["filename"])
PY
)"
browser_tgz="$(
  python3 - "$browser_pack_json" <<'PY'
import json
import sys
from pathlib import Path

pack = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))[0]
files = {entry["path"] for entry in pack["files"]}
for expected in {
    "index.js",
    "index.cjs",
    "index.d.ts",
    "index.d.cts",
}:
    assert expected in files, f"missing packed browser runtime helper: {expected}"
print(pack["filename"])
PY
)"
sdk_tgz="$pack_dir/$sdk_tgz"
next_tgz="$pack_dir/$next_tgz"
browser_tgz="$pack_dir/$browser_tgz"
cp "$sdk_tgz" "$tmp_dir/logbrew-sdk.tgz"
cp "$next_tgz" "$tmp_dir/logbrew-next.tgz"
cp "$browser_tgz" "$tmp_dir/logbrew-browser.tgz"
node_tgz="$(cd "$repo_root/js/logbrew-node" && npm pack --loglevel=error --pack-destination "$pack_dir")"
cp "$pack_dir/$node_tgz" "$tmp_dir/logbrew-node.tgz"

port_file="$tmp_dir/fake-intake-port"
state_file="$tmp_dir/fake-intake-state.json"
expected_bearer="fake-next-release-artifact-auth-value"

run_native_verifier release-artifacts js-fake-intake \
  --port-file "$port_file" \
  --state-file "$state_file" \
  --expected-bearer "$expected_bearer" \
  --source-sentinel "LOGBREW_NEXT_LOCAL_SOURCE_SENTINEL_SHOULD_NOT_UPLOAD" \
  --query-placeholder "logbrew_next_cache_placeholder" \
  --hash-fragment "logbrew_next_hash_placeholder" &
server_pid=$!

for _ in $(seq 1 100); do
  if [[ -s "$port_file" ]]; then
    break
  fi
  sleep 0.05
done

if [[ ! -s "$port_file" ]]; then
  echo "fake Next.js release-artifact intake did not start" >&2
  exit 1
fi

intake_port="$(cat "$port_file")"
export LOGBREW_RELEASE_ARTIFACT_ENDPOINT="http://127.0.0.1:${intake_port}/retry-success?ignored=query#ignored"
export LOGBREW_RELEASE_ARTIFACT_TOKEN="$expected_bearer"

cat > "$app_dir/package.json" <<'JSON'
{
  "private": true,
  "type": "module",
  "scripts": {
    "build": "next build"
  }
}
JSON

cat > "$app_dir/next.config.mjs" <<'JS'
import { withLogBrewNextReleaseArtifacts } from "@logbrew/next/release-artifacts";

export default withLogBrewNextReleaseArtifacts(
  {
    turbopack: {}
  },
  {
    release: "2026.06.18-next",
    environment: "production",
    service: "checkout-next-web",
    projectId: "550e8400-e29b-41d4-a716-446655440000",
    minifiedPathPrefix: "app:///_next/static/chunks?logbrew_next_cache_placeholder=1#logbrew_next_hash_placeholder",
    manifestPath: ".next/logbrew-release-artifacts.json",
    upload: {
      endpoint: process.env.LOGBREW_RELEASE_ARTIFACT_ENDPOINT,
      maxRetries: 2,
      retryDelay: 0
    }
  }
);
JS

cat > "$app_dir/app/layout.jsx" <<'JS'
export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
JS

cat > "$app_dir/app/page.jsx" <<'JS'
import CheckoutProbe from "../components/CheckoutProbe.jsx";

export default function Page() {
  return <CheckoutProbe />;
}
JS

cat > "$app_dir/components/CheckoutProbe.jsx" <<'JS'
"use client";

// LOGBREW_NEXT_LOCAL_SOURCE_SENTINEL_SHOULD_NOT_UPLOAD
const cart = [19, 23, 42];

export default function CheckoutProbe() {
  const total = cart.reduce((sum, item) => sum + item, 0);
  if (typeof window !== "undefined") {
    window.__logbrewNextProbe = function checkoutFailureSignal() {
      throw new Error(`next checkout exploded ${total}`);
    };
  }
  return <main>checkout {total}</main>;
}
JS

(
  cd "$app_dir"
  npm_ci_locked next-release-artifact --loglevel=error
  npm_add_logbrew --loglevel=error ../logbrew-browser.tgz ../logbrew-sdk.tgz ../logbrew-next.tgz ../logbrew-node.tgz
  node --input-type=module - <<'JS'
import { withLogBrewNextReleaseArtifacts } from "@logbrew/next/release-artifacts";

if (typeof withLogBrewNextReleaseArtifacts !== "function") {
  throw new Error("expected Next release-artifact helper export");
}
JS
  node - <<'JS'
const { withLogBrewNextReleaseArtifacts, default: defaultExport } = require("@logbrew/next/release-artifacts");

if (typeof withLogBrewNextReleaseArtifacts !== "function" || defaultExport !== withLogBrewNextReleaseArtifacts) {
  throw new Error("expected CommonJS Next release-artifact helper export");
}
JS
  if ! NEXT_TELEMETRY_DISABLED=1 npm run --silent build > "$tmp_dir/next-build.log" 2>&1; then
    cat "$tmp_dir/next-build.log" >&2
    exit 1
  fi
)

grep -Fq "LogBrew release artifacts: uploaded (" "$tmp_dir/next-build.log"
if grep -Fq "$expected_bearer" "$tmp_dir/next-build.log"; then
  echo "Next build output leaked the release-artifact auth value" >&2
  exit 1
fi

chunks_dir="$app_dir/.next/static/chunks"
if [[ ! -d "$chunks_dir" ]]; then
  echo "expected Next build to emit .next/static/chunks" >&2
  exit 1
fi

js_count="$(find "$chunks_dir" -type f -name "*.js" ! -name "*.map" | wc -l | tr -d ' ')"
map_count="$(find "$chunks_dir" -type f -name "*.map" | wc -l | tr -d ' ')"
if [[ "$js_count" -lt 1 || "$map_count" -lt 1 ]]; then
  printf 'expected Next chunks and source maps, got js=%s maps=%s\n' "$js_count" "$map_count" >&2
  exit 1
fi

target_js="$(grep -R -l "next checkout exploded" "$chunks_dir" --include='*.js' | head -n 1 || true)"
if [[ -z "$target_js" ]]; then
  echo "expected Next client chunk to contain the checkout error marker" >&2
  exit 1
fi

target_plan="$tmp_dir/target-plan.json"
run_native_verifier release-artifacts js-prepare --build-dir "$chunks_dir" > "$target_plan" || true
target_map="$(python3 - "$target_plan" "$chunks_dir" "$target_js" <<'PY'
import json
import os
import sys

plan = json.load(open(sys.argv[1], encoding="utf-8"))
target = os.path.relpath(sys.argv[3], sys.argv[2])
artifact = next((item for item in plan["artifacts"] if item["path"] == target), None)
if artifact is None or "sourceMapPath" not in artifact:
    raise SystemExit(f"could not resolve target source map: {artifact and artifact['validation']['errors']}")
print(os.path.realpath(os.path.join(sys.argv[2], artifact["sourceMapPath"])))
PY
)"

# Turbopack also writes an unlinked map that embeds the Next.js polyfill source, so check app source by sentinel.
if grep -R -q "LOGBREW_NEXT_LOCAL_SOURCE_SENTINEL_SHOULD_NOT_UPLOAD" "$chunks_dir" --include='*.map'; then
  echo "raw Next source content leaked into stripped source maps" >&2
  exit 1
fi

ready_manifest="$app_dir/.next/logbrew-release-artifacts.json"
if [[ ! -f "$ready_manifest" ]]; then
  echo "expected LogBrew Next helper to write .next/logbrew-release-artifacts.json" >&2
  exit 1
fi

generated_stack_frame="$tmp_dir/next-stack-frame.txt"
python3 - "$ready_manifest" "$target_js" "$chunks_dir" > "$generated_stack_frame" <<'PY'
import json
import sys
from pathlib import Path

manifest = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
target_js = Path(sys.argv[2]).resolve()
chunks_dir = Path(sys.argv[3]).resolve()
target_rel = target_js.relative_to(chunks_dir).as_posix()
artifact = next(candidate for candidate in manifest["artifacts"] if candidate["minifiedSource"]["path"] == target_rel)
source = target_js.read_text(encoding="utf-8")
needle = "next checkout exploded"
index = source.find(needle)
if index < 0:
    raise SystemExit("expected minified Next chunk to contain the checkout error marker")
before = source[:index]
line = before.count("\n") + 1
last_newline = before.rfind("\n")
column = index - last_newline
print(f"at checkoutFailureSignal ({artifact['minifiedSource']['minifiedUrl']}:{line}:{column})")
PY

release_artifacts_cli="$app_dir/node_modules/.bin/logbrew-release-artifacts"
symbolication_report="$tmp_dir/next-symbolication-report.json"
(
  cd "$app_dir"
  if ! "$release_artifacts_cli" \
    symbolicate-js \
    --build-dir "$chunks_dir" \
    --manifest "$ready_manifest" \
    --stack-frame "$(cat "$generated_stack_frame")" \
    --source-root "$app_dir" \
    --context-lines 0 \
    > "$symbolication_report"; then
    cat "$symbolication_report" >&2
    python3 - "$target_map" <<'PY' >&2 || true
import json
import sys
from pathlib import Path

source_map = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
all_sources = list(source_map.get("sources", []))
for section in source_map.get("sections", []):
    if isinstance(section, dict) and isinstance(section.get("map"), dict):
        all_sources.extend(section["map"].get("sources", []))
sources = [source for source in all_sources if "CheckoutProbe" in str(source)]
print(json.dumps({"targetSourceMapSources": sources[:10]}, indent=2))
PY
    exit 1
  fi
)

python3 - "$ready_manifest" "$target_js" "$target_map" "$chunks_dir" "$symbolication_report" "$js_count" "$app_dir/.next/build-manifest.json" "$tmp_dir/next-build.log" <<'PY'
import json
import sys
from pathlib import Path

manifest = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
bundle_source = Path(sys.argv[2]).read_text(encoding="utf-8")
source_map = json.loads(Path(sys.argv[3]).read_text(encoding="utf-8"))
target_rel = Path(sys.argv[2]).resolve().relative_to(Path(sys.argv[4]).resolve()).as_posix()
symbolication_report = json.loads(Path(sys.argv[5]).read_text(encoding="utf-8"))
js_count = int(sys.argv[6])
serialized_manifest = json.dumps(manifest)
serialized_symbolication = json.dumps(symbolication_report)

artifact = next(candidate for candidate in manifest["artifacts"] if candidate["minifiedSource"]["path"] == target_rel)
debug_id = artifact["debugId"]

# Turbopack emits its polyfill chunk with no source map; the helper skips it and uploads every mapped chunk.
chunks_dir = Path(sys.argv[4])
skipped = manifest["skippedSources"]
polyfills = [Path(name).relative_to("static/chunks").as_posix() for name in json.loads(Path(sys.argv[7]).read_text(encoding="utf-8"))["polyfillFiles"]]
assert polyfills and set(polyfills) <= set(skipped), (polyfills, skipped)
assert all("sourceMappingURL=" not in (chunks_dir / name).read_text(encoding="utf-8") for name in skipped)
assert len(manifest["artifacts"]) + len(skipped) == js_count
for mapped_artifact in manifest["artifacts"]:
    assert mapped_artifact["sourceMap"]["hasSourcesContent"] is False
    mapped_source_map = json.loads((chunks_dir / mapped_artifact["sourceMap"]["path"]).read_text(encoding="utf-8"))
    assert "sourcesContent" not in mapped_source_map
    assert all("sourcesContent" not in section.get("map", {}) for section in mapped_source_map.get("sections", []))
mapped = len(manifest["artifacts"])
summary = f"LogBrew release artifacts: uploaded ({mapped} artifact{'s' if mapped != 1 else ''}, {len(skipped)} without a source map skipped)"
assert summary in Path(sys.argv[8]).read_text(encoding="utf-8"), summary
assert "debugId=" in bundle_source
assert source_map["debug_id"] == debug_id
assert "sourcesContent" not in source_map
assert manifest["validation"]["status"] == "ready"
assert manifest["projectId"] == "550e8400-e29b-41d4-a716-446655440000"
assert artifact["debugId"] == debug_id
assert artifact["sourceMap"]["hasSourcesContent"] is False
assert artifact["minifiedSource"]["minifiedUrl"].startswith("app:///_next/static/chunks/")
assert symbolication_report["status"] == "resolved"
assert symbolication_report["debugId"] == debug_id
assert symbolication_report["generated"]["path"] == target_rel
assert symbolication_report["original"]["source"].endswith("components/CheckoutProbe.jsx")
source_context = symbolication_report["sourceContext"]
assert source_context["source"].endswith("components/CheckoutProbe.jsx")
assert len(source_context["lines"]) == 1
assert source_context["lines"][0]["highlighted"] is True
assert "next checkout exploded" in source_context["lines"][0]["text"]
assert "logbrew_next_cache_placeholder" not in serialized_manifest
assert "logbrew_next_hash_placeholder" not in serialized_manifest
assert "LOGBREW_NEXT_LOCAL_SOURCE_SENTINEL_SHOULD_NOT_UPLOAD" not in serialized_manifest
assert "next checkout exploded" not in serialized_manifest
assert "LOGBREW_NEXT_LOCAL_SOURCE_SENTINEL_SHOULD_NOT_UPLOAD" not in serialized_symbolication
PY

runtime_issue_payload="$tmp_dir/next-runtime-issue.json"
(
  cd "$app_dir"
  node --input-type=module - \
    "$ready_manifest" \
    "$target_js" \
    "$chunks_dir" \
    "$runtime_issue_payload" \
    <<'JS'
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  createBrowserErrorEvent,
  createBrowserTraceContext,
  createLogBrewBrowserClient
} from "@logbrew/browser";

const [manifestPath, targetJsPath, chunksDir, outputPath] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const targetRel = path.relative(chunksDir, targetJsPath).split(path.sep).join("/");
const artifact = manifest.artifacts.find((candidate) => candidate.minifiedSource.path === targetRel);
if (!artifact) {
  throw new Error("expected matching Next release artifact for runtime issue proof");
}

const source = readFileSync(targetJsPath, "utf8");
const needle = "next checkout exploded";
const index = source.indexOf(needle);
if (index < 0) {
  throw new Error("expected minified Next chunk to contain the checkout error marker");
}
const before = source.slice(0, index);
const line = before.split("\n").length;
const column = index - before.lastIndexOf("\n");
const runtimePath = `/_next/static/chunks/${targetRel}`;
const runtimeUrl = `https://static.example.test${runtimePath}?logbrew_next_cache_placeholder=1#logbrew_next_hash_placeholder`;

const error = new Error("next checkout exploded 84");
error.stack = `Error: next checkout exploded 84\n    at checkoutFailureSignal (${runtimeUrl}:${line}:${column})`;
error.cause = new TypeError("next payment marker hidden-user-marker");

const traceContext = createBrowserTraceContext({
  sampled: true,
  spanId: "9999aaaabbbbcccc",
  traceId: "ffeeddccbbaa99887766554433221100"
});
const browserWindow = {
  document: { visibilityState: "visible" },
  location: {
    href: "https://app.example.test/checkout?email=hidden@example.test#payment"
  }
};
const runtimeEvent = createBrowserErrorEvent(error, browserWindow, {
  debugIdMap: {
    [artifact.minifiedSource.minifiedUrl]: artifact.debugId,
    [runtimeUrl]: artifact.debugId,
    [runtimePath]: artifact.debugId
  },
  environment: manifest.environment,
  release: manifest.release,
  runtime: "browser",
  service: manifest.service,
  traceContext
});
const client = createLogBrewBrowserClient({
  clientKey: "lbw_ingest_fake_next_browser_runtime_key",
  sdkVersion: "0.1.0"
});
client.issue(runtimeEvent.id, runtimeEvent.timestamp, runtimeEvent.attributes);
writeFileSync(outputPath, JSON.stringify({
  debugId: artifact.debugId,
  runtimePath,
  payload: JSON.parse(client.previewJson())
}));
JS
)

python3 - "$runtime_issue_payload" "$tmp_dir" <<'PY'
import json
import sys
from pathlib import Path

report = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
tmp_dir = sys.argv[2]
debug_id = report["debugId"]
runtime_path = report["runtimePath"]
payload = report["payload"]
runtime_issue = payload["events"][0]["attributes"]
serialized_runtime_issue = json.dumps(runtime_issue)

assert payload["events"][0]["type"] == "issue"
assert runtime_issue["metadata"]["releaseArtifactDebugId"] == debug_id
assert runtime_issue["metadata"]["releaseArtifactCodeFile"] == runtime_path
assert runtime_issue["metadata"]["errorFrameFile"] == runtime_path
assert runtime_issue["metadata"]["issueGroupingKey"] == f"browser.error:Error:{runtime_path}"
assert runtime_issue["metadata"]["issueGroupingSource"] == "error_type_and_frame"
assert runtime_issue["metadata"]["errorCauseCount"] == 1
assert runtime_issue["metadata"]["errorCauseTypes"] == "TypeError"
assert runtime_issue["metadata"]["errorCauseSources"] == "cause"
assert runtime_issue["metadata"]["release"] == "2026.06.18-next"
assert runtime_issue["metadata"]["environment"] == "production"
assert runtime_issue["metadata"]["service"] == "checkout-next-web"
assert runtime_issue["metadata"]["runtime"] == "browser"
assert runtime_issue["context"]["trace"] == {
    "traceId": "ffeeddccbbaa99887766554433221100",
    "spanId": "9999aaaabbbbcccc",
    "sampled": True,
}
assert "traceId" not in runtime_issue["metadata"]
assert "static.example" not in serialized_runtime_issue
assert "logbrew_next_cache_placeholder" not in serialized_runtime_issue
assert "logbrew_next_hash_placeholder" not in serialized_runtime_issue
assert "hidden@example.test" not in serialized_runtime_issue
assert "next payment marker" not in serialized_runtime_issue
assert "LOGBREW_NEXT_LOCAL_SOURCE_SENTINEL_SHOULD_NOT_UPLOAD" not in serialized_runtime_issue
assert tmp_dir not in serialized_runtime_issue
PY

python3 - "$state_file" "$tmp_dir" <<'PY'
import json
import sys
from pathlib import Path

state = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
tmp_dir = sys.argv[2]

events = state["events"]
assert [event["path"] for event in events].count("/retry-success") == 2
assert all(event["authorized"] for event in events)
assert all(event["containsManifest"] for event in events)
assert all(event["containsSourceMapPart"] for event in events)
assert all(event["containsMinifiedPart"] for event in events)
assert not any(event["containsSourceSentinel"] for event in events)
assert not any(event["containsAuthValue"] for event in events)
assert not any(event["containsQueryPlaceholder"] for event in events)
assert not any(event["containsHashFragment"] for event in events)
assert not any(event["containsTempPath"] for event in events)
assert tmp_dir not in json.dumps(state)
PY

printf '%s\n' "real-user Next.js release artifact smoke ok"
