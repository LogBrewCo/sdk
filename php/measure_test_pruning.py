#!/usr/bin/env python3
"""Measure the PHP SDK test suite count, wall time, phpdbg coverage, and mutants.

Usage: php/measure_test_pruning.py PACKAGE_DIR OUTPUT_DIR [options]
Env: RUNS (3), MAX_LOAD (16), MUTANT_TIMEOUT (120).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import statistics
import subprocess
import sys
import tempfile
import time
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
    ("if (!", "if ("),
    ("if ($", "if (!$"),
)
WORD_OPERATORS = frozenset({"true", "false"})
REMOVABLE_STATEMENT = re.compile(r"^(\s*)(return;|throw\s+[^;]+;)\s*$")
ASSERTION_CALL_RE = re.compile(
    r"(?<!function )\b(?:assertTrue|expectThrows|expectSdkError|persistentContractAssert"
    r"|expectTelemetryContextError|assertExampleResult)\s*\("
    r"|\$assert\s*\("
)
SUBPROCESS_CALL_RE = re.compile(r"(?<!function )\brunCommand\s*\(")
NAMED_SUITE_RE = re.compile(
    r"(?:PHP HTTP client tracing tests passed|php persistent delivery contract checks passed"
    r"|php Monolog error callback checks passed)\s*\((\d+)\)"
)

PHPDBG_HARNESS = r"""<?php
declare(strict_types=1);

$entry = $argv[1] ?? '';
$srcDir = realpath($argv[2] ?? '');
$outFile = $argv[3] ?? '';
if ($entry === '' || !is_string($srcDir) || $outFile === '') {
    fwrite(STDERR, "invalid coverage harness arguments\n");
    exit(2);
}

$parentPid = getmypid();
$srcPrefix = rtrim($srcDir, DIRECTORY_SEPARATOR) . DIRECTORY_SEPARATOR;

register_shutdown_function(static function () use ($parentPid, $srcDir, $srcPrefix, $outFile): void {
    if (getmypid() !== $parentPid) {
        return;
    }
    $oplog = phpdbg_end_oplog();
    $iterator = new RecursiveIteratorIterator(new RecursiveDirectoryIterator($srcDir));
    foreach ($iterator as $file) {
        if ($file instanceof SplFileInfo && $file->isFile() && $file->getExtension() === 'php') {
            require_once $file->getPathname();
        }
    }
    $executable = phpdbg_get_executable();

    $execMap = [];
    if (is_array($executable)) {
        foreach ($executable as $path => $lines) {
            $resolved = realpath((string) $path);
            if (!is_string($resolved) || !str_starts_with($resolved, $srcPrefix) || !is_array($lines)) {
                continue;
            }
            $rel = substr($resolved, strlen($srcPrefix));
            $execMap[$rel] = array_map('intval', array_keys($lines));
        }
    }

    $hitMap = [];
    if (is_array($oplog)) {
        foreach ($oplog as $path => $lines) {
            $resolved = realpath((string) $path);
            if (!is_string($resolved) || !str_starts_with($resolved, $srcPrefix) || !is_array($lines)) {
                continue;
            }
            $rel = substr($resolved, strlen($srcPrefix));
            $covered = [];
            foreach ($lines as $lineNumber => $hits) {
                if ((int) $hits > 0) {
                    $covered[] = (int) $lineNumber;
                }
            }
            $hitMap[$rel] = $covered;
        }
    }

    file_put_contents($outFile, json_encode(['executable' => $execMap, 'hits' => $hitMap], JSON_THROW_ON_ERROR));
});

phpdbg_start_oplog();
require $entry;
"""


def run_php(package: Path, script: str, timeout: float | None = None) -> subprocess.CompletedProcess[str]:
    command = ["nice", "-n", "19", "php", script]
    try:
        return subprocess.run(command, cwd=package, timeout=timeout, text=True, capture_output=True, check=False)
    except subprocess.TimeoutExpired as error:
        return subprocess.CompletedProcess(command, 124, str(error.stdout or ""), str(error.stderr or ""))


def count_suite_inventory(package: Path, output: str) -> dict[str, int]:
    tests_dir = package / "tests"
    test_files = sorted(tests_dir.glob("*.php"))
    assertions = 0
    subprocesses = 0
    lines = 0
    for path in test_files:
        text = path.read_text(encoding="utf-8")
        lines += len(text.splitlines())
        assertions += len(ASSERTION_CALL_RE.findall(text))
        subprocesses += len(SUBPROCESS_CALL_RE.findall(text))
    combined_output = output
    contract_script = tests_dir / "persistent_delivery_contract.php"
    if contract_script.is_file():
        contract_result = run_php(package, "tests/persistent_delivery_contract.php")
        if contract_result.returncode == 0:
            combined_output = f"{combined_output}\n{contract_result.stdout}"
    named_cases = sum(int(match.group(1)) for match in NAMED_SUITE_RE.finditer(combined_output))
    return {
        "files": len(test_files),
        "lines": lines,
        "assertions": assertions,
        "subprocess_calls": subprocesses,
        "named_cases": named_cases,
    }


def timed_runs(package: Path, runs: int, max_load: float, skip_load_wait: bool) -> tuple[list[float], str]:
    times: list[float] = []
    last_output = ""
    for _ in range(runs):
        while not skip_load_wait and os.getloadavg()[0] >= max_load:
            time.sleep(15)
        started = time.monotonic()
        result = run_php(package, "tests/run.php")
        elapsed = time.monotonic() - started
        combined = f"{result.stdout}\n{result.stderr}"
        if result.returncode != 0:
            sys.exit(f"php tests/run.php failed (exit {result.returncode}):\n{combined[-4000:]}")
        times.append(elapsed)
        last_output = combined
    return times, last_output


def collect_entry_coverage(package: Path, entry: Path, harness: Path, src_dir: Path, out_json: Path) -> tuple[dict[str, set[int]], dict[str, set[int]]]:
    result = subprocess.run(
        ["nice", "-n", "19", "phpdbg", "-d", "memory_limit=512M", "-qrr", str(harness), str(entry), str(src_dir), str(out_json)],
        cwd=package,
        text=True,
        capture_output=True,
        check=False,
    )
    if result.returncode != 0 or not out_json.is_file():
        combined = f"{result.stdout}\n{result.stderr}"
        sys.exit(f"phpdbg coverage failed for {entry.name} (exit {result.returncode}):\n{combined[-4000:]}")
    raw = json.loads(out_json.read_text(encoding="utf-8"))
    executable: dict[str, set[int]] = {
        path: set(lines) for path, lines in raw.get("executable", {}).items()
    }
    hits: dict[str, set[int]] = {
        path: set(lines) for path, lines in raw.get("hits", {}).items()
    }
    return executable, hits


def collect_coverage(package: Path, output_dir: Path) -> list[str]:
    php_bin = shutil.which("php")
    if php_bin is None:
        sys.exit("php binary not found on PATH")
    src_dir = (package / "src").resolve()
    merged_exec: dict[str, set[int]] = {}
    merged_hits: dict[str, set[int]] = {}

    with tempfile.TemporaryDirectory(prefix="php-cov-") as tmp_str:
        tmp = Path(tmp_str).resolve()
        cov_pkg = tmp / package.name
        cov_pkg.mkdir()
        for child in package.iterdir():
            if child.name == "tests":
                continue
            (cov_pkg / child.name).symlink_to(child.resolve())

        cov_tests = cov_pkg / "tests"
        cov_tests.mkdir()
        php_literal = json.dumps(php_bin)
        for test_file in sorted((package / "tests").glob("*.php")):
            source = test_file.read_text(encoding="utf-8")
            rewritten = re.sub(r"\bPHP_BINARY\b", php_literal, source)
            (cov_tests / test_file.name).write_text(rewritten, encoding="utf-8")

        harness = tmp / "harness.php"
        harness.write_text(PHPDBG_HARNESS, encoding="utf-8")
        entries = [
            (cov_tests / "run.php").resolve(),
            (cov_tests / "persistent_delivery_contract.php").resolve(),
        ]
        for index, entry in enumerate(entries):
            if not entry.is_file():
                continue
            out_json = tmp / f"cov-{index}.json"
            executable, hits = collect_entry_coverage(cov_pkg, entry, harness, src_dir, out_json)
            for rel, lines in executable.items():
                merged_exec.setdefault(rel, set()).update(lines)
            for rel, lines in hits.items():
                merged_hits.setdefault(rel, set()).update(lines)

    covered_lines: list[str] = []
    exec_total = 0
    hit_total = 0
    for rel in sorted(merged_exec):
        exec_set = merged_exec[rel]
        hit_set = merged_hits.get(rel, set()) & exec_set
        exec_total += len(exec_set)
        hit_total += len(hit_set)
        for line_number in sorted(hit_set):
            covered_lines.append(f"src/{rel}:{line_number}")

    (output_dir / "covered-lines.txt").write_text("".join(f"{item}\n" for item in covered_lines), encoding="utf-8")
    pct = (100.0 * hit_total / exec_total) if exec_total else 0.0
    return [
        f"non-test files: {len(merged_exec)}",
        f"non-test lines: {hit_total}/{exec_total} ({pct:.2f}%)",
    ]


def parse_mutate_spec(package: Path, spec: str) -> tuple[str, int, int]:
    if ":" in spec:
        relative, span = spec.rsplit(":", 1)
        first_str, last_str = span.split("-", 1)
        return relative, int(first_str), int(last_str)
    return spec, 1, len((package / spec).read_text(encoding="utf-8").splitlines())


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
        if stripped.startswith(("//", "*", "<?php", "declare(", "namespace ", "use ", "private const ", "public const ")):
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
    return "killed"


def evaluate_mutant(
    work_pkg: Path,
    target: Path,
    original_lines: list[str],
    *,
    number: int,
    mutated: str,
    timeout: float,
) -> str:
    original = "".join(original_lines)
    patched = list(original_lines)
    patched[number - 1] = mutated
    try:
        target.write_text("".join(patched), encoding="utf-8")
        syntax = subprocess.run(["php", "-l", str(target)], capture_output=True, text=True, check=False)
        if syntax.returncode != 0:
            return "invalid"
        return classify_run(run_php(work_pkg, "tests/run.php", timeout=timeout))
    finally:
        target.write_text(original, encoding="utf-8")


def parse_patch_spec(spec: str) -> tuple[str, int, str, str]:
    file_and_line, change = spec.split("::", 1)
    relative, line_str = file_and_line.rsplit(":", 1)
    old, new = change.split("=>", 1)
    return relative, int(line_str), old, new


def run_mutations(
    package: Path, specs: list[str], patches: list[str], output_dir: Path, timeout: float
) -> list[str]:
    covered_path = output_dir / "covered-lines.txt"
    covered_lines = set(covered_path.read_text(encoding="utf-8").splitlines()) if covered_path.is_file() else None
    covered_files = {entry.split(":", 1)[0] for entry in covered_lines} if covered_lines is not None else set()
    mutants_path = output_dir / "mutants.tsv"

    temp_work = Path(tempfile.mkdtemp(prefix="php-test-pruning-")).resolve()
    work_pkg = temp_work / package.name
    shutil.copytree(package, work_pkg, symlinks=True)

    results: dict[str, int] = {}
    try:
        with mutants_path.open("w", encoding="utf-8") as handle:
            for spec in specs:
                relative, first, last = parse_mutate_spec(work_pkg, spec)
                target = work_pkg / relative
                original_lines = target.read_text(encoding="utf-8").splitlines(keepends=True)
                for number, operator, mutated in generate_mutants(target, first, last):
                    uncovered = (
                        covered_lines is not None
                        and relative in covered_files
                        and f"{relative}:{number}" not in covered_lines
                    )
                    if uncovered:
                        outcome = "uncovered"
                    else:
                        outcome = evaluate_mutant(
                            work_pkg, target, original_lines, number=number, mutated=mutated, timeout=timeout
                        )
                    results[outcome] = results.get(outcome, 0) + 1
                    handle.write(f"{relative}\t{number}\t{operator}\t{outcome}\n")
                    handle.flush()

            for patch in patches:
                relative, number, old, new = parse_patch_spec(patch)
                target = work_pkg / relative
                original_lines = target.read_text(encoding="utf-8").splitlines(keepends=True)
                line = original_lines[number - 1]
                if old not in line:
                    sys.exit(f"patch target not found at {relative}:{number}: {old!r}")
                mutated = line.replace(old, new, 1)
                outcome = evaluate_mutant(
                    work_pkg, target, original_lines, number=number, mutated=mutated, timeout=timeout
                )
                operator = f"patch: {old.strip()} -> {new.strip()}"
                results[outcome] = results.get(outcome, 0) + 1
                handle.write(f"{relative}\t{number}\t{operator}\t{outcome}\n")
                handle.flush()
    finally:
        shutil.rmtree(temp_work, ignore_errors=True)

    counts = ", ".join(f"{count} {label}" for label, count in sorted(results.items()))
    return [f"mutants: {counts or '0'}"]


def compare_outputs(before_dir: Path, after_dir: Path) -> int:
    before_lines = set((before_dir / "covered-lines.txt").read_text(encoding="utf-8").splitlines())
    after_lines = set((after_dir / "covered-lines.txt").read_text(encoding="utf-8").splitlines())
    lost_lines = sorted(before_lines - after_lines)
    gained_lines = sorted(after_lines - before_lines)
    print(f"coverage diff: -{len(lost_lines)} lost, +{len(gained_lines)} gained")
    for line in lost_lines:
        print(f"  LOST LINE: {line}")

    before_mutants = before_dir / "mutants.tsv"
    after_mutants = after_dir / "mutants.tsv"
    lost_mutants: list[tuple[str, str, str]] = []
    if before_mutants.is_file() and after_mutants.is_file():
        def load_killed(path: Path) -> set[tuple[str, str, str]]:
            killed: set[tuple[str, str, str]] = set()
            for raw in path.read_text(encoding="utf-8").splitlines():
                parts = raw.split("\t")
                if len(parts) == 4 and parts[3] == "killed":
                    killed.add((parts[0], parts[1], parts[2]))
            return killed

        before_killed = load_killed(before_mutants)
        after_killed = load_killed(after_mutants)
        lost_mutants = sorted(before_killed - after_killed)
        print(f"mutant diff: {len(before_killed)} -> {len(after_killed)} killed, -{len(lost_mutants)} lost")
        for item in lost_mutants:
            print(f"  LOST MUTANT: {item[0]}:{item[1]} ({item[2]})")

    return 1 if (lost_lines or lost_mutants) else 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("package_dir", nargs="?", type=Path)
    parser.add_argument("output_dir", nargs="?", type=Path)
    parser.add_argument("--mutate", action="append", default=[], metavar="FILE[:FIRST-LAST]")
    parser.add_argument("--patch", action="append", default=[], metavar="FILE:LINE::OLD=>NEW")
    parser.add_argument("--mutants-only", action="store_true")
    parser.add_argument("--skip-load-wait", action="store_true")
    parser.add_argument("--compare", nargs=2, metavar=("BEFORE_DIR", "AFTER_DIR"))
    args = parser.parse_args()

    if args.compare:
        return compare_outputs(Path(args.compare[0]), Path(args.compare[1]))

    if args.package_dir is None or args.output_dir is None:
        parser.error("package_dir and output_dir are required unless --compare is used")

    package = args.package_dir.resolve()
    output_dir = args.output_dir.resolve()
    output_dir.mkdir(parents=True, exist_ok=True)
    runs = int(os.environ.get("RUNS", "3"))
    max_load = float(os.environ.get("MAX_LOAD", "16"))
    timeout = float(os.environ.get("MUTANT_TIMEOUT", "120"))

    if not args.mutants_only:
        times, output = timed_runs(package, runs, max_load, args.skip_load_wait)
        inventory = count_suite_inventory(package, output)
        load_1m = os.getloadavg()[0]
        summary = [
            (
                f"tests: {inventory['files']} files, {inventory['lines']} lines, "
                f"{inventory['assertions']} assertions, {inventory['named_cases']} named cases, "
                f"{inventory['subprocess_calls']} subprocess calls"
            ),
            (
                f"wall seconds: {' '.join(f'{value:.3f}' for value in times)} "
                f"(median {statistics.median(times):.3f}, range {min(times):.3f}-{max(times):.3f}, load {load_1m:.2f})"
            ),
            *collect_coverage(package, output_dir),
        ]
        (output_dir / "summary.txt").write_text("\n".join(summary) + "\n", encoding="utf-8")

    if args.mutate or args.patch:
        lines = run_mutations(package, args.mutate, args.patch, output_dir, timeout)
        with (output_dir / "summary.txt").open("a", encoding="utf-8") as handle:
            handle.write("\n".join(lines) + "\n")

    print((output_dir / "summary.txt").read_text(encoding="utf-8"), end="")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
