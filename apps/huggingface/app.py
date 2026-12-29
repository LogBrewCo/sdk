"""LogBrew MCP Space: read LogBrew issues, logs, and traces with your own project read key."""

from __future__ import annotations

import json
import os
from typing import Any

import gradio as gr
import spaces
from gradio.events import api
from logbrew_mcp import LogBrewError, call_tool

INTRO = """
# LogBrew

Read the issues, logs, and traces of 1 LogBrew project from your MCP client.
This Space only reads. It never changes your project.

1. Create a project read key: `logbrew projects keys create <project_id> --kind read --ingest-key-file ./logbrew.read`.
2. Add this Space's MCP URL to your client with the header `X-LogBrew-Key: <read_key>`.
3. Ask your agent: "What are the newest unresolved LogBrew issues?"

The Space sends the key only to `https://logbrew.co/mcp` and stores nothing.
In a private duplicate of this Space, you can set the `LOGBREW_TOKEN` secret instead of the header.
"""


def _read(key: str | None, tool: str, arguments: dict[str, Any]) -> str:
    try:
        return json.dumps(call_tool(key or os.environ.get("LOGBREW_TOKEN", ""), tool, arguments))
    except LogBrewError as error:
        raise gr.Error(str(error)) from None


def list_issues(
    since: str = "24h", status: str = "unresolved", limit: int = 20, x_logbrew_key: gr.Header | None = None
) -> str:
    """List grouped LogBrew issues, newest first, with severity, status, and occurrence count.

    Args:
        since: Time window, such as 1h, 24h, or 7d, or an RFC 3339 time.
        status: unresolved, resolved, or archived.
        limit: Maximum number of issues, 1 to 100.
    """
    return _read(x_logbrew_key, "issues_list", {"since": since, "status": status, "limit": limit})


def investigate_issue(issue_id: str, x_logbrew_key: gr.Header | None = None) -> str:
    """Read one LogBrew issue: stack trace, breadcrumbs, related issues, suspect commits, and affected users.

    Args:
        issue_id: The issue ID that list_issues returned.
    """
    return _read(x_logbrew_key, "issues_investigate", {"issue_id": issue_id})


def search_logs(
    search: str = "", severity: str = "", since: str = "24h", limit: int = 50, x_logbrew_key: gr.Header | None = None
) -> str:
    """Search LogBrew logs by text and severity, newest first.

    Args:
        search: Text that the log message contains. Leave empty for all logs.
        severity: debug, info, warning, error, or fatal. Leave empty for all severities.
        since: Time window, such as 1h, 24h, or 7d, or an RFC 3339 time.
        limit: Maximum number of logs, 1 to 100.
    """
    arguments = {"search": search, "severity": severity, "since": since, "limit": limit}
    return _read(x_logbrew_key, "logs_list", arguments)


def list_traces(status: str = "", since: str = "24h", limit: int = 20, x_logbrew_key: gr.Header | None = None) -> str:
    """List recent LogBrew traces with duration, services, and error span count.

    Args:
        status: error or ok. Leave empty for all traces.
        since: Time window, such as 1h, 24h, or 7d, or an RFC 3339 time.
        limit: Maximum number of traces, 1 to 100.
    """
    return _read(x_logbrew_key, "traces_list", {"status": status, "since": since, "limit": limit})


def investigate_trace(trace_id: str, x_logbrew_key: gr.Header | None = None) -> str:
    """Read one LogBrew trace: its spans, failure evidence, and linked logs and issues.

    Args:
        trace_id: The trace ID that list_traces or search_logs returned.
    """
    return _read(x_logbrew_key, "traces_investigate", {"trace_id": trace_id})


@spaces.GPU
def zerogpu_startup_check() -> None:
    """ZeroGPU, the only free Space hardware, refuses to start an app without 1 @spaces.GPU function.

    No tool calls it.
    """


with gr.Blocks(title="LogBrew") as demo:
    gr.Markdown(INTRO)
    for tool in (list_issues, investigate_issue, search_logs, list_traces, investigate_trace):
        api(tool)

if __name__ == "__main__":
    demo.launch(mcp_server=True)
