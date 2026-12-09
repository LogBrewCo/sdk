#!/usr/bin/env python3
"""Measure the .NET package tests so a test deletion can be proved safe.

Usage:
  scripts/measure_dotnet_test_pruning.py PACKAGE_DIR OUTPUT_DIR [--mutate FILE:FIRST-LAST ...]

PACKAGE_DIR is a copy of dotnet/logbrew-dotnet (for example the base commit
from `git archive`). Run the script once on the base commit and once on the
changed commit, then compare the two outputs:
  summary.txt         test counts of each test project, suite wall times and
                      their median, and line and branch coverage of src/
  covered-lines.txt   every line of src/ that a test runs, with its covered
                      branch count
  mutants.tsv         each mutant of the --mutate line ranges and its result:
                      killed, survived, uncovered (no test runs its line), or
                      skipped (it does not compile)
A deletion is safe when covered-lines.txt is the same and every mutant that
was killed before is still killed.

Each mutant rebuilds the package and runs the test projects one at a time
until one fails. A test project stops at its first failed assertion, so a
killed mutant ends early.
Environment: RUNS (timed runs, default 3), COVERLET (the coverlet.console
command, default coverlet on PATH), BUILD_DIR (build
output folder, default a temporary folder that the script deletes),
ONLY_SURVIVORS (a mutants.tsv from another run: run only the mutants that
survived there, for example the base commit's run of the changed commit's
survivors), MUTANT_TIMEOUT (seconds one test project may run for a mutant,
default 300).
"""

from __future__ import annotations

import argparse
import os
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
from pathlib import Path

TEST_PROJECTS = (
    "LogBrew.Tests",
    "LogBrew.AspNetCore.Tests",
    "LogBrew.EntityFrameworkCore.Tests",
    "LogBrew.Hangfire.Tests",
    "LogBrew.HttpClient.Tests",
    "LogBrew.OpenTelemetry.Tests",
    "LogBrew.StackExchangeRedis.Tests",
)

# Each operator swaps one token for another; one mutant per match.
OPERATORS = (
    ("==", "!="),
    ("!=", "=="),
    (" <= ", " < "),
    (" >= ", " > "),
    (" < ", " <= "),
    (" > ", " >= "),
    ("&&", "||"),
    ("||", "&&"),
    ("true", "false"),
    ("false", "true"),
    (" + 1", " - 1"),
    (" - 1", " + 1"),
    ("if (!", "if ("),
)
WORD_OPERATORS = {"true", "false"}
# A call, assignment, or increment statement, which the "remove statement" mutant deletes.
STATEMENT = re.compile(
    r"^(\s*)("
    r"(?:[A-Za-z_][\w.]*\??\.)?[A-Za-z_]\w*(?:<[^;=]*>)?\(.*\);"
    r"|[A-Za-z_][\w.\[\]]* (?:\+|-)?= [^;]*;"
    r"|[A-Za-z_][\w.]*(?:\+\+|--);"
    r")\s*$"
)


def run(
    command: list[str], cwd: Path | None = None, timeout: float | None = None, env: dict[str, str] | None = None
) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(command, cwd=cwd, timeout=timeout, env=env, text=True, capture_output=True, check=False)
    except subprocess.TimeoutExpired as error:
        return subprocess.CompletedProcess(command, 124, str(error.stdout or ""), str(error.stderr or ""))


QUICK_BUILD = ("-p:TreatWarningsAsErrors=false", "-p:RunAnalyzers=false", "-p:EnforceCodeStyleInBuild=false")


def build(package: Path, build_dir: Path, quick: bool, report: bool = False) -> bool:
    flags = QUICK_BUILD if quick else ()
    for project in TEST_PROJECTS:
        result = run(
            [
                "dotnet",
                "build",
                str(package / "tests" / project / f"{project}.csproj"),
                "--configuration",
                "Release",
                "--artifacts-path",
                str(build_dir),
                "--nologo",
                "--disable-build-servers",
                "-v",
                "q",
                *flags,
            ]
        )
        if result.returncode != 0:
            if report or not quick:
                sys.stderr.write(result.stdout[-4000:] + result.stderr[-4000:])
            return False
    return True


def test_dll(build_dir: Path, project: str) -> Path:
    return build_dir / "bin" / project / "release" / f"{project}.dll"


def count_tests(output: str) -> int:
    """Read the count a test program prints; a program without one is 1 test."""
    counts = re.findall(r"\((\d+) tests\)|\{\"tests\":(\d+)\}", output)
    return sum(int(first or second) for first, second in counts) if counts else 1


def timed_runs(build_dir: Path, runs: int) -> tuple[dict[str, int], list[float], dict[str, list[float]]]:
    counts: dict[str, int] = {}
    totals: list[float] = []
    per_project: dict[str, list[float]] = {project: [] for project in TEST_PROJECTS}
    for _ in range(runs):
        total = 0.0
        for project in TEST_PROJECTS:
            start = time.monotonic()
            result = run(["dotnet", str(test_dll(build_dir, project))], cwd=test_dll(build_dir, project).parent)
            elapsed = time.monotonic() - start
            if result.returncode != 0:
                sys.exit(f"{project} failed:\n{result.stdout[-4000:]}{result.stderr[-4000:]}")
            counts[project] = count_tests(result.stdout + result.stderr)
            per_project[project].append(elapsed)
            total += elapsed
        totals.append(total)
    return counts, totals, per_project


def coverage(package: Path, build_dir: Path, work: Path, output_dir: Path) -> list[str]:
    """Runs each test project under coverlet, which instruments the LogBrew assemblies on disk.

    Child processes that a test starts load the same instrumented assemblies, so their lines count too.
    """
    tool = os.environ.get("COVERLET", "coverlet").split()
    reports = []
    for project in TEST_PROJECTS:
        report = work / f"{project}.cobertura.xml"
        dll = test_dll(build_dir, project)
        result = run(
            [
                *tool,
                str(dll),
                "--target",
                "dotnet",
                "--targetargs",
                str(dll),
                "--include",
                "[LogBrew*]*",
                "--exclude",
                "[*.Tests]*",
                "--format",
                "cobertura",
                "--output",
                str(report),
            ],
            cwd=dll.parent,
        )
        if result.returncode != 0 or not report.exists():
            sys.exit(f"coverage of {project} failed:\n{result.stdout[-4000:]}{result.stderr[-4000:]}")
        reports.append(report)

    source_root = str((package / "src").resolve())
    lines: dict[tuple[str, int], list[int]] = {}
    for report in reports:
        tree = ET.parse(report)
        sources = [Path(source.text or "") for source in tree.iter("source")]
        for cls in tree.iter("class"):
            filename = cls.get("filename", "")
            candidates = [Path(filename)] if Path(filename).is_absolute() else [root / filename for root in sources]
            resolved = next((str(path.resolve()) for path in candidates if path.exists()), "")
            if not resolved.startswith(source_root):
                continue
            relative = os.path.relpath(resolved, source_root)
            for line in cls.iter("line"):
                key = (relative, int(line.get("number", "0")))
                hits = int(line.get("hits", "0"))
                covered, total = 0, 0
                match = re.search(r"\((\d+)/(\d+)\)", line.get("condition-coverage", ""))
                if match:
                    covered, total = int(match.group(1)), int(match.group(2))
                entry = lines.setdefault(key, [0, 0, 0])
                entry[0] = max(entry[0], 1 if hits > 0 else 0)
                entry[1] = max(entry[1], covered)
                entry[2] = max(entry[2], total)

    with (output_dir / "covered-lines.txt").open("w") as handle:
        for (relative, number), (hit, covered, total) in sorted(lines.items()):
            if hit:
                handle.write(f"{relative}:{number} branches {covered}/{total}\n")
    line_hit = sum(entry[0] for entry in lines.values())
    branch_hit = sum(entry[1] for entry in lines.values())
    branch_total = sum(entry[2] for entry in lines.values())
    return [
        f"lines of src covered: {line_hit} of {len(lines)}",
        f"branches of src covered: {branch_hit} of {branch_total}",
    ]


def mutants(source: Path, first: int, last: int) -> list[tuple[int, str, str]]:
    found = []
    text = source.read_text().splitlines(keepends=True)
    for number in range(first, last + 1):
        line = text[number - 1]
        code = line.split("//", 1)[0]
        if code.lstrip().startswith(("using ", "[", "///")) or code.count('"') % 2:
            continue
        for old, new in OPERATORS:
            pattern = rf"\b{old}\b" if old in WORD_OPERATORS else re.escape(old)
            for index, match in enumerate(re.finditer(pattern, code)):
                mutated = line[: match.start()] + new + line[match.end() :]
                found.append((number, f"{old.strip()} -> {new.strip()} #{index + 1}", mutated))
        statement = STATEMENT.match(code.rstrip("\n"))
        if statement and not code.lstrip().startswith(("return", "throw", "var ", "yield", "break", "continue")):
            found.append((number, "remove statement", statement.group(1) + ";\n"))
    return found


def killed(copy: Path, build_dir: Path, timeout: float) -> str:
    """Builds and runs one test project at a time and stops at the first that fails."""
    built = False
    for project in TEST_PROJECTS:
        result = run(
            [
                "dotnet",
                "build",
                str(copy / "tests" / project / f"{project}.csproj"),
                "--configuration",
                "Release",
                "--artifacts-path",
                str(build_dir),
                "--nologo",
                "--disable-build-servers",
                "-v",
                "q",
                *QUICK_BUILD,
            ]
        )
        if result.returncode != 0:
            return "killed" if built else "skipped"
        built = True
        dll = test_dll(build_dir, project)
        if run(["dotnet", str(dll)], cwd=dll.parent, timeout=timeout).returncode != 0:
            return "killed"
    return "survived"


def mutate(package: Path, work: Path, ranges: list[str], output_dir: Path, timeout: float) -> list[str]:
    covered = {line.split(" ", 1)[0] for line in (output_dir / "covered-lines.txt").read_text().splitlines()}
    only = None
    if os.environ.get("ONLY_SURVIVORS"):
        only = {
            tuple(line.split("\t")[:3])
            for line in Path(os.environ["ONLY_SURVIVORS"]).read_text().splitlines()
            if line.endswith("\tsurvived")
        }
    copy = work / "mutants" / "dotnet" / "logbrew-dotnet"
    shutil.copytree(package, copy, ignore=shutil.ignore_patterns("bin", "obj"))
    build_dir = work / "mutants" / "build"
    if not build(copy, build_dir, quick=True, report=True):
        sys.exit("the unmutated package does not build")
    results: dict[str, int] = {}
    with (output_dir / "mutants.tsv").open("w") as handle:
        for spec in ranges:
            relative, span = spec.rsplit(":", 1)
            first, last = (int(value) for value in span.split("-"))
            target = copy / "src" / relative
            original = target.read_text()
            for number, operator, mutated in mutants(target, first, last):
                if only is not None and (relative, str(number), operator) not in only:
                    continue
                if f"{relative}:{number}" not in covered:
                    result = "uncovered"
                else:
                    lines = original.splitlines(keepends=True)
                    lines[number - 1] = mutated
                    target.write_text("".join(lines))
                    result = killed(copy, build_dir, timeout)
                    target.write_text(original)
                results[result] = results.get(result, 0) + 1
                handle.write(f"{relative}\t{number}\t{operator}\t{result}\n")
                handle.flush()
    return ["mutants: " + ", ".join(f"{count} {result}" for result, count in sorted(results.items()))]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("package_dir", type=Path)
    parser.add_argument("output_dir", type=Path)
    parser.add_argument(
        "--mutate",
        action="append",
        default=[],
        metavar="FILE:FIRST-LAST",
        help="line range of a file under src/ to mutate",
    )
    parser.add_argument(
        "--mutants-only",
        action="store_true",
        help="skip the timed runs and coverage and reuse OUTPUT_DIR/covered-lines.txt",
    )
    args = parser.parse_args()
    package = args.package_dir.resolve()
    output_dir = args.output_dir.resolve()
    output_dir.mkdir(parents=True, exist_ok=True)
    runs = int(os.environ.get("RUNS", "3"))

    # Resolve the temporary folder: on macOS it sits behind a symbolic link, and NuGet then drops the
    # project references' packages from the restore.
    work = Path(tempfile.mkdtemp(prefix="dotnet-test-pruning-")).resolve()
    build_dir = Path(os.environ["BUILD_DIR"]).resolve() if os.environ.get("BUILD_DIR") else work / "build"
    summary: list[str] = []
    try:
        if not args.mutants_only:
            if not build(package, build_dir, quick=False):
                sys.exit("build failed")
            counts, totals, per_project = timed_runs(build_dir, runs)
            summary = [
                f"tests in {project}: {counts[project]}, median {statistics.median(per_project[project]):.2f} s"
                for project in TEST_PROJECTS
            ]
            summary.append(f"tests: {sum(counts.values())}")
            summary.append("suite wall times: " + " ".join(f"{value:.2f}" for value in totals))
            summary.append(f"suite wall time median: {statistics.median(totals):.2f} s")
            summary.extend(coverage(package, build_dir, work, output_dir))
            (output_dir / "summary.txt").write_text("\n".join(summary) + "\n")
        if args.mutate:
            summary = mutate(
                package, work, args.mutate, output_dir, timeout=float(os.environ.get("MUTANT_TIMEOUT", "300"))
            )
            with (output_dir / "summary.txt").open("a") as handle:
                handle.write("\n".join(summary) + "\n")
        print((output_dir / "summary.txt").read_text())
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    main()
