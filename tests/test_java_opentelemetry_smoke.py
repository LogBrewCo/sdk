from pathlib import Path
import unittest


REPO_ROOT = Path(__file__).resolve().parents[1]
RELEASE_READINESS = REPO_ROOT / ".github" / "workflows" / "release-readiness.yml"


class JavaOpenTelemetrySmokeTests(unittest.TestCase):
    def test_release_readiness_allows_java_framework_smokes_to_finish(self) -> None:
        workflow = RELEASE_READINESS.read_text()
        java_job = workflow.split("  java-dry-run:", maxsplit=1)[1].split(
            "  dotnet-dry-run:", maxsplit=1
        )[0]

        self.assertIn("timeout-minutes: 20", java_job)

    def test_release_readiness_runs_java_opentelemetry_installed_artifact_smoke(self) -> None:
        workflow = RELEASE_READINESS.read_text()
        expected_order = (
            "Run Java real-user smoke test",
            "bash scripts/real_user_java_smoke.sh",
            "Run Java OpenTelemetry installed-artifact smoke test",
            "bash scripts/real_user_java_opentelemetry_smoke.sh",
            "Run Java Spring Kafka installed-artifact smoke test",
        )
        positions = {step: workflow.find(step) for step in expected_order}

        self.assertEqual(
            {step: position for step, position in positions.items() if position == -1},
            {},
            "release-readiness Java OTel smoke step is missing",
        )
        self.assertEqual(
            [positions[step] for step in expected_order],
            sorted(positions.values()),
            "Java OTel smoke should run after core Java smoke and before Java framework smokes",
        )


if __name__ == "__main__":
    unittest.main()
