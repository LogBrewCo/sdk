#!/usr/bin/env python3
"""Measure js/logbrew-node test count, timing, LCOV coverage, and mutants.

Usage: scripts/measure_js_node_test_pruning.py PACKAGE_DIR OUTPUT_DIR [options]
Env: RUNS (3), MAX_LOAD (16), TEST_RUNNER, ONLY_SURVIVORS, MUTANT_TIMEOUT (600).
"""

from __future__ import annotations

import argparse
import contextlib
import os
import re
import shlex
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path

OPERATORS: tuple[tuple[str, str], ...] = (
    ("===", "!=="),
    ("!==", "==="),
    (" <= ", " < "),
    (" >= ", " > "),
    (" < ", " <= "),
    (" > ", " >= "),
    (" && ", " || "),
    (" || ", " && "),
    ("true", "false"),
    ("false", "true"),
    (" + ", " - "),
    (" - ", " + "),
    (" ** ", " * "),
    ("Math.min(", "Math.max("),
    ("Math.max(", "Math.min("),
    ("if (!", "if ("),
)
WORD_OPERATORS = frozenset({"true", "false"})
REMOVABLE_STATEMENT = re.compile(r"^(\s*)(return;|throw\s+new\s+[^;]+;)\s*$")
TEST_SUMMARY_RE = re.compile(r"Ran\s+(\d+)\s+tests\s+across\s+(\d+)\s+files?\.\s+\[([^\]]+)\]")
PASS_RE = re.compile(r"^\s*(\d+)\s+pass\s*$", re.MULTILINE)
FAIL_RE = re.compile(r"^\s*(\d+)\s+fail\s*$", re.MULTILINE)
FAILURE_MARKERS = ("Ran ", "fail", "error:", "Error", "AssertionError")
PRELOAD_RELATIVE = "test/.measure-link-sdk.mjs"
PRELOAD_SOURCE = """import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pkgDir = dirname(dirname(fileURLToPath(import.meta.url)));
const scopeDir = join(pkgDir, "node_modules", "@logbrew");
const sdkLink = join(scopeDir, "sdk");
if (!existsSync(sdkLink) && existsSync(join(pkgDir, "..", "logbrew-js"))) {
  mkdirSync(scopeDir, { recursive: true });
  try {
    symlinkSync("../../../logbrew-js", sdkLink, "dir");
  } catch {
    // Another run already linked the sibling @logbrew/sdk directory.
  }
}
"""


@dataclass(frozen=True)
class MutateSpec:
    relative: str
    first: int
    last: int
    test_files: tuple[str, ...]


@dataclass(frozen=True)
class MutationOptions:
    default_test_files: tuple[str, ...]
    ignore_coverage: bool
    in_place: bool
    only_test_files: bool
    resume: bool
    timeout: float


def runner_prefix() -> list[str]:
    raw = os.environ.get("TEST_RUNNER", "").strip()
    return shlex.split(raw) if raw else []


def write_preload(package: Path) -> Path:
    preload = package / PRELOAD_RELATIVE
    preload.write_text(PRELOAD_SOURCE, encoding="utf-8")
    scope_dir = package / "node_modules" / "@logbrew"
    sdk_link = scope_dir / "sdk"
    if not sdk_link.exists() and not sdk_link.is_symlink() and (package.parent / "logbrew-js").is_dir():
        scope_dir.mkdir(parents=True, exist_ok=True)
        with contextlib.suppress(FileExistsError):
            sdk_link.symlink_to("../../../logbrew-js", target_is_directory=True)
    if runner_prefix():
        run_bun_test(package, ["--pass-with-no-tests", "__bootstrap__"])
    return preload


def cleanup_preload(package: Path, had_sdk_link: bool) -> None:
    (package / PRELOAD_RELATIVE).unlink(missing_ok=True)
    if not had_sdk_link:
        scope_dir = package / "node_modules" / "@logbrew"
        sdk_link = scope_dir / "sdk"
        if sdk_link.is_symlink():
            sdk_link.unlink(missing_ok=True)
        for directory in (scope_dir, scope_dir.parent):
            with contextlib.suppress(OSError):
                directory.rmdir()


def run_bun_test(
    package: Path,
    args: list[str],
    timeout: float | None = None,
    *,
    test_timeout_ms: int = 15000,
) -> subprocess.CompletedProcess[str]:
    command = [
        *runner_prefix(),
        "bun",
        "test",
        f"--timeout={test_timeout_ms}",
        f"--preload=./{PRELOAD_RELATIVE}",
        *args,
    ]
    try:
        return subprocess.run(command, cwd=package, timeout=timeout, text=True, capture_output=True, check=False)
    except subprocess.TimeoutExpired as error:
        return subprocess.CompletedProcess(command, 124, str(error.stdout or ""), str(error.stderr or ""))


def parse_duration_seconds(raw: str) -> float:
    text = raw.strip()
    if text.endswith("ms"):
        return float(text[:-2]) / 1000.0
    return float(text[:-1]) if text.endswith("s") else float(text)


def parse_test_output(output: str) -> tuple[int, int, int, int, float | None]:
    summary = TEST_SUMMARY_RE.search(output)
    passed = PASS_RE.search(output)
    failed = FAIL_RE.search(output)
    return (
        int(summary.group(1)) if summary else 0,
        int(summary.group(2)) if summary else 0,
        int(passed.group(1)) if passed else 0,
        int(failed.group(1)) if failed else 0,
        parse_duration_seconds(summary.group(3)) if summary else None,
    )


def timed_runs(package: Path, runs: int, max_load: float, allow_fail: bool) -> tuple[int, int, int, int, list[float]]:
    times: list[float] = []
    total = files = passed = failed = 0
    for _ in range(runs):
        while not runner_prefix() and os.getloadavg()[0] >= max_load:
            time.sleep(30)
        started = time.monotonic()
        result = run_bun_test(package, ["test/"])
        elapsed = time.monotonic() - started
        combined = f"{result.stdout}\n{result.stderr}"
        if result.returncode != 0 and not allow_fail:
            sys.exit(f"bun test failed:\n{combined[-4000:]}")
        total, files, passed, failed, reported = parse_test_output(combined)
        times.append(reported if reported is not None else elapsed)
    return total, files, passed, failed, times


def is_package_source(relative_path: str) -> bool:
    normalized = relative_path.replace("\\", "/")
    return not normalized.startswith(("../", "test/")) and "/test/" not in normalized


def parse_lcov(lcov_text: str) -> tuple[set[str], int, int, int, int, int]:
    covered_lines: set[str] = set()
    non_test_files = fn_found = fn_hit = line_found = line_hit = 0
    current = ""
    for raw in lcov_text.splitlines():
        if raw.startswith("SF:"):
            current = raw[3:]
            non_test_files += 1 if is_package_source(current) else 0
        elif current and is_package_source(current):
            if raw.startswith("FNF:"):
                fn_found += int(raw[4:])
            elif raw.startswith("FNH:"):
                fn_hit += int(raw[4:])
            elif raw.startswith("DA:"):
                line_number, hits = raw[3:].split(",", 1)
                line_found += 1
                if int(hits) > 0:
                    line_hit += 1
                    covered_lines.add(f"{current}:{line_number}")
    return covered_lines, non_test_files, fn_found, fn_hit, line_found, line_hit


def collect_coverage(package: Path, output_dir: Path, allow_failures: bool) -> list[str]:
    coverage_dir = package / "coverage"
    if coverage_dir.exists():
        shutil.rmtree(coverage_dir)
    try:
        result = run_bun_test(package, ["--coverage", "--coverage-reporter=lcov", "--coverage-reporter=text", "test/"])
        combined = f"{result.stdout}\n{result.stderr}"
        if result.returncode != 0 and not allow_failures:
            sys.exit(f"bun test --coverage failed:\n{combined[-4000:]}")
        lcov_path = coverage_dir / "lcov.info"
        if not lcov_path.is_file():
            sys.exit(f"expected LCOV report at {lcov_path}")
        lcov_text = lcov_path.read_text(encoding="utf-8")
    finally:
        if coverage_dir.exists():
            shutil.rmtree(coverage_dir)

    (output_dir / "lcov.info").write_text(lcov_text, encoding="utf-8")
    covered_lines, non_test_files, fn_found, fn_hit, line_found, line_hit = parse_lcov(lcov_text)
    (output_dir / "covered-lines.txt").write_text(
        "".join(f"{entry}\n" for entry in sorted(covered_lines)),
        encoding="utf-8",
    )
    fn_pct = (100.0 * fn_hit / fn_found) if fn_found else 0.0
    line_pct = (100.0 * line_hit / line_found) if line_found else 0.0
    return [
        f"non-test files: {non_test_files}",
        f"non-test functions: {fn_hit}/{fn_found} ({fn_pct:.2f}%)",
        f"non-test lines: {line_hit}/{line_found} ({line_pct:.2f}%)",
    ]


def parse_mutate_spec(package: Path, raw_spec: str) -> MutateSpec:
    spec_part, _, tests_part = raw_spec.partition("@")
    test_files = tuple(item.strip() for item in tests_part.split(",") if item.strip()) if tests_part else ()
    if ":" in spec_part:
        relative, span = spec_part.rsplit(":", 1)
        first_str, last_str = span.split("-", 1)
        return MutateSpec(relative=relative, first=int(first_str), last=int(last_str), test_files=test_files)
    line_count = len((package / spec_part).read_text(encoding="utf-8").splitlines())
    return MutateSpec(relative=spec_part, first=1, last=line_count, test_files=test_files)


def generate_mutants(source: Path, first: int, last: int) -> list[tuple[int, str, str]]:
    found: list[tuple[int, str, str]] = []
    lines = source.read_text(encoding="utf-8").splitlines(keepends=True)
    in_block = False
    for number, line in enumerate(lines, start=1):
        stripped = line.lstrip()
        if in_block:
            in_block = "*/" not in stripped
            continue
        if stripped.startswith("/*"):
            in_block = "*/" not in stripped
            continue
        if number < first or number > last:
            continue
        if stripped.startswith(("//", "*", "import ", "export ", "module.exports")) or "= require(" in stripped:
            continue
        for old, new in OPERATORS:
            pattern = rf"\b{old}\b" if old in WORD_OPERATORS else re.escape(old)
            for index, match in enumerate(re.finditer(pattern, line)):
                mutated = line[: match.start()] + new + line[match.end() :]
                found.append((number, f"{old.strip()} -> {new.strip()} #{index + 1}", mutated))
        removed = REMOVABLE_STATEMENT.match(line.rstrip("\n"))
        if removed:
            found.append((number, "remove statement", f"{removed.group(1)}/* mutated */\n"))
    return found


def classify_run(result: subprocess.CompletedProcess[str]) -> str:
    if result.returncode == 124:
        return "timeout"
    if result.returncode == 0:
        return "survived"
    combined = f"{result.stdout}\n{result.stderr}"
    return "killed" if any(marker in combined for marker in FAILURE_MARKERS) else "error"


def check_mutant_killed(root: Path, test_files: tuple[str, ...], timeout: float, *, only_test_files: bool) -> str:
    if test_files:
        outcome = classify_run(run_bun_test(root, ["--bail=1", *test_files], timeout=timeout, test_timeout_ms=5000))
        if outcome != "survived" or only_test_files:
            return outcome
    return classify_run(run_bun_test(root, ["--bail=1", "test/"], timeout=timeout, test_timeout_ms=5000))


def evaluate_mutant(
    root: Path,
    target: Path,
    original_lines: list[str],
    *,
    number: int,
    mutated: str,
    test_files: tuple[str, ...],
    only_test_files: bool,
    timeout: float,
) -> str:
    updated = list(original_lines)
    updated[number - 1] = mutated
    target.write_text("".join(updated), encoding="utf-8")
    try:
        return check_mutant_killed(root, test_files, timeout, only_test_files=only_test_files)
    finally:
        target.write_text("".join(original_lines), encoding="utf-8")


def load_tsv_keys(path_text: str, outcomes: frozenset[str]) -> dict[tuple[str, str, str], str]:
    path = Path(path_text)
    if not path.is_file():
        return {}
    entries: dict[tuple[str, str, str], str] = {}
    for raw in path.read_text(encoding="utf-8").splitlines():
        parts = raw.split("\t")
        if len(parts) == 4 and parts[3] in outcomes:
            entries[(parts[0], parts[1], parts[2])] = parts[3]
    return entries


def load_covered_lines(output_dir: Path) -> tuple[set[str] | None, set[str]]:
    covered_path = output_dir / "covered-lines.txt"
    if not covered_path.is_file():
        return None, set()
    entries = {line.strip() for line in covered_path.read_text(encoding="utf-8").splitlines() if line.strip()}
    files = {entry.rsplit(":", 1)[0] for entry in entries if ":" in entry}
    return entries, files


def prepare_work_package(package: Path, *, in_place: bool) -> tuple[Path | None, Path]:
    if in_place:
        return None, package
    temp_work = Path(tempfile.mkdtemp(prefix="js-node-test-pruning-")).resolve()
    sibling_sdk = package.parent / "logbrew-js"
    if sibling_sdk.is_dir():
        (temp_work / "logbrew-js").symlink_to(sibling_sdk, target_is_directory=True)
    work_pkg = temp_work / package.name
    shutil.copytree(package, work_pkg, ignore=shutil.ignore_patterns("node_modules", "coverage"))
    return temp_work, work_pkg


def run_mutations(package: Path, specs: list[str], output_dir: Path, options: MutationOptions) -> list[str]:
    covered_lines, covered_files = (None, set()) if options.ignore_coverage else load_covered_lines(output_dir)
    only_path = os.environ.get("ONLY_SURVIVORS", "").strip()
    only = set(load_tsv_keys(only_path, frozenset({"survived"}))) if only_path else None
    mutants_path = output_dir / "mutants.tsv"
    completed = (
        load_tsv_keys(str(mutants_path), frozenset({"killed", "survived", "uncovered"})) if options.resume else {}
    )

    temp_work, work_pkg = prepare_work_package(package, in_place=options.in_place)
    sdk_link_path = work_pkg / "node_modules" / "@logbrew" / "sdk"
    had_sdk_link = sdk_link_path.exists() or sdk_link_path.is_symlink()
    write_preload(work_pkg)

    results: dict[str, int] = {}
    try:
        with mutants_path.open("w", encoding="utf-8") as handle:
            for raw_spec in specs:
                spec = parse_mutate_spec(work_pkg, raw_spec)
                target = work_pkg / spec.relative
                original_lines = target.read_text(encoding="utf-8").splitlines(keepends=True)
                target_tests = spec.test_files or options.default_test_files
                for number, operator, mutated in generate_mutants(target, spec.first, spec.last):
                    key = (spec.relative, str(number), operator)
                    if only is not None and key not in only:
                        continue
                    uncovered = (
                        covered_lines is not None
                        and spec.relative in covered_files
                        and f"{spec.relative}:{number}" not in covered_lines
                    )
                    if key in completed:
                        outcome = completed[key]
                    elif uncovered:
                        outcome = "uncovered"
                    else:
                        outcome = evaluate_mutant(
                            work_pkg,
                            target,
                            original_lines,
                            number=number,
                            mutated=mutated,
                            test_files=target_tests,
                            only_test_files=options.only_test_files,
                            timeout=options.timeout,
                        )
                    results[outcome] = results.get(outcome, 0) + 1
                    handle.write(f"{spec.relative}\t{number}\t{operator}\t{outcome}\n")
                    handle.flush()
    finally:
        cleanup_preload(work_pkg, had_sdk_link)
        if temp_work is not None:
            shutil.rmtree(temp_work, ignore_errors=True)

    counts = ", ".join(f"{count} {label}" for label, count in sorted(results.items()))
    return [f"mutants: {counts or '0'}"]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("package_dir", type=Path)
    parser.add_argument("output_dir", type=Path)
    parser.add_argument("--mutate", action="append", default=[], metavar="FILE[:FIRST-LAST][@TEST,...]")
    parser.add_argument("--test-file", action="append", default=[], metavar="PATH")
    parser.add_argument("--mutants-only", action="store_true")
    parser.add_argument("--ignore-coverage", action="store_true")
    parser.add_argument("--in-place", action="store_true")
    parser.add_argument("--only-test-files", action="store_true")
    parser.add_argument("--resume", action="store_true")
    parser.add_argument("--allow-failures", action="store_true")
    args = parser.parse_args()

    package, output_dir = args.package_dir.resolve(), args.output_dir.resolve()
    output_dir.mkdir(parents=True, exist_ok=True)
    runs = int(os.environ.get("RUNS", "3"))
    max_load = float(os.environ.get("MAX_LOAD", "16"))
    timeout = float(os.environ.get("MUTANT_TIMEOUT", "600"))

    if not args.mutants_only:
        sdk_link_path = package / "node_modules" / "@logbrew" / "sdk"
        had_sdk_link = sdk_link_path.exists() or sdk_link_path.is_symlink()
        write_preload(package)
        try:
            total, files, passed, failed, times = timed_runs(package, runs, max_load, args.allow_failures)
            coverage_lines = collect_coverage(package, output_dir, args.allow_failures)
        finally:
            cleanup_preload(package, had_sdk_link)
        summary = [
            f"tests: {total} across {files} files ({passed} pass, {failed} fail)",
            f"wall seconds: {' '.join(f'{value:.2f}' for value in times)} (median {statistics.median(times):.2f})",
            *coverage_lines,
        ]
        (output_dir / "summary.txt").write_text("\n".join(summary) + "\n", encoding="utf-8")

    if args.mutate:
        options = MutationOptions(
            default_test_files=tuple(args.test_file),
            ignore_coverage=args.ignore_coverage,
            in_place=args.in_place,
            only_test_files=args.only_test_files,
            resume=args.resume,
            timeout=timeout,
        )
        lines = run_mutations(package, args.mutate, output_dir, options)
        with (output_dir / "summary.txt").open("a", encoding="utf-8") as handle:
            handle.write("\n".join(lines) + "\n")

    print((output_dir / "summary.txt").read_text(encoding="utf-8"), end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
