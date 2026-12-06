import pathlib
import unittest


ROOT = pathlib.Path(__file__).resolve().parents[1]
SMOKE = ROOT / "scripts" / "real_user_dotnet_httpclient_factory_smoke.sh"


class DotnetHttpClientFactorySmokeTests(unittest.TestCase):
    def test_smoke_fails_with_fixed_output(self) -> None:
        source = SMOKE.read_text()
        self.assertIn("installed HttpClient correlation smoke failed", source)
        self.assertNotIn("cat \"$tmp_dir/app.stderr\"", source)
        self.assertNotIn("set -x", source)

if __name__ == "__main__":
    unittest.main()
