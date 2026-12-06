#!/usr/bin/env python3
"""Measure one Python package's unit tests so a test deletion can be proved safe.

Usage: measure_python_package_test_pruning.py PACKAGE_DIR OUTPUT_DIR

Run it with an interpreter that has the package's test dependencies and
coverage.py, once on the base commit and once on the changed commit, then
compare the outputs:
  summary.txt       test count, suite wall times and their median, and line
                    and branch coverage of PACKAGE_DIR/src
  covered-arcs.txt  every covered line and branch arc of PACKAGE_DIR/src
  subsets.tsv       each test whose covered lines another single test also
                    covers, and that test: a lead for a duplicate, not a
                    verdict, because the assertions can differ
A deletion keeps coverage when covered-arcs.txt is the same.

Environment: RUNS (timed runs, default 3), MAX_LOAD (a timed run waits until
the 1-minute load average is under it, default 16).
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def wait_for_load(max_load: float) -> None:
    while os.getloadavg()[0] >= max_load:
        time.sleep(30)


def main(arguments: list[str]) -> int:
    if len(arguments) != 2:
        print(__doc__, file=sys.stderr)
        return 2
    package = Path(arguments[0]).resolve()
    output = Path(arguments[1]).resolve()
    output.mkdir(parents=True, exist_ok=True)
    environment = {**os.environ, "PYTHONPATH": str(package / "src"), "PYTHONDONTWRITEBYTECODE": "1"}
    suite = [sys.executable, "-m", "unittest", "discover", "-s", "tests", "-p", "test_*.py"]

    times = []
    for _ in range(int(os.environ.get("RUNS", "3"))):
        wait_for_load(float(os.environ.get("MAX_LOAD", "16")))
        started = time.monotonic()
        subprocess.run(suite, cwd=package, env=environment, check=True, capture_output=True)
        times.append(time.monotonic() - started)

    with tempfile.TemporaryDirectory() as temporary:
        data = Path(temporary) / "coverage"
        report = Path(temporary) / "coverage.json"
        settings = Path(temporary) / "coveragerc"
        # Child Python processes, such as an example a test runs, count too.
        settings.write_text(
            f"[run]\nbranch = True\nparallel = True\npatch = subprocess\ndynamic_context = test_function\n"
            f"data_file = {data}\nsource = {package / 'src'}\n",
            encoding="utf-8",
        )
        result = subprocess.run(
            [sys.executable, "-m", "coverage", "run", f"--rcfile={settings}", *suite[1:]],
            cwd=package, env=environment, check=False, capture_output=True, text=True,
        )
        if result.returncode:
            print(result.stdout[-2000:], result.stderr[-4000:], file=sys.stderr)
            return 1
        for command in (["combine", "--quiet"], ["json", "--quiet", "--show-contexts", "-o", str(report)]):
            subprocess.run(
                [sys.executable, "-m", "coverage", *command, f"--rcfile={settings}"], cwd=package, check=True
            )
        coverage = json.loads(report.read_text(encoding="utf-8"))

    tests_run = next(line for line in result.stderr.splitlines() if line.startswith("Ran "))
    arcs: list[str] = []
    per_test: dict[str, set[str]] = {}
    for path, data in sorted(coverage["files"].items()):
        relative = os.path.relpath(path, package)
        arcs += [f"{relative}:{line}" for line in data["executed_lines"]]
        arcs += [f"{relative}:{start}->{end}" for start, end in data.get("executed_branches", [])]
        for line, contexts in data.get("contexts", {}).items():
            for context in contexts:
                if context:
                    per_test.setdefault(context, set()).add(f"{relative}:{line}")
    (output / "covered-arcs.txt").write_text("".join(f"{arc}\n" for arc in sorted(arcs)), encoding="utf-8")
    rows = []
    for name, lines in sorted(per_test.items()):
        owners = [other for other, theirs in per_test.items() if other != name and lines <= theirs]
        if owners:
            owner = min(owners, key=lambda other: (len(per_test[other]), other))
            rows.append(f"{name}\t{len(lines)}\t{owner}\t{len(per_test[owner])}\n")
    (output / "subsets.tsv").write_text("".join(rows), encoding="utf-8")
    totals = coverage["totals"]
    ordered = sorted(times)
    summary = (
        f"{tests_run}\n"
        f"wall seconds: {' '.join(f'{value:.2f}' for value in times)} (median {ordered[len(ordered) // 2]:.2f})\n"
        f"lines {totals['covered_lines']}/{totals['num_statements']}\n"
        f"branches {totals['covered_branches']}/{totals['num_branches']}\n"
    )
    (output / "summary.txt").write_text(summary, encoding="utf-8")
    print(summary, end="")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
