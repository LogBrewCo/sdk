#!/usr/bin/env bash
set -Eeuo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp_dir="$(mktemp -d)"
golangci_lint_version="2.16.0"
trap 'rm -rf "$tmp_dir"' EXIT

case "$(uname -s):$(uname -m)" in
  Darwin:arm64 | Darwin:aarch64)
    target="darwin-arm64"
    expected_sha256="8f3104e0d219eab74e020263cc3b7a19f5b8868bbf4778ccce2eaaa86bfe5bcf" ;;
  Darwin:x86_64)
    target="darwin-amd64"
    expected_sha256="7710ab59de86192b35ec8426689c2f872a76ee4bd9bb32d1b5250a46bcdbe073" ;;
  Linux:arm64 | Linux:aarch64)
    target="linux-arm64"
    expected_sha256="528fd13315d32c624407cbd1f8e0193cbb469c3911ff5c998fbc5a40091e1066" ;;
  Linux:x86_64)
    target="linux-amd64"
    expected_sha256="9bb2f6f4a1d527a30f4dbf185efcb6435e86578f3bef62eb0a476467ca15e758" ;;
  *)
    printf 'unsupported golangci-lint platform: %s\n' "$(uname -s):$(uname -m)" >&2
    exit 1
    ;;
esac

cache_dir="${LOGBREW_TOOL_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/logbrew-tools}"
archive_name="golangci-lint-$golangci_lint_version-$target.tar.gz"
cached_archive="$cache_dir/$archive_name"

checksum_matches() {
  local actual_sha256
  [[ -f "$1" ]] || return 1
  if [[ "$(uname -s)" == Darwin ]]; then
    actual_sha256="$(shasum -a 256 "$1" | awk '{print $1}')"
  else
    actual_sha256="$(sha256sum "$1" | awk '{print $1}')"
  fi
  [[ "$actual_sha256" == "$expected_sha256" ]]
}

if ! checksum_matches "$cached_archive"; then
  curl -fsSL --retry 8 \
    "https://github.com/golangci/golangci-lint/releases/download/v$golangci_lint_version/$archive_name" \
    -o "$tmp_dir/$archive_name"
  if ! checksum_matches "$tmp_dir/$archive_name"; then
    printf 'checksum mismatch for golangci-lint %s\n' "$golangci_lint_version" >&2
    exit 1
  fi
  mkdir -p "$cache_dir"
  mv "$tmp_dir/$archive_name" "$cached_archive"
fi

tar -xzf "$cached_archive" -C "$tmp_dir"
golangci_bin="$tmp_dir/golangci-lint-$golangci_lint_version-$target/golangci-lint"
if [[ ! -x "$golangci_bin" ]]; then
  printf 'golangci-lint binary missing from archive\n' >&2
  exit 1
fi
installed_version="$("$golangci_bin" --version)"
if [[ "$installed_version" != *"version $golangci_lint_version "* ]]; then
  printf 'unexpected golangci-lint version: %s\n' "$installed_version" >&2
  exit 1
fi

config_path="$repo_root/.golangci.yml"
go_modules=(
  "go/logbrew"
  "go/logbrew/asynq"
  "go/logbrew/gin"
  "go/logbrew/otel"
  "tools/pin-check"
  "tools/toolchain-probe"
)

for module in "${go_modules[@]}"; do
  (cd "$repo_root/$module" && GOTOOLCHAIN="${GOTOOLCHAIN:-auto}" "$golangci_bin" run --config "$config_path" ./...)
done

printf 'go static analysis ok (golangci-lint v%s)\n' "$golangci_lint_version"
