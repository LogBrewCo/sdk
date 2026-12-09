#!/usr/bin/env bash
set -Eeuo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$repo_root/scripts/python_package_version.sh"

package_dir="$repo_root/python/llama_index_observability_logbrew"
core_dir="$repo_root/python/logbrew_py"
tmp_dir="$(mktemp -d)"
core_package_version="$(python_package_version "$core_dir/pyproject.toml")"
package_version="$(python_package_version "$package_dir/pyproject.toml")"
# The oldest LlamaIndex releases that pyproject.toml allows.
llama_index_floor=("llama-index-core==0.14.0" "llama-index-workflows==2.16.0" "llama-index-instrumentation==0.4.3")

remove_tmp_dir() {
  rm -rf "$tmp_dir"
}

trap remove_tmp_dir EXIT

python3 -m venv "$tmp_dir/venv"
"$tmp_dir/venv/bin/python" -m pip install --no-cache-dir --disable-pip-version-check build twine >/dev/null

"$tmp_dir/venv/bin/python" -m build --wheel --outdir "$tmp_dir/core-dist" "$core_dir" >/dev/null
"$tmp_dir/venv/bin/python" -m build --wheel --sdist --outdir "$tmp_dir/dist" "$package_dir" >/dev/null

core_wheel="$tmp_dir/core-dist/logbrew_sdk-${core_package_version}-py3-none-any.whl"
wheel="$tmp_dir/dist/llama_index_observability_logbrew-${package_version}-py3-none-any.whl"
sdist="$tmp_dir/dist/llama_index_observability_logbrew-${package_version}.tar.gz"
test -f "$core_wheel"
test -f "$wheel"
test -f "$sdist"

"$tmp_dir/venv/bin/python" -m twine check "$wheel" "$sdist" >/dev/null

# The wheel ships only the package in the llama_index namespace: no llama_index/__init__.py of its own.
unzip -Z1 "$wheel" > "$tmp_dir/wheel-contents.txt"
grep -q '^llama_index/observability/logbrew/__init__.py$' "$tmp_dir/wheel-contents.txt"
grep -q '^llama_index/observability/logbrew/py.typed$' "$tmp_dir/wheel-contents.txt"
if grep -Eq '^llama_index/(observability/)?__init__.py$' "$tmp_dir/wheel-contents.txt"; then
  printf '%s\n' "the wheel must not own the llama_index namespace" >&2
  exit 1
fi

tar -tf "$sdist" > "$tmp_dir/sdist-contents.txt"
prefix="llama_index_observability_logbrew-${package_version}"
grep -q "^${prefix}/README.md$" "$tmp_dir/sdist-contents.txt"
grep -q "^${prefix}/src/llama_index/observability/logbrew/__init__.py$" "$tmp_dir/sdist-contents.txt"
grep -q "^${prefix}/src/llama_index/observability/logbrew/py.typed$" "$tmp_dir/sdist-contents.txt"
grep -q "^${prefix}/tests/test_handler.py$" "$tmp_dir/sdist-contents.txt"

# Run the tests from the installed wheel against the given LlamaIndex requirements.
run_tests() {
  rm -rf "$tmp_dir/test-venv"
  python3 -m venv "$tmp_dir/test-venv"
  "$tmp_dir/test-venv/bin/python" -m pip install --no-cache-dir --disable-pip-version-check \
    "$core_wheel" "$wheel" "$@" >/dev/null
  "$tmp_dir/test-venv/bin/python" -m pip check >/dev/null
  (
    cd "$tmp_dir"
    PYTHONPATH="" "$tmp_dir/test-venv/bin/python" -m unittest discover -s "$package_dir/tests" -t "$package_dir" -p 'test_*.py'
  )
}

run_tests llama-index-core
run_tests "${llama_index_floor[@]}"

printf '%s\n' "llama-index-observability-logbrew package ok"
