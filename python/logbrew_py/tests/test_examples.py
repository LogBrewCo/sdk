from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path

from logbrew_sdk.examples import __main__ as examples_main

REPO_ROOT = Path(__file__).resolve().parents[3]


def run_repo_example(relative_path: str) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    existing_pythonpath = env.get("PYTHONPATH")
    src_path = str(REPO_ROOT / "python/logbrew_py/src")
    env["PYTHONPATH"] = src_path if not existing_pythonpath else f"{src_path}:{existing_pythonpath}"
    return subprocess.run(
        [sys.executable, str(REPO_ROOT / relative_path)],
        check=True,
        capture_output=True,
        text=True,
        cwd=REPO_ROOT,
        env=env,
    )


def run_repo_module(*args: str, module: str = "logbrew_sdk.examples") -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    existing_pythonpath = env.get("PYTHONPATH")
    src_path = str(REPO_ROOT / "python/logbrew_py/src")
    env["PYTHONPATH"] = src_path if not existing_pythonpath else f"{src_path}:{existing_pythonpath}"
    return subprocess.run(
        [sys.executable, "-m", module, *args],
        check=True,
        capture_output=True,
        text=True,
        cwd=REPO_ROOT,
        env=env,
    )


class LogBrewExamplesEntrypointTests(unittest.TestCase):
    def test_list_outputs_packaged_example_names(self) -> None:
        stdout = io.StringIO()
        with redirect_stdout(stdout):
            exit_code = examples_main.main(["--list"])

        self.assertEqual(exit_code, 0)
        self.assertEqual(
            stdout.getvalue().splitlines(),
            [
                "agent-timeline -> python -m logbrew_sdk.examples agent-timeline",
                "first-useful-telemetry -> python -m logbrew_sdk.examples first-useful-telemetry",
                "readme-example -> python -m logbrew_sdk.examples readme-example",
                "real-user-smoke -> python -m logbrew_sdk.examples real-user-smoke",
                "default (real-user-smoke) -> python -m logbrew_sdk.examples",
            ],
        )

    def test_repo_checkout_readme_example_script_runs(self) -> None:
        result = run_repo_example("python/logbrew_py/examples/readme_example.py")

        payload = json.loads(result.stdout)
        self.assertEqual(
            [event["type"] for event in payload["events"]],
            ["release", "environment", "issue", "log", "span", "action"],
        )
        self.assertEqual(
            json.loads(result.stderr),
            {"ok": True, "status": 202, "attempts": 1, "events": 6},
        )

    def test_repo_checkout_examples_module_default_runs(self) -> None:
        result = run_repo_module()

        payload = json.loads(result.stdout)
        self.assertEqual(
            [event["type"] for event in payload["events"]],
            ["release", "environment", "issue", "log", "span", "action"],
        )
        self.assertEqual(
            json.loads(result.stderr),
            {"ok": True, "status": 202, "attempts": 1, "events": 6},
        )

    def test_repo_checkout_examples_module_named_readme_example_runs(self) -> None:
        result = run_repo_module("readme-example")

        payload = json.loads(result.stdout)
        self.assertEqual(
            [event["type"] for event in payload["events"]],
            ["release", "environment", "issue", "log", "span", "action"],
        )
        self.assertEqual(
            json.loads(result.stderr),
            {"ok": True, "status": 202, "attempts": 1, "events": 6},
        )

    def test_repo_checkout_examples_module_named_agent_timeline_runs(self) -> None:
        result = run_repo_module("agent-timeline")

        payload = json.loads(result.stdout)
        self.assertEqual([event["type"] for event in payload["events"]], ["action", "action"])
        self.assertEqual(
            [event["attributes"]["metadata"]["source"] for event in payload["events"]],
            ["product.action", "network.milestone"],
        )
        output_text = result.stdout
        self.assertNotIn("private@example.test", output_text)
        self.assertNotIn("card", output_text)
        self.assertNotIn("authorization", output_text)
        self.assertEqual(
            json.loads(result.stderr),
            {
                "ok": True,
                "status": 202,
                "attempts": 1,
                "events": 2,
                "traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
            },
        )

    def test_repo_checkout_examples_module_named_first_useful_telemetry_runs(self) -> None:
        result = run_repo_module("first-useful-telemetry")

        payload = json.loads(result.stdout)
        self.assertEqual(
            [event["type"] for event in payload["events"]],
            ["release", "environment", "log", "action", "action", "metric", "span"],
        )
        self.assertEqual(payload["events"][3]["attributes"]["metadata"]["routeTemplate"], "/checkout/:cart_id")
        self.assertEqual(payload["events"][4]["attributes"]["metadata"]["routeTemplate"], "/payments/:payment_id")
        self.assertEqual(payload["events"][6]["attributes"]["traceId"], "4bf92f3577b34da6a3ce929d0e0e4736")
        self.assertEqual(payload["events"][6]["attributes"]["parentSpanId"], "00f067aa0ba902b7")
        output_text = result.stdout
        self.assertNotIn("coupon=private", output_text)
        self.assertNotIn("card=private", output_text)
        self.assertNotIn("authorization", output_text)
        self.assertEqual(
            json.loads(result.stderr),
            {
                "ok": True,
                "status": 202,
                "attempts": 1,
                "events": 7,
                "requestSpan": "evt_span_checkout_request",
                "traceId": "4bf92f3577b34da6a3ce929d0e0e4736",
            },
        )

    def test_repo_checkout_real_user_smoke_script_runs(self) -> None:
        result = run_repo_example("python/logbrew_py/examples/real_user_smoke.py")

        payload = json.loads(result.stdout)
        self.assertEqual(
            [event["type"] for event in payload["events"]],
            ["release", "environment", "issue", "log", "span", "action"],
        )
        self.assertEqual(
            json.loads(result.stderr),
            {"ok": True, "status": 202, "attempts": 1, "events": 6},
        )

    def test_repo_checkout_example_modules_run_directly(self) -> None:
        for module in ("logbrew_sdk.examples.readme_example", "logbrew_sdk.examples.real_user_smoke"):
            with self.subTest(module=module):
                result = run_repo_module(module=module)

                payload = json.loads(result.stdout)
                self.assertEqual(
                    [event["type"] for event in payload["events"]],
                    ["release", "environment", "issue", "log", "span", "action"],
                )
                self.assertEqual(
                    json.loads(result.stderr),
                    {"ok": True, "status": 202, "attempts": 1, "events": 6},
                )


if __name__ == "__main__":
    unittest.main()
