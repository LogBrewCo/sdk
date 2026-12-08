from __future__ import annotations

import json
import tomllib
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


def source_text(relative_path: str | Path) -> str:
    return (ROOT / relative_path).read_text(encoding="utf-8")


def json_object(relative_path: str) -> dict[str, object]:
    return json.loads(source_text(relative_path))


class AffectedFamilyReleasePrepTests(unittest.TestCase):
    def test_react_native_release_requires_fixed_core_range_and_updates_native_identity(self) -> None:
        manifest = json_object("js/logbrew-react-native/package.json")

        self.assertEqual(manifest["peerDependencies"]["@logbrew/sdk"], "^0.1.48")

        self.assertIn(
            f'private static let sdkVersion = "{manifest["version"]}"',
            source_text(
                "js/logbrew-react-native/ios/AppleDiagnostics/LBRNAppleNativeDiagnostics.swift"
            ),
        )

    def test_javascript_runtime_metadata_matches_package_releases(self) -> None:
        cases = (
            ("logbrew-browser", ("index.js", "index.cjs"), 'const DEFAULT_SDK_VERSION = "{}";'),
            ("logbrew-express", ("index.cjs",), 'const DEFAULT_SDK_VERSION = "{}";'),
            ("logbrew-fastify", ("index.cjs",), 'const DEFAULT_SDK_VERSION = "{}";'),
            ("logbrew-nestjs", ("index.cjs",), 'const DEFAULT_SDK_VERSION = "{}";'),
            ("logbrew-node", ("index.cjs",), 'sdkVersion = "{}",'),
            ("logbrew-next", ("index.cjs", "client.js", "client.cjs"), 'sdkVersion = "{}",'),
        )
        for package, entrypoints, template in cases:
            manifest = json_object(f"js/{package}/package.json")
            declaration = template.format(manifest["version"])
            for entrypoint in entrypoints:
                source = source_text(Path("js") / package / entrypoint)
                with self.subTest(package=package, entrypoint=entrypoint):
                    self.assertIn(declaration, source)

        self.assertIn('from "./index.cjs"', source_text("js/logbrew-node/index.js"))

    def test_python_core_declares_and_ci_installs_tls_trust_dependencies(self) -> None:
        project = tomllib.loads(source_text("python/logbrew_py/pyproject.toml"))["project"]
        self.assertEqual(
            set(project["dependencies"]),
            {
                "certifi>=2026.7.22",
                "truststore>=0.10.4,<1",
                "typing-extensions>=4.1; python_version < '3.11'",
            },
        )

        workflow = source_text(".github/workflows/ci.yml")
        install = (
            "python3 -m pip install --require-hashes "
            "--requirement scripts/lockfiles/python/requirements-ci-tests.txt"
        )
        requirements = source_text("scripts/lockfiles/python/requirements-ci-tests.in")
        self.assertRegex(requirements, r"(?m)^certifi==\S+$")
        self.assertRegex(requirements, r"(?m)^truststore==\S+$")
        source_tests = (
            "PYTHONPATH=python/logbrew_py/src python3 -m unittest discover "
            "-s python/logbrew_py/tests -p 'test_*.py'"
        )
        self.assertIn(install, workflow)
        self.assertIn(source_tests, workflow)
        self.assertLess(workflow.index(install), workflow.index(source_tests))

        readiness = source_text(".github/workflows/release-readiness.yml")
        metadata_install = (
            'bash scripts/pip_install_built.sh python3 "$RUNNER_TEMP"/logbrew-wheel/logbrew_sdk-*.whl logbrew-sdk'
        )
        self.assertIn(metadata_install, readiness)
        self.assertIn(source_tests, readiness)
        self.assertLess(readiness.index(metadata_install), readiness.index(source_tests))

    def test_python_310_ci_tests_install_the_same_packages(self) -> None:
        def packages(relative_path: str) -> set[str]:
            return {
                line.split("==", 1)[0]
                for line in source_text(relative_path).splitlines()
                if line and not line.startswith("#")
            }

        self.assertEqual(
            packages("scripts/lockfiles/python/requirements-ci-tests.in"),
            packages("scripts/lockfiles/python-3.10/requirements-ci-tests.in"),
        )
        self.assertIn(
            "--requirement scripts/lockfiles/python-3.10/requirements-ci-tests.txt",
            source_text(".github/workflows/ci.yml"),
        )

    def test_python_integrations_require_the_description_core_without_bloating_fastapi(self) -> None:
        project = tomllib.loads(source_text("python/logbrew_fastapi/pyproject.toml"))["project"]

        self.assertEqual(
            project["optional-dependencies"]["celery"],
            ["logbrew-sdk[celery]>=0.1.27,<0.2.0"],
        )
        self.assertNotIn("celery>=5,<6", project["dependencies"])
        self.assertIn("logbrew-sdk>=0.1.27,<0.2.0", project["dependencies"])

        for relative_path, core in (
            ("python/logbrew_flask/pyproject.toml", "logbrew-sdk>=0.1.21,<0.2.0"),
            ("python/logbrew_django/pyproject.toml", "logbrew-sdk>=0.1.27,<0.2.0"),
        ):
            integration = tomllib.loads(source_text(relative_path))["project"]
            with self.subTest(relative_path=relative_path):
                self.assertIn(core, integration["dependencies"])

    def test_react_native_minimum_public_peer_is_checked_before_publish(self) -> None:
        smoke_name = "scripts/real_user_react_native_minimum_peer_smoke.sh"
        smoke = source_text(smoke_name)
        workflow = source_text(".github/workflows/publish-packages.yml")
        ci = source_text(".github/workflows/ci.yml")

        self.assertIn('sdk_tarball="$(cd "$core_package"', smoke)
        self.assertIn('tar -xzf "$sdk_tarball"', smoke)
        self.assertIn('"@logbrew/sdk@$minimum_sdk_version"', smoke)
        self.assertIn('await import("@logbrew/react-native")', smoke)
        self.assertIn('require("@logbrew/react-native")', smoke)
        invocation = f"bash {smoke_name}"
        publish = "bun run tools/npm-publish/publish.mjs"
        self.assertIn(invocation, workflow)
        self.assertLess(workflow.index(invocation), workflow.index(publish))
        self.assertIn(invocation, ci)

    def test_npm_release_selector_and_bun_commands(self) -> None:
        workflow = source_text(".github/workflows/publish-packages.yml")
        publisher = source_text("tools/npm-publish/publish.mjs")
        publisher_manifest = json.loads(source_text("tools/npm-publish/package.json"))
        self.assertIn("const TRANSPARENCY_LOG_TIMEOUT_MS = 60_000;", publisher)
        self.assertIn("timeout: TRANSPARENCY_LOG_TIMEOUT_MS", publisher)
        npm_job = workflow.split("\n  npm:\n", 1)[1].split("\n  pypi:\n", 1)[0]
        package_dirs = workflow.split("package_dirs=(", 1)[1].split("\n          )", 1)[0]
        selector = workflow.split("select_npm_package_dirs() {", 1)[1].split(
            "\n          mapfile -t package_dirs",
            1,
        )[0]

        self.assertRegex(package_dirs, r"(?m)^\s+js/logbrew-react-native$")
        for needle in (
            'package_name="$(package_field "$package_dir" name)"',
            '"$requested_package" == "$package_dir"',
            '"$requested_package" == "$package_name"',
        ):
            self.assertIn(needle, selector)
        for needle in (
            "oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6",
            'bun-version: "1.4.5"',
            "actions: read",
            "bun pm pack --dry-run --ignore-scripts",
            "bun install --cwd tools/npm-publish --frozen-lockfile --ignore-scripts",
            'bun run tools/npm-publish/publish.mjs "${package_dirs[@]}"',
            'gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID"',
            "--max-wait-seconds 600",
            "install_deadline=$(( $(date +%s) + 600 ))",
            'bun add --force --no-cache --exact --ignore-scripts "${install_specs[@]}"',
            "if (( elapsed >= 60 )); then",
            "--require-npm-provenance",
        ):
            self.assertIn(needle, npm_job)
        self.assertIn("provenance: true", publisher)
        self.assertRegex(publisher, r"\w+: \{ \w+: grant \},")
        self.assertIn("Promise.all(manifests.map(async ({ name }) => exchangeGrant(name)))", publisher)
        self.assertIn("/-/npm/v1/oidc/" "token/exchange/package/", publisher)
        self.assertEqual(publisher_manifest["dependencies"], {"libnpmpublish": "12.0.1"})
        self.assertNotIn("bun publish", npm_job)
        self.assertNotIn("selected_packages<<EOF", npm_job)
        for forbidden in ("actions/setup-node", "corepack"):
            self.assertNotIn(forbidden, npm_job)
        self.assertNotRegex(npm_job, r"(?m)^\s*node\s+-")
        self.assertNotRegex(npm_job, r"(?m)^\s*(?:\([^)]*&&\s*)?npm\s+(?:pack|publish)\b")

    def test_tag_distributed_receipts_match_published_release(self) -> None:
        go_smoke = source_text("scripts/real_user_go_public_module_smoke.sh")
        go_gin_smoke = source_text("scripts/real_user_go_gin_smoke.sh")
        swift_smoke = source_text("scripts/real_user_swiftpm_public_smoke.sh")
        swift_readme = source_text("swift/logbrew-swift/README.md")

        self.assertIn('LOGBREW_GO_MODULE_VERSION:-v0.1.10', go_smoke)
        self.assertIn('LOGBREW_GO_GIN_MODULE_VERSION:-v0.1.2', go_smoke)
        self.assertIn('github.com/LogBrewCo/sdk/go/logbrew/gin@v0.1.2', go_gin_smoke)
        self.assertIn('LOGBREW_SWIFTPM_VERSION:-0.1.15', swift_smoke)
        self.assertIn('from: "0.1.15"', swift_readme)

if __name__ == "__main__":
    unittest.main()
