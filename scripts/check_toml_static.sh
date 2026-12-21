#!/usr/bin/env bash
set -Eeuo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp_dir="$(mktemp -d)"
tombi_version="1.12.0"
trap 'rm -rf "$tmp_dir"' EXIT

case "$(uname -s):$(uname -m)" in
  Darwin:arm64 | Darwin:aarch64)
    target="aarch64-apple-darwin"
    expected_sha256="84b81a11b2ad176496d8e244aab65cc92643ca873d500d8e6a83052250e0c15a" ;;
  Darwin:x86_64)
    target="x86_64-apple-darwin"
    expected_sha256="52c17958abb5a445fd9d06544d4c0c617e927c753cd010b7feb55609003d6a17" ;;
  Linux:arm64 | Linux:aarch64)
    target="aarch64-unknown-linux-musl"
    expected_sha256="cddbe3a4cf0ca32e1ad92041d5db28f27feb4403c784aca53e25bae5245179b3" ;;
  Linux:x86_64)
    target="x86_64-unknown-linux-musl"
    expected_sha256="54dc0e8041b5e0cf4e8ad51687789a88c251cc478f299899bf0d2a2a7dc9b474" ;;
  *)
    printf 'unsupported tombi platform: %s\n' "$(uname -s):$(uname -m)" >&2
    exit 1
    ;;
esac

archive="$tmp_dir/tombi.tar.gz"
curl -fsSL --retry 8 \
  "https://github.com/tombi-toml/tombi/releases/download/v$tombi_version/tombi-cli-$tombi_version-$target.tar.gz" \
  -o "$archive"
if [[ "$(uname -s)" == Darwin ]]; then
  actual_sha256="$(shasum -a 256 "$archive" | awk '{print $1}')"
else
  actual_sha256="$(sha256sum "$archive" | awk '{print $1}')"
fi
if [[ "$actual_sha256" != "$expected_sha256" ]]; then
  printf 'checksum mismatch for tombi %s\n' "$tombi_version" >&2
  exit 1
fi

tar -xzf "$archive" -C "$tmp_dir"
tombi_bin="$(find "$tmp_dir" -type f -name tombi | awk 'NR == 1 { print; exit }')"
if [[ -z "$tombi_bin" || ! -x "$tombi_bin" ]]; then
  printf 'tombi binary missing from archive\n' >&2
  exit 1
fi
installed_version="$("$tombi_bin" --version | awk '{print $2}')"
if [[ "$installed_version" != "$tombi_version" ]]; then
  printf 'unexpected tombi version: %s\n' "$installed_version" >&2
  exit 1
fi

# Seeded self-check: prove tombi catches duplicate keys and syntax errors.
printf 'key = 1\nkey = 2\n' > "$tmp_dir/seeded.toml"
if "$tombi_bin" lint --offline --error-on-warnings "$tmp_dir/seeded.toml" >/dev/null 2>&1; then
  printf '%s\n' "tombi missed seeded duplicate key" >&2
  exit 1
fi

cd "$repo_root"
toml_files=()
while IFS= read -r file; do
  toml_files+=("$file")
done < <(git ls-files --cached --others --exclude-standard -- '*.toml')

if ((${#toml_files[@]} == 0)); then
  printf '%s\n' "no TOML files found" >&2
  exit 1
fi

"$tombi_bin" lint --error-on-warnings "${toml_files[@]}"
printf 'toml static analysis ok (tombi %s; %d files)\n' "$installed_version" "${#toml_files[@]}"
