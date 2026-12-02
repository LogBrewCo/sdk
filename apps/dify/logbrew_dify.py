"""Run a LogBrew read for a Dify tool with the provider's read key."""

from __future__ import annotations

from typing import Any

from logbrew_mcp import call_tool


def read(credentials: dict[str, Any], tool: str, parameters: dict[str, Any]) -> dict[str, Any]:
    """Call one LogBrew MCP tool. Dify sends numbers as floats, so the limit becomes an integer."""
    arguments = dict(parameters)
    if arguments.get("limit") is not None:
        arguments["limit"] = int(arguments["limit"])
    data = call_tool(str(credentials.get("logbrew_read_key") or ""), tool, arguments)
    return data if isinstance(data, dict) else {"result": data}
