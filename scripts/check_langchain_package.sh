#!/usr/bin/env bash
set -Eeuo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$repo_root/scripts/python_package_version.sh"

package_dir="$repo_root/python/langchain_logbrew"
core_dir="$repo_root/python/logbrew_py"
tmp_dir="$(mktemp -d)"
core_package_version="$(python_package_version "$core_dir/pyproject.toml")"
package_version="$(python_package_version "$package_dir/pyproject.toml")"
# The oldest langchain release that pyproject.toml allows.
langchain_floor_version="1.0.0"

remove_tmp_dir() {
  rm -rf "$tmp_dir"
}

trap remove_tmp_dir EXIT

python3 -m venv "$tmp_dir/venv"
"$tmp_dir/venv/bin/python" -m pip install --no-cache-dir --disable-pip-version-check build twine >/dev/null

"$tmp_dir/venv/bin/python" -m build --wheel --outdir "$tmp_dir/core-dist" "$core_dir" >/dev/null
"$tmp_dir/venv/bin/python" -m build --wheel --sdist --outdir "$tmp_dir/dist" "$package_dir" >/dev/null

core_wheel="$tmp_dir/core-dist/logbrew_sdk-${core_package_version}-py3-none-any.whl"
wheel="$tmp_dir/dist/langchain_logbrew-${package_version}-py3-none-any.whl"
sdist="$tmp_dir/dist/langchain_logbrew-${package_version}.tar.gz"
test -f "$core_wheel"
test -f "$wheel"
test -f "$sdist"

"$tmp_dir/venv/bin/python" -m twine check "$wheel" "$sdist" >/dev/null

tar -tf "$sdist" > "$tmp_dir/sdist-contents.txt"
grep -q "^langchain_logbrew-${package_version}/README.md$" "$tmp_dir/sdist-contents.txt"
grep -q "^langchain_logbrew-${package_version}/src/langchain_logbrew/__init__.py$" "$tmp_dir/sdist-contents.txt"
grep -q "^langchain_logbrew-${package_version}/src/langchain_logbrew/py.typed$" "$tmp_dir/sdist-contents.txt"
grep -q "^langchain_logbrew-${package_version}/tests/test_middleware.py$" "$tmp_dir/sdist-contents.txt"

# Run the tests from the installed wheel against the newest langchain, then the oldest allowed one.
for langchain_requirement in "langchain" "langchain==${langchain_floor_version}"; do
  rm -rf "$tmp_dir/test-venv"
  python3 -m venv "$tmp_dir/test-venv"
  "$tmp_dir/test-venv/bin/python" -m pip install --no-cache-dir --disable-pip-version-check \
    "$core_wheel" "$wheel" "$langchain_requirement" >/dev/null
  "$tmp_dir/test-venv/bin/python" -m pip check >/dev/null
  (
    cd "$tmp_dir"
    PYTHONPATH="" "$tmp_dir/test-venv/bin/python" -m unittest discover -s "$package_dir/tests" -t "$package_dir" -p 'test_*.py'
  )
done

printf '%s\n' "langchain-logbrew package ok"
