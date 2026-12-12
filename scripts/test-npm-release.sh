#!/usr/bin/env bash
#
# test-npm-release.sh
# Proves that scripts/npm_release.sh check fails when a package changes a
# published file or a published manifest field without a new version, and
# passes for README, example, tsconfig, and scripts changes. Proves that a
# package that publishes a built dist needs a new version for a source change
# but not for a README, test, or osv-scanner.toml change. Proves that
# waves publishes a package after the workspace peers it needs, and that
# scripts/jsr_publish.sh publish-all publishes each package that has a jsr.json
# at the version its package.json gives npm.

set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

manifest() { # $1: name, $2: version, $3: peer dependencies JSON
    jq -n --arg n "$1" --arg v "$2" --argjson p "$3" \
        '{name: $n, version: $v, files: ["index.cjs", "README.md", "examples"], peerDependencies: $p, scripts: {test: "true"}}'
}

repo="$work/repo"
mkdir -p "$repo/scripts" "$repo/js/logbrew-core/examples" "$repo/js/logbrew-adapter" "$repo/apps/n8n/nodes" \
    "$repo/apps/n8n/test"
cp "$root/scripts/npm_release.sh" "$repo/scripts/"
manifest @logbrew/core 1.0.0 '{}' >"$repo/js/logbrew-core/package.json"
manifest @logbrew/adapter 1.0.0 '{"@logbrew/core": "^1.0.0", "express": ">=4"}' >"$repo/js/logbrew-adapter/package.json"
for dir in "$repo"/js/logbrew-*; do
    printf 'module.exports = {};\n' >"$dir/index.cjs"
    printf '# Package\n' >"$dir/README.md"
    printf '{}\n' >"$dir/tsconfig.json"
done
printf 'console.log(1);\n' >"$repo/js/logbrew-core/examples/demo.mjs"
jq -n '{name: "n8n-nodes-logbrew", version: "0.1.0", files: ["dist"], scripts: {build: "tsc"}}' \
    >"$repo/apps/n8n/package.json"
printf 'export {};\n' >"$repo/apps/n8n/nodes/node.ts"
printf 'export {};\n' >"$repo/apps/n8n/test/node.test.ts"
printf '# Node\n' >"$repo/apps/n8n/README.md"
git -C "$repo" init -q
git -C "$repo" -c user.name=test -c user.email=test@example.com commit -q --allow-empty -m base
git -C "$repo" add -A
git -C "$repo" -c user.name=test -c user.email=test@example.com commit -q -m packages
base="$(git -C "$repo" rev-parse HEAD)"

change() { # $1: case name, $2: expected pass|fail, $3: edit run in the repository, $4: failing package
    local output status=0
    git -C "$repo" reset -q --hard "$base"
    (cd "$repo" && eval "$3")
    git -C "$repo" -c user.name=test -c user.email=test@example.com commit -q -am "$1"
    output="$(bash "$repo/scripts/npm_release.sh" check "$base" 2>&1)" || status=$?
    if [[ "$2" == pass && "$status" -ne 0 ]] || [[ "$2" == fail && "$status" -eq 0 ]]; then
        printf 'FAIL: %s should %s\n%s\n' "$1" "$2" "$output" >&2
        exit 1
    fi
    [[ "$2" == pass ]] || grep -qF "${4:-@logbrew/core changed its published files but keeps version 1.0.0}" <<<"$output" ||
        { printf 'FAIL: %s printed %s\n' "$1" "$output" >&2; exit 1; }
}

change "README only" pass 'echo more >>js/logbrew-core/README.md'
change "example only" pass 'echo more >>js/logbrew-core/examples/demo.mjs'
change "tsconfig only" pass 'echo "{ }" >js/logbrew-core/tsconfig.json'
change "scripts only" pass 'jq ".scripts.lint = \"true\"" js/logbrew-core/package.json >m && mv m js/logbrew-core/package.json'
change "code without a version" fail 'echo "// fix" >>js/logbrew-core/index.cjs'
change "peer range without a version" fail 'jq ".peerDependencies.express = \">=5\"" js/logbrew-core/package.json >m && mv m js/logbrew-core/package.json'
change "code with a version" pass 'echo "// fix" >>js/logbrew-core/index.cjs && jq ".version = \"1.0.1\"" js/logbrew-core/package.json >m && mv m js/logbrew-core/package.json'
change "built package README only" pass 'echo more >>apps/n8n/README.md'
change "built package test only" pass 'echo "// more" >>apps/n8n/test/node.test.ts'
change "built package advisory exceptions only" pass 'printf "[[IgnoredVulns]]\nid = \"GHSA-0000-0000-0000\"\n" >apps/n8n/osv-scanner.toml && git add apps/n8n/osv-scanner.toml'
change "built package scripts only" pass 'jq ".scripts.lint = \"true\"" apps/n8n/package.json >m && mv m apps/n8n/package.json'
change "built package source without a version" fail 'echo "// fix" >>apps/n8n/nodes/node.ts' \
    'n8n-nodes-logbrew changed its published files but keeps version 0.1.0'
change "built package source with a version" pass \
    'echo "// fix" >>apps/n8n/nodes/node.ts && jq ".version = \"0.1.1\"" apps/n8n/package.json >m && mv m apps/n8n/package.json'

waves="$(bash "$repo/scripts/npm_release.sh" waves "$repo/js/logbrew-adapter" "$repo/js/logbrew-core" | sed "s|$repo/||g")"
[[ "$waves" == $'js/logbrew-core\njs/logbrew-adapter' ]] || { printf 'FAIL: waves printed %s\n' "$waves" >&2; exit 1; }
[[ "$(bash "$repo/scripts/npm_release.sh" waves "$repo/js/logbrew-adapter" | sed "s|$repo/||g")" == js/logbrew-adapter ]] ||
    { echo 'FAIL: a published peer delays its dependent' >&2; exit 1; }

git -C "$repo" reset -q --hard "$base"
cp "$root/scripts/jsr_publish.sh" "$repo/scripts/"
mkdir -p "$repo/tools/jsr-publish/node_modules/.bin" "$work/bin"
printf '#!/bin/sh\n' >"$repo/tools/jsr-publish/node_modules/.bin/jsr"
printf '#!/bin/sh\necho "${PWD##*/} $*" >>"%s"\n' "$work/jsr.log" >"$work/bin/bun"
cat >"$work/bin/curl" <<'EOF'
#!/bin/sh
out=""
url=""
while [ $# -gt 0 ]; do
    case "$1" in
        -o) out="$2"; shift 2 ;;
        -w) shift 2 ;;
        http*://*) url="$1"; shift ;;
        *) shift ;;
    esac
done
case "$url" in
    */packages/adapter)
        printf '%s' '{"scope":"logbrew","name":"adapter","githubRepository":{"owner":"LogBrewCo","name":"sdk"}}' >"$out"
        printf '200'
        ;;
    */packages/unlinked)
        printf '%s' '{"scope":"logbrew","name":"unlinked","githubRepository":null}' >"$out"
        printf '200'
        ;;
    *)
        printf '%s' '{"code":"packageNotFound"}' >"$out"
        printf '404'
        ;;
esac
EOF
chmod +x "$repo/tools/jsr-publish/node_modules/.bin/jsr" "$work/bin/bun" "$work/bin/curl"
jq '{name, exports: "./index.js", imports: {"@logbrew/core": "npm:@logbrew/core@^1.0.0"}}' \
    "$repo/js/logbrew-adapter/package.json" >"$repo/js/logbrew-adapter/jsr.json"
printf 'export const ok = true;\n' >"$repo/js/logbrew-adapter/index.js"
jq '.version = "1.0.1"' "$repo/js/logbrew-adapter/package.json" >"$work/m" && mv "$work/m" "$repo/js/logbrew-adapter/package.json"
mkdir -p "$repo/js/logbrew-missing" "$repo/js/logbrew-unlinked"
manifest @logbrew/missing 1.0.0 '{}' >"$repo/js/logbrew-missing/package.json"
jq '{name, exports: "./index.js"}' "$repo/js/logbrew-missing/package.json" >"$repo/js/logbrew-missing/jsr.json"
printf 'export const missing = true;\n' >"$repo/js/logbrew-missing/index.js"
manifest @logbrew/unlinked 1.0.0 '{}' >"$repo/js/logbrew-unlinked/package.json"
jq '{name, exports: "./index.js"}' "$repo/js/logbrew-unlinked/package.json" >"$repo/js/logbrew-unlinked/jsr.json"
printf 'export const unlinked = true;\n' >"$repo/js/logbrew-unlinked/index.js"

jsr_out="$(PATH="$work/bin:$PATH" bash "$repo/scripts/jsr_publish.sh" publish-all 2>&1)"
[[ "$(cat "$work/jsr.log")" == "logbrew-adapter ../../tools/jsr-publish/node_modules/.bin/jsr publish --set-version 1.0.1" ]] ||
    { printf 'FAIL: publish-all ran %s\n' "$(cat "$work/jsr.log")" >&2; exit 1; }
grep -qF '::warning::@logbrew/missing has no JSR package page yet.' <<<"$jsr_out" ||
    { printf 'FAIL: missing JSR package warning absent: %s\n' "$jsr_out" >&2; exit 1; }
grep -qF '::warning::@logbrew/unlinked is not linked to a GitHub repository on jsr.io yet.' <<<"$jsr_out" ||
    { printf 'FAIL: unlinked JSR package warning absent: %s\n' "$jsr_out" >&2; exit 1; }

jq '.imports["@logbrew/core"] = "npm:@logbrew/core@^9.0.0"' "$repo/js/logbrew-adapter/jsr.json" >"$work/m" &&
    mv "$work/m" "$repo/js/logbrew-adapter/jsr.json"
if drift_out="$(PATH="$work/bin:$PATH" bash "$repo/scripts/jsr_publish.sh" check 2>&1)"; then
    printf 'FAIL: drifted jsr.json import range should fail check\n' >&2
    exit 1
fi
grep -qF 'expected npm:@logbrew/core@^1.0.0 to match package.json' <<<"$drift_out" ||
    { printf 'FAIL: unexpected drift error: %s\n' "$drift_out" >&2; exit 1; }

jq '.imports["@logbrew/core"] = "npm:@logbrew/core@^1.0.0"' "$repo/js/logbrew-adapter/jsr.json" >"$work/m" &&
    mv "$work/m" "$repo/js/logbrew-adapter/jsr.json"
printf 'import x from "./index.cjs";\nexport { x };\n' >"$repo/js/logbrew-adapter/index.js"
if cjs_out="$(PATH="$work/bin:$PATH" bash "$repo/scripts/jsr_publish.sh" check 2>&1)"; then
    printf 'FAIL: CommonJS import in ESM file should fail check\n' >&2
    exit 1
fi
grep -qF 'imports a CommonJS module, which JSR rejects on publish' <<<"$cjs_out" ||
    { printf 'FAIL: unexpected CJS check error: %s\n' "$cjs_out" >&2; exit 1; }

echo "npm release checks ok"
