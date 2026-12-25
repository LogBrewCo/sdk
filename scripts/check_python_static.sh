#!/usr/bin/env bash
set -Eeuo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tool_env="${LOGBREW_PYTHON_STATIC_ENV:-${XDG_DATA_HOME:-$HOME/.local/share}/logbrew-tools/python-static/ruff-0.17.7-ty-1.5.0}"
cache_dir="${LOGBREW_PYTHON_STATIC_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/logbrew/python-static/ruff-0.17.7-ty-1.5.0}"
mkdir -p "$cache_dir"

tool_python="$tool_env/bin/python"
tool_ruff="$tool_env/bin/ruff"
tool_ty="$tool_env/bin/ty"
if [[ ! -x "$tool_python" || ! -x "$tool_ruff" || ! -x "$tool_ty" ]]; then
  printf '%s\n' "provision the Python static-analysis environment from scripts/lockfiles/python/requirements-static-tools.txt" >&2
  exit 1
fi

"$tool_python" - "$repo_root/scripts/lockfiles/python/requirements-static-tools.in" <<'PY'
from importlib.metadata import version
from pathlib import Path
import sys

for requirement in Path(sys.argv[1]).read_text(encoding="utf-8").splitlines():
    name, expected = requirement.split("==", 1)
    actual = version(name)
    if actual != expected:
        raise SystemExit(f"{name} {expected} is required, found {actual}")
PY

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT

# Seeded gate self-check: prove Ruff + ty catch missing annotations, return mismatches,
# missing TypedDict keys, and bare generic type arguments.
cat > "$tmp_dir/seeded.py" <<'PY'
from typing import TypedDict

class Item(TypedDict):
    name: str
    count: int

def untyped_param(x) -> int:
    return 1

def untyped_return(x: int):
    return x

def bad_return(x: int) -> str:
    return x

def bad_typeddict() -> Item:
    return {"name": "a"}

def bare_generic(xs: list) -> int:
    return len(xs)
PY

seeded_ruff="$(RUFF_CACHE_DIR="$cache_dir/ruff" "$tool_ruff" check --isolated --select ANN "$tmp_dir/seeded.py" 2>&1 || true)"
seeded_ty="$("$tool_ty" check --config-file "$repo_root/ty.toml" --python "$tool_python" --python-version 3.10 --error-on-warning "$tmp_dir/seeded.py" 2>&1 || true)"
for marker in "ANN001" "ANN201"; do
  if [[ "$seeded_ruff" != *"$marker"* ]]; then
    printf 'Python static gate missed seeded Ruff %s:\n%s\n' "$marker" "$seeded_ruff" >&2
    exit 1
  fi
done
for marker in "invalid-explicit-return" "missing-typed-dict-key" "missing-type-argument"; do
  if [[ "$seeded_ty" != *"$marker"* ]]; then
    printf 'Python static gate missed seeded ty %s:\n%s\n' "$marker" "$seeded_ty" >&2
    exit 1
  fi
done

cd "$repo_root"

# Non-stylistic defect, type-annotation, security, and performance rules only.
# S101 (assert) is used for type narrowing and tests; S310/S311/S603/S607/S103 cover
# intentional HTTP transport, retry jitter, test subprocesses, and permission-rejection tests;
# ANN401 stays ignored on legacy packages until their Any boundaries are replaced.
ruff_non_stylistic="F,E4,E7,E9,B,ANN,S,ASYNC,C4,DTZ,EXE,G,LOG,PGH,PIE,PLE,PLW,PERF,RSE,RUF,T10,UP"
ruff_legacy_ignores="ANN401,LOG001,S101,S103,S310,S311,S603,S607"

RUFF_CACHE_DIR="$cache_dir/ruff" "$tool_ruff" check \
  --isolated \
  --target-version py310 \
  --select "$ruff_non_stylistic" \
  --ignore "$ruff_legacy_ignores" \
  python/logbrew_py/src \
  python/logbrew_py/examples \
  python/logbrew_py/tests \
  python/logbrew_fastapi/src \
  python/logbrew_fastapi/examples \
  python/logbrew_fastapi/tests \
  python/logbrew_django/src \
  python/logbrew_django/examples \
  python/logbrew_django/tests \
  scripts/check_python_sources.py

# Flask, LlamaIndex, LangChain, and OpenAI Agents use their package non-stylistic Ruff policy.
(
  cd "$repo_root/python/logbrew_flask"
  RUFF_CACHE_DIR="$cache_dir/ruff" "$tool_ruff" check src examples tests
)
(
  cd "$repo_root/python/llama_index_observability_logbrew"
  RUFF_CACHE_DIR="$cache_dir/ruff" "$tool_ruff" check src tests
)
(
  cd "$repo_root/python/langchain_logbrew"
  RUFF_CACHE_DIR="$cache_dir/ruff" "$tool_ruff" check src tests
)
(
  cd "$repo_root/python/openai_agents_logbrew"
  RUFF_CACHE_DIR="$cache_dir/ruff" "$tool_ruff" check src tests
)

"$tool_ty" check \
  --config-file "$repo_root/ty.toml" \
  --python "$tool_python" \
  --python-version 3.10 \
  --error-on-warning \
  --extra-search-path "$repo_root/python/logbrew_py/src" \
  --extra-search-path "$repo_root/python/logbrew_py/tests" \
  --extra-search-path "$repo_root/python/logbrew_fastapi/src" \
  --extra-search-path "$repo_root/python/logbrew_fastapi/tests" \
  --extra-search-path "$repo_root/python/logbrew_flask/src" \
  --extra-search-path "$repo_root/python/logbrew_django/src" \
  --extra-search-path "$repo_root/python/logbrew_django/tests" \
  --extra-search-path "$repo_root/python/llama_index_observability_logbrew/src" \
  --extra-search-path "$repo_root/python/langchain_logbrew/src" \
  --extra-search-path "$repo_root/python/openai_agents_logbrew/src" \
  python/logbrew_py/src \
  python/logbrew_py/examples \
  python/logbrew_py/tests \
  python/logbrew_fastapi/src \
  python/logbrew_fastapi/examples \
  python/logbrew_fastapi/tests \
  python/logbrew_flask/src \
  python/logbrew_flask/examples \
  python/logbrew_flask/tests \
  python/logbrew_django/src \
  python/logbrew_django/examples \
  python/logbrew_django/tests \
  python/llama_index_observability_logbrew/src \
  python/llama_index_observability_logbrew/tests \
  python/langchain_logbrew/src \
  python/langchain_logbrew/tests \
  python/openai_agents_logbrew/src \
  python/openai_agents_logbrew/tests \
  scripts/check_python_sources.py

# The capture matrix and Library Skills tools read TOML with the standard library, which needs Python 3.11.
RUFF_CACHE_DIR="$cache_dir/ruff" "$tool_ruff" check \
  --isolated \
  --target-version py311 \
  --select "$ruff_non_stylistic" \
  --ignore "$ruff_legacy_ignores" \
  tools/capture-matrix/capture_matrix.py tools/capture-matrix/dependency_changes.py \
  scripts/sync_library_skills.py tests/test_library_skills.py
"$tool_ty" check \
  --config-file "$repo_root/ty.toml" \
  --python "$tool_python" \
  --python-version 3.11 \
  --error-on-warning \
  tools/capture-matrix/capture_matrix.py tools/capture-matrix/dependency_changes.py \
  scripts/sync_library_skills.py tests/test_library_skills.py

# The AI marketplace apps run on Python 3.11 (Open WebUI) and 3.12 (Dify). The
# static environment has pydantic but not gradio or dify_plugin, so ty checks
# the shared client, the Open WebUI tool, the Dify helper, and their test.
RUFF_CACHE_DIR="$cache_dir/ruff" "$tool_ruff" check \
  --isolated \
  --target-version py311 \
  --select "$ruff_non_stylistic" \
  --ignore "$ruff_legacy_ignores" \
  apps/huggingface apps/open-webui apps/dify tests/test_ai_marketplace_apps.py
"$tool_ty" check \
  --config-file "$repo_root/ty.toml" \
  --python "$tool_python" \
  --python-version 3.11 \
  --error-on-warning \
  --extra-search-path "$repo_root/apps/dify" \
  apps/dify/logbrew_mcp.py apps/dify/logbrew_dify.py apps/open-webui/logbrew.py tests/test_ai_marketplace_apps.py

printf '%s\n' "python static analysis ok (Ruff 0.17.7, ty 1.5.0)"
