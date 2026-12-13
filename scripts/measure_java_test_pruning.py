#!/usr/bin/env python3
"""Measure the Java SDK tests so a test deletion can be proved safe.

Usage:
  measure_java_test_pruning.py measure OUTPUT_DIR [--focus-cases CLASS.METHOD,...]
                                                  [--focus-lines FILE] [--no-mutants]
  measure_java_test_pruning.py compare BEFORE_DIR AFTER_DIR

Run "measure" once on the base commit and once on the changed commit, then
"compare" the two outputs. "measure" compiles java/logbrew-java as
scripts/check_java_package.sh does, runs the test classes that script lists,
and writes:
  summary.json       test files, test lines, assertion calls, reported test
                     cases, wall times of the whole suite and their median,
                     and JaCoCo line, branch, and probe coverage of non-test
                     code
  probes.txt         every covered JaCoCo probe of non-test code (one probe per
                     instruction run and branch edge, so it is exact)
  lines.tsv          JaCoCo counters of every line of non-test code
  classes/*.lines    the lines each test class covers (selects the classes
                     that run for a mutant)
  cases/*.lines      the lines each test case covers, for --focus-cases
  focus-lines.txt    the mutated lines: the lines the --focus-cases cover, or
                     the --focus-lines file
  mutants.tsv        each mutant of a focus line and its result: killed,
                     survived, uncovered (no test class runs its line), or
                     skipped (it does not compile)
"compare" fails when a probe, a covered line, a covered branch, or a killed
mutant of BEFORE is not in AFTER.

To check a deletion, name every deleted or changed test case in --focus-cases
on the base commit, and pass the base output's focus-lines.txt as
--focus-lines on the changed commit. A mutant of any other line runs the same
test code against the same SDK code on both commits.

Environment: RUNS (timed runs, default 3), MAX_LOAD (a timed run waits until
the 1-minute load average is under it, default 16), JOBS (parallel mutants,
default 2), JACOCO_VERSION (default 0.8.16).
"""

from __future__ import annotations

import argparse
import concurrent.futures
import contextlib
import dataclasses
import json
import os
import re
import shutil
import signal
import statistics
import subprocess
import sys
import tempfile
import time
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
PACKAGE = REPO_ROOT / "java/logbrew-java"
MAIN_SOURCES = PACKAGE / "src/main/java"
TEST_SOURCES = PACKAGE / "src/test/java"
TEST_PACKAGE_DIR = TEST_SOURCES / "co/logbrew/sdk"
JACOCO_VERSION = os.environ.get("JACOCO_VERSION", "0.8.16")
# The ASM release that this JaCoCo release builds on (asm.version in org.jacoco.build-VERSION.pom).
ASM_VERSION = os.environ.get("ASM_VERSION", "9.11.1")
DEPENDENCY_SETS = ("logback", "opentelemetry", "servlet", "spring_boot", "spring_kafka", "spring_web")

TEST_CLASS_RE = re.compile(r"\bco\.logbrew\.sdk\.(\w+Test)\s*$", re.MULTILINE)
RUN_METHOD_RE = re.compile(r"^    private void run\(\)[^{]*\{\n(?P<body>.*?)^    \}$", re.MULTILINE | re.DOTALL)
CASE_CALL_RE = re.compile(r"^\s+((?:\w+\.)?\w+)\(([^()]*)\);$")
REPORTED_RE = re.compile(r"ok \((\d+) (?:tests|real requests)\)|passed (\d+) tests")
ASSERTION_CALL_RE = re.compile(r"\b(?:assert[A-Z]\w*|expect[A-Z]\w*|require)\s*\(|\bnew AssertionError\(")
DECLARATION_RE = re.compile(r"^\s*(?:(?:private|public|protected|static|final)\s+)+[\w<>\[\], ?]+\s+\w+\s*\(")

# Each operator replaces one occurrence of OLD with NEW on a line of code.
OPERATORS: tuple[tuple[str, str], ...] = (
    (" == ", " != "),
    (" != ", " == "),
    (" < ", " <= "),
    (" <= ", " < "),
    (" > ", " >= "),
    (" >= ", " > "),
    (" && ", " || "),
    (" || ", " && "),
    (" + ", " - "),
    (" - ", " + "),
    ("++", "--"),
    ("--", "++"),
    ("(!", "("),
)
WORD_OPERATORS: tuple[tuple[str, str], ...] = (("true", "false"), ("false", "true"))
REMOVABLE_STATEMENT_RE = re.compile(r"^(\s*)(return;|break;|continue;|throw\s.+;|[\w.]+\([^;]*\);)\s*$")
VALUE_RETURN_RE = re.compile(r"^(\s*)return\s+(?!null;|true;|false;|-?\d)(.+);\s*$")
NON_CODE_LINE_RE = re.compile(r"^\s*(?://|\*|/\*|import\s|package\s|@)")

LINES_TOOL = r"""
import java.io.File;
import java.io.IOException;
import java.io.PrintWriter;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashSet;
import java.util.Set;
import org.jacoco.core.analysis.Analyzer;
import org.jacoco.core.analysis.CoverageBuilder;
import org.jacoco.core.analysis.ILine;
import org.jacoco.core.analysis.ISourceFileCoverage;
import org.jacoco.core.data.ExecutionData;
import org.jacoco.core.tools.ExecFileLoader;

/** Writes per-line JaCoCo counters, and covered probes, for each row of a manifest. */
public final class JacocoLines {
    public static void main(String[] args) throws IOException {
        File classes = new File(args[0]);
        Set<String> mainClasses = new HashSet<>();
        try (var paths = Files.walk(classes.toPath())) {
            paths.filter(path -> path.toString().endsWith(".class")).forEach(path -> {
                String relative = classes.toPath().relativize(path).toString();
                mainClasses.add(relative.substring(0, relative.length() - ".class".length()));
            });
        }
        for (String row : Files.readAllLines(Path.of(args[1]), StandardCharsets.UTF_8)) {
            String[] parts = row.split("\t");
            ExecFileLoader loader = new ExecFileLoader();
            for (int index = 2; index < parts.length; index++) {
                loader.load(new File(parts[index]));
            }
            CoverageBuilder builder = new CoverageBuilder();
            new Analyzer(loader.getExecutionDataStore(), builder).analyzeAll(classes);
            try (PrintWriter out = new PrintWriter(parts[0], StandardCharsets.UTF_8)) {
                for (ISourceFileCoverage source : builder.getSourceFiles()) {
                    String name = source.getPackageName() + "/" + source.getName();
                    for (int number = source.getFirstLine(); number > 0 && number <= source.getLastLine(); number++) {
                        ILine line = source.getLine(number);
                        if (line.getInstructionCounter().getTotalCount() == 0) {
                            continue;
                        }
                        out.println(name + "\t" + number
                            + "\t" + line.getInstructionCounter().getCoveredCount()
                            + "\t" + line.getInstructionCounter().getMissedCount()
                            + "\t" + line.getBranchCounter().getCoveredCount()
                            + "\t" + line.getBranchCounter().getMissedCount());
                    }
                }
            }
            if (!"-".equals(parts[1])) {
                try (PrintWriter out = new PrintWriter(parts[1], StandardCharsets.UTF_8)) {
                    for (ExecutionData data : loader.getExecutionDataStore().getContents()) {
                        if (!mainClasses.contains(data.getName())) {
                            continue;
                        }
                        boolean[] probes = data.getProbes();
                        for (int index = 0; index < probes.length; index++) {
                            if (probes[index]) {
                                out.println(data.getName() + "\t" + Long.toHexString(data.getId()) + "\t" + index);
                            }
                        }
                    }
                }
            }
        }
    }
}
"""

CASE_HARNESS = r"""
import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.nio.file.Files;
import java.nio.file.Path;
import org.jacoco.agent.rt.IAgent;
import org.jacoco.agent.rt.RT;

/** Runs the cases of one test class in order and saves the coverage of each case. */
public final class CaseHarness {
    public static void main(String[] args) throws Exception {
        Class<?> type = Class.forName(args[0]);
        Constructor<?> constructor = type.getDeclaredConstructor();
        constructor.setAccessible(true);
        Object instance = constructor.newInstance();
        IAgent agent = RT.getAgent();
        agent.reset();
        for (int index = 2; index < args.length; index++) {
            String spec = args[index];
            int open = spec.indexOf('(');
            String name = open < 0 ? spec : spec.substring(0, open);
            String argument = open < 0 ? "" : spec.substring(open + 1, spec.length() - 1).trim();
            Class<?> owner = type;
            Object target = instance;
            int dot = name.lastIndexOf('.');
            if (dot >= 0) {
                // A static call into another test class, such as OtherTest.run().
                owner = Class.forName(type.getPackageName() + "." + name.substring(0, dot));
                target = null;
                name = name.substring(dot + 1);
            }
            Method method;
            Object[] values;
            if (argument.isEmpty()) {
                method = owner.getDeclaredMethod(name);
                values = new Object[0];
            } else if ("true".equals(argument) || "false".equals(argument)) {
                method = owner.getDeclaredMethod(name, boolean.class);
                values = new Object[] {Boolean.parseBoolean(argument)};
            } else {
                throw new IllegalArgumentException("unsupported case argument: " + spec);
            }
            method.setAccessible(true);
            method.invoke(target, values);
            Files.write(Path.of(args[1], String.format("%03d.exec", index - 2)), agent.getExecutionData(true));
        }
    }
}
"""


@dataclasses.dataclass(frozen=True)
class Build:
    """The compiled package and the tools of one measurement."""

    work: Path
    optional: str
    agent: str
    jacoco: str
    classes: Path
    tools: Path
    classpath: str


def log(message: str) -> None:
    print(message, file=sys.stderr, flush=True)


def test_classes() -> list[str]:
    script = (REPO_ROOT / "scripts/check_java_package.sh").read_text(encoding="utf-8")
    return TEST_CLASS_RE.findall(script)


def fetch_dependencies(work: Path) -> tuple[str, str, str]:
    """Return the optional classpath, the JaCoCo agent jar, and the JaCoCo core classpath."""
    deps = work / "deps"
    lines = [f'fetch_java_{name}_deps "{deps}/{name}"' for name in DEPENDENCY_SETS]
    agent = f"org/jacoco/org.jacoco.agent/{JACOCO_VERSION}/org.jacoco.agent-{JACOCO_VERSION}-runtime"
    core = [
        f"org/jacoco/org.jacoco.core/{JACOCO_VERSION}/org.jacoco.core-{JACOCO_VERSION}",
        *(f"org/ow2/asm/{name}/{ASM_VERSION}/{name}-{ASM_VERSION}" for name in ("asm", "asm-commons", "asm-tree")),
    ]
    script = "\n".join(
        [
            "set -Eeuo pipefail",
            f'source "{REPO_ROOT}/scripts/java_logback_deps.sh"',
            *lines,
            f'fetch_maven_jars "{deps}/jacoco" {agent} {" ".join(core)}',
        ]
    )
    output = subprocess.run(["bash", "-c", script], check=True, text=True, stdout=subprocess.PIPE).stdout.split()
    jacoco = output.pop().split(":")
    return ":".join(output), jacoco[0], ":".join(jacoco[1:])


def compile_package(work: Path, optional: str, agent: str, jacoco: str) -> Build:
    classes, test_classes_dir, tools = work / "classes", work / "test-classes", work / "tools"
    for directory in (classes, test_classes_dir, tools):
        directory.mkdir(parents=True)
    main = sorted(str(path) for path in MAIN_SOURCES.rglob("*.java"))
    tests = sorted(str(path) for path in TEST_SOURCES.rglob("*.java"))
    flags = ["-Xlint:all", "-Werror", "--release", "11"]
    subprocess.run(["javac", *flags, "-cp", optional, "-d", str(classes), *main], check=True)
    resources = PACKAGE / "src/main/resources"
    if resources.is_dir():
        shutil.copytree(resources, classes, dirs_exist_ok=True)
    subprocess.run(["javac", *flags, "-cp", f"{classes}:{optional}", "-d", str(test_classes_dir), *tests], check=True)
    (tools / "JacocoLines.java").write_text(LINES_TOOL, encoding="utf-8")
    (tools / "CaseHarness.java").write_text(CASE_HARNESS, encoding="utf-8")
    tool_sources = [str(path) for path in tools.glob("*.java")]
    subprocess.run(["javac", "-nowarn", "-cp", f"{jacoco}:{agent}", "-d", str(tools), *tool_sources], check=True)
    return Build(work, optional, agent, jacoco, classes, tools, f"{classes}:{test_classes_dir}:{optional}")


def inventory() -> dict[str, int]:
    files = sorted(TEST_PACKAGE_DIR.glob("*.java"))
    lines = 0
    assertions = 0
    for path in files:
        text = path.read_text(encoding="utf-8").splitlines()
        lines += len(text)
        assertions += sum(
            len(ASSERTION_CALL_RE.findall(line)) for line in text if not DECLARATION_RE.match(line)
        )
    return {"test_files": len(files), "test_lines": lines, "assertion_calls": assertions}


def wait_for_load(max_load: float) -> None:
    while os.getloadavg()[0] >= max_load:
        log(f"waiting: load {os.getloadavg()[0]:.1f} >= {max_load}")
        time.sleep(30)


def run_class(
    name: str, classpath: str, timeout: float | None = None, env: dict[str, str] | None = None
) -> tuple[int, str, float]:
    """Run one test class; return its exit status (-1 on timeout), its output, and its wall time."""
    start = time.monotonic()
    process = subprocess.Popen(
        ["java", "-cp", classpath, f"co.logbrew.sdk.{name}"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        start_new_session=True,
        env=env,
    )
    try:
        output, _ = process.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        # macOS refuses with EPERM when every process left in the group has exited.
        with contextlib.suppress(ProcessLookupError, PermissionError):
            os.killpg(process.pid, signal.SIGKILL)
        process.communicate()
        return -1, "timeout", time.monotonic() - start
    return process.returncode, output, time.monotonic() - start


def timed_runs(
    classes: list[str], classpath: str, runs: int, max_load: float
) -> tuple[list[float], dict[str, float], int]:
    walls: list[float] = []
    per_class: dict[str, float] = {}
    reported = 0
    for index in range(runs):
        wait_for_load(max_load)
        start = time.monotonic()
        reported = 0
        for name in classes:
            status, output, seconds = run_class(name, classpath)
            if status != 0:
                raise SystemExit(f"{name} failed:\n{output}")
            if index == 0:
                per_class[name] = seconds
            reported += sum(int(a or b) for a, b in REPORTED_RE.findall(output))
        walls.append(round(time.monotonic() - start, 2))
        log(f"timed run {index + 1}: {walls[-1]} s")
    return walls, per_class, reported


def agent_env(agent: str, destfile: Path) -> dict[str, str]:
    env = dict(os.environ)
    env["JAVA_TOOL_OPTIONS"] = f"-javaagent:{agent}=destfile={destfile},append=true,includes=co.logbrew.sdk.*"
    return env


def case_specs(name: str) -> list[str] | None:
    """Return the case calls of an instance run() made only of case calls, else None."""
    source = (TEST_PACKAGE_DIR / f"{name}.java").read_text(encoding="utf-8")
    match = RUN_METHOD_RE.search(source)
    if match is None:
        return None
    specs = []
    for line in match.group("body").splitlines():
        if not line.strip() or "System.out.println" in line:
            continue
        call = CASE_CALL_RE.match(line)
        if call is None:
            return None
        specs.append(f"{call.group(1)}({call.group(2)})" if call.group(2) else call.group(1))
    return specs


def collect_coverage(build: Build, classes: list[str], output: Path, focus_cases: set[str]) -> set[str]:
    """Write per-class, per-case, and merged coverage; return the focus cases it found."""
    exec_dir = output / "exec"
    for directory in (exec_dir, output / "classes", output / "cases"):
        directory.mkdir()
    manifest: list[str] = []
    found: set[str] = set()
    for name in classes:
        destfile = exec_dir / f"{name}.exec"
        status, text, _ = run_class(name, build.classpath, env=agent_env(build.agent, destfile))
        if status != 0:
            raise SystemExit(f"{name} failed under coverage:\n{text}")
        manifest.append(f"{output / 'classes' / name}.lines\t-\t{destfile}")
        specs = case_specs(name)
        if name in focus_cases or specs is None:
            # A class whose run() is not a plain list of case calls counts as one case.
            if name in focus_cases or any(case.startswith(f"{name}.") for case in focus_cases):
                found |= {case for case in focus_cases if case == name or case.startswith(f"{name}.")}
                manifest.append(f"{output / 'cases' / name}.lines\t-\t{destfile}")
            continue
        wanted = [spec for spec in specs if f"{name}.{spec.split('(')[0]}" in focus_cases]
        if not wanted:
            continue
        case_dir = exec_dir / f"{name}.cases"
        case_dir.mkdir()
        subprocess.run(
            ["java", f"-javaagent:{build.agent}=output=none,includes=co.logbrew.sdk.*",
             "-cp", f"{build.tools}:{build.classpath}",
             "CaseHarness", f"co.logbrew.sdk.{name}", str(case_dir), *specs],
            check=True, stdout=subprocess.DEVNULL,
        )
        for index, spec in enumerate(specs):
            if spec in wanted:
                found.add(f"{name}.{spec.split('(')[0]}")
                label = re.sub(r"\W+", "_", spec).strip("_")
                manifest.append(f"{output / 'cases' / name}.{label}.lines\t-\t{case_dir / f'{index:03d}.exec'}")
    all_execs = "\t".join(str(exec_dir / f"{name}.exec") for name in classes)
    manifest.append(f"{output / 'lines.tsv'}\t{output / 'probes.txt'}\t{all_execs}")
    (output / "manifest.tsv").write_text("\n".join(manifest) + "\n", encoding="utf-8")
    subprocess.run(
        ["java", "-cp", f"{build.tools}:{build.jacoco}", "JacocoLines", str(build.classes),
         str(output / "manifest.tsv")],
        check=True,
    )
    return found


def read_lines(path: Path) -> dict[tuple[str, int], tuple[int, int, int, int]]:
    rows: dict[tuple[str, int], tuple[int, int, int, int]] = {}
    for row in path.read_text(encoding="utf-8").splitlines():
        source, number, ci, mi, cb, mb = row.split("\t")
        rows[(source, int(number))] = (int(ci), int(mi), int(cb), int(mb))
    return rows


def covered(path: Path) -> set[tuple[str, int]]:
    return {key for key, counters in read_lines(path).items() if counters[0] > 0}


def mutants_for(line: str) -> list[tuple[str, str]]:
    """Return (description, mutated line) pairs for one line of Java code."""
    code_end = line.find('"') if '"' in line else len(line)
    if NON_CODE_LINE_RE.match(line) or not line[:code_end].strip():
        return []
    found: list[tuple[str, str]] = []
    for old, new in OPERATORS:
        start = 0
        while (index := line.find(old, start, code_end)) >= 0:
            if old in {"++", "--"} and line[index + 2 : index + 3] in {"+", "-", "="}:
                start = index + 2
                continue
            found.append((f"{old.strip()} -> {new.strip()} @{index}", line[:index] + new + line[index + len(old) :]))
            start = index + len(old)
    for old, new in WORD_OPERATORS:
        found.extend(
            (f"{old} -> {new} @{match.start()}", line[: match.start()] + new + line[match.end() :])
            for match in re.finditer(rf"\b{old}\b", line[:code_end])
        )
    if (statement := REMOVABLE_STATEMENT_RE.match(line)) is not None:
        found.append(("remove statement", f"{statement.group(1)}/* mutated */\n"))
    if (value := VALUE_RETURN_RE.match(line)) is not None:
        found.append(("return null", f"{value.group(1)}return null;\n"))
    return found


def evaluate_mutant(build: Build, source: Path, number: int, mutated: str, covering: list[tuple[str, float]]) -> str:
    """Compile one mutated source file and run the covering classes against it, each within its timeout."""
    work = Path(tempfile.mkdtemp(prefix="mutant-", dir=str(build.work)))
    try:
        relative = source.relative_to(MAIN_SOURCES)
        copy = work / "src" / relative
        copy.parent.mkdir(parents=True)
        lines = source.read_text(encoding="utf-8").splitlines(keepends=True)
        lines[number - 1] = mutated
        copy.write_text("".join(lines), encoding="utf-8")
        out = work / "classes"
        out.mkdir()
        compiled = subprocess.run(
            ["javac", "-nowarn", "-proc:none", "-implicit:none", "--release", "11",
             "-cp", f"{build.classes}:{build.optional}", "-d", str(out), str(copy)],
            capture_output=True, text=True, check=False,
        )
        if compiled.returncode != 0:
            return "skipped"
        classpath = f"{out}:{build.classpath}"
        for name, timeout in covering:
            status, _, _ = run_class(name, classpath, timeout=timeout)
            if status != 0:
                return "killed"
        return "survived"
    finally:
        shutil.rmtree(work, ignore_errors=True)


def run_mutants(
    build: Build,
    focus: list[tuple[str, int]],
    output: Path,
    per_class: dict[str, set[tuple[str, int]]],
    timings: dict[str, float],
) -> dict[str, int]:
    jobs: list[tuple[str, int, str, str, list[tuple[str, float]]]] = []
    for source, number in focus:
        path = MAIN_SOURCES / source
        line = path.read_text(encoding="utf-8").splitlines(keepends=True)[number - 1]
        # The fastest covering class runs first; a mutant stops at the first class that fails.
        names = sorted((name for name, keys in per_class.items() if (source, number) in keys), key=lambda n: timings[n])
        covering = [(name, max(30.0, 4 * timings[name])) for name in names]
        for description, mutated in mutants_for(line):
            jobs.append((source, number, description, mutated, covering))
    log(f"{len(jobs)} mutants on {len(focus)} focus lines")
    results: dict[int, str] = {}
    workers = int(os.environ.get("JOBS", "2"))
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
        futures = {}
        for index, (source, number, _, mutated, covering) in enumerate(jobs):
            if not covering:
                results[index] = "uncovered"
                continue
            futures[pool.submit(evaluate_mutant, build, MAIN_SOURCES / source, number, mutated, covering)] = index
        for done, future in enumerate(concurrent.futures.as_completed(futures), 1):
            results[futures[future]] = future.result()
            if done % 50 == 0:
                log(f"mutants: {done}/{len(futures)}")
    counts: dict[str, int] = {}
    with (output / "mutants.tsv").open("w", encoding="utf-8") as handle:
        for index, (source, number, description, _, _) in enumerate(jobs):
            counts[results[index]] = counts.get(results[index], 0) + 1
            handle.write(f"{source}\t{number}\t{description}\t{results[index]}\n")
    return counts


def measure(args: argparse.Namespace) -> int:
    output = Path(args.output_dir).resolve()
    if output.exists():
        shutil.rmtree(output)
    output.mkdir(parents=True)
    focus_cases = {case for value in args.focus_cases for case in value.split(",") if case}
    runs = int(os.environ.get("RUNS", "3"))
    max_load = float(os.environ.get("MAX_LOAD", "16"))
    with tempfile.TemporaryDirectory(prefix="java-test-pruning-") as temporary:
        work = Path(temporary)
        build = compile_package(work, *fetch_dependencies(work))
        names = test_classes()
        summary: dict[str, object] = {"test_classes": len(names), **inventory()}
        walls, timings, reported = timed_runs(names, build.classpath, runs, max_load)
        summary.update(reported_cases=reported, wall_seconds=walls, wall_median=statistics.median(walls))
        missing = sorted(focus_cases - collect_coverage(build, names, output, focus_cases))
        if missing:
            raise SystemExit(f"focus cases not found: {', '.join(missing)}")
        rows = read_lines(output / "lines.tsv")
        summary.update(
            lines_total=len(rows),
            lines_covered=sum(1 for counters in rows.values() if counters[0] > 0),
            branches_total=sum(counters[2] + counters[3] for counters in rows.values()),
            branches_covered=sum(counters[2] for counters in rows.values()),
            probes_covered=len((output / "probes.txt").read_text(encoding="utf-8").splitlines()),
        )
        focus: set[tuple[str, int]] = set()
        if args.focus_lines:
            for row in Path(args.focus_lines).read_text(encoding="utf-8").splitlines():
                source, number = row.split("\t")
                focus.add((source, int(number)))
        else:
            for path in (output / "cases").glob("*.lines"):
                focus |= covered(path)
        ordered = sorted(focus)
        (output / "focus-lines.txt").write_text("".join(f"{s}\t{n}\n" for s, n in ordered), encoding="utf-8")
        if ordered and not args.no_mutants:
            per_class = {name: covered(output / "classes" / f"{name}.lines") for name in names}
            counts = run_mutants(build, ordered, output, per_class, timings)
            summary.update(focus_lines=len(ordered), mutants=counts)
        shutil.rmtree(output / "exec")
    (output / "summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(summary, indent=2))
    return 0


def compare(args: argparse.Namespace) -> int:
    before, after = Path(args.before_dir), Path(args.after_dir)
    failures = 0
    lost_probes = set((before / "probes.txt").read_text(encoding="utf-8").splitlines()) - set(
        (after / "probes.txt").read_text(encoding="utf-8").splitlines()
    )
    before_rows, after_rows = read_lines(before / "lines.tsv"), read_lines(after / "lines.tsv")
    lost_lines = sorted(key for key, c in before_rows.items() if c[0] > 0 and after_rows.get(key, (0, 0, 0, 0))[0] == 0)
    lost_branches = sorted(key for key, c in before_rows.items() if after_rows.get(key, (0, 0, 0, 0))[2] < c[2])

    def killed(path: Path) -> set[tuple[str, ...]]:
        if not path.exists():
            return set()
        rows = (row.split("\t") for row in path.read_text(encoding="utf-8").splitlines())
        return {tuple(row[:3]) for row in rows if row[3] == "killed"}

    lost_mutants = sorted(killed(before / "mutants.tsv") - killed(after / "mutants.tsv"))
    for label, items in (("probes", sorted(lost_probes)), ("lines", lost_lines), ("branches", lost_branches),
                         ("killed mutants", lost_mutants)):
        print(f"lost {label}: {len(items)}")
        for item in items[:50]:
            print(f"  {item}")
        failures += len(items)
    return 1 if failures else 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    measure_parser = commands.add_parser("measure")
    measure_parser.add_argument("output_dir")
    measure_parser.add_argument("--focus-cases", action="append", default=[], metavar="CLASS.METHOD,...")
    measure_parser.add_argument("--focus-lines", metavar="FILE")
    measure_parser.add_argument("--no-mutants", action="store_true")
    compare_parser = commands.add_parser("compare")
    compare_parser.add_argument("before_dir")
    compare_parser.add_argument("after_dir")
    args = parser.parse_args()
    return measure(args) if args.command == "measure" else compare(args)


if __name__ == "__main__":
    sys.exit(main())
