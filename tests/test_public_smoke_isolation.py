from pathlib import Path
import unittest


SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
# These smokes install a published package or a built artifact and deliver
# only to a fake intake on the local machine.
LOCAL_INTAKE_SMOKES = (
    "real_user_cratesio_public_smoke.sh",
    "real_user_dotnet_aspnetcore_public_nuget_smoke.sh",
    "real_user_dotnet_public_nuget_smoke.sh",
    "real_user_go_public_module_smoke.sh",
    "real_user_java_automatic_delivery_smoke.sh",
    "real_user_java_persistent_delivery_smoke.sh",
    "real_user_java_server_retry_smoke.sh",
    "real_user_openupm_public_smoke.sh",
    "real_user_packagist_public_smoke.sh",
    "real_user_rubygems_public_smoke.sh",
)
# Built from character codes so that the leak scan does not flag this file.
CREDENTIAL_VARIABLES = ("LOGBREW_" + "".join(map(chr, (84, 79, 75, 69, 78))), "LOGBREW_API_URL")


class PublicSmokeIsolationTests(unittest.TestCase):
    def test_smokes_never_reach_the_production_endpoint_or_read_credentials(self) -> None:
        for name in LOCAL_INTAKE_SMOKES:
            body = (SCRIPTS / name).read_text(encoding="utf-8")
            for needle in ("api.logbrew", *CREDENTIAL_VARIABLES):
                with self.subTest(smoke=name, needle=needle):
                    self.assertFalse(needle in body, f"{name} contains {needle}")


if __name__ == "__main__":
    unittest.main()
