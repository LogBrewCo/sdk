#!/usr/bin/env bash
set -Eeuo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$repo_root/scripts/native_verifier.sh"
source "$repo_root/scripts/python_package_version.sh"

package_dir="$repo_root/python/logbrew_fastapi"
core_dir="$repo_root/python/logbrew_py"
tmp_dir="$(mktemp -d)"
core_package_version="$(python_package_version "$core_dir/pyproject.toml")"
fastapi_package_version="$(python_package_version "$package_dir/pyproject.toml")"
export LOGBREW_FASTAPI_PACKAGE_VERSION="$fastapi_package_version"

remove_tmp_dir() {
  rm -rf "$tmp_dir"
}

check_json() {
  run_native_verifier package-json "$@"
}

trap remove_tmp_dir EXIT

python3 -m venv "$tmp_dir/venv"
"$tmp_dir/venv/bin/python" -m pip install --no-cache-dir --disable-pip-version-check build twine >/dev/null

"$tmp_dir/venv/bin/python" -m build --wheel --outdir "$tmp_dir/core-dist" "$core_dir" >/dev/null
"$tmp_dir/venv/bin/python" -m build --wheel --sdist --outdir "$tmp_dir/fastapi-dist" "$package_dir" >/dev/null

core_wheel="$tmp_dir/core-dist/logbrew_sdk-${core_package_version}-py3-none-any.whl"
fastapi_wheel="$tmp_dir/fastapi-dist/logbrew_fastapi-${fastapi_package_version}-py3-none-any.whl"
fastapi_sdist="$tmp_dir/fastapi-dist/logbrew_fastapi-${fastapi_package_version}.tar.gz"
test -f "$core_wheel"
test -f "$fastapi_wheel"
test -f "$fastapi_sdist"

"$tmp_dir/venv/bin/python" -m twine check "$fastapi_wheel" "$fastapi_sdist" >/dev/null

tar -tf "$fastapi_sdist" > "$tmp_dir/sdist-contents.txt"
grep -q "^logbrew_fastapi-${fastapi_package_version}/README.md$" "$tmp_dir/sdist-contents.txt"
grep -q "^logbrew_fastapi-${fastapi_package_version}/pyproject.toml$" "$tmp_dir/sdist-contents.txt"
grep -q "^logbrew_fastapi-${fastapi_package_version}/src/logbrew_fastapi/__init__.py$" "$tmp_dir/sdist-contents.txt"
grep -q "^logbrew_fastapi-${fastapi_package_version}/src/logbrew_fastapi/py.typed$" "$tmp_dir/sdist-contents.txt"
grep -q "^logbrew_fastapi-${fastapi_package_version}/src/logbrew_fastapi/examples/dependency_spans.py$" "$tmp_dir/sdist-contents.txt"
grep -q "^logbrew_fastapi-${fastapi_package_version}/src/logbrew_fastapi/examples/outbound_http.py$" "$tmp_dir/sdist-contents.txt"
grep -q "^logbrew_fastapi-${fastapi_package_version}/src/logbrew_fastapi/examples/readme_example.py$" "$tmp_dir/sdist-contents.txt"
grep -q "^logbrew_fastapi-${fastapi_package_version}/src/logbrew_fastapi/examples/real_user_smoke.py$" "$tmp_dir/sdist-contents.txt"
grep -q "^logbrew_fastapi-${fastapi_package_version}/src/logbrew_fastapi/.agents/skills/logbrew-fastapi/SKILL.md$" "$tmp_dir/sdist-contents.txt"
grep -q "^logbrew_fastapi-${fastapi_package_version}/src/logbrew_fastapi/.agents/skills/logbrew-fastapi/references/frameworks.md$" "$tmp_dir/sdist-contents.txt"
grep -q "^logbrew_fastapi-${fastapi_package_version}/src/logbrew_fastapi/.agents/skills/logbrew-fastapi/references/logging-rules.md$" "$tmp_dir/sdist-contents.txt"
"$tmp_dir/venv/bin/python" -m zipfile -l "$fastapi_wheel" > "$tmp_dir/wheel-contents.txt"
grep -q "logbrew_fastapi/.agents/skills/logbrew-fastapi/SKILL.md" "$tmp_dir/wheel-contents.txt"
grep -q "logbrew_fastapi/.agents/skills/logbrew-fastapi/references/frameworks.md" "$tmp_dir/wheel-contents.txt"
grep -q "logbrew_fastapi/.agents/skills/logbrew-fastapi/references/logging-rules.md" "$tmp_dir/wheel-contents.txt"
tar -xOf "$fastapi_sdist" "logbrew_fastapi-${fastapi_package_version}/README.md" > "$tmp_dir/sdist-README.md"
grep -q 'traceparent' "$tmp_dir/sdist-README.md"
grep -q 'span_id_factory' "$tmp_dir/sdist-README.md"
grep -q 'capture_request_metrics' "$tmp_dir/sdist-README.md"
grep -q 'init_logbrew' "$tmp_dir/sdist-README.md"
grep -q 'HttpTransport' "$tmp_dir/sdist-README.md"
grep -q 'custom FastAPI lifespan' "$tmp_dir/sdist-README.md"
grep -q 'logbrew-fastapi\[celery\]' "$tmp_dir/sdist-README.md"

"$tmp_dir/venv/bin/python" -m pip install --no-cache-dir --disable-pip-version-check \
  "$core_wheel" "$fastapi_wheel" httpx2==2.3.0 >/dev/null
"$tmp_dir/venv/bin/python" -m pip check >/dev/null
if "$tmp_dir/venv/bin/python" -c 'import celery' 2>/dev/null; then
  printf '%s\n' "base logbrew-fastapi install unexpectedly included Celery" >&2
  exit 1
fi

PYTHONPATH="" "$tmp_dir/venv/bin/python" -m unittest discover -s "$package_dir/tests" -p 'test_*.py'
PYTHONPATH="" "$tmp_dir/venv/bin/python" "$package_dir/examples/readme_example.py" > "$tmp_dir/readme.stdout.json" 2> "$tmp_dir/readme.stderr.json"
check_json event-kinds span "$tmp_dir/readme.stdout.json"
check_json fields 'ok=true' 'status=200' "$tmp_dir/readme.stderr.json"

PYTHONPATH="" "$tmp_dir/venv/bin/python" "$package_dir/examples/real_user_smoke.py" > "$tmp_dir/smoke.stdout.json" 2> "$tmp_dir/smoke.stderr.json"
check_json event-kinds span issue "$tmp_dir/smoke.stdout.json"
check_json fields \
  'traceId="4bf92f3577b34da6a3ce929d0e0e4736"' \
  'parentSpanId="00f067aa0ba902b7"' \
  'spanId="b7ad6b7169203331"' \
  'path="/health"' \
  'events=3' \
  "$tmp_dir/smoke.stderr.json"
run_native_verifier event-batch-check "$repo_root/spec/event-batch.schema.json" "$tmp_dir/smoke.stdout.json" >/dev/null

PYTHONPATH="" "$tmp_dir/venv/bin/python" -m logbrew_fastapi.examples --list > "$tmp_dir/examples-list.txt"
grep -qx 'readme-example -> python -m logbrew_fastapi.examples readme-example' <(sed -n '1p' "$tmp_dir/examples-list.txt")
grep -qx 'outbound-http -> python -m logbrew_fastapi.examples outbound-http' <(sed -n '2p' "$tmp_dir/examples-list.txt")
grep -qx 'dependency-spans -> python -m logbrew_fastapi.examples dependency-spans' <(sed -n '3p' "$tmp_dir/examples-list.txt")
grep -qx 'real-user-smoke -> python -m logbrew_fastapi.examples real-user-smoke' <(sed -n '4p' "$tmp_dir/examples-list.txt")
grep -qx 'default (real-user-smoke) -> python -m logbrew_fastapi.examples' <(sed -n '5p' "$tmp_dir/examples-list.txt")
PYTHONPATH="" "$tmp_dir/venv/bin/python" -m logbrew_fastapi.examples readme-example > "$tmp_dir/packaged-readme.stdout.json" 2> "$tmp_dir/packaged-readme.stderr.json"
check_json event-kinds span "$tmp_dir/packaged-readme.stdout.json"
PYTHONPATH="" "$tmp_dir/venv/bin/python" -m logbrew_fastapi.examples outbound-http > "$tmp_dir/packaged-outbound.stdout.json" 2> "$tmp_dir/packaged-outbound.stderr.json"
check_json event-kinds span "$tmp_dir/packaged-outbound.stdout.json"
check_json fields \
  'requestSpanId="b7ad6b7169203331"' \
  'outboundParentSpanId="b7ad6b7169203331"' \
  'outboundSpanId="c8ad6b7169203332"' \
  'traceparentMatchesSpan=true' \
  "$tmp_dir/packaged-outbound.stderr.json"
PYTHONPATH="" "$tmp_dir/venv/bin/python" -m logbrew_fastapi.examples dependency-spans > "$tmp_dir/packaged-dependency.stdout.json" 2> "$tmp_dir/packaged-dependency.stderr.json"
check_json event-kinds span "$tmp_dir/packaged-dependency.stdout.json"
check_json fields \
  'requestSpanId="b7ad6b7169203331"' \
  'databaseParentSpanId="b7ad6b7169203331"' \
  'databaseSpanId="c8ad6b7169203332"' \
  'cacheParentSpanId="b7ad6b7169203331"' \
  'cacheSpanId="d9ad6b7169203333"' \
  'queueParentSpanId="b7ad6b7169203331"' \
  'queueSpanId="e0ad6b7169203334"' \
  "$tmp_dir/packaged-dependency.stderr.json"
PYTHONPATH="" "$tmp_dir/venv/bin/python" -m logbrew_fastapi.examples real-user-smoke > "$tmp_dir/packaged-smoke.stdout.json" 2> "$tmp_dir/packaged-smoke.stderr.json"
check_json fields \
  'traceId="4bf92f3577b34da6a3ce929d0e0e4736"' \
  'parentSpanId="00f067aa0ba902b7"' \
  'spanId="b7ad6b7169203331"' \
  'path="/health"' \
  'events=3' \
  "$tmp_dir/packaged-smoke.stderr.json"

printf '%s\n' "fastapi package checks passed"
