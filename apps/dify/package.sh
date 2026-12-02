#!/usr/bin/env bash
# Builds logbrew-<version>.difypkg for the Dify Marketplace.
# PRIVACY.md is written from this README's Connection and Data sections at
# build time, so the policy and the README cannot drift apart.
# Usage: bash apps/dify/package.sh OUTPUT_DIRECTORY (needs the dify CLI on PATH)
set -euo pipefail

plugin="$(cd "$(dirname "$0")" && pwd)"
output="$(cd "${1:?give an output directory}" && pwd)"
version="$(sed -n 's/^version: //p' "$plugin/manifest.yaml")"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

mkdir "$work/logbrew"
tar -C "$plugin" --exclude __pycache__ --exclude package.sh -cf - . | tar -C "$work/logbrew" -xf -
{
  printf '# Privacy policy: LogBrew plugin for Dify\n\n'
  printf 'Plugin author: LogBrew. Contact: hello@logbrew.co.\n\n'
  awk '/^## Connection$/ { keep = 1 } keep' "$plugin/README.md"
} >"$work/logbrew/PRIVACY.md"
(cd "$work" && dify plugin package ./logbrew -o "$output/logbrew-$version.difypkg")
