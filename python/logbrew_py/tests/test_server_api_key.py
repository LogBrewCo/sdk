from __future__ import annotations

import os
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, ClassVar
from unittest.mock import patch

from logbrew_sdk import HttpTransport, LogBrewClient, SdkError


class _Intake(BaseHTTPRequestHandler):
    authorizations: ClassVar[list[str]] = []

    def do_POST(self) -> None:
        self.rfile.read(int(self.headers["content-length"]))
        type(self).authorizations.append(self.headers["authorization"])
        self.send_response(202)
        self.send_header("content-length", "0")
        self.end_headers()

    def log_message(self, format: str, *args: Any) -> None:
        return


class ServerApiKeyTests(unittest.TestCase):
    server: ClassVar[ThreadingHTTPServer]

    @classmethod
    def setUpClass(cls) -> None:
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), _Intake)
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls) -> None:
        cls.server.shutdown()
        cls.server.server_close()

    def sent_authorizations(self, server_api_key: str, api_key: str | None = None) -> list[str]:
        _Intake.authorizations.clear()
        with patch.dict(os.environ, {"LOGBREW_SERVER_API_KEY": server_api_key}):
            client = LogBrewClient.create(api_key=api_key, automatic_delivery=False)
        client.log("evt_server_key_001", "2026-11-27T10:00:00Z", {"message": "first event", "level": "info"})
        endpoint = f"http://127.0.0.1:{self.server.server_address[1]}/v1/events"
        self.assertEqual(client.flush(HttpTransport(endpoint=endpoint)).status_code, 202)
        return _Intake.authorizations

    def test_client_without_key_sends_the_trimmed_server_api_key_variable(self) -> None:
        self.assertEqual(self.sent_authorizations(" env-server-key\n"), ["Bearer env-server-key"])

    def test_explicit_key_wins_over_server_api_key_variable(self) -> None:
        self.assertEqual(self.sent_authorizations("env-server-key", api_key="explicit-key"), ["Bearer explicit-key"])

    def test_missing_key_names_the_server_api_key_variable(self) -> None:
        with patch.dict(os.environ, {"LOGBREW_SERVER_API_KEY": " "}), self.assertRaises(SdkError) as raised:
            LogBrewClient.create(automatic_delivery=False)

        self.assertEqual(raised.exception.code, "configuration_error")
        self.assertIn("LOGBREW_SERVER_API_KEY", str(raised.exception))


if __name__ == "__main__":
    unittest.main()
