"""The AI marketplace apps call the hosted LogBrew MCP server the same way, through one shared client."""

from __future__ import annotations

import ast
import importlib.util
import json
import sys
import threading
import unittest
from collections.abc import Generator
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import ModuleType
from typing import Any
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
APPS = ROOT / "apps"
KEY = "lbw_read_fixture"
CORE_START = "# logbrew-mcp-core: start"
CORE_END = "# logbrew-mcp-core: end"


def load(path: Path) -> ModuleType:
    spec = importlib.util.spec_from_file_location(path.stem, path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def core_block(path: Path) -> str:
    text = path.read_text(encoding="utf-8")
    return text[text.index(CORE_START) : text.index(CORE_END)]


mcp = load(APPS / "huggingface" / "logbrew_mcp.py")


class FakeMcp:
    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        self.status = 200
        self.content_type = "application/json"
        self.body = json.dumps({"jsonrpc": "2.0", "id": 1, "result": {"structuredContent": {"data": {"issues": []}}}})


@contextmanager
def fake_mcp() -> Generator[tuple[FakeMcp, str], None, None]:
    fake = FakeMcp()

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            length = int(self.headers["Content-Length"])
            headers = {name.lower(): value for name, value in self.headers.items()}
            fake.requests.append({"headers": headers, "body": json.loads(self.rfile.read(length))})
            body = fake.body.encode()
            self.send_response(fake.status)
            self.send_header("Content-Type", fake.content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args: object) -> None:
            del format, args

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
    thread.start()
    try:
        yield fake, f"http://127.0.0.1:{server.server_address[1]}/mcp"
    finally:
        server.shutdown()
        server.server_close()


class CallToolTest(unittest.TestCase):
    def test_sends_one_stateless_tools_call_with_the_read_key(self) -> None:
        with fake_mcp() as (fake, url):
            data = mcp.call_tool(f" {KEY} ", "issues_list", {"since": "24h", "status": "", "limit": None}, url)

        self.assertEqual(data, {"issues": []})
        [request] = fake.requests
        self.assertEqual(request["headers"]["authorization"], f"Bearer {KEY}")
        self.assertEqual(request["headers"]["mcp-protocol-version"], "2025-06-18")
        self.assertEqual(request["headers"]["accept"], "application/json, text/event-stream")
        self.assertEqual(
            request["body"],
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": {"name": "issues_list", "arguments": {"since": "24h"}},
            },
        )

    def test_reads_an_event_stream_reply(self) -> None:
        with fake_mcp() as (fake, url):
            fake.content_type = "text/event-stream"
            fake.body = "event: message\ndata: " + fake.body + "\n\n"
            self.assertEqual(mcp.call_tool(KEY, "issues_list", {}, url), {"issues": []})

    def test_a_missing_key_fails_before_any_request(self) -> None:
        missing = "^LogBrew read key missing. Add a project read key.$"
        with fake_mcp() as (fake, url), self.assertRaisesRegex(mcp.LogBrewError, missing):
            mcp.call_tool("  ", "issues_list", {}, url)
        self.assertEqual(fake.requests, [])

    def test_failures_name_the_fix_and_never_the_key(self) -> None:
        cases = [
            (401, "insufficient scope", mcp.REFUSED),
            (403, "insufficient scope", mcp.REFUSED),
            (500, "upstream failed", mcp.UNREACHABLE),
            (200, "not json", mcp.UNREACHABLE),
            (
                200,
                json.dumps({"result": {"structuredContent": {"error": {"message": "Issue not found."}}}}),
                "Issue not found.",
            ),
            (200, json.dumps({"error": {"code": -32602, "message": "Unknown tool."}}), "Unknown tool."),
            (200, json.dumps({"result": {"isError": True}}), "LogBrew could not run issues_list."),
        ]
        for status, body, message in cases:
            with self.subTest(status=status, body=body), fake_mcp() as (fake, url):
                fake.status, fake.body = status, body
                with self.assertRaises(mcp.LogBrewError) as raised:
                    mcp.call_tool(KEY, "issues_list", {}, url)
                self.assertEqual(str(raised.exception), message)
                self.assertNotIn(KEY, str(raised.exception))

    def test_an_unreachable_server_names_the_fix(self) -> None:
        with fake_mcp() as (_, url):
            pass
        with self.assertRaisesRegex(mcp.LogBrewError, "^LogBrew is unreachable. Try again in a minute.$"):
            mcp.call_tool(KEY, "issues_list", {}, url)


class SharedClientTest(unittest.TestCase):
    def test_every_app_ships_the_same_client(self) -> None:
        client = APPS / "huggingface" / "logbrew_mcp.py"
        self.assertEqual((APPS / "dify" / "logbrew_mcp.py").read_bytes(), client.read_bytes())
        self.assertEqual(core_block(APPS / "open-webui" / "logbrew.py"), core_block(client))

    def test_dify_sends_limits_as_integers(self) -> None:
        with mock.patch.dict(sys.modules, {"logbrew_mcp": mcp}):
            dify = load(APPS / "dify" / "logbrew_dify.py")
        with fake_mcp() as (fake, url):

            def call_fake(key: str, tool: str, arguments: dict[str, Any]) -> Any:
                return mcp.call_tool(key, tool, arguments, url)

            with mock.patch.object(dify, "call_tool", call_fake):
                data = dify.read({"logbrew_read_key": KEY}, "issues_list", {"limit": 20.0, "since": "24h"})
        self.assertEqual(data, {"issues": []})
        arguments = fake.requests[0]["body"]["params"]["arguments"]
        self.assertEqual(arguments, {"limit": 20, "since": "24h"})
        self.assertIs(type(arguments["limit"]), int)

    def test_read_key_commands_include_ingest_key_file(self) -> None:
        app_tree = ast.parse((APPS / "huggingface" / "app.py").read_text(encoding="utf-8"))
        intro = next(
            ast.literal_eval(node.value)
            for node in app_tree.body
            if isinstance(node, ast.Assign)
            and any(isinstance(target, ast.Name) and target.id == "INTRO" for target in node.targets)
        )
        expected = "logbrew projects keys create <project_id> --kind read --ingest-key-file ./logbrew.read"
        assert isinstance(intro, str)
        self.assertIn(expected, intro)
        for rel in (
            "huggingface/README.md",
            "dify/README.md",
            "dify/provider/logbrew.yaml",
            "open-webui/README.md",
            "open-webui/logbrew.py",
        ):
            with self.subTest(path=rel):
                self.assertIn(expected, (APPS / rel).read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
