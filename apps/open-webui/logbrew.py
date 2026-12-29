"""
title: LogBrew
author: LogBrew
author_url: https://logbrew.co
git_url: https://github.com/LogBrewCo/sdk
description: Read LogBrew issues, logs, and traces with your own project read key. Read-only.
required_open_webui_version: 0.6.0
version: 0.1.0
licence: MIT
"""

import asyncio
import json
import urllib.error
import urllib.request
from typing import Any

from pydantic import BaseModel, Field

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


class Tools:
    """Read-only LogBrew tools. Each user adds their own project read key in the tool's user settings."""

    class UserValves(BaseModel):
        logbrew_read_key: str = Field(
            default="",
            title="LogBrew Read Key",
            description="LogBrew project read key. Create one: logbrew projects keys create <project_id> --kind read --ingest-key-file ./logbrew.read",
            json_schema_extra={"input": {"type": "password"}},
        )

    async def _read(self, user: dict[str, Any] | None, tool: str, arguments: dict[str, Any]) -> str:
        key = getattr((user or {}).get("valves"), "logbrew_read_key", "")
        try:
            return json.dumps(await asyncio.to_thread(call_tool, key, tool, arguments))
        except LogBrewError as error:
            return str(error)

    async def list_issues(
        self, since: str = "24h", status: str = "unresolved", limit: int = 20, __user__: dict[str, Any] | None = None
    ) -> str:
        """
        List grouped LogBrew issues, newest first, with severity, status, and occurrence count.
        :param since: Time window, such as 1h, 24h, or 7d, or an RFC 3339 time.
        :param status: unresolved, resolved, or archived.
        :param limit: Maximum number of issues, 1 to 100.
        """
        return await self._read(__user__, "issues_list", {"since": since, "status": status, "limit": limit})

    async def investigate_issue(self, issue_id: str, __user__: dict[str, Any] | None = None) -> str:
        """
        Read one LogBrew issue: stack trace, breadcrumbs, related issues, suspect commits, and affected users.
        :param issue_id: The issue ID that list_issues returned.
        """
        return await self._read(__user__, "issues_investigate", {"issue_id": issue_id})

    async def search_logs(
        self,
        search: str = "",
        severity: str = "",
        since: str = "24h",
        limit: int = 50,
        __user__: dict[str, Any] | None = None,
    ) -> str:
        """
        Search LogBrew logs by text and severity, newest first.
        :param search: Text that the log message contains. Leave empty for all logs.
        :param severity: debug, info, warning, error, or fatal. Leave empty for all severities.
        :param since: Time window, such as 1h, 24h, or 7d, or an RFC 3339 time.
        :param limit: Maximum number of logs, 1 to 100.
        """
        arguments = {"search": search, "severity": severity, "since": since, "limit": limit}
        return await self._read(__user__, "logs_list", arguments)

    async def list_traces(
        self, status: str = "", since: str = "24h", limit: int = 20, __user__: dict[str, Any] | None = None
    ) -> str:
        """
        List recent LogBrew traces with duration, services, and error span count.
        :param status: error or ok. Leave empty for all traces.
        :param since: Time window, such as 1h, 24h, or 7d, or an RFC 3339 time.
        :param limit: Maximum number of traces, 1 to 100.
        """
        return await self._read(__user__, "traces_list", {"status": status, "since": since, "limit": limit})

    async def investigate_trace(self, trace_id: str, __user__: dict[str, Any] | None = None) -> str:
        """
        Read one LogBrew trace: its spans, failure evidence, and linked logs and issues.
        :param trace_id: The trace ID that list_traces or search_logs returned.
        """
        return await self._read(__user__, "traces_investigate", {"trace_id": trace_id})
