from __future__ import annotations

import hashlib
import json
import os
import shlex
import subprocess
import tempfile
import threading
import unittest
import warnings
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "scripts" / "real_user_maven_central_public_smoke.sh"
POM_PATH = "META-INF/maven/co.logbrew/logbrew-sdk/pom.xml"


class MavenCentralPublicSmokeTests(unittest.TestCase):
    @staticmethod
    def _pom(
        *,
        group_id: str = "co.logbrew",
        artifact_id: str = "logbrew-sdk",
        version: str = "0.1.2",
        extra_coordinates: str = "",
    ) -> str:
        return f"""\
<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>{group_id}</groupId>
  <artifactId>{artifact_id}</artifactId>
  <version>{version}</version>
  {extra_coordinates}
</project>
"""

    @staticmethod
    def _write_jar(path: Path, entries: list[tuple[str, str]]) -> None:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", UserWarning)
            with zipfile.ZipFile(path, "w") as archive:
                for name, body in entries:
                    archive.writestr(name, body)

    def _run_receipt(self, artifact: Path, fake_bin: Path) -> subprocess.CompletedProcess[str]:
        environment = {
            **os.environ,
            "PATH": f"{fake_bin}{os.pathsep}{os.environ['PATH']}",
            "LOGBREW_RELEASE_RECEIPT_MODE": "1",
            "LOGBREW_RELEASE_ARTIFACT_FILES_JSON": json.dumps(
                {"maven:co.logbrew:logbrew-sdk": str(artifact.resolve())},
                separators=(",", ":"),
            ),
        }
        return subprocess.run(
            ["bash", str(SCRIPT), "0.1.2"],
            cwd=ROOT,
            env=environment,
            text=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=False,
        )

    def test_receipt_mode_accepts_public_pom_only_jar_and_attests_exact_bytes(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            tmp = Path(raw_tmp)
            artifact = tmp / "logbrew-sdk.jar"
            self._write_jar(artifact, [(POM_PATH, self._pom())])
            artifact_bytes = artifact.read_bytes()
            fake_bin = tmp / "bin"
            fake_bin.mkdir()
            for name in ("javac", "java"):
                command = fake_bin / name
                command.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
                command.chmod(0o700)

            result = self._run_receipt(artifact, fake_bin)

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "")
        self.assertEqual(
            json.loads(result.stdout),
            {
                "schema_version": 1,
                "status": "passed",
                "artifacts": [
                    {
                        "id": "maven:co.logbrew:logbrew-sdk",
                        "digest": "sha256:"
                        + hashlib.sha256(artifact_bytes).hexdigest(),
                    }
                ],
            },
        )

    def test_receipt_mode_rejects_ambiguous_or_invalid_pom_coordinates(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            tmp = Path(raw_tmp)
            fake_bin = tmp / "bin"
            fake_bin.mkdir()
            for name in ("javac", "java"):
                command = fake_bin / name
                command.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
                command.chmod(0o700)
            cases = {
                "missing": [],
                "duplicate": [(POM_PATH, self._pom()), (POM_PATH, self._pom())],
                "malformed": [(POM_PATH, "<project>")],
                "missing-coordinate": [
                    (
                        POM_PATH,
                        '<project xmlns="http://maven.apache.org/POM/4.0.0">'
                        "<artifactId>logbrew-sdk</artifactId><version>0.1.2</version>"
                        "</project>",
                    )
                ],
                "group": [(POM_PATH, self._pom(group_id="example.invalid"))],
                "artifact": [(POM_PATH, self._pom(artifact_id="other-sdk"))],
                "version": [(POM_PATH, self._pom(version="9.9.9"))],
                "coordinate": [
                    (POM_PATH, self._pom(extra_coordinates="<version>0.1.2</version>"))
                ],
                "extra-pom": [
                    (POM_PATH, self._pom()),
                    ("META-INF/maven/example/other/pom.xml", self._pom()),
                ],
            }

            for name, entries in cases.items():
                with self.subTest(name=name):
                    artifact = tmp / f"{name}.jar"
                    self._write_jar(artifact, entries)
                    result = self._run_receipt(artifact, fake_bin)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(result.stdout, "")
                    self.assertEqual(
                        result.stderr,
                        "Maven JAR metadata validation failed\n",
                    )

    def test_receipt_mode_rejects_xml_declarations_before_java_execution(self) -> None:
        with tempfile.TemporaryDirectory() as raw_tmp:
            tmp = Path(raw_tmp)
            fake_bin = tmp / "bin"
            fake_bin.mkdir()
            marker_text = "expanded-content-must-not-leak"
            declarations = {
                "doctype": "<!DOCTYPE project>",
                "entity": (
                    '<!DOCTYPE project [<!ENTITY expansion "'
                    f'{marker_text}">]>'
                ),
            }

            for name, declaration in declarations.items():
                with self.subTest(name=name):
                    execution_marker = tmp / f"{name}-executed"
                    for command_name in ("javac", "java"):
                        command = fake_bin / command_name
                        command.write_text(
                            "#!/bin/sh\n"
                            f"printf executed >> {shlex.quote(str(execution_marker))}\n"
                            "exit 0\n",
                            encoding="utf-8",
                        )
                        command.chmod(0o700)
                    pom = self._pom().replace(
                        '<project xmlns="http://maven.apache.org/POM/4.0.0">',
                        f'{declaration}\n'
                        '<project xmlns="http://maven.apache.org/POM/4.0.0">',
                    )
                    if name == "entity":
                        pom = pom.replace("</project>", f"<description>&expansion;</description></project>")
                    artifact = tmp / f"{name}.jar"
                    self._write_jar(artifact, [(POM_PATH, pom)])

                    result = self._run_receipt(artifact, fake_bin)

                    self.assertNotEqual(result.returncode, 0)
                    self.assertEqual(
                        result.stderr,
                        "Maven JAR metadata validation failed\n",
                    )
                    self.assertFalse(execution_marker.exists())
                    self.assertNotIn(marker_text, result.stdout)
                    self.assertNotIn(marker_text, result.stderr)

    def test_script_proves_current_public_maven_artifact_installs(self) -> None:
        body = SCRIPT.read_text(encoding="utf-8")

        for expected in (
            "LOGBREW_MAVEN_JAVA_VERSION",
            "LOGBREW_MAVEN_KOTLIN_VERSION",
            "LOGBREW_MAVEN_KOTLIN_OKHTTP_VERSION",
            "LOGBREW_MAVEN_KOTLIN_STDLIB_VERSION",
            "release-checks maven-jar",
            'java_version="${legacy_args[0]:-${LOGBREW_MAVEN_JAVA_VERSION:-0.1.8}}"',
            'kotlin_version="${legacy_args[1]:-${LOGBREW_MAVEN_KOTLIN_VERSION:-0.2.2}}"',
            'okhttp_version="${legacy_args[2]:-${LOGBREW_MAVEN_KOTLIN_OKHTTP_VERSION:-$kotlin_version}}"',
            "https://repo.maven.apache.org/maven2",
            "mavenCentral()",
            'implementation("co.logbrew:logbrew-sdk:$javaVersion")',
            'implementation("co.logbrew:logbrew-kotlin:$kotlinVersion")',
            'implementation("co.logbrew:logbrew-kotlin-okhttp:$okhttpVersion")',
            'implementation("org.jetbrains.kotlin:kotlin-stdlib:$kotlinStdlibVersion")',
            "gradle",
            "dependencyInsight",
            "LogBrewClient.create",
            "LogBrewOkHttpRouteTemplates",
            "RecordingTransport.alwaysAccept",
            "flush-status=202",
            "kotlin-status=202",
            "okhttp-route=GET /api/orders/{order_id}",
        ):
            self.assertIn(expected, body)

        self.assertNotIn(
            'grep -q "co.logbrew:logbrew-kotlin:$kotlin_version" "$tmp_dir/okhttp-dependency-insight.txt"',
            body,
        )
        self.assertIn('grep -q "okhttp-route=GET /api/orders/{order_id}" "$tmp_dir/okhttp-run.out"', body)

        self.assertNotIn("api.logbrew", body)
        sensitive_query = "?" + "".join(chr(value) for value in (116, 111, 107, 101, 110)) + "="
        self.assertNotIn(sensitive_query, body)
        prefix = "LOGBREW_"
        for suffix in ("".join(chr(value) for value in (84, 79, 75, 69, 78)), "API_URL"):
            self.assertNotIn(prefix + suffix, body)

    def test_script_accepts_a_release_plan_and_executes_only_selected_consumers(self) -> None:
        body = SCRIPT.read_text(encoding="utf-8")

        for expected in (
            "--plan",
            "--bundle",
            "release-plan maven validate",
            "LOGBREW_MAVEN_REPOSITORY_UNDER_TEST",
            "LOGBREW_MAVEN_SELECTED_MODULES",
            "exclusiveContent",
            "includeModule('co.logbrew', artifact)",
            'artifact_selected "logbrew-sdk"',
            'artifact_selected "logbrew-kotlin"',
            'artifact_selected "logbrew-kotlin-okhttp"',
        ):
            self.assertIn(expected, body)

        self.assertNotIn("includeGroup('co.logbrew')", body)

    def test_metadata_prefers_mirror_and_falls_back_to_central_when_mirror_lags(self) -> None:
        mirror_hits: list[str] = []
        central_hits: list[str] = []

        def make_server(
            versions_by_artifact: dict[str, list[str]],
            hits: list[str],
            *,
            status_code: int = 200,
        ) -> tuple[ThreadingHTTPServer, str]:
            class Handler(BaseHTTPRequestHandler):
                def do_GET(self) -> None:
                    hits.append(self.path)
                    if status_code != 200:
                        self.send_response(status_code)
                        self.end_headers()
                        return
                    for artifact, versions in versions_by_artifact.items():
                        if self.path == f"/co/logbrew/{artifact}/maven-metadata.xml":
                            items = "".join(f"<version>{v}</version>" for v in versions)
                            payload = f"<metadata><versioning><versions>{items}</versions></versioning></metadata>".encode()
                            self.send_response(200)
                            self.send_header("Content-Type", "application/xml")
                            self.send_header("Content-Length", str(len(payload)))
                            self.end_headers()
                            self.wfile.write(payload)
                            return
                    self.send_response(404)
                    self.end_headers()

                def log_message(self, format: str, *args: object) -> None:
                    return

            server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            return server, f"http://127.0.0.1:{server.server_port}"

        def run_smoke(mirror_url: str, central_url: str, java_v: str, kotlin_v: str, okhttp_v: str) -> tuple[subprocess.CompletedProcess[str], list[str]]:
            with tempfile.TemporaryDirectory() as raw_tmp:
                tmp = Path(raw_tmp)
                fake_bin = tmp / "bin"
                fake_bin.mkdir()
                repo_log = tmp / "gradle-repo.log"
                fake_gradle = fake_bin / "gradle"
                fake_gradle.write_text(
                    "#!/usr/bin/env bash\n"
                    f"printf '%s\\n' \"$LOGBREW_MAVEN_REPOSITORY_UNDER_TEST\" >> {shlex.quote(str(repo_log))}\n"
                    "case \"$*\" in\n"
                    "  *dependencyInsight*logbrew-sdk*) printf 'co.logbrew:logbrew-sdk:%s\\n' \"$LOGBREW_MAVEN_JAVA_VERSION_UNDER_TEST\" ;;\n"
                    "  *dependencyInsight*logbrew-kotlin-okhttp*) printf 'co.logbrew:logbrew-kotlin-okhttp:%s\\n' \"$LOGBREW_MAVEN_KOTLIN_OKHTTP_VERSION_UNDER_TEST\" ;;\n"
                    "  *dependencyInsight*logbrew-kotlin*) printf 'co.logbrew:logbrew-kotlin:%s\\n' \"$LOGBREW_MAVEN_KOTLIN_VERSION_UNDER_TEST\" ;;\n"
                    "  *run*)\n"
                    "    case \"$PWD\" in\n"
                    "      *java-public-maven-app) printf 'flush-status=202\\n' ;;\n"
                    "      *kotlin-public-maven-app) printf 'kotlin-status=202\\n' ;;\n"
                    "      *okhttp-public-maven-app) printf 'okhttp-route=GET /api/orders/{order_id}\\n' ;;\n"
                    "    esac ;;\n"
                    "esac\n",
                    encoding="utf-8",
                )
                fake_gradle.chmod(0o700)
                env = {
                    **os.environ,
                    "PATH": f"{fake_bin}{os.pathsep}{os.environ['PATH']}",
                    "LOGBREW_MAVEN_MIRROR_URL": mirror_url,
                    "LOGBREW_MAVEN_CENTRAL_URL": central_url,
                }
                result = subprocess.run(
                    ["bash", str(SCRIPT), java_v, kotlin_v, okhttp_v],
                    cwd=ROOT,
                    env=env,
                    text=True,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    check=False,
                )
                repos = repo_log.read_text(encoding="utf-8").splitlines() if repo_log.exists() else []
                return result, repos

        # Case 1: mirror lists all versions; Maven Central returns 429 and is never called.
        mirror_1, mirror_1_url = make_server(
            {"logbrew-sdk": ["0.1.8"], "logbrew-kotlin": ["0.2.2"], "logbrew-kotlin-okhttp": ["0.2.2"]},
            mirror_hits,
        )
        central_429, central_429_url = make_server({}, central_hits, status_code=429)
        try:
            result, repos = run_smoke(mirror_1_url, central_429_url, "0.1.8", "0.2.2", "0.2.2")
        finally:
            mirror_1.shutdown()
            mirror_1.server_close()
            central_429.shutdown()
            central_429.server_close()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(central_hits, [])
        self.assertEqual(len(mirror_hits), 3)
        self.assertEqual(set(repos), {mirror_1_url})

        # Case 2: mirror lags behind a new Kotlin release; falls back to Maven Central.
        mirror_hits.clear()
        central_hits.clear()
        mirror_2, mirror_2_url = make_server(
            {"logbrew-sdk": ["0.1.8"], "logbrew-kotlin": ["0.2.2"], "logbrew-kotlin-okhttp": ["0.2.3"]},
            mirror_hits,
        )
        central_2, central_2_url = make_server(
            {"logbrew-sdk": ["0.1.8"], "logbrew-kotlin": ["0.2.2", "0.2.3"], "logbrew-kotlin-okhttp": ["0.2.3"]},
            central_hits,
        )
        try:
            result, repos = run_smoke(mirror_2_url, central_2_url, "0.1.8", "0.2.3", "0.2.3")
        finally:
            mirror_2.shutdown()
            mirror_2.server_close()
            central_2.shutdown()
            central_2.server_close()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(central_hits, ["/co/logbrew/logbrew-kotlin/maven-metadata.xml"])
        self.assertEqual(set(repos), {central_2_url})


if __name__ == "__main__":
    unittest.main()
