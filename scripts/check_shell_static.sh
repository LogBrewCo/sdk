#!/usr/bin/env bash
set -Eeuo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp_dir="$(mktemp -d)"
shellcheck_version="v0.12.0"
trap 'find "$tmp_dir" -depth -delete' EXIT

case "$(uname -s):$(uname -m)" in
  Darwin:arm64 | Darwin:aarch64) asset="shellcheck-$shellcheck_version.darwin.aarch64.tar.gz"; expected_sha256="c014f7e5f766d68c9ce6f2cd322f8c2b7e531dc7ad7f008b30ec76b6d606a307" ;;
  Darwin:x86_64) asset="shellcheck-$shellcheck_version.darwin.x86_64.tar.gz"; expected_sha256="5d7d970bb3b1f4bbc085bb832931732628969873df9e13678cd0204ab540fc65" ;;
  Linux:arm64 | Linux:aarch64) asset="shellcheck-$shellcheck_version.linux.aarch64.tar.gz"; expected_sha256="67c620344c90f87fe229844d537bc45499c9e6bb93efeb136d0ccf05b6f51aed" ;;
  Linux:x86_64) asset="shellcheck-$shellcheck_version.linux.x86_64.tar.gz"; expected_sha256="11b3672390576d2dc9d7172d52d51a90f917100b07e0f840a1a96bcc6bc9294e" ;;
  *)
    printf 'unsupported ShellCheck platform: %s\n' "$(uname -s):$(uname -m)" >&2
    exit 1
    ;;
esac

archive_path="$tmp_dir/$asset"
curl -fsSL --retry 8 "https://github.com/koalaman/shellcheck/releases/download/$shellcheck_version/$asset" -o "$archive_path"
if [[ "$(uname -s)" == Darwin ]]; then
  actual_sha256="$(shasum -a 256 "$archive_path" | awk '{print $1}')"
else
  actual_sha256="$(sha256sum "$archive_path" | awk '{print $1}')"
fi
if [[ "$actual_sha256" != "$expected_sha256" ]]; then
  printf 'ShellCheck archive checksum mismatch for %s\n' "$asset" >&2
  exit 1
fi
tar -xzf "$archive_path" -C "$tmp_dir"
shellcheck_bin="$tmp_dir/shellcheck-$shellcheck_version/shellcheck"
installed_version="$("$shellcheck_bin" --version | awk '/^version:/ { print $2 }')"
if [[ "v$installed_version" != "$shellcheck_version" ]]; then
  printf 'unexpected ShellCheck version: %s\n' "$installed_version" >&2
  exit 1
fi

cd "$repo_root"
"$shellcheck_bin" \
  --shell=bash \
  --external-sources \
  --source-path=SCRIPTDIR \
  --severity=style \
  --exclude=SC1091,SC2016 \
  scripts/*.sh tools/capture-matrix/families/*.sh
bash -n scripts/*.sh tools/capture-matrix/families/*.sh

printf 'shell static analysis ok (ShellCheck %s)\n' "$installed_version"
