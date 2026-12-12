#!/usr/bin/env bash
set -Eeuo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tool_env="${LOGBREW_PYTHON_STATIC_ENV:-${XDG_DATA_HOME:-$HOME/.local/share}/logbrew-tools/python-static/ruff-0.17.5-mypy-2.4.1}"
cache_dir="${LOGBREW_PYTHON_STATIC_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/logbrew/python-static/ruff-0.17.5-mypy-2.4.1}"
mkdir -p "$cache_dir"

tool_python="$tool_env/bin/python"
tool_ruff="$tool_env/bin/ruff"
if [[ ! -x "$tool_python" || ! -x "$tool_ruff" ]]; then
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

cd "$repo_root"

RUFF_CACHE_DIR="$cache_dir/ruff" "$tool_ruff" check \
  --isolated \
  --target-version py310 \
  --line-length 120 \
  --select E,F,I,UP,B,SIM,PERF,RUF,PL \
  --ignore PLR2004,PLR0913 \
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

# Flask uses its package's all-rules policy and reviewed compatibility exceptions.
(
  cd "$repo_root/python/logbrew_flask"
  RUFF_CACHE_DIR="$cache_dir/ruff" "$tool_ruff" check src examples tests
)

# The LlamaIndex instrumentation uses its package's all-rules policy too.
(
  cd "$repo_root/python/llama_index_observability_logbrew"
  RUFF_CACHE_DIR="$cache_dir/ruff" "$tool_ruff" check src tests
  RUFF_CACHE_DIR="$cache_dir/ruff" "$tool_ruff" format --check src tests
)

# The LangChain middleware uses the same all-rules policy as Flask.
(
  cd "$repo_root/python/langchain_logbrew"
  RUFF_CACHE_DIR="$cache_dir/ruff" "$tool_ruff" check src tests
  RUFF_CACHE_DIR="$cache_dir/ruff" "$tool_ruff" format --check src tests
)

# The OpenAI Agents SDK processor uses the same all-rules policy.
(
  cd "$repo_root/python/openai_agents_logbrew"
  RUFF_CACHE_DIR="$cache_dir/ruff" "$tool_ruff" check src tests
  RUFF_CACHE_DIR="$cache_dir/ruff" "$tool_ruff" format --check src tests
)

MYPYPATH="$repo_root/python/logbrew_py/src:$repo_root/python/logbrew_py/tests:$repo_root/python/logbrew_fastapi/src:$repo_root/python/logbrew_fastapi/tests:$repo_root/python/logbrew_flask/src:$repo_root/python/logbrew_django/src:$repo_root/python/logbrew_django/tests:$repo_root/python/llama_index_observability_logbrew/src:$repo_root/python/langchain_logbrew/src:$repo_root/python/openai_agents_logbrew/src" "$tool_python" -m mypy \
  --strict \
  --python-version 3.10 \
  --explicit-package-bases \
  --cache-dir "$cache_dir/mypy" \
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
  --line-length 120 \
  --select E,F,I,UP,B,SIM,PERF,RUF,PL \
  --ignore PLR2004,PLR0913 \
  tools/capture-matrix/capture_matrix.py tools/capture-matrix/dependency_changes.py \
  scripts/sync_library_skills.py tests/test_library_skills.py
"$tool_python" -m mypy --strict --python-version 3.11 --cache-dir "$cache_dir/mypy" \
  tools/capture-matrix/capture_matrix.py tools/capture-matrix/dependency_changes.py \
  scripts/sync_library_skills.py tests/test_library_skills.py

# The AI marketplace apps run on Python 3.11 (Open WebUI) and 3.12 (Dify). The
# static environment has pydantic but not gradio or dify_plugin, so mypy checks
# the shared client, the Open WebUI tool, the Dify helper, and their test.
RUFF_CACHE_DIR="$cache_dir/ruff" "$tool_ruff" check \
  --isolated \
  --target-version py311 \
  --line-length 120 \
  --select E,F,I,UP,B,SIM,PERF,RUF,PL \
  --ignore PLR2004,PLR0913 \
  apps/huggingface apps/open-webui apps/dify tests/test_ai_marketplace_apps.py
MYPYPATH="$repo_root/apps/dify" "$tool_python" -m mypy --strict --python-version 3.11 --cache-dir "$cache_dir/mypy" \
  apps/dify/logbrew_mcp.py apps/dify/logbrew_dify.py apps/open-webui/logbrew.py tests/test_ai_marketplace_apps.py

printf '%s\n' "python static analysis ok"
