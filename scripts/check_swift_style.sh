#!/usr/bin/env bash
set -Eeuo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
package_dir="$repo_root/swift/logbrew-swift"
tmp_dir="$(mktemp -d)"
swiftlint_version="0.65.1"
trap 'find "$tmp_dir" -depth -delete' EXIT

case "$(uname -s):$(uname -m)" in
  Darwin:*)
    swiftlint_asset="portable_swiftlint.zip"
    swiftlint_sha256="c1e429b0599cf1b516f369a2d9ec04eaf0e436f3c12b637df8851fa52ff694d0"
    ;;
  Linux:x86_64)
    swiftlint_asset="swiftlint_linux_amd64.zip"
    swiftlint_sha256="caeed6f4a679c35539ffaf124f6c4ab4a8416917f7d8796279dc52b74026059d"
    ;;
  Linux:arm64 | Linux:aarch64)
    swiftlint_asset="swiftlint_linux_arm64.zip"
    swiftlint_sha256="9ffa52f478e6d8eb485d37d14715ffac90abc81c58f3370d598bf75be05605f8"
    ;;
  *)
    printf 'unsupported Swift lint platform: %s\n' "$(uname -s):$(uname -m)" >&2
    exit 1
    ;;
esac

mkdir "$tmp_dir/bin"
archive_path="$tmp_dir/$swiftlint_asset"
curl -fsSL --retry 8 \
  "https://github.com/realm/SwiftLint/releases/download/$swiftlint_version/$swiftlint_asset" \
  -o "$archive_path"
if [[ "$(uname -s)" == Darwin ]]; then
  actual_sha256="$(shasum -a 256 "$archive_path" | awk '{print $1}')"
else
  actual_sha256="$(sha256sum "$archive_path" | awk '{print $1}')"
fi
if [[ "$actual_sha256" != "$swiftlint_sha256" ]]; then
  printf 'checksum mismatch for %s\n' "$(basename "$archive_path")" >&2
  exit 1
fi
unzip -q -o "$archive_path" -d "$tmp_dir/bin"

swiftlint_bin="$tmp_dir/bin/swiftlint"
chmod +x "$swiftlint_bin"
if [[ "$("$swiftlint_bin" version)" != "$swiftlint_version" ]]; then
  printf 'unexpected SwiftLint version\n' >&2
  exit 1
fi

(cd "$package_dir" && "$swiftlint_bin" lint --config .swiftlint.yml --strict)

printf 'swift static analysis passed (SwiftLint %s)\n' "$swiftlint_version"
