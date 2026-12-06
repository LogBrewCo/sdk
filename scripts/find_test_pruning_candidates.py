#!/usr/bin/env python3
"""List tests that may not earn their place.

Prints one tab-separated row per flagged test:

    criterion  path  test  evidence

Criteria:
  1  the test reads a repository source, script, or config file as text and
     asserts on it, and runs no code (no subprocess, no import of code under
     test).
  4  the test body is the same as another test's body.

The scan is a lead, not a verdict: read each flagged test and prove a
deletion with coverage and mutation numbers before you remove it.

Usage: find_test_pruning_candidates.py [path-prefix...]
"""

from __future__ import annotations

import ast
import hashlib
import re
import subprocess
import sys
from collections import defaultdict
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]

TEST_FILE = re.compile(
    r"(^|/)(tests?|__tests__|Tests)/.*\.(py|m?[jt]s|cjs|go|swift|java|kt|cs|php|rb|rs)$"
    r"|_test\.(go|py|rb|php)$|\.test\.(m?[jt]sx?|cjs)$|(^|/)test_[^/]*\.py$"
    r"|Tests?\.(swift|kt|java|cs)$|_spec\.rb$"
)
SKIPPED_PATH = re.compile(r"(^|/)(fixtures?|node_modules|vendor)/|egg-info/")

# A text read of a repository file in each language.
TEXT_READ = re.compile(
    r"read_text\(|readFileSync\(|readFile\(|os\.ReadFile\(|include_str!\(|"
    r"read_to_string\(|String\(contentsOf|contentsOfFile|Files\.readString\(|"
    r"File\.ReadAllText\(|file_get_contents\(|File\.read\("
)
# Running code: a process, a module import, or a request.
RUNS_CODE = re.compile(
    r"subprocess|spawnSync\(|execFileSync\(|execSync\(|exec\.Command\(|Command::new\(|"
    r"Process\(\)|ProcessBuilder\(|Process\.Start\(|proc_open\(|Open3\.|system\("
)
REPO_FILE_SUFFIX = re.compile(r"\.(sh|ya?ml|py|m?[jt]s|go|rs|swift|java|kt|cs|php|rb|toml|json)\b")

PY_TEST_NAME = re.compile(r"^test_?")
PY_ASSERT_TEXT = {"assertIn", "assertNotIn", "assertRegex", "assertNotRegex"}
STANDARD_MODULES = ("__future__", "pathlib", "unittest", "json", "re", "os", "typing", "tempfile")
READ_CALLS = {"read_text", "read_bytes", "open"}
PY_RUNS_CODE = re.compile(r"subprocess|run_command|check_output|check_call|Popen|runpy|importlib")


def tracked_test_files(prefixes: list[str]) -> list[str]:
    listing = subprocess.run(
        ["git", "ls-files", "--", *prefixes], cwd=REPO_ROOT, check=True, capture_output=True, text=True
    ).stdout.splitlines()
    return sorted(path for path in listing if TEST_FILE.search(path) and not SKIPPED_PATH.search(path))


def call_names(node: ast.AST) -> set[str]:
    names: set[str] = set()
    for child in ast.walk(node):
        if isinstance(child, ast.Call):
            target = child.func
            if isinstance(target, ast.Attribute):
                names.add(target.attr)
            elif isinstance(target, ast.Name):
                names.add(target.id)
    return names


def imports_code_under_test(node: ast.AST) -> bool:
    if isinstance(node, ast.ImportFrom):
        return bool(node.module) and not str(node.module).startswith(STANDARD_MODULES)
    return isinstance(node, ast.Import) and any(alias.name.startswith("logbrew") for alias in node.names)


def scan_python(path: str, source: str, bodies: dict[str, list[str]]) -> list[tuple[str, str, str, str]]:
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return []
    module_runs_code = bool(PY_RUNS_CODE.search(source))
    imports_repo_code = any(imports_code_under_test(node) for node in ast.walk(tree))
    text_names = {
        target.id
        for node in tree.body
        if isinstance(node, ast.Assign) and call_names(node.value) & READ_CALLS
        for target in node.targets
        if isinstance(target, ast.Name)
    } | {node.name for node in tree.body if isinstance(node, ast.FunctionDef) and call_names(node) & READ_CALLS}
    rows = []
    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) or not PY_TEST_NAME.match(node.name):
            continue
        names = call_names(node)
        body = ast.dump(ast.Module(body=node.body, type_ignores=[]), annotate_fields=False)
        bodies[hashlib.sha256(body.encode()).hexdigest()].append(f"{path}::{node.name}")
        used = {child.id for child in ast.walk(node) if isinstance(child, ast.Name)} | names
        reads_text = bool(names & READ_CALLS or used & text_names)
        text_asserts = names & PY_ASSERT_TEXT or any(
            isinstance(child, ast.Compare) and any(isinstance(op, (ast.In, ast.NotIn)) for op in child.ops)
            for child in ast.walk(node)
        )
        if reads_text and text_asserts and not module_runs_code and not imports_repo_code:
            asserts = sum(
                1
                for child in ast.walk(node)
                if isinstance(child, ast.Call) and getattr(child.func, "attr", "") in PY_ASSERT_TEXT
            )
            rows.append(("1", path, node.name, f"{asserts} substring asserts, no code run"))
    return rows


def scan_other(path: str, source: str) -> list[tuple[str, str, str, str]]:
    reads = [match.start() for match in TEXT_READ.finditer(source)]
    if not reads or RUNS_CODE.search(source):
        return []
    repo_reads = sum(1 for start in reads if REPO_FILE_SUFFIX.search(source[start : start + 160]))
    if not repo_reads:
        return []
    return [("1", path, "*", f"{repo_reads} repository file text reads, no process run")]


def main(arguments: list[str]) -> int:
    rows: list[tuple[str, str, str, str]] = []
    bodies: dict[str, list[str]] = defaultdict(list)
    files = tracked_test_files(arguments)
    for path in files:
        source = (REPO_ROOT / path).read_text(encoding="utf-8", errors="replace")
        if path.endswith(".py"):
            rows.extend(scan_python(path, source, bodies))
        else:
            rows.extend(scan_other(path, source))
    for tests in bodies.values():
        for test in tests[1:]:
            path, name = test.split("::", 1)
            rows.append(("4", path, name, f"same body as {tests[0]}"))
    for row in sorted(rows):
        print("\t".join(row))
    print(f"# {len(files)} test files scanned, {len(rows)} candidates", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
