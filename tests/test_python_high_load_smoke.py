import unittest
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[1]
SMOKE = REPO_ROOT / "scripts" / "real_user_python_high_load_smoke.sh"
OTEL_SMOKE = REPO_ROOT / "scripts" / "real_user_python_opentelemetry_high_load_smoke.sh"
AUTOMATIC_SMOKE = REPO_ROOT / "scripts" / "real_user_python_automatic_delivery_smoke.sh"


class PythonHighLoadSmokeTests(unittest.TestCase):
    def test_offline_core_installs_preinstall_transport_dependencies(self) -> None:
        for smoke in (SMOKE, OTEL_SMOKE, AUTOMATIC_SMOKE):
            with self.subTest(smoke=smoke.name):
                script = smoke.read_text(encoding="utf-8")
                self.assertTrue(
                    "certifi==2026.7.22 truststore==0.10.4" in script
                    or '--require-hashes --requirement "$python_lockfiles/requirements-sdk.txt"' in script,
                )
                self.assertIn("--no-deps", script)
                self.assertTrue("--no-index" in script or "scripts/pip_install_built.sh" in script)
        helper = (REPO_ROOT / "scripts" / "pip_install_built.sh").read_text(encoding="utf-8")
        self.assertIn("-m pip install --no-index --require-hashes", helper)


if __name__ == "__main__":
    unittest.main()
