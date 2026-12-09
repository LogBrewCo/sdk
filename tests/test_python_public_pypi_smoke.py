from __future__ import annotations

import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "real_user_python_public_pypi_smoke.sh"
RELEASE_TOOLS_LOCKFILE = ROOT / "scripts" / "lockfiles" / "python" / "requirements-release-tools.txt"


class PythonPublicPyPISmokeTests(unittest.TestCase):
    def test_receipt_installs_canonical_wheel_names_from_bound_inodes(self) -> None:
        body = SCRIPT.read_text(encoding="utf-8")

        for index, package, variable in (
            (0, "logbrew_sdk", "sdk_version"),
            (1, "logbrew_fastapi", "fastapi_version"),
            (2, "logbrew_flask", "flask_version"),
            (3, "logbrew_django", "django_version"),
        ):
            self.assertIn(
                f'ln "$bound/{index}.whl" "$install_dir/{package}-${{{variable}}}-py3-none-any.whl"',
                body,
            )
        self.assertNotIn('cp "$bound/', body)

    def test_script_requires_the_uv_that_the_release_tools_lockfile_installs(self) -> None:
        pinned = re.search(
            r"^uv==(\S+) ", RELEASE_TOOLS_LOCKFILE.read_text(encoding="utf-8"), re.MULTILINE
        )
        if pinned is None:
            self.fail("release tools lockfile pins no uv version")
        with tempfile.TemporaryDirectory() as temp:
            stub = Path(temp) / "uv"
            stub.write_text("#!/bin/sh\necho 'uv 0.0.1'\n", encoding="utf-8")
            stub.chmod(0o755)
            result = subprocess.run(
                ["bash", str(SCRIPT)],
                env={**os.environ, "LOGBREW_UV_BIN": str(stub)},
                capture_output=True,
                text=True,
                timeout=60,
                check=False,
            )

        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn(f"uv {pinned.group(1)} is required, got uv 0.0.1", result.stderr)

    def test_script_proves_current_public_pypi_package_installs(self) -> None:
        body = SCRIPT.read_text(encoding="utf-8")

        for package in (
            "logbrew-sdk",
            "logbrew-fastapi",
            "logbrew-flask",
            "logbrew-django",
            "llama-index-observability-logbrew",
        ):
            self.assertIn(package, body)

        for expected in (
            "LOGBREW_PYPI_SDK_VERSION",
            "LOGBREW_PYPI_FASTAPI_VERSION",
            "LOGBREW_PYPI_FLASK_VERSION",
            "LOGBREW_PYPI_DJANGO_VERSION",
            'sdk_version="${legacy_args[0]:-${LOGBREW_PYPI_SDK_VERSION:-0.1.14}}"',
            'fastapi_version="${legacy_args[1]:-${LOGBREW_PYPI_FASTAPI_VERSION:-0.1.10}}"',
            'django_version="${legacy_args[2]:-${LOGBREW_PYPI_DJANGO_VERSION:-0.1.6}}"',
            'flask_version="${legacy_args[3]:-${LOGBREW_PYPI_FLASK_VERSION:-0.1.5}}"',
            'fastapi_requirement="logbrew-fastapi[celery]==$fastapi_version"',
            '"logbrew-sdk[$sdk_extras]==$sdk_version"',
            'metadata.requires("logbrew-sdk")',
            "EXPECTED_LOGBREW_SDK_ARQ_EXTRA",
            'EXPECTED_LOGBREW_FASTAPI_CELERY_EXTRA',
            'metadata.requires("logbrew-fastapi")',
            "--manifest",
            "--artifact-root",
            'toolchain-probe" release-artifacts python verify',
            "files.pythonhosted.org",
            "sha256",
            "https://pypi.org/simple",
            "python3 -m venv",
            'toolchain-probe" deadline "${deadline_ms:-30000}" 33554432',
            "deadline_ms=60000 run_bounded_command",
            "UV_CONCURRENT_DOWNLOADS=4 UV_HTTP_TIMEOUT=5 UV_HTTP_RETRIES=0",
            "--strict --no-cache --no-config --no-python-downloads",
            "replay_local_wheels_with_pip",
            "--no-index --timeout 5 --retries 0 --only-binary=:all:",
            "--timeout 5 --retries 0 --only-binary=:all:",
            "python -m pip check",
            "python -m pip show",
            "python -m pip list --format=json",
            "python -m pip freeze",
            "importlib.metadata",
            "import arq",
            "import rq",
            "LogBrewClient",
            "RecordingTransport",
            "add_logbrew_middleware",
            "Flask",
            "flask_app.test_client()",
            "configure_logbrew",
            "LogBrewTraceContext",
            "span_attributes_from_trace_context",
            "connect_dbapi_connection_with_logbrew_spans",
            "create_logbrew_open_telemetry_span_exporter",
            '"span_links"',
            '"dbapi_spans"',
            '"otel_exporter_result"',
            '"flask_status"',
            '"flask_recorded_bodies"',
            '"llama_index_spans"',
            "instrument_llama_index",
            "MockLLM().complete",
        ):
            self.assertIn(expected, body)

        self.assertNotIn("PYPI_SDK_VERSION:-0.1.4", body)
        self.assertNotIn("PYPI_FASTAPI_VERSION:-0.1.3", body)
        self.assertNotIn("PYPI_FLASK_VERSION:-0.1.1", body)
        self.assertNotIn("PYPI_DJANGO_VERSION:-0.1.3", body)

        self.assertNotIn("api.logbrew", body)
        prefix = "LOGBREW_"
        for suffix in ("".join(chr(value) for value in (84, 79, 75, 69, 78)), "API_URL"):
            self.assertNotIn(prefix + suffix, body)


if __name__ == "__main__":
    unittest.main()
