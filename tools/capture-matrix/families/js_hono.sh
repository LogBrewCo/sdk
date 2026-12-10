#!/usr/bin/env bash
# Install @logbrew/sdk, @logbrew/node, and @logbrew/hono from packed tarballs with the locked Hono v5 package into $1.
set -euo pipefail

work="$1"
sdk="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"

mkdir -p "$work/tarballs"
rm -f "$work"/tarballs/*.tgz
for package in "$sdk/js/logbrew-js" "$sdk/js/logbrew-node" "$sdk/js/logbrew-hono"; do
  (cd "$package" && npm pack --silent --pack-destination "$work/tarballs" >/dev/null)
done

stamp="$(cat "$work"/tarballs/*.tgz "${BASH_SOURCE[0]}" "$sdk/js/bun.lock" | shasum -a 256 | cut -d ' ' -f 1)"
if [[ -f "$work/.installed" && "$(cat "$work/.installed")" == "$stamp" ]]; then
  exit 0
fi

(cd "$sdk/js" && bun install --frozen-lockfile --ignore-scripts --silent)
rm -rf "$work/node_modules"
mkdir -p "$work/node_modules/@logbrew"
printf '{"name":"capture-probes-hono","private":true,"type":"module"}\n' >"$work/package.json"

for tarball in "$work"/tarballs/*.tgz; do
  name="$(tar -xzOf "$tarball" package/package.json | node -e 'const fs = require("node:fs"); console.log(JSON.parse(fs.readFileSync(0, "utf8")).name);')"
  target="$work/node_modules/$name"
  mkdir -p "$target"
  tar -xzf "$tarball" -C "$target" --strip-components=1
done

cp -R "$sdk/js/node_modules/hono" "$work/node_modules/hono"
printf '%s' "$stamp" >"$work/.installed"
