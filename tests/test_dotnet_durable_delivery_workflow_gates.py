import http.client
import importlib.util
import io
import re
import sys
import tempfile
import threading
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
CI = ROOT / ".github" / "workflows" / "ci.yml"
PACKAGE_CHECK = ROOT / "scripts" / "check_dotnet_package.sh"
SMOKE = ROOT / "scripts" / "real_user_dotnet_durable_delivery_smoke.sh"
VERIFIER = ROOT / "scripts" / "dotnet_durable_delivery_verifier.py"
APP_WITNESS_STAGES = (
    "runtime-validated",
    "durable-client-created",
    "first-admission-persisted",
    "second-admission-persisted",
    "retry-observed",
    "pending-verified",
)
RECOVERY_WITNESS_STAGES = (
    "recovery-runtime-validated",
    "recovery-client-created",
    "recovery-accepted",
    "recovery-pending-empty",
    "recovery-health-ready",
    "recovery-shutdown-complete",
)
RECOVERY_FAILURE_STAGES = (
    "recovery-failed-storage",
    "recovery-failed-terminal",
    "recovery-failed-retry-exhausted",
    "recovery-failed-retry-scheduled",
    "recovery-failed-in-flight",
    "recovery-failed-scheduled",
    "recovery-failed-idle",
)
CREATION_FAILURE_CASES = (
    (
        "durable-client-failed-validation",
        "admission durable client creation failed: validation",
    ),
    (
        "durable-client-failed-configuration",
        "admission durable client creation failed: configuration",
    ),
    (
        "durable-client-failed-storage",
        "admission durable client creation failed: storage",
    ),
    (
        "durable-client-failed-state",
        "admission durable client creation failed: state",
    ),
    (
        "durable-client-failed-sdk-unknown",
        "admission durable client creation failed: sdk-unknown",
    ),
    (
        "durable-client-failed-non-sdk",
        "admission durable client creation failed: non-sdk",
    ),
)
LINUX_PREFLIGHT_PASSED = "linux-storage-preflight-passed"
LINUX_PREFLIGHT_FAILURE_CASES = (
    ("linux-storage-preflight-failed-native-bind", "native-bind"),
    ("linux-storage-preflight-failed-parent-open-missing", "parent-open-missing"),
    ("linux-storage-preflight-failed-parent-open-denied", "parent-open-denied"),
    ("linux-storage-preflight-failed-parent-open-invalid", "parent-open-invalid"),
    ("linux-storage-preflight-failed-parent-open-other", "parent-open-other"),
    ("linux-storage-preflight-failed-parent-statx", "parent-statx"),
    ("linux-storage-preflight-failed-child-mkdir-open", "child-mkdir-open"),
    ("linux-storage-preflight-failed-child-statx", "child-statx"),
    ("linux-storage-preflight-failed-owner-create-open", "owner-create-open"),
    ("linux-storage-preflight-failed-owner-statx-mode", "owner-statx-mode"),
    ("linux-storage-preflight-failed-owner-lock", "owner-lock"),
    ("linux-storage-preflight-failed-root-remove", "root-remove"),
)


def load_verifier():
    spec = importlib.util.spec_from_file_location("dotnet_durable_delivery_verifier", VERIFIER)
    if spec is None or spec.loader is None:
        raise AssertionError("durability verifier helper could not be loaded")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def write_test_witness(root: Path, stages: tuple[str, ...] = APP_WITNESS_STAGES) -> None:
    root.mkdir(parents=True, exist_ok=True)
    temporary = root / load_verifier().WITNESS_TEMPORARY_NAME
    for stage in stages:
        temporary.write_bytes(b"observed")
        temporary.replace(root / stage)


class DotnetDurableDeliveryWorkflowGateTests(unittest.TestCase):
    def test_fake_intake_startup_does_not_resolve_loopback_name(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        with tempfile.TemporaryDirectory() as temporary_directory:
            with mock.patch(
                "socket.getfqdn",
                side_effect=AssertionError("host name lookup used"),
            ):
                server = verifier.create_intake_server(
                    Path(temporary_directory),
                    "Bearer fixed-test-value",
                )
            try:
                self.assertGreater(server.server_address[1], 0)
            finally:
                server.server_close()

    def test_fake_intake_closes_each_completed_response(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        with tempfile.TemporaryDirectory() as temporary_directory:
            server = verifier.create_intake_server(
                Path(temporary_directory),
                "Bearer fixed-test-value",
            )
            worker = threading.Thread(target=server.handle_request)
            worker.start()
            connection = http.client.HTTPConnection(
                server.server_address[0],
                server.server_address[1],
                timeout=5,
            )
            try:
                connection.request(
                    "POST",
                    "/v1/events",
                    body=b"{}",
                    headers={
                        "authorization": "Bearer fixed-test-value",
                        "content-type": "application/json; charset=utf-8",
                    },
                )
                response = connection.getresponse()
                response.read()
                closes_connection = response.will_close
                connection_header = response.getheader("connection")
            finally:
                connection.close()
                worker.join(timeout=5)
                server.server_close()

            self.assertFalse(worker.is_alive(), "fake intake kept the client connection open")
            self.assertTrue(closes_connection)
            self.assertEqual(connection_header, "close")

    def test_windows_local_feed_uses_native_file_uri(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        source = verifier.local_package_source(
            r"C:\fixed\packages",
            platform_name="windows",
        )

        self.assertEqual(source, "file:///C:/fixed/packages")
        self.assertNotIn("\\", source)

        with tempfile.TemporaryDirectory() as temporary_directory:
            config_path = Path(temporary_directory) / "NuGet.config"
            verifier.write_nuget_config(
                r"C:\fixed\packages",
                config_path,
                platform_name="windows",
            )
            configuration = ET.parse(config_path).getroot()
            local_source = configuration.find("./packageSources/add[@key='local-logbrew']")
            local_mapping = configuration.find("./packageSourceMapping/packageSource[@key='local-logbrew']/package")

            self.assertIsNotNone(local_source)
            self.assertEqual(local_source.get("value"), source)
            self.assertIsNotNone(local_mapping)
            self.assertEqual(local_mapping.get("pattern"), "LogBrew")

    def test_admission_readiness_reports_each_fixed_stage(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        expected_missing = (
            verifier.AdmissionOutcome.RUNTIME_VALIDATION_TIMEOUT,
            verifier.AdmissionOutcome.DURABLE_CLIENT_CREATION_TIMEOUT,
            verifier.AdmissionOutcome.FIRST_ADMISSION_TIMEOUT,
            verifier.AdmissionOutcome.SECOND_ADMISSION_TIMEOUT,
            verifier.AdmissionOutcome.RETRY_OBSERVATION_TIMEOUT,
            verifier.AdmissionOutcome.PENDING_VERIFICATION_TIMEOUT,
        )
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            witness = root / "witness"
            request = root / "request"
            witness.mkdir()
            for index, expected in enumerate(expected_missing):
                self.assertEqual(
                    verifier.inspect_admission_readiness(witness, request),
                    expected,
                )
                (witness / APP_WITNESS_STAGES[index]).write_text(
                    "observed",
                    encoding="ascii",
                )

            self.assertEqual(
                verifier.inspect_admission_readiness(witness, request),
                verifier.AdmissionOutcome.REQUEST_TIMEOUT,
            )
            request.write_bytes(b"request")
            self.assertIsNone(verifier.inspect_admission_readiness(witness, request))

            (witness / "unexpected-stage").write_text("observed", encoding="ascii")
            self.assertEqual(
                verifier.inspect_admission_readiness(witness, request).value,
                "admission witness invalid: inventory",
            )

    def test_recovery_witness_reports_only_a_valid_fixed_prefix(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            witness = root / "recovery"
            witness.mkdir()
            self.assertEqual(verifier.inspect_recovery_witness(witness), "none")
            for stage in RECOVERY_WITNESS_STAGES:
                (witness / stage).write_bytes(verifier.WITNESS_VALUE)
                self.assertEqual(verifier.inspect_recovery_witness(witness), stage)

            (witness / "unexpected").write_bytes(verifier.WITNESS_VALUE)
            self.assertEqual(verifier.inspect_recovery_witness(witness), "invalid")

            malformed = root / "malformed-recovery"
            write_test_witness(malformed, RECOVERY_WITNESS_STAGES[:1])
            (malformed / RECOVERY_WITNESS_STAGES[1]).write_bytes(b"unsafe")
            self.assertEqual(verifier.inspect_recovery_witness(malformed), "invalid")

            publishing = root / "publishing-recovery"
            write_test_witness(publishing, RECOVERY_WITNESS_STAGES[:1])
            (publishing / verifier.WITNESS_TEMPORARY_NAME).write_bytes(b"obs")
            self.assertEqual(verifier.inspect_recovery_witness(publishing), "invalid")

    def test_recovery_witness_reports_one_fixed_failure_after_client_creation(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            for marker in RECOVERY_FAILURE_STAGES:
                with self.subTest(marker=marker):
                    witness = root / marker
                    write_test_witness(witness, RECOVERY_WITNESS_STAGES[:2])
                    (witness / marker).write_bytes(verifier.WITNESS_VALUE)
                    self.assertEqual(verifier.inspect_recovery_witness(witness), marker)

            missing_client = root / "missing-client"
            write_test_witness(missing_client, RECOVERY_WITNESS_STAGES[:1])
            (missing_client / RECOVERY_FAILURE_STAGES[0]).write_bytes(verifier.WITNESS_VALUE)
            self.assertEqual(verifier.inspect_recovery_witness(missing_client), "invalid")

            duplicate = root / "duplicate"
            write_test_witness(duplicate, RECOVERY_WITNESS_STAGES[:2])
            for marker in RECOVERY_FAILURE_STAGES[:2]:
                (duplicate / marker).write_bytes(verifier.WITNESS_VALUE)
            self.assertEqual(verifier.inspect_recovery_witness(duplicate), "invalid")

            after_success = root / "after-success"
            write_test_witness(after_success, RECOVERY_WITNESS_STAGES[:3])
            (after_success / RECOVERY_FAILURE_STAGES[0]).write_bytes(verifier.WITNESS_VALUE)
            self.assertEqual(verifier.inspect_recovery_witness(after_success), "invalid")

            malformed = root / "malformed"
            write_test_witness(malformed, RECOVERY_WITNESS_STAGES[:2])
            (malformed / RECOVERY_FAILURE_STAGES[0]).write_bytes(b"unsafe")
            self.assertEqual(verifier.inspect_recovery_witness(malformed), "invalid")

    def test_installed_child_classifies_only_fixed_recovery_health(self) -> None:
        smoke = SMOKE.read_text(encoding="utf-8")

        for marker in RECOVERY_FAILURE_STAGES:
            self.assertIn(f'"{marker}"', smoke)
        self.assertIn("ClassifyRecoveryFailure", smoke)
        self.assertIn("health.PauseReason", smoke)
        self.assertIn("health.LastOutcome", smoke)
        self.assertIn("health.InFlight", smoke)
        self.assertIn("health.WakePending", smoke)
        self.assertNotIn("health.ToString", smoke)

    def test_recovery_storage_probe_reports_only_fixed_header_and_inventory(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            child = root / ".logbrew-delivery-v1"
            child.mkdir()
            (child / ".owner").write_bytes(b"owner")
            state = child / "delivery-state.lbd"
            event_names = (
                "event-00000000000000000001.lbd",
                "event-00000000000000000002.lbd",
            )
            for event_name in event_names:
                (child / event_name).write_bytes(b"encrypted")

            state.write_bytes(b"LBDOTN01\x01\x02")
            self.assertEqual(
                verifier.inspect_recovery_storage(root),
                "recovery-storage-prefix-two-events",
            )
            temporary = child / (".tmp-" + ("a" * 32))
            temporary.write_bytes(b"LBDOTN01\x01\x03")
            self.assertEqual(
                verifier.inspect_recovery_storage(root),
                "recovery-storage-acknowledgement-replacement-pending",
            )
            temporary.unlink()
            state.write_bytes(b"LBDOTN01\x01\x03")
            self.assertEqual(
                verifier.inspect_recovery_storage(root),
                "recovery-storage-acknowledged-two-events",
            )

            (child / event_names[0]).unlink()
            self.assertEqual(
                verifier.inspect_recovery_storage(root),
                "recovery-storage-acknowledged-one-event",
            )
            (child / event_names[1]).unlink()
            self.assertEqual(
                verifier.inspect_recovery_storage(root),
                "recovery-storage-acknowledged-no-events",
            )
            state.write_bytes(b"LBDOTN01\x01\x02")
            self.assertEqual(
                verifier.inspect_recovery_storage(root),
                "recovery-storage-prefix-no-events",
            )
            state.unlink()
            self.assertEqual(
                verifier.inspect_recovery_storage(root),
                "recovery-storage-no-state",
            )

            (child / "unexpected").write_bytes(b"unsafe")
            self.assertEqual(verifier.inspect_recovery_storage(root), "invalid")

            (child / "unexpected").unlink()
            (child / ".tmp-lookalike").write_bytes(b"LBDOTN01\x01\x03")
            self.assertEqual(verifier.inspect_recovery_storage(root), "invalid")

    def test_failed_recovery_reports_fixed_storage_probe(self) -> None:
        smoke = SMOKE.read_text(encoding="utf-8")

        self.assertIn('recovery-storage-stage "$store_root"', smoke)
        self.assertIn("installed recovery storage state %s", smoke)
        self.assertNotIn("cat \"$store_root", smoke)

    def test_external_kill_classification_is_fixed_and_redacted(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        expected_labels = {
            "admission runtime validation timeout",
            "admission durable client creation timeout",
            "admission first persistence timeout",
            "admission second persistence timeout",
            "admission retry observation timeout",
            "admission pending verification timeout",
            "admission request timeout",
            "admission deadline exceeded before external kill",
            "admission spontaneous exit after none",
            "admission spontaneous exit after runtime-validated",
            "admission spontaneous exit after durable-client-created",
            "admission spontaneous exit after first-admission-persisted",
            "admission spontaneous exit after second-admission-persisted",
            "admission spontaneous exit after retry-observed",
            "admission spontaneous exit after pending-verified",
            "admission kill request failed",
            "admission zero exit",
            "admission expected nonzero exit",
            "admission reap failed",
            "admission witness invalid: committed",
            "admission witness invalid: inventory",
            "admission witness invalid: publication",
            "admission witness invalid: supervisor",
            "admission durable client creation failed: validation",
            "admission durable client creation failed: configuration",
            "admission durable client creation failed: storage",
            "admission durable client creation failed: state",
            "admission durable client creation failed: sdk-unknown",
            "admission durable client creation failed: non-sdk",
            "admission spontaneous exit after linux-storage-preflight-passed",
            *(f"admission linux storage preflight failed: {label}" for _marker, label in LINUX_PREFLIGHT_FAILURE_CASES),
        }
        self.assertEqual(
            {outcome.value for outcome in verifier.AdmissionOutcome},
            expected_labels,
        )

        for outcome in verifier.AdmissionOutcome:
            stderr = io.StringIO()
            with (
                mock.patch.object(
                    verifier,
                    "run_until_ready_and_kill",
                    return_value=outcome,
                ),
                mock.patch("sys.stderr", stderr),
            ):
                status = verifier.main(["kill-after-ready", "a", "b", "c", "d", "5", "--", "child"])
            if outcome == verifier.AdmissionOutcome.EXPECTED_NONZERO_EXIT:
                self.assertEqual(status, 0)
                self.assertEqual(stderr.getvalue(), "")
            else:
                self.assertEqual(status, 1)
                self.assertEqual(stderr.getvalue(), f"{outcome.value}\n")

    def test_external_kill_supervisor_covers_process_outcomes(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            witness = root / "witness"
            request = root / "request"
            stdout_path = root / "stdout"
            stderr_path = root / "stderr"
            child = (
                "from pathlib import Path; import signal, sys, time; "
                "from tests.test_dotnet_durable_delivery_workflow_gates import write_test_witness; "
                "signal.signal(signal.SIGTERM, signal.SIG_IGN); "
                "write_test_witness(Path(sys.argv[1]), tuple(sys.argv[3].split(','))); "
                "Path(sys.argv[2]).write_bytes(b'request'); "
                "time.sleep(60)"
            )

            result = verifier.run_until_ready_and_kill(
                [
                    sys.executable,
                    "-c",
                    child,
                    str(witness),
                    str(request),
                    ",".join(APP_WITNESS_STAGES),
                ],
                witness,
                request,
                stdout_path,
                stderr_path,
                timeout_seconds=5,
            )

            self.assertEqual(result, verifier.AdmissionOutcome.EXPECTED_NONZERO_EXIT)
            self.assertTrue((witness / "external-kill-requested").is_file())
            self.assertTrue((witness / "post-kill-reaped").is_file())
            self.assertEqual(stdout_path.read_bytes(), b"")
            self.assertEqual(stderr_path.read_bytes(), b"")

        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            witness = root / "witness"
            request = root / "request"
            child = "raise SystemExit(7)"
            result = verifier.run_until_ready_and_kill(
                [sys.executable, "-c", child],
                witness,
                request,
                root / "stdout",
                root / "stderr",
                timeout_seconds=2,
            )
            self.assertEqual(result.value, "admission spontaneous exit after none")

        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            witness = root / "witness"
            request = root / "request"
            write_test_witness(witness)
            request.write_bytes(b"request")

            def fail_kill(_process) -> None:
                raise OSError("fixed failure")

            result = verifier.run_until_ready_and_kill(
                [sys.executable, "-c", "import time; time.sleep(60)"],
                witness,
                request,
                root / "stdout",
                root / "stderr",
                timeout_seconds=2,
                kill_request=fail_kill,
            )
            self.assertEqual(result, verifier.AdmissionOutcome.KILL_REQUEST_FAILED)

        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            witness = root / "witness"
            request = root / "request"
            trigger = root / "trigger"
            write_test_witness(witness)
            request.write_bytes(b"request")
            child = (
                "from pathlib import Path; import sys, time; "
                "trigger=Path(sys.argv[1])\n"
                "while not trigger.exists():\n"
                "    time.sleep(0.01)\n"
            )

            def request_zero_exit(_process) -> None:
                trigger.write_text("requested", encoding="ascii")

            result = verifier.run_until_ready_and_kill(
                [sys.executable, "-c", child, str(trigger)],
                witness,
                request,
                root / "stdout",
                root / "stderr",
                timeout_seconds=2,
                kill_request=request_zero_exit,
            )
            self.assertEqual(result, verifier.AdmissionOutcome.ZERO_EXIT)
            self.assertTrue((witness / "external-kill-requested").is_file())
            self.assertTrue((witness / "post-kill-reaped").is_file())

        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            witness = root / "witness"
            request = root / "request"
            write_test_witness(witness)
            request.write_bytes(b"request")
            result = verifier.run_until_ready_and_kill(
                [sys.executable, "-c", "import time; time.sleep(60)"],
                witness,
                request,
                root / "stdout",
                root / "stderr",
                timeout_seconds=2,
                reap_timeout_seconds=0.05,
                kill_request=lambda _process: None,
            )
            self.assertEqual(result, verifier.AdmissionOutcome.REAP_FAILED)

    def test_spontaneous_exit_preserves_every_fixed_witness_stage(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        for stage_count in range(len(APP_WITNESS_STAGES) + 1):
            last_stage = "none" if stage_count == 0 else APP_WITNESS_STAGES[stage_count - 1]
            with (
                self.subTest(last_stage=last_stage),
                tempfile.TemporaryDirectory() as temporary_directory,
            ):
                root = Path(temporary_directory)
                witness = root / "witness"
                request = root / "request"
                write_test_witness(witness, APP_WITNESS_STAGES[:stage_count])

                result = verifier.run_until_ready_and_kill(
                    [sys.executable, "-S", "-c", "raise SystemExit(7)"],
                    witness,
                    request,
                    root / "stdout",
                    root / "stderr",
                    timeout_seconds=2,
                )

                self.assertEqual(
                    result.value,
                    f"admission spontaneous exit after {last_stage}",
                )

    def test_durable_client_creation_failures_are_fixed_and_ordered(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            request = root / "request"
            for marker, expected in CREATION_FAILURE_CASES:
                with self.subTest(marker=marker):
                    witness = root / marker
                    write_test_witness(witness, APP_WITNESS_STAGES[:1])
                    (witness / marker).write_bytes(verifier.WITNESS_VALUE)
                    self.assertEqual(
                        verifier.inspect_admission_readiness(witness, request).value,
                        expected,
                    )
                    supervised = verifier.run_until_ready_and_kill(
                        [sys.executable, "-c", "import time; time.sleep(60)"],
                        witness,
                        request,
                        root / f"{marker}.stdout",
                        root / f"{marker}.stderr",
                        timeout_seconds=2,
                    )
                    self.assertEqual(supervised.value, expected)

            missing_runtime = root / "missing-runtime"
            missing_runtime.mkdir()
            (missing_runtime / CREATION_FAILURE_CASES[0][0]).write_bytes(verifier.WITNESS_VALUE)
            self.assertEqual(
                verifier.inspect_admission_readiness(missing_runtime, request).value,
                "admission witness invalid: committed",
            )

            after_creation = root / "after-creation"
            write_test_witness(after_creation, APP_WITNESS_STAGES[:2])
            (after_creation / CREATION_FAILURE_CASES[0][0]).write_bytes(verifier.WITNESS_VALUE)
            self.assertEqual(
                verifier.inspect_admission_readiness(after_creation, request).value,
                "admission witness invalid: committed",
            )

            duplicate = root / "duplicate"
            write_test_witness(duplicate, APP_WITNESS_STAGES[:1])
            for marker, _expected in CREATION_FAILURE_CASES[:2]:
                (duplicate / marker).write_bytes(verifier.WITNESS_VALUE)
            self.assertEqual(
                verifier.inspect_admission_readiness(duplicate, request).value,
                "admission witness invalid: inventory",
            )

            malformed = root / "malformed-creation-failure"
            write_test_witness(malformed, APP_WITNESS_STAGES[:1])
            (malformed / CREATION_FAILURE_CASES[0][0]).write_bytes(b"invalid")
            self.assertEqual(
                verifier.inspect_admission_readiness(malformed, request).value,
                "admission witness invalid: committed",
            )

            lookalike = root / "lookalike"
            write_test_witness(lookalike, APP_WITNESS_STAGES[:1])
            (lookalike / "durable-client-failed-storage_error").write_bytes(verifier.WITNESS_VALUE)
            self.assertEqual(
                verifier.inspect_admission_readiness(lookalike, request).value,
                "admission witness invalid: inventory",
            )

            publication = root / "creation-failure-publication"
            write_test_witness(publication, APP_WITNESS_STAGES[:1])
            (publication / CREATION_FAILURE_CASES[0][0]).write_bytes(verifier.WITNESS_VALUE)
            (publication / verifier.WITNESS_TEMPORARY_NAME).write_bytes(b"obs")
            self.assertEqual(
                verifier.inspect_admission_readiness(publication, request).value,
                "admission witness invalid: publication",
            )

            normal = root / "normal-creation"
            write_test_witness(normal, APP_WITNESS_STAGES[:2])
            self.assertEqual(
                verifier.inspect_admission_readiness(normal, request),
                verifier.AdmissionOutcome.FIRST_ADMISSION_TIMEOUT,
            )

    def test_installed_child_maps_only_fixed_creation_error_codes(self) -> None:
        smoke = SMOKE.read_text(encoding="utf-8")

        expected_mappings = {
            "validation_error": "durable-client-failed-validation",
            "configuration_error": "durable-client-failed-configuration",
            "storage_error": "durable-client-failed-storage",
            "state_error": "durable-client-failed-state",
        }
        for code, marker in expected_mappings.items():
            self.assertIn(f'"{code}" => "{marker}"', smoke)
        self.assertIn('_ => "durable-client-failed-sdk-unknown"', smoke)
        self.assertIn('catch (SdkException error)', smoke)
        self.assertIn('catch (Exception)', smoke)
        self.assertIn('"durable-client-failed-non-sdk"', smoke)
        self.assertIn("Environment.ExitCode = 1;", smoke)
        self.assertNotIn("error.Message", smoke)
        self.assertNotIn("error.DetailMessage", smoke)
        self.assertNotIn("error.GetType", smoke)
        self.assertNotIn("error.StackTrace", smoke)

    def test_invalid_supervisor_witness_writes_have_fixed_reason(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        for failed_stage in verifier.SUPERVISOR_WITNESS_STAGES:
            with (
                self.subTest(failed_stage=failed_stage),
                tempfile.TemporaryDirectory() as temporary_directory,
            ):
                root = Path(temporary_directory)
                witness = root / "witness"
                request = root / "request"
                write_test_witness(witness)
                request.write_bytes(b"request")

                def fail_selected_stage(_witness, stage: str) -> None:
                    if stage == failed_stage:
                        raise OSError("fixed failure")

                with mock.patch.object(
                    verifier,
                    "record_witness_stage",
                    side_effect=fail_selected_stage,
                ):
                    result = verifier.run_until_ready_and_kill(
                        [sys.executable, "-c", "import time; time.sleep(60)"],
                        witness,
                        request,
                        root / "stdout",
                        root / "stderr",
                        timeout_seconds=2,
                    )

                self.assertEqual(
                    result.value,
                    "admission witness invalid: supervisor",
                )

    def test_completed_readiness_with_live_temporary_exit_is_publication_invalid(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        class ExitedProcess:
            def poll(self) -> int:
                return 7

        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            with (
                mock.patch.object(
                    verifier,
                    "inspect_admission_witness",
                    return_value=(None, "pending-verified", True),
                ),
                mock.patch.object(
                    verifier.subprocess,
                    "Popen",
                    return_value=ExitedProcess(),
                ),
            ):
                result = verifier.run_until_ready_and_kill(
                    ["fixed-child"],
                    root / "witness",
                    root / "request",
                    root / "stdout",
                    root / "stderr",
                    timeout_seconds=2,
                )

            self.assertEqual(
                result.value,
                "admission witness invalid: publication",
            )

    def test_admission_witness_rejects_invalid_surfaces(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            request = root / "request"
            self.assertEqual(
                verifier.inspect_admission_readiness(root / "missing", request),
                verifier.AdmissionOutcome.RUNTIME_VALIDATION_TIMEOUT,
            )

            malformed = root / "malformed"
            malformed.mkdir()
            (malformed / APP_WITNESS_STAGES[0]).write_bytes(b"invalid")
            self.assertEqual(
                verifier.inspect_admission_readiness(malformed, request).value,
                "admission witness invalid: committed",
            )

            completed_prefix = root / "completed-prefix"
            write_test_witness(completed_prefix)
            (completed_prefix / verifier.WITNESS_TEMPORARY_NAME).write_bytes(b"observed")
            self.assertEqual(
                verifier.inspect_admission_readiness(completed_prefix, request).value,
                "admission witness invalid: publication",
            )

            for index, temporary_value in enumerate((b"", b"obs", b"observed")):
                in_progress = root / f"in-progress-{index}"
                write_test_witness(in_progress, APP_WITNESS_STAGES[:1])
                (in_progress / verifier.WITNESS_TEMPORARY_NAME).write_bytes(temporary_value)
                self.assertEqual(
                    verifier.inspect_admission_witness(in_progress, request),
                    (
                        verifier.AdmissionOutcome.DURABLE_CLIENT_CREATION_TIMEOUT,
                        "runtime-validated",
                        True,
                    ),
                )

            invalid_temporary = root / "invalid-temporary"
            write_test_witness(invalid_temporary, APP_WITNESS_STAGES[:1])
            (invalid_temporary / verifier.WITNESS_TEMPORARY_NAME).write_bytes(b"obx")
            self.assertEqual(
                verifier.inspect_admission_readiness(invalid_temporary, request).value,
                "admission witness invalid: publication",
            )

            oversized_temporary = root / "oversized-temporary"
            write_test_witness(oversized_temporary, APP_WITNESS_STAGES[:1])
            (oversized_temporary / verifier.WITNESS_TEMPORARY_NAME).write_bytes(b"observed-extra")
            self.assertEqual(
                verifier.inspect_admission_readiness(oversized_temporary, request).value,
                "admission witness invalid: publication",
            )

            oversized = root / "oversized"
            oversized.mkdir()
            (oversized / APP_WITNESS_STAGES[0]).write_bytes(b"observed-extra")
            with mock.patch.object(
                Path,
                "read_bytes",
                side_effect=AssertionError("oversized witness was read without a bound"),
            ):
                self.assertEqual(
                    verifier.inspect_admission_readiness(oversized, request).value,
                    "admission witness invalid: committed",
                )

            out_of_order = root / "out-of-order"
            write_test_witness(out_of_order, APP_WITNESS_STAGES[1:2])
            self.assertEqual(
                verifier.inspect_admission_readiness(out_of_order, request).value,
                "admission witness invalid: committed",
            )

            unknown = root / "unknown"
            unknown.mkdir()
            (unknown / "unknown-stage").write_bytes(b"observed")
            self.assertEqual(
                verifier.inspect_admission_readiness(unknown, request).value,
                "admission witness invalid: inventory",
            )

            supervisor_stage = root / "supervisor-stage"
            write_test_witness(supervisor_stage, APP_WITNESS_STAGES[:1])
            (supervisor_stage / "external-kill-requested").write_bytes(b"observed")
            self.assertEqual(
                verifier.inspect_admission_readiness(supervisor_stage, request).value,
                "admission witness invalid: inventory",
            )

            unreadable = root / "unreadable"
            unreadable.mkdir()
            with mock.patch.object(verifier.os, "scandir", side_effect=OSError("fixed failure")):
                self.assertEqual(
                    verifier.inspect_admission_readiness(unreadable, request).value,
                    "admission witness invalid: inventory",
                )

            dead_temporary = root / "dead-temporary"
            child = (
                "from pathlib import Path; import sys; "
                "root=Path(sys.argv[1]); root.mkdir(); "
                "(root / '.stage.tmp').write_bytes(b'obs'); "
                "raise SystemExit(7)"
            )
            result = verifier.run_until_ready_and_kill(
                [sys.executable, "-c", child, str(dead_temporary)],
                dead_temporary,
                request,
                root / "dead.stdout",
                root / "dead.stderr",
                timeout_seconds=2,
            )
            self.assertEqual(result.value, "admission witness invalid: publication")

    def test_temporary_witness_uses_one_bounded_open_handle_snapshot(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        class ChangingSizeStream(io.BytesIO):
            def fileno(self) -> int:
                return 1

        class ChangingSizePath:
            def __init__(self, value: bytes) -> None:
                self.value = value

            def is_symlink(self) -> bool:
                return False

            def stat(self, *, follow_symlinks: bool = True):
                del follow_symlinks
                return mock.Mock(st_mode=verifier.stat.S_IFREG, st_size=0)

            def open(self, mode: str) -> ChangingSizeStream:
                self.assert_read_mode(mode)
                return ChangingSizeStream(self.value)

            @staticmethod
            def assert_read_mode(mode: str) -> None:
                if mode != "rb":
                    raise AssertionError("temporary witness was not opened read-only")

        opened_metadata = mock.Mock(st_mode=verifier.stat.S_IFREG, st_size=0)
        with mock.patch.object(verifier.os, "fstat", return_value=opened_metadata):
            for value, expected in (
                (b"obs", True),
                (b"obx", False),
                (b"observedx", False),
            ):
                with self.subTest(value=value):
                    self.assertEqual(
                        verifier._is_valid_temporary_witness(ChangingSizePath(value)),
                        expected,
                    )

    def test_windows_temporary_witness_uses_metadata_without_opening_file(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            temporary = root / verifier.WITNESS_TEMPORARY_NAME
            temporary.write_bytes(b"obs")
            original_open = Path.open

            def reject_temporary_open(path: Path, *args, **kwargs):
                if path == temporary:
                    raise AssertionError(
                        "supervisor opened a producer-owned publication file",
                    )
                return original_open(path, *args, **kwargs)

            with (
                mock.patch.object(verifier.os, "name", "nt"),
                mock.patch.object(Path, "open", new=reject_temporary_open),
            ):
                self.assertTrue(verifier._is_valid_temporary_witness(temporary))

    def test_atomic_temporary_publication_requires_committed_progress(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            request = root / "request"
            original_open = Path.open

            published = root / "published"
            write_test_witness(published, APP_WITNESS_STAGES[:1])
            published_temporary = published / verifier.WITNESS_TEMPORARY_NAME
            published_temporary.write_bytes(verifier.WITNESS_VALUE)

            def publish_before_open(path: Path, *args, **kwargs):
                if path == published_temporary and path.exists():
                    path.replace(published / APP_WITNESS_STAGES[1])
                return original_open(path, *args, **kwargs)

            with mock.patch.object(Path, "open", new=publish_before_open):
                self.assertEqual(
                    verifier.inspect_admission_witness(published, request),
                    (
                        verifier.AdmissionOutcome.FIRST_ADMISSION_TIMEOUT,
                        "durable-client-created",
                        False,
                    ),
                )

            vanished = root / "vanished"
            write_test_witness(vanished, APP_WITNESS_STAGES[:1])
            vanished_temporary = vanished / verifier.WITNESS_TEMPORARY_NAME
            vanished_temporary.write_bytes(verifier.WITNESS_VALUE)

            def remove_before_open(path: Path, *args, **kwargs):
                if path == vanished_temporary and path.exists():
                    path.unlink()
                return original_open(path, *args, **kwargs)

            with mock.patch.object(Path, "open", new=remove_before_open):
                self.assertEqual(
                    verifier.inspect_admission_readiness(vanished, request).value,
                    "admission witness invalid: publication",
                )

            exhausted = root / "exhausted"
            write_test_witness(exhausted, APP_WITNESS_STAGES[:1])
            exhausted_temporary = exhausted / verifier.WITNESS_TEMPORARY_NAME
            exhausted_temporary.write_bytes(verifier.WITNESS_VALUE)

            def exhaust_before_open(path: Path, *args, **kwargs):
                if path == exhausted_temporary and path.exists():
                    path.unlink()
                return original_open(path, *args, **kwargs)

            with mock.patch.object(Path, "open", new=exhaust_before_open):
                self.assertEqual(
                    verifier.inspect_admission_witness(
                        exhausted,
                        request,
                        _publication_retry_allowed=False,
                    )[0].value,
                    "admission witness invalid: publication",
                )

    def test_atomic_publication_allows_delayed_final_marker_visibility(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            witness = root / "witness"
            request = root / "request"
            write_test_witness(witness, APP_WITNESS_STAGES[:2])
            elapsed = 0.0
            snapshots = 0
            original_snapshot = verifier._snapshot_admission_entries

            def delayed_publication(path: Path):
                nonlocal snapshots
                if path != witness:
                    return original_snapshot(path)
                snapshots += 1
                names = [APP_WITNESS_STAGES[0]]
                if snapshots == 1:
                    names.append(verifier.WITNESS_TEMPORARY_NAME)
                elif elapsed >= 0.02:
                    names.append(APP_WITNESS_STAGES[1])
                return {name: witness / name for name in names}, {}

            def monotonic() -> float:
                return elapsed

            def sleep(seconds: float) -> None:
                nonlocal elapsed
                elapsed += seconds

            with (
                mock.patch.object(
                    verifier,
                    "_snapshot_admission_entries",
                    new=delayed_publication,
                ),
                mock.patch.object(
                    verifier,
                    "_temporary_witness_validity",
                    return_value=None,
                ),
                mock.patch.object(verifier.time, "monotonic", side_effect=monotonic),
                mock.patch.object(verifier.time, "sleep", side_effect=sleep),
            ):
                self.assertEqual(
                    verifier.inspect_admission_witness(witness, request),
                    (
                        verifier.AdmissionOutcome.FIRST_ADMISSION_TIMEOUT,
                        "durable-client-created",
                        False,
                    ),
                )

            self.assertGreater(snapshots, 2)
            self.assertLessEqual(
                elapsed,
                verifier.WITNESS_PUBLICATION_DEADLINE_SECONDS,
            )

    def test_completed_publication_allows_bounded_visibility_resnapshots(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            witness = root / "witness"
            request = root / "request"
            write_test_witness(witness)
            request.write_bytes(b"request")
            temporary = witness / verifier.WITNESS_TEMPORARY_NAME
            temporary.write_bytes(verifier.WITNESS_VALUE)
            elapsed = 0.0
            sleeps: list[float] = []

            def finish_publication(path: Path) -> bool:
                nonlocal elapsed
                self.assertEqual(path, temporary)
                if elapsed >= 0.03 and path.exists():
                    path.unlink()
                return True

            def monotonic() -> float:
                return elapsed

            def sleep(seconds: float) -> None:
                nonlocal elapsed
                sleeps.append(seconds)
                elapsed += seconds

            with (
                mock.patch.object(
                    verifier,
                    "_temporary_witness_validity",
                    side_effect=finish_publication,
                ),
                mock.patch.object(verifier.time, "monotonic", side_effect=monotonic),
                mock.patch.object(verifier.time, "sleep", side_effect=sleep),
            ):
                self.assertEqual(
                    verifier.inspect_admission_witness(witness, request),
                    (None, "pending-verified", False),
                )

            self.assertGreater(sum(sleeps), verifier.WITNESS_PUBLICATION_RETRY_SECONDS)
            self.assertLessEqual(
                sum(sleeps),
                verifier.WITNESS_PUBLICATION_DEADLINE_SECONDS,
            )

    def test_completed_publication_stalls_only_until_bounded_deadline(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            witness = root / "witness"
            request = root / "request"
            write_test_witness(witness)
            request.write_bytes(b"request")
            (witness / verifier.WITNESS_TEMPORARY_NAME).write_bytes(
                verifier.WITNESS_VALUE,
            )
            elapsed = 0.0

            def monotonic() -> float:
                return elapsed

            def sleep(seconds: float) -> None:
                nonlocal elapsed
                elapsed += seconds

            with (
                mock.patch.object(verifier.time, "monotonic", side_effect=monotonic),
                mock.patch.object(verifier.time, "sleep", side_effect=sleep),
            ):
                self.assertEqual(
                    verifier.inspect_admission_readiness(witness, request),
                    verifier.AdmissionOutcome.WITNESS_INVALID_PUBLICATION,
                )

            self.assertAlmostEqual(
                elapsed,
                verifier.WITNESS_PUBLICATION_DEADLINE_SECONDS,
            )

    def test_torn_snapshot_during_rename_succeeds_without_waiting_for_next_stage(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        cases = (
            (
                "torn-completed",
                APP_WITNESS_STAGES,
                APP_WITNESS_STAGES[-1],
                (None, "pending-verified", False),
            ),
            (
                "torn-intermediate",
                APP_WITNESS_STAGES[:4],
                APP_WITNESS_STAGES[3],
                (
                    verifier.AdmissionOutcome.RETRY_OBSERVATION_TIMEOUT,
                    APP_WITNESS_STAGES[3],
                    False,
                ),
            ),
            (
                "torn-creation-failure",
                (APP_WITNESS_STAGES[0], CREATION_FAILURE_CASES[2][0]),
                CREATION_FAILURE_CASES[2][0],
                (
                    verifier.CREATION_FAILURE_STAGES[CREATION_FAILURE_CASES[2][0]],
                    APP_WITNESS_STAGES[0],
                    False,
                ),
            ),
        )
        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            request = root / "request"
            request.write_bytes(b"request")
            for name, stages, renamed_stage, expected in cases:
                with self.subTest(case=name):
                    witness = root / name
                    write_test_witness(witness, stages)
                    temporary = witness / verifier.WITNESS_TEMPORARY_NAME
                    snapshots = 0

                    def torn_entries(
                        path: Path,
                        _stages: tuple[str, ...] = stages,
                        _renamed: str = renamed_stage,
                        _temporary: Path = temporary,
                    ):
                        nonlocal snapshots
                        snapshots += 1
                        entries = {stage: path / stage for stage in _stages}
                        inodes = {stage: index + 1 for index, stage in enumerate(_stages)}
                        if snapshots == 1:
                            entries[verifier.WITNESS_TEMPORARY_NAME] = _temporary
                            inodes[verifier.WITNESS_TEMPORARY_NAME] = inodes[_renamed]
                        return entries, inodes

                    with mock.patch.object(
                        verifier,
                        "_snapshot_admission_entries",
                        side_effect=torn_entries,
                    ):
                        self.assertEqual(
                            verifier.inspect_admission_witness(witness, request),
                            expected,
                        )
                    self.assertEqual(snapshots, 2)

    def test_process_exit_after_terminal_marker_publication_reports_failure(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()

        class ExitedProcess:
            def poll(self) -> int:
                return 1

        with tempfile.TemporaryDirectory() as temporary_directory:
            root = Path(temporary_directory)
            witness = root / "witness"
            request = root / "request"
            write_test_witness(witness, APP_WITNESS_STAGES[:1])
            temporary = witness / verifier.WITNESS_TEMPORARY_NAME
            temporary.write_bytes(verifier.WITNESS_VALUE)
            failure_marker = CREATION_FAILURE_CASES[2][0]
            calls = 0
            original_inspect = verifier.inspect_admission_witness

            def publish_between_polls(marker_dir: Path, req_path: Path, **kwargs):
                nonlocal calls
                calls += 1
                result = original_inspect(marker_dir, req_path, **kwargs)
                if calls == 1 and temporary.exists():
                    temporary.replace(witness / failure_marker)
                return result

            with (
                mock.patch.object(
                    verifier,
                    "inspect_admission_witness",
                    side_effect=publish_between_polls,
                ),
                mock.patch.object(
                    verifier.subprocess,
                    "Popen",
                    return_value=ExitedProcess(),
                ),
            ):
                result = verifier.run_until_ready_and_kill(
                    ["fixed-child"],
                    witness,
                    request,
                    root / "stdout",
                    root / "stderr",
                    timeout_seconds=2,
                )

            self.assertEqual(result.value, CREATION_FAILURE_CASES[2][1])

    def test_admission_timeout_distinguishes_witness_and_request(self) -> None:
        self.assertTrue(VERIFIER.is_file(), "durability verifier helper is missing")
        verifier = load_verifier()
        for ready, expected in (
            (False, verifier.AdmissionOutcome.RUNTIME_VALIDATION_TIMEOUT),
            (True, verifier.AdmissionOutcome.REQUEST_TIMEOUT),
        ):
            with self.subTest(ready=ready), tempfile.TemporaryDirectory() as temporary_directory:
                root = Path(temporary_directory)
                witness = root / "witness"
                if ready:
                    write_test_witness(witness)
                result = verifier.run_until_ready_and_kill(
                    [sys.executable, "-c", "import time; time.sleep(60)"],
                    witness,
                    root / "request",
                    root / "stdout",
                    root / "stderr",
                    timeout_seconds=0.05,
                )
                self.assertEqual(result, expected)

    def test_expired_startup_inspects_evidence_without_accepting_late_readiness(self) -> None:
        verifier = load_verifier()
        for ready in (False, True):
            with self.subTest(ready=ready), tempfile.TemporaryDirectory() as temporary_directory:
                root = Path(temporary_directory)
                witness, request = root / "witness", root / "request"
                write_test_witness(witness)
                if ready:
                    request.write_bytes(b"request")
                with mock.patch.object(verifier.time, "monotonic", side_effect=(0.0, 1.0)):
                    result = verifier.run_until_ready_and_kill(
                        [sys.executable, "-c", "import time; time.sleep(60)"],
                        witness,
                        request,
                        root / "stdout",
                        root / "stderr",
                        timeout_seconds=0.05,
                    )
                expected = "admission deadline exceeded before external kill" if ready else "admission request timeout"
                self.assertEqual(result.value, expected)
                self.assertFalse((witness / "external-kill-requested").exists())

    def test_installed_smoke_binds_package_and_restart_delivery(self) -> None:
        smoke = SMOKE.read_text(encoding="utf-8")
        verifier = VERIFIER.read_text(encoding="utf-8")

        for expected in (
            "dotnet pack",
            "NUGET_PACKAGES",
            "sha256:",
            "CreateAutomaticDurable",
            "DurableDeliveryKey",
            "DurableDeliveryOptions",
            '"admit"',
            '"recover"',
            "dotnet_durable_delivery_verifier.py",
            "kill-after-ready",
            "serve-intake",
            "write-nuget-config",
            '"runtime-validated"',
            '"durable-client-created"',
            '"first-admission-persisted"',
            '"second-admission-persisted"',
            '"retry-observed"',
            '"pending-verified"',
            "RecordAdmissionWitness",
            "Thread.Sleep(Timeout.Infinite)",
            "cmp",
            "MaxQueueSize = 1000",
            "MaxQueueBytes = 4 * 1024 * 1024",
            "FlushAtQueueSize = 2",
            "DeliveryHealth",
            "PurgeDurableDelivery",
            "lib/netstandard2.0/LogBrew.dll",
            "lib/net8.0/LogBrew.dll",
            "LOGBREW_DURABLE_SMOKE_TIMEOUT_SECONDS",
            "LOGBREW_EXPECTED_DURABLE_OS",
            "LOGBREW_EXPECTED_DURABLE_ARCHITECTURE",
            "LOGBREW_EXPECTED_DURABLE_RUNTIME_MAJOR",
            "RuntimeInformation.ProcessArchitecture",
            "Environment.Version.Major",
            "installed runtime environment mismatch",
            '"runtime identity negative probe"',
            "runtime-identity-negative.stdout",
            "runtime-identity-negative.stderr",
            'grep -Fq "installed runtime environment mismatch"',
        ):
            self.assertIn(expected, smoke)

        self.assertNotIn("Environment.Exit(0)", smoke)
        self.assertNotIn("run_admission_until_ready", smoke)
        self.assertNotIn('fail_stage "admission hard exit"', smoke)
        self.assertNotIn("HTTPServer", smoke)
        self.assertNotIn('<add key="local-logbrew" value="$packages_dir"', smoke)
        for expected in (
            "packageSourceMapping",
            "socketserver.TCPServer",
            "PureWindowsPath",
            "process.kill()",
            "AdmissionOutcome",
            "external-kill-requested",
            "post-kill-reaped",
            "503",
            "202",
        ):
            self.assertIn(expected, verifier)
        for stage in (
            "package build",
            "package identity",
            "asset extraction",
            "installed app feed configuration",
            "installed app dependency resolution",
            "installed app build",
            "runtime identity negative output",
            "asset inspection output",
            "fake intake startup",
            "admission output",
            "external kill witness validation",
            "post-kill reap witness validation",
            "encrypted storage validation",
            "recovery output",
            "fake intake completion",
            "retry body identity",
            "accepted storage validation",
        ):
            self.assertIn(f'"{stage}"', smoke)

        self.assertLess(
            smoke.index('"runtime identity negative probe"'),
            smoke.index('"asset inspection"'),
        )

    def test_temporary_witness_allows_cross_process_read_during_publication(self) -> None:
        smoke = SMOKE.read_text(encoding="utf-8")
        writer_start = smoke.index("static void RecordAdmissionWitness")
        writer_end = smoke.index("static string ClassifyDurableClientCreationFailure")
        witness_writer = smoke[writer_start:writer_end]

        self.assertIn("FileShare.Read", witness_writer)
        self.assertNotIn("FileShare.None", witness_writer)
        self.assertIn("FileOptions.WriteThrough", witness_writer)
        self.assertIn("stream.Flush(flushToDisk: true)", witness_writer)
        self.assertIn("File.Move(temporaryPath, finalPath)", witness_writer)

    def test_package_check_requires_both_core_assets(self) -> None:
        package_check = PACKAGE_CHECK.read_text(encoding="utf-8")

        self.assertIn('"lib/netstandard2.0/LogBrew.dll"', package_check)
        self.assertIn('"lib/net8.0/LogBrew.dll"', package_check)
        self.assertIn('"CreateAutomaticDurable"', package_check)
        self.assertIn('"DurableDeliveryOptions"', package_check)

    def test_ci_runs_six_supported_durability_pairs_on_dotnet_8(self) -> None:
        workflow = CI.read_text(encoding="utf-8")

        for expected in (
            "dotnet-durability:",
            "- runner: ubuntu-24.04\n            os: linux\n            architecture: x64",
            "- runner: ubuntu-24.04-arm\n            os: linux\n            architecture: arm64",
            "- runner: macos-15-intel\n            os: macos\n            architecture: x64",
            "- runner: macos-15\n            os: macos\n            architecture: arm64",
            "- runner: windows-2025\n            os: windows\n            architecture: x64",
            "- runner: windows-11-arm\n            os: windows\n            architecture: arm64",
            'dotnet-version: "8.0.x"',
            "LOGBREW_EXPECTED_DURABLE_OS: ${{ matrix.os }}",
            "LOGBREW_EXPECTED_DURABLE_ARCHITECTURE: ${{ matrix.architecture }}",
            'LOGBREW_EXPECTED_DURABLE_RUNTIME_MAJOR: "8"',
            "bash scripts/real_user_dotnet_durable_delivery_smoke.sh",
        ):
            self.assertIn(expected, workflow)

    def test_ci_runs_direct_durable_contract_before_windows_installed_smoke(self) -> None:
        workflow = CI.read_text(encoding="utf-8")
        durability_job = workflow[
            workflow.index("  dotnet-durability:") : workflow.index("  swift-checks:")
        ]
        setup = re.compile(
            r"      - name: Set up \.NET for Windows native contracts\n"
            r"        if: \$\{\{ matrix\.os == 'windows' \}\}\n"
            r"        uses: actions/setup-dotnet@[0-9a-f]{40} # v\d+\.\d+\.\d+\n"
            r"        with:\n"
            r'          dotnet-version: "10\.0\.x"\n'
        )
        direct_contract = """      - name: Run Windows native durability contract
        if: ${{ matrix.os == 'windows' }}
        run: dotnet run --project dotnet/logbrew-dotnet/tests/LogBrew.Tests/LogBrew.Tests.csproj --configuration Release -- --durable-contract
"""

        self.assertRegex(durability_job, setup)
        self.assertIn(direct_contract, durability_job)
        self.assertLess(
            durability_job.index("Run Windows native durability contract"),
            durability_job.index("Run installed encrypted restart-delivery check"),
        )


if __name__ == "__main__":
    unittest.main()
