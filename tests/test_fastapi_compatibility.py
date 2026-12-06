from __future__ import annotations

import tomllib
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
MINIMUM_FASTAPI_VERSION = "0.111.1"


class FastAPICompatibilityTests(unittest.TestCase):
    def test_manifest_does_not_install_a_test_client_for_the_application(self) -> None:
        project = tomllib.loads(
            (ROOT / "python/logbrew_fastapi/pyproject.toml").read_text(
                encoding="utf-8"
            )
        )["project"]

        self.assertFalse(
            any(
                dependency.lower().startswith(("httpx", "httpx2"))
                for dependency in project["dependencies"]
            )
        )

    def test_manifest_declares_the_proven_fastapi_floor(self) -> None:
        project = tomllib.loads(
            (ROOT / "python/logbrew_fastapi/pyproject.toml").read_text(
                encoding="utf-8"
            )
        )["project"]

        self.assertIn(
            f"fastapi>={MINIMUM_FASTAPI_VERSION}",
            project["dependencies"],
        )

if __name__ == "__main__":
    unittest.main()
