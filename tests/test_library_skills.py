from __future__ import annotations

import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SYNC_SCRIPT = ROOT / "scripts" / "sync_library_skills.py"
SOURCE_COMMIT = "0123456789abcdef0123456789abcdef01234567"
COPIED_PATHS = (
    "quality/library-skills.json",
    "python/logbrew_fastapi/pyproject.toml",
    "python/logbrew_fastapi/src/logbrew_fastapi/.agents",
    "js/logbrew-js/package.json",
    "js/logbrew-js/.agents",
    "js/logbrew-js/skills",
    "js/logbrew-node/package.json",
    "js/logbrew-node/.agents",
    "js/logbrew-node/skills",
    "js/logbrew-next/package.json",
    "js/logbrew-next/.agents",
    "js/logbrew-next/skills",
)


def run_sync(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(SYNC_SCRIPT), *args],
        capture_output=True,
        text=True,
        check=False,
    )


def copy_sdk_fixture(dest: Path) -> None:
    for rel in COPIED_PATHS:
        src = ROOT / rel
        target = dest / rel
        if src.is_dir():
            shutil.copytree(src, target)
        else:
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, target)


def write_canonical_source(dest: Path, *, extra_line: str = "") -> Path:
    skill_dir = dest / "plugins" / "logbrew" / "skills" / "instrument-app"
    (skill_dir / "references").mkdir(parents=True, exist_ok=True)
    source_skill = (
        ROOT
        / "js"
        / "logbrew-next"
        / ".agents"
        / "skills"
        / "logbrew-next"
    )
    skill_md = (source_skill / "SKILL.md").read_text(encoding="utf-8").replace(
        "name: logbrew-next",
        "name: instrument-app",
        1,
    )
    (skill_dir / "SKILL.md").write_text(skill_md + extra_line, encoding="utf-8")
    for ref in sorted((source_skill / "references").glob("*.md")):
        shutil.copy2(ref, skill_dir / "references" / ref.name)
    return dest


class LibrarySkillsTests(unittest.TestCase):
    def test_repository_bundled_skills_pass_check(self) -> None:
        result = run_sync("--check")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("bundled library skills ok", result.stdout)

    def test_check_fails_on_drift_extra_files_manifest_omission_and_source_change(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)

            edited = tmp_path / "edited"
            copy_sdk_fixture(edited)
            skill_md = edited / "js/logbrew-next/.agents/skills/logbrew-next/SKILL.md"
            skill_md.write_text(skill_md.read_text(encoding="utf-8") + "\nDrifted.\n", encoding="utf-8")
            result = run_sync("--check", "--repo-root", str(edited))
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("digest drifted", result.stderr)

            intent_edited = tmp_path / "intent-edited"
            copy_sdk_fixture(intent_edited)
            intent_md = intent_edited / "js/logbrew-js/skills/logbrew-sdk/SKILL.md"
            intent_md.write_text(intent_md.read_text(encoding="utf-8") + "\nIntent drifted.\n", encoding="utf-8")
            result = run_sync("--check", "--repo-root", str(intent_edited))
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("js/logbrew-js/skills/logbrew-sdk/SKILL.md: digest drifted", result.stderr)

            extra = tmp_path / "extra"
            copy_sdk_fixture(extra)
            (extra / "python/logbrew_fastapi/src/logbrew_fastapi/.agents/skills/logbrew-fastapi/extra.md").write_text(
                "unexpected\n",
                encoding="utf-8",
            )
            result = run_sync("--check", "--repo-root", str(extra))
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("file inventory drifted", result.stderr)

            for case_dir, pkg_rel, field, removed, expected_err in (
                ("omitted", "js/logbrew-next/package.json", "files", ".agents/skills", "must include '.agents/skills'"),
                ("omitted-skills", "js/logbrew-node/package.json", "files", "skills", "must include 'skills'"),
                (
                    "omitted-keyword",
                    "js/logbrew-js/package.json",
                    "keywords",
                    "tanstack-intent",
                    "must include 'tanstack-intent'",
                ),
            ):
                mutated = tmp_path / case_dir
                copy_sdk_fixture(mutated)
                pkg_json = mutated / pkg_rel
                manifest_obj = json.loads(pkg_json.read_text(encoding="utf-8"))
                manifest_obj[field] = [item for item in manifest_obj[field] if item != removed]
                pkg_json.write_text(json.dumps(manifest_obj, indent=2) + "\n", encoding="utf-8")
                result = run_sync("--check", "--repo-root", str(mutated))
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(expected_err, result.stderr)

            drifted_source = write_canonical_source(tmp_path / "source", extra_line="\nUpdated upstream.\n")
            clean = tmp_path / "clean"
            copy_sdk_fixture(clean)
            result = run_sync("--check", "--repo-root", str(clean), "--source-repo", str(drifted_source))
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("differ from canonical source", result.stderr)

    def test_write_regenerates_drifted_bundles_idempotently(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            sdk_copy = tmp_path / "sdk"
            copy_sdk_fixture(sdk_copy)
            source_copy = write_canonical_source(tmp_path / "source", extra_line="\nFresh guidance.\n")

            (sdk_copy / "js/logbrew-next/.agents/skills/stale").mkdir(parents=True, exist_ok=True)
            (sdk_copy / "js/logbrew-next/.agents/skills/stale/SKILL.md").write_text("stale\n", encoding="utf-8")
            (sdk_copy / "js/logbrew-js/skills/stale").mkdir(parents=True, exist_ok=True)
            (sdk_copy / "js/logbrew-js/skills/stale/SKILL.md").write_text("stale\n", encoding="utf-8")

            first = run_sync(
                "--write",
                "--repo-root",
                str(sdk_copy),
                "--source-repo",
                str(source_copy),
                "--commit",
                SOURCE_COMMIT,
            )
            self.assertEqual(first.returncode, 0, first.stderr)
            first_manifest = (sdk_copy / "quality/library-skills.json").read_text(encoding="utf-8")

            second = run_sync(
                "--write",
                "--repo-root",
                str(sdk_copy),
                "--source-repo",
                str(source_copy),
                "--commit",
                SOURCE_COMMIT,
            )
            self.assertEqual(second.returncode, 0, second.stderr)
            self.assertEqual(
                (sdk_copy / "quality/library-skills.json").read_text(encoding="utf-8"),
                first_manifest,
            )

            checked = run_sync("--check", "--repo-root", str(sdk_copy), "--source-repo", str(source_copy))
            self.assertEqual(checked.returncode, 0, checked.stderr)
            self.assertFalse((sdk_copy / "js/logbrew-next/.agents/skills/stale").exists())
            self.assertFalse((sdk_copy / "js/logbrew-js/skills/stale").exists())
            self.assertEqual(
                (sdk_copy / "js/logbrew-js/.agents/skills/logbrew-sdk/SKILL.md").read_bytes(),
                (sdk_copy / "js/logbrew-js/skills/logbrew-sdk/SKILL.md").read_bytes(),
            )


if __name__ == "__main__":
    unittest.main()
