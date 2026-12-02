"""Read LogBrew issues, logs, and traces through the hosted LogBrew MCP server."""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from typing import Any

# logbrew-mcp-core: start
MCP_URL = "https://logbrew.co/mcp"
PROTOCOL_VERSION = "2025-06-18"
TIMEOUT_SECONDS = 30
NO_KEY = "LogBrew read key missing. Add a project read key."
REFUSED = "LogBrew refused the key. Create a new project read key."
UNREACHABLE = "LogBrew is unreachable. Try again in a minute."


class LogBrewError(Exception):
    """A failed LogBrew read. The message never holds the key."""


def call_tool(key: str, name: str, arguments: dict[str, Any], url: str = MCP_URL) -> Any:
    """Run one read-only LogBrew MCP tool with a project read key and return its data."""
    if not key.strip():
        raise LogBrewError(NO_KEY)
    payload = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {"name": name, "arguments": {k: v for k, v in arguments.items() if v not in (None, "")}},
    }
    request = urllib.request.Request(
        url,
        data=json.dumps(payload).encode(),
        method="POST",
        headers={
            "Accept": "application/json, text/event-stream",
            "Authorization": "Bearer " + key.strip(),
            "Content-Type": "application/json",
            "MCP-Protocol-Version": PROTOCOL_VERSION,
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
            body = response.read().decode()
            if response.headers.get_content_type() == "text/event-stream":
                body = [line[5:] for line in body.splitlines() if line.startswith("data:")][-1]
            reply = json.loads(body)
    except urllib.error.HTTPError as error:
        raise LogBrewError(REFUSED if error.code in (401, 403) else UNREACHABLE) from None
    except (OSError, ValueError, IndexError):
        raise LogBrewError(UNREACHABLE) from None
    result = reply.get("result") or {}
    content = result.get("structuredContent") or {}
    failure = reply.get("error") or content.get("error")
    if failure or result.get("isError"):
        raise LogBrewError(str((failure or {}).get("message") or "LogBrew could not run " + name + "."))
    return content.get("data")


# logbrew-mcp-core: end
