#!/usr/bin/env bash
# Install @logbrew/astro and the LogBrew packages it uses from their packed tarballs, with Astro, into $1.
# Astro has its own family, so its dependencies resolve as in an Astro project. The other JavaScript probes'
# frameworks put older versions of the same packages at the top of one shared install.
# The frameworks come from scripts/lockfiles/npm/capture-matrix-js-astro.
set -euo pipefail

work="$1"
sdk="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
source "$sdk/scripts/npm_locked.sh"

mkdir -p "$work/tarballs"
rm -f "$work"/tarballs/*.tgz
for package in logbrew-astro logbrew-browser logbrew-js logbrew-node; do
  (cd "$sdk/js/$package" && npm pack --silent --pack-destination "$work/tarballs" >/dev/null)
done
stamp="$(cat "$work"/tarballs/*.tgz "${BASH_SOURCE[0]}" "$lockfiles_root/capture-matrix-js-astro/package-lock.json" | shasum -a 256 | cut -d ' ' -f 1)"
if [[ -f "$work/.installed" && "$(cat "$work/.installed")" == "$stamp" ]]; then
  exit 0
fi

cd "$work"
printf '{"name":"capture-probes","private":true,"type":"module"}\n' >package.json
npm_ci_locked capture-matrix-js-astro --silent >/dev/null
npm_add_logbrew --silent "$work"/tarballs/*.tgz >/dev/null
printf '%s' "$stamp" >"$work/.installed"
