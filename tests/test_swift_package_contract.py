from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "check_swift_package.sh"
PACKAGE_DIRECTORY = Path("swift") / "logbrew-swift"
OWN_SOURCE = "Sources/LogBrewCrash/CrashEngine.swift"
FAKE_SWIFT = """#!/usr/bin/env python3
import os
import sys
import zipfile
from pathlib import Path

arguments = sys.argv[1:]


def value(flag):
    return arguments[arguments.index(flag) + 1]


package = Path(value("--package-path"))
if "archive-source" in arguments:
    with zipfile.ZipFile(value("--output"), "w") as archive:
        for path in sorted(package.rglob("*")):
            if path.is_file():
                archive.write(path, Path("logbrew-swift") / path.relative_to(package))
    sys.exit(0)
print(
    f"{value('--scratch-path')}/checkouts/KSCrash/Sources/KSCrashRecording/KSCrash.m"
    ":9:5: warning: unused variable 'status'"
)
if arguments[0] == os.environ.get("FAKE_SWIFT_WARNING_COMMAND"):
    print(f"{Path(os.environ['FAKE_SWIFT_OWN_SOURCE']).resolve()}:83:29: warning: 'older()' is deprecated")
"""


class SwiftPackageContractTests(unittest.TestCase):
    def test_both_manifests_require_the_same_kscrash_version(self) -> None:
        requirements = [
            re.findall(r'KSCrash\.git", (.+?)\)', manifest.read_text(encoding="utf-8"))
            for manifest in (ROOT / "Package.swift", ROOT / PACKAGE_DIRECTORY / "Package.swift")
        ]

        self.assertEqual(requirements[0], requirements[1])
        self.assertEqual(len(requirements[0]), 1)

    def run_check(self, warning_command: str) -> subprocess.CompletedProcess[str]:
        with tempfile.TemporaryDirectory() as raw_tmp:
            repository = Path(raw_tmp) / "repository"
            package = repository / PACKAGE_DIRECTORY
            fake_bin = Path(raw_tmp) / "bin"
            (repository / "scripts").mkdir(parents=True)
            package.mkdir(parents=True)
            fake_bin.mkdir()
            shutil.copy(SCRIPT, repository / "scripts" / SCRIPT.name)
            (package / "README.md").write_text("IssueDiagnosticEvidence\n", encoding="utf-8")
            (fake_bin / "swift").write_text(FAKE_SWIFT, encoding="utf-8")
            (fake_bin / "swift").chmod(0o755)
            subprocess.run(["git", "init", "--quiet", str(repository)], check=True)
            subprocess.run(["git", "-C", str(repository), "add", "."], check=True)
            return subprocess.run(
                ["bash", str(repository / "scripts" / SCRIPT.name)],
                env={
                    **os.environ,
                    "PATH": f"{fake_bin}{os.pathsep}{os.environ['PATH']}",
                    "FAKE_SWIFT_WARNING_COMMAND": warning_command,
                    "FAKE_SWIFT_OWN_SOURCE": str(package / OWN_SOURCE),
                },
                capture_output=True,
                text=True,
                check=False,
            )

    def test_check_passes_when_only_a_dependency_warns(self) -> None:
        result = self.run_check("")

        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("swift package checks passed", result.stdout)

    def test_check_fails_on_a_warning_in_package_sources(self) -> None:
        for command in ("test", "build"):
            with self.subTest(command=command):
                result = self.run_check(command)

                self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
                self.assertIn(f"{OWN_SOURCE}:83:29: warning: 'older()' is deprecated", result.stdout)
                self.assertNotIn("KSCrash.m", result.stdout)
                self.assertIn("Swift package sources must build without warnings", result.stderr)


if __name__ == "__main__":
    unittest.main()
