#!/usr/bin/env bash
# Measures the repository contract tests in tests/ so a test deletion can be
# proved safe.
#
# Usage: scripts/measure_python_test_pruning.sh OUTPUT_DIR
#
# Run the script once on the base commit and once on the changed commit, then
# compare the two outputs (CI runs the suite with python3, so the timed runs
# do too):
#   summary.txt        test and module counts, contract-suite wall times and
#                      their median, and line and branch coverage of non-test
#                      code
#   covered-arcs.txt   every covered line and branch arc of non-test code,
#                      child Python processes included
#   test-lines.tsv     each test that runs non-test code in its own process,
#                      and the number of those lines
#   module-lines.tsv   each test module and the number of non-test lines it
#                      runs, child Python processes included
# A deletion is safe when covered-arcs.txt is the same. A test whose module and
# test rows show 0 lines runs no non-test code, so no mutant of that code can
# fail it, and its deletion cannot change the set of killed mutants.
#
# Environment: RUNS (timed runs, default 3), MAX_LOAD (a timed run waits until
# the 1-minute load average is under it, default 16).
set -Eeuo pipefail

if (($# != 1)); then
  printf 'usage: %s OUTPUT_DIR\n' "$0" >&2
  exit 2
fi
output_dir="$(mkdir -p "$1" && cd "$1" && pwd)"
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"
runs="${RUNS:-3}"
max_load="${MAX_LOAD:-16}"

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT
python3 -m venv "$tmp_dir/venv"
"$tmp_dir/venv/bin/python" -m pip install --quiet --disable-pip-version-check --require-hashes \
  --requirement scripts/lockfiles/python/requirements-test-pruning.txt
python="$tmp_dir/venv/bin/python"

load_average() {
  sysctl -n vm.loadavg 2>/dev/null | awk '{print $2}' || awk '{print $1}' /proc/loadavg
}

times=()
for ((run = 1; run <= runs; run++)); do
  while awk -v load="$(load_average)" -v max="$max_load" 'BEGIN { exit !(load >= max) }'; do
    sleep 30
  done
  started="$("$python" -c 'import time; print(time.monotonic())')"
  suite_output="$(python3 scripts/run_python_contract_tests.py)"
  times+=("$("$python" -c "import time; print(f'{time.monotonic() - $started:.2f}')")")
done

cat >"$tmp_dir/coveragerc" <<'EOF'
[run]
branch = True
parallel = True
patch = subprocess
dynamic_context = test_function
source = .
omit =
    tests/*
    */tests/*
    */test/*
    */site-packages/*
    */node_modules/*
EOF
export COVERAGE_RCFILE="$tmp_dir/coveragerc"
mkdir "$tmp_dir/data"
: >"$output_dir/module-lines.tsv"
for module in tests/test_*.py; do
  name="$(basename "$module" .py)"
  COVERAGE_FILE="$tmp_dir/data/.coverage.$name" PYTHONDONTWRITEBYTECODE=1 \
    "$python" -m coverage run -m unittest "$module" >/dev/null 2>&1 || {
    printf '%s failed under coverage\n' "$module" >&2
    exit 1
  }
  "$python" -m coverage combine --quiet --keep --data-file="$tmp_dir/$name.coverage" \
    "$tmp_dir"/data/.coverage."$name".* 2>/dev/null || true
  # A module that runs no non-test code leaves no data to report.
  lines="$("$python" -m coverage json --quiet --data-file="$tmp_dir/$name.coverage" -o - 2>/dev/null |
    "$python" -c 'import json, sys; print(json.load(sys.stdin)["totals"]["covered_lines"])' 2>/dev/null)" || lines=0
  printf '%s\t%s\n' "$name" "$lines" >>"$output_dir/module-lines.tsv"
done
"$python" -m coverage combine --quiet --data-file="$tmp_dir/all.coverage" "$tmp_dir"/data/.coverage.*
"$python" -m coverage json --quiet --show-contexts --data-file="$tmp_dir/all.coverage" -o "$tmp_dir/all.json"

"$python" - "$tmp_dir/all.json" "$output_dir" <<'EOF'
import collections
import json
import sys
from pathlib import Path

report = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
output = Path(sys.argv[2])
arcs, per_test = [], collections.Counter()
for path, data in sorted(report["files"].items()):
    arcs += [f"{path}:{line}" for line in data["executed_lines"]]
    arcs += [f"{path}:{start}->{end}" for start, end in data.get("executed_branches", [])]
    for contexts in data.get("contexts", {}).values():
        for context in set(contexts):
            if context:
                per_test[context] += 1
(output / "covered-arcs.txt").write_text("".join(f"{arc}\n" for arc in sorted(arcs)), encoding="utf-8")
(output / "test-lines.tsv").write_text(
    "".join(f"{test}\t{count}\n" for test, count in sorted(per_test.items())), encoding="utf-8"
)
totals = report["totals"]
(output / "coverage.txt").write_text(
    f"lines {totals['covered_lines']}/{totals['num_statements']}\n"
    f"branches {totals['covered_branches']}/{totals['num_branches']}\n",
    encoding="utf-8",
)
EOF

median="$(printf '%s\n' "${times[@]}" | sort -n | awk '{a[NR]=$1} END {print a[int((NR+1)/2)]}')"
{
  printf '%s\n' "$suite_output"
  printf 'wall seconds: %s (median %s)\n' "${times[*]}" "$median"
  cat "$output_dir/coverage.txt"
} >"$output_dir/summary.txt"
rm "$output_dir/coverage.txt"
cat "$output_dir/summary.txt"
