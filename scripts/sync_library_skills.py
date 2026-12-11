#!/usr/bin/env python3
"""Sync and verify Library Skills bundled in public LogBrew SDK packages."""

from __future__ import annotations

import argparse
import fnmatch
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tomllib
import urllib.request
from dataclasses import dataclass
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
MANIFEST_RELATIVE = "quality/library-skills.json"
SOURCE_REPOSITORY = "https://github.com/LogBrewCo/observability"
SOURCE_RAW_BASE = "https://raw.githubusercontent.com/LogBrewCo/observability"
SOURCE_SKILL_RELATIVE = "plugins/logbrew/skills/instrument-app"
SOURCE_SKILL_NAME = "instrument-app"
TANSTACK_INTENT_KEYWORD = "tanstack-intent"
SKILL_NAME_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$")
COMMIT_SHA_RE = re.compile(r"^[0-9a-f]{40}$")
MARKDOWN_LINK_RE = re.compile(r"\[[^\]]*\]\(([^)\s]+)\)")
EXTERNAL_SCHEME_RE = re.compile(r"^[a-z][a-z0-9+.-]*:")
MAX_DESCRIPTION_LEN = 1024


@dataclass(frozen=True)
class BundleSpec:
    ecosystem: str
    package: str
    manifest: str
    skill_name: str
    skill_dir: str
    package_name: str
    intent_skill_dir: str = ""


BUNDLES: tuple[BundleSpec, ...] = (
    BundleSpec(
        ecosystem="python",
        package="logbrew-fastapi",
        manifest="python/logbrew_fastapi/pyproject.toml",
        skill_name="logbrew-fastapi",
        skill_dir="python/logbrew_fastapi/src/logbrew_fastapi/.agents/skills/logbrew-fastapi",
        package_name="logbrew_fastapi",
    ),
    BundleSpec(
        ecosystem="npm",
        package="@logbrew/sdk",
        manifest="js/logbrew-js/package.json",
        skill_name="logbrew-sdk",
        skill_dir="js/logbrew-js/.agents/skills/logbrew-sdk",
        package_name="",
        intent_skill_dir="js/logbrew-js/skills/logbrew-sdk",
    ),
    BundleSpec(
        ecosystem="npm",
        package="@logbrew/node",
        manifest="js/logbrew-node/package.json",
        skill_name="logbrew-node",
        skill_dir="js/logbrew-node/.agents/skills/logbrew-node",
        package_name="",
        intent_skill_dir="js/logbrew-node/skills/logbrew-node",
    ),
    BundleSpec(
        ecosystem="npm",
        package="@logbrew/next",
        manifest="js/logbrew-next/package.json",
        skill_name="logbrew-next",
        skill_dir="js/logbrew-next/.agents/skills/logbrew-next",
        package_name="",
        intent_skill_dir="js/logbrew-next/skills/logbrew-next",
    ),
)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def parse_frontmatter(text: str, label: str) -> tuple[dict[str, str], str]:
    if not text.startswith("---\n"):
        raise ValueError(f"{label}: missing YAML frontmatter")
    end = text.find("\n---\n", 4)
    if end < 0:
        raise ValueError(f"{label}: unterminated YAML frontmatter")
    fields: dict[str, str] = {}
    for line in text[4:end].splitlines():
        if not line.strip() or line.startswith((" ", "\t")):
            continue
        key, sep, value = line.partition(":")
        if not sep:
            raise ValueError(f"{label}: invalid frontmatter line: {line}")
        fields[key.strip()] = value.strip()
    return fields, text[end + 5 :]


def replace_frontmatter_name(text: str, expected_name: str, target_name: str, label: str) -> bytes:
    fields, _ = parse_frontmatter(text, label)
    actual_name = fields.get("name", "")
    if actual_name != expected_name:
        raise ValueError(f"{label}: expected frontmatter name {expected_name!r}, found {actual_name!r}")
    end = text.find("\n---\n", 4)
    frontmatter_lines = text[4:end].splitlines()
    replaced = False
    updated_lines: list[str] = []
    for line in frontmatter_lines:
        if not replaced and line.startswith("name:"):
            updated_lines.append(f"name: {target_name}")
            replaced = True
        else:
            updated_lines.append(line)
    if not replaced:
        raise ValueError(f"{label}: frontmatter has no name line")
    return ("---\n" + "\n".join(updated_lines) + text[end:]).encode("utf-8")


def _validate_skill_dir_path(
    skill_dir: Path,
    expected_name: str,
    label: str,
    *,
    require_agents_prefix: bool,
) -> None:
    parts = skill_dir.parts
    if require_agents_prefix:
        if len(parts) < 3 or parts[-3] != ".agents" or parts[-2] != "skills" or parts[-1] != expected_name:
            raise ValueError(f"{label}: skill directory must end with .agents/skills/{expected_name}")
        return
    has_agents_parent = len(parts) >= 3 and parts[-3] == ".agents"
    if len(parts) < 2 or parts[-2] != "skills" or parts[-1] != expected_name or has_agents_parent:
        raise ValueError(f"{label}: skill directory must end with skills/{expected_name}")


def _validate_skill_links(skill_dir: Path, label: str) -> None:
    skill_root = skill_dir.resolve()
    for md_file in sorted(skill_dir.rglob("*.md")):
        md_text = md_file.read_text(encoding="utf-8")
        for target in MARKDOWN_LINK_RE.findall(md_text):
            if target.startswith("#") or EXTERNAL_SCHEME_RE.match(target):
                continue
            target_path = (md_file.parent / target.split("#", 1)[0]).resolve()
            try:
                target_path.relative_to(skill_root)
            except ValueError as error:
                raise ValueError(f"{label}: link escapes skill directory: {target}") from error
            if not target_path.is_file():
                raise ValueError(f"{label}: broken relative link in {md_file.name}: {target}")


def validate_skill_metadata(
    skill_dir: Path,
    expected_name: str,
    label: str,
    *,
    require_agents_prefix: bool = True,
) -> None:
    _validate_skill_dir_path(skill_dir, expected_name, label, require_agents_prefix=require_agents_prefix)
    skill_md = skill_dir / "SKILL.md"
    if not skill_md.is_file():
        raise ValueError(f"{label}: missing SKILL.md")
    text = skill_md.read_text(encoding="utf-8")
    fields, _ = parse_frontmatter(text, f"{label}/SKILL.md")
    name = fields.get("name", "")
    description = fields.get("description", "")
    if not name:
        raise ValueError(f"{label}/SKILL.md: missing required 'name' field")
    if not SKILL_NAME_RE.fullmatch(name) or "--" in name:
        raise ValueError(f"{label}/SKILL.md: invalid 'name' field: {name!r}")
    if name != expected_name or name != skill_dir.name:
        raise ValueError(f"{label}/SKILL.md: 'name' ({name!r}) must match directory ({expected_name!r})")
    if not description:
        raise ValueError(f"{label}/SKILL.md: missing required 'description' field")
    if len(description) > MAX_DESCRIPTION_LEN:
        raise ValueError(f"{label}/SKILL.md: 'description' exceeds {MAX_DESCRIPTION_LEN} characters")
    _validate_skill_links(skill_dir, label)


def read_skill_files(skill_dir: Path) -> dict[str, bytes]:
    if not skill_dir.is_dir():
        raise ValueError(f"skill directory not found: {skill_dir}")
    files: dict[str, bytes] = {}
    for path in sorted(skill_dir.rglob("*")):
        if path.is_dir():
            continue
        rel = path.relative_to(skill_dir).as_posix()
        files[rel] = path.read_bytes()
    if "SKILL.md" not in files:
        raise ValueError(f"missing SKILL.md in {skill_dir}")
    return files


def render_bundle(source_files: dict[str, bytes], target_name: str) -> dict[str, bytes]:
    rendered: dict[str, bytes] = {}
    for rel, content in sorted(source_files.items()):
        if rel == "SKILL.md":
            rendered[rel] = replace_frontmatter_name(
                content.decode("utf-8"),
                SOURCE_SKILL_NAME,
                target_name,
                f"{SOURCE_SKILL_RELATIVE}/SKILL.md",
            )
        else:
            rendered[rel] = content
    return rendered


def _validate_npm_manifest(raw_json: object, spec: BundleSpec) -> None:
    if not isinstance(raw_json, dict):
        raise ValueError(f"{spec.manifest}: manifest must be a JSON object")
    files_field = raw_json.get("files")
    if not isinstance(files_field, list) or not all(isinstance(item, str) for item in files_field):
        raise ValueError(f"{spec.manifest}: missing string array 'files'")
    allowed_agents_entries = {
        ".agents",
        ".agents/",
        ".agents/skills",
        ".agents/skills/",
        f".agents/skills/{spec.skill_name}",
        f".agents/skills/{spec.skill_name}/",
    }
    if not any(entry in allowed_agents_entries for entry in files_field):
        raise ValueError(f"{spec.manifest}: 'files' must include '.agents/skills' to ship the bundled skill")
    if not spec.intent_skill_dir:
        return
    allowed_intent_entries = {
        "skills",
        "skills/",
        f"skills/{spec.skill_name}",
        f"skills/{spec.skill_name}/",
    }
    if not any(entry in allowed_intent_entries for entry in files_field):
        raise ValueError(f"{spec.manifest}: 'files' must include 'skills' to ship the TanStack Intent skill")
    keywords_field = raw_json.get("keywords")
    if not isinstance(keywords_field, list) or not all(isinstance(item, str) for item in keywords_field):
        raise ValueError(f"{spec.manifest}: missing string array 'keywords'")
    if TANSTACK_INTENT_KEYWORD not in keywords_field:
        raise ValueError(
            f"{spec.manifest}: 'keywords' must include '{TANSTACK_INTENT_KEYWORD}' for TanStack Intent indexing"
        )


def validate_package_manifest(repo_root: Path, spec: BundleSpec, skill_files: list[str]) -> None:
    manifest_path = repo_root / spec.manifest
    if not manifest_path.is_file():
        raise ValueError(f"missing package manifest: {spec.manifest}")
    if spec.ecosystem == "python":
        data = tomllib.loads(manifest_path.read_text(encoding="utf-8"))
        tool = data.get("tool")
        setuptools_cfg = tool.get("setuptools") if isinstance(tool, dict) else None
        package_data = setuptools_cfg.get("package-data") if isinstance(setuptools_cfg, dict) else None
        patterns = package_data.get(spec.package_name) if isinstance(package_data, dict) else None
        if not isinstance(patterns, list) or not all(isinstance(item, str) for item in patterns):
            raise ValueError(f"{spec.manifest}: missing [tool.setuptools.package-data].{spec.package_name}")
        for rel in skill_files:
            package_rel = f".agents/skills/{spec.skill_name}/{rel}"
            if not any(fnmatch.fnmatchcase(package_rel, pattern) for pattern in patterns):
                raise ValueError(f"{spec.manifest}: package-data does not include {package_rel}")
    elif spec.ecosystem == "npm":
        _validate_npm_manifest(json.loads(manifest_path.read_text(encoding="utf-8")), spec)
    else:
        raise ValueError(f"unsupported ecosystem: {spec.ecosystem}")


def resolve_source_commit(source_repo: Path, explicit_commit: str | None) -> str:
    if explicit_commit is not None:
        if not COMMIT_SHA_RE.fullmatch(explicit_commit):
            raise ValueError(f"invalid commit SHA: {explicit_commit!r}")
        return explicit_commit
    result = subprocess.run(
        ["git", "-C", str(source_repo), "rev-parse", "HEAD"],
        capture_output=True,
        text=True,
        check=True,
    )
    commit = result.stdout.strip()
    if not COMMIT_SHA_RE.fullmatch(commit):
        raise ValueError(f"unexpected git HEAD SHA from {source_repo}: {commit!r}")
    return commit


def download_bytes(url: str) -> bytes:
    try:
        with urllib.request.urlopen(url, timeout=30) as response:
            data = response.read()
            if isinstance(data, bytes):
                return data
            raise ValueError(f"unexpected response payload from {url}")
    except OSError:
        result = subprocess.run(
            ["curl", "--proto", "=https", "--tlsv1.2", "-fsSL", "--max-time", "30", url],
            capture_output=True,
            check=True,
        )
        return result.stdout


def as_str_dict(value: object, label: str) -> dict[str, str]:
    if not isinstance(value, dict):
        raise ValueError(f"{label} must be a JSON object")
    out: dict[str, str] = {}
    for key, item in value.items():
        if not isinstance(key, str) or not isinstance(item, str):
            raise ValueError(f"{label} must map strings to strings")
        out[key] = item
    return out


def as_object_dict(value: object, label: str) -> dict[str, object]:
    if not isinstance(value, dict):
        raise ValueError(f"{label} must be a JSON object")
    out: dict[str, object] = {}
    for key, item in value.items():
        if not isinstance(key, str):
            raise ValueError(f"{label} keys must be strings")
        out[key] = item
    return out


def _write_skill_dir(target_dir: Path, rendered: dict[str, bytes]) -> None:
    skills_parent = target_dir.parent
    if skills_parent.exists():
        shutil.rmtree(skills_parent)
    for rel, content in sorted(rendered.items()):
        dest = target_dir / rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(content)


def write_bundles(repo_root: Path, source_repo: Path, explicit_commit: str | None) -> None:
    source_skill_dir = source_repo / SOURCE_SKILL_RELATIVE
    source_files = read_skill_files(source_skill_dir)
    commit = resolve_source_commit(source_repo, explicit_commit)
    source_digests = {rel: sha256_bytes(data) for rel, data in sorted(source_files.items())}

    bundle_records: list[dict[str, object]] = []
    for spec in BUNDLES:
        rendered = render_bundle(source_files, spec.skill_name)
        target_dir = repo_root / spec.skill_dir
        _write_skill_dir(target_dir, rendered)
        validate_skill_metadata(target_dir, spec.skill_name, spec.skill_dir)
        if spec.intent_skill_dir:
            intent_dir = repo_root / spec.intent_skill_dir
            _write_skill_dir(intent_dir, rendered)
            validate_skill_metadata(
                intent_dir,
                spec.skill_name,
                spec.intent_skill_dir,
                require_agents_prefix=False,
            )
        validate_package_manifest(repo_root, spec, sorted(rendered))
        record: dict[str, object] = {
            "ecosystem": spec.ecosystem,
            "package": spec.package,
            "manifest": spec.manifest,
            "skillName": spec.skill_name,
            "skillDir": spec.skill_dir,
        }
        if spec.intent_skill_dir:
            record["intentSkillDir"] = spec.intent_skill_dir
        record["files"] = {rel: sha256_bytes(data) for rel, data in sorted(rendered.items())}
        bundle_records.append(record)

    manifest_payload: dict[str, object] = {
        "schemaVersion": 1,
        "source": {
            "repository": SOURCE_REPOSITORY,
            "commit": commit,
            "skill": SOURCE_SKILL_RELATIVE,
            "files": source_digests,
        },
        "bundles": bundle_records,
    }
    manifest_file = repo_root / MANIFEST_RELATIVE
    manifest_file.parent.mkdir(parents=True, exist_ok=True)
    manifest_file.write_text(json.dumps(manifest_payload, indent=2) + "\n", encoding="utf-8")
    print(f"synced {len(BUNDLES)} bundled Library Skills from {SOURCE_SKILL_RELATIVE} ({commit[:12]})")


def _load_manifest_state(
    repo_root: Path,
) -> tuple[str, dict[str, str], dict[str, dict[str, object]], list[str]]:
    failures: list[str] = []
    manifest_file = repo_root / MANIFEST_RELATIVE
    if not manifest_file.is_file():
        return "", {}, {}, [f"missing manifest: {MANIFEST_RELATIVE}"]

    try:
        raw_manifest: object = json.loads(manifest_file.read_text(encoding="utf-8"))
        manifest = as_object_dict(raw_manifest, MANIFEST_RELATIVE)
        source = as_object_dict(manifest.get("source"), f"{MANIFEST_RELATIVE}.source")
        source_files = as_str_dict(source.get("files"), f"{MANIFEST_RELATIVE}.source.files")
    except (OSError, ValueError) as error:
        return "", {}, {}, [f"cannot parse {MANIFEST_RELATIVE}: {error}"]

    if manifest.get("schemaVersion") != 1:
        failures.append(f"{MANIFEST_RELATIVE}: unsupported schemaVersion")
    if source.get("repository") != SOURCE_REPOSITORY:
        failures.append(f"{MANIFEST_RELATIVE}: source.repository must be {SOURCE_REPOSITORY}")
    if source.get("skill") != SOURCE_SKILL_RELATIVE:
        failures.append(f"{MANIFEST_RELATIVE}: source.skill must be {SOURCE_SKILL_RELATIVE}")
    commit_raw = source.get("commit")
    commit = commit_raw if isinstance(commit_raw, str) and COMMIT_SHA_RE.fullmatch(commit_raw) else ""
    if not commit:
        failures.append(f"{MANIFEST_RELATIVE}: source.commit must be a 40-hex commit SHA")
    if "SKILL.md" not in source_files:
        failures.append(f"{MANIFEST_RELATIVE}: source.files must include SKILL.md")

    declared_by_package, bundle_failures = _parse_bundle_records(manifest.get("bundles"))
    return commit, source_files, declared_by_package, [*failures, *bundle_failures]


def _parse_bundle_records(raw_bundles: object) -> tuple[dict[str, dict[str, object]], list[str]]:
    if not isinstance(raw_bundles, list):
        return {}, [f"{MANIFEST_RELATIVE}: bundles must be a list"]
    failures: list[str] = []
    declared: dict[str, dict[str, object]] = {}
    for entry in raw_bundles:
        try:
            record = as_object_dict(entry, f"{MANIFEST_RELATIVE}.bundles[]")
        except ValueError as error:
            failures.append(str(error))
            continue
        package = record.get("package")
        if not isinstance(package, str) or package in declared:
            failures.append(f"{MANIFEST_RELATIVE}: invalid or duplicate bundle package {package!r}")
            continue
        declared[package] = record

    expected = {spec.package for spec in BUNDLES}
    if set(declared) != expected:
        failures.append(
            f"{MANIFEST_RELATIVE}: bundles {sorted(declared)} do not match expected {sorted(expected)}"
        )
    return declared, failures


def _check_bundle_files(
    skill_rel: str,
    skill_name: str,
    actual_files: dict[str, bytes],
    declared_files: dict[str, str],
    source_files: dict[str, str],
) -> list[str]:
    failures: list[str] = []
    for rel, actual_bytes in sorted(actual_files.items()):
        actual_digest = sha256_bytes(actual_bytes)
        if actual_digest != declared_files[rel]:
            failures.append(f"{skill_rel}/{rel}: digest drifted from {MANIFEST_RELATIVE}")
        if rel == "SKILL.md":
            try:
                canonical_bytes = replace_frontmatter_name(
                    actual_bytes.decode("utf-8"),
                    skill_name,
                    SOURCE_SKILL_NAME,
                    f"{skill_rel}/SKILL.md",
                )
            except (UnicodeDecodeError, ValueError) as error:
                failures.append(str(error))
                continue
            if sha256_bytes(canonical_bytes) != source_files[rel]:
                failures.append(f"{skill_rel}/SKILL.md: body or metadata drifted from canonical source digest")
        elif actual_digest != source_files[rel]:
            failures.append(f"{skill_rel}/{rel}: content drifted from canonical source digest")
    return failures


def _check_skill_directory(
    repo_root: Path,
    skill_rel: str,
    skill_name: str,
    declared_files: dict[str, str],
    source_files: dict[str, str],
    *,
    require_agents_prefix: bool,
) -> tuple[list[str], list[str]]:
    failures: list[str] = []
    skill_dir = repo_root / skill_rel
    skills_parent = skill_dir.parent
    if not skills_parent.is_dir():
        return [f"missing skills directory: {skills_parent.relative_to(repo_root).as_posix()}"], []

    parent_rel = skills_parent.relative_to(repo_root).as_posix()
    sibling_entries = sorted(entry.name for entry in skills_parent.iterdir())
    if sibling_entries != [skill_name]:
        failures.append(f"{parent_rel}: expected only [{skill_name}], found {sibling_entries}")

    try:
        actual_files = read_skill_files(skill_dir)
    except ValueError as error:
        return [*failures, str(error)], []

    if set(actual_files) != set(declared_files):
        missing = sorted(set(declared_files) - set(actual_files))
        extra = sorted(set(actual_files) - set(declared_files))
        return [*failures, f"{skill_rel}: file inventory drifted (missing={missing}, extra={extra})"], []

    failures.extend(_check_bundle_files(skill_rel, skill_name, actual_files, declared_files, source_files))
    try:
        validate_skill_metadata(skill_dir, skill_name, skill_rel, require_agents_prefix=require_agents_prefix)
    except ValueError as error:
        failures.append(str(error))
    return failures, sorted(actual_files)


def _check_single_bundle(
    repo_root: Path,
    spec: BundleSpec,
    record: dict[str, object],
    source_files: dict[str, str],
) -> list[str]:
    failures = [
        f"{MANIFEST_RELATIVE}: {spec.package}.{field_name} must be {expected_val!r}"
        for field_name, expected_val in (
            ("ecosystem", spec.ecosystem),
            ("manifest", spec.manifest),
            ("skillName", spec.skill_name),
            ("skillDir", spec.skill_dir),
        )
        if record.get(field_name) != expected_val
    ]
    if spec.intent_skill_dir:
        if record.get("intentSkillDir") != spec.intent_skill_dir:
            failures.append(f"{MANIFEST_RELATIVE}: {spec.package}.intentSkillDir must be {spec.intent_skill_dir!r}")
    elif "intentSkillDir" in record:
        failures.append(f"{MANIFEST_RELATIVE}: {spec.package}.intentSkillDir is not expected")
    try:
        declared_files = as_str_dict(record.get("files"), f"{MANIFEST_RELATIVE}.{spec.package}.files")
    except ValueError as error:
        return [*failures, str(error)]
    if set(declared_files) != set(source_files):
        return [*failures, f"{MANIFEST_RELATIVE}: {spec.package} file list differs from source.files"]

    dir_failures, actual_file_names = _check_skill_directory(
        repo_root,
        spec.skill_dir,
        spec.skill_name,
        declared_files,
        source_files,
        require_agents_prefix=True,
    )
    failures.extend(dir_failures)
    if spec.intent_skill_dir:
        intent_failures, _ = _check_skill_directory(
            repo_root,
            spec.intent_skill_dir,
            spec.skill_name,
            declared_files,
            source_files,
            require_agents_prefix=False,
        )
        failures.extend(intent_failures)
    if actual_file_names:
        try:
            validate_package_manifest(repo_root, spec, actual_file_names)
        except ValueError as error:
            failures.append(str(error))
    return failures


def _check_source_repo(source_repo: Path, source_files: dict[str, str]) -> list[str]:
    try:
        canonical_files = read_skill_files(source_repo / SOURCE_SKILL_RELATIVE)
    except ValueError as error:
        return [str(error)]
    canonical_digests = {rel: sha256_bytes(data) for rel, data in sorted(canonical_files.items())}
    if canonical_digests != source_files:
        return [
            f"bundled skills differ from canonical source at {source_repo / SOURCE_SKILL_RELATIVE}; "
            "run python3 scripts/sync_library_skills.py --write --source-repo <path>"
        ]
    return []


def _check_upstream(source_files: dict[str, str], ref: str) -> list[str]:
    if not ref:
        return ["upstream verification requires a valid commit SHA or --upstream-ref"]
    failures: list[str] = []
    for rel, expected_digest in sorted(source_files.items()):
        url = f"{SOURCE_RAW_BASE}/{ref}/{SOURCE_SKILL_RELATIVE}/{rel}"
        try:
            upstream_bytes = download_bytes(url)
        except (OSError, ValueError, subprocess.CalledProcessError) as error:
            failures.append(f"failed to fetch canonical source {url}: {error}")
            continue
        if sha256_bytes(upstream_bytes) != expected_digest:
            failures.append(f"{rel}: bundled skill differs from upstream {SOURCE_REPOSITORY}@{ref}")
    return failures


def check_bundles(
    repo_root: Path,
    source_repo: Path | None,
    verify_upstream: bool,
    upstream_ref: str | None,
) -> list[str]:
    commit, source_files, declared_by_package, failures = _load_manifest_state(repo_root)
    if not source_files:
        return failures
    for spec in BUNDLES:
        record = declared_by_package.get(spec.package)
        if record is not None:
            failures.extend(_check_single_bundle(repo_root, spec, record, source_files))
    if source_repo is not None:
        failures.extend(_check_source_repo(source_repo, source_files))
    if verify_upstream:
        failures.extend(_check_upstream(source_files, upstream_ref or commit))
    return failures


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Sync and check Library Skills bundled in SDK packages.")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true", help="Verify bundled skills, digests, and package manifests.")
    mode.add_argument("--write", action="store_true", help="Regenerate bundled skills from the canonical source.")
    parser.add_argument(
        "--source-repo",
        type=Path,
        default=None,
        help="Path to a local checkout of LogBrewCo/observability.",
    )
    parser.add_argument(
        "--commit",
        default=None,
        help="Explicit 40-hex commit SHA to record with --write.",
    )
    parser.add_argument(
        "--upstream",
        action="store_true",
        help="With --check, verify source digests against raw.githubusercontent.com/LogBrewCo/observability.",
    )
    parser.add_argument(
        "--upstream-ref",
        default=None,
        help="Git ref for --upstream verification (defaults to the pinned commit in quality/library-skills.json).",
    )
    parser.add_argument(
        "--repo-root",
        type=Path,
        default=REPO_ROOT,
        help="SDK repository root (defaults to this repository).",
    )
    args = parser.parse_args(argv)

    source_repo = args.source_repo
    if source_repo is None and os.environ.get("LOGBREW_SKILLS_SOURCE_REPO"):
        source_repo = Path(os.environ["LOGBREW_SKILLS_SOURCE_REPO"])

    if args.write:
        if source_repo is None:
            print("--write requires --source-repo or LOGBREW_SKILLS_SOURCE_REPO", file=sys.stderr)
            return 2
        try:
            write_bundles(args.repo_root.resolve(), source_repo.resolve(), args.commit)
        except (OSError, ValueError, subprocess.CalledProcessError) as error:
            print(f"library skills sync failed: {error}", file=sys.stderr)
            return 1
        return 0

    failures = check_bundles(
        args.repo_root.resolve(),
        source_repo.resolve() if source_repo is not None else None,
        args.upstream,
        args.upstream_ref,
    )
    if failures:
        for failure in failures:
            print(f"- {failure}", file=sys.stderr)
        return 1
    print(f"bundled library skills ok ({len(BUNDLES)} packages)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
