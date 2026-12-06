from __future__ import annotations

import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "build_maven_central_bundle.sh"


class MavenCentralBundleTests(unittest.TestCase):
    def test_builder_uses_an_exact_validated_selection_and_writes_a_manifest(self) -> None:
        body = SCRIPT.read_text(encoding="utf-8")

        for expected in (
            "--artifact",
            "--plan",
            "--manifest",
            "release-plan maven create",
            "release-plan maven validate",
            "release-plan maven manifest",
            'if artifact_selected "$java_artifact"',
            'if artifact_selected "$kotlin_artifact"',
            'if artifact_selected "$okhttp_artifact"',
        ):
            self.assertIn(expected, body)

        self.assertNotIn(
            'if ! [[ "$java_version" == "$kotlin_version" && "$java_version" == "$okhttp_version" ]]',
            body,
        )

    def test_builder_versions_come_only_from_the_validated_selected_plan(self) -> None:
        body = SCRIPT.read_text(encoding="utf-8")

        self.assertIn("plan_version()", body)
        self.assertNotIn("pom_value()", body)

if __name__ == "__main__":
    unittest.main()
