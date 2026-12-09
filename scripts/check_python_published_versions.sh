#!/usr/bin/env bash
# Builds each Python package with the release tools and compares it with the PyPI files of the
# same version. A release run makes the same comparison and fails on a difference, so a change to
# a package's built files needs a new version in the same pull request.
set -Eeuo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$repo_root/scripts/native_verifier.sh"
tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/logbrew-python-published.XXXXXX")"
trap 'rm -rf "$tmp_dir"' EXIT

python3 -m venv "$tmp_dir/venv"
"$tmp_dir/venv/bin/python" -m pip install --quiet --disable-pip-version-check --require-hashes \
  --requirement "$repo_root/scripts/lockfiles/python/requirements-release-tools.txt"
# Build copies of the tracked files, so local build output neither enters the build nor lands in the checkout.
git -C "$repo_root" ls-files -z -- python | rsync -a --from0 --files-from=- "$repo_root/" "$tmp_dir/source/"
for package_dir in "$tmp_dir"/source/python/*/; do
  "$tmp_dir/venv/bin/python" -m build --no-isolation --sdist --wheel \
    --outdir "$tmp_dir/dist/$(basename "$package_dir")" "$package_dir" >/dev/null
done

if ! run_native_verifier release-artifacts python check-published --directory "$tmp_dir/dist"; then
  printf '%s\n' "A file that differs from the source build means the package changed and kept a version" \
    "that PyPI has. Advance that version in pyproject.toml and tools/toolchain-probe/release-catalog.toml." >&2
  exit 1
fi
