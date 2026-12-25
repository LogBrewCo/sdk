# LogBrew tool for Open WebUI

Read the issues, logs, and traces of 1 LogBrew project from an Open WebUI
chat. The tool uses your own project read key, so it only reads. It never
changes your project. Start on LogBrew's generous free tier, no card needed.

- Documentation: [MCP guide](https://docs.logbrew.co/guides/mcp), [Docs home](https://docs.logbrew.co/introduction)
- AI coding agents and MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server), [MCP server card](https://logbrew.co/.well-known/mcp/server-card.json), [Agent skills](https://www.skills.sh/logbrewco/observability)
- Source: [LogBrewCo/sdk](https://github.com/LogBrewCo/sdk/tree/main/apps/open-webui)

## Tools

| Tool | What it reads |
| --- | --- |
| `list_issues` | Grouped issues, newest first, with severity, status, and occurrence count. |
| `investigate_issue` | One issue: stack trace, breadcrumbs, related issues, suspect commits, and affected users. |
| `search_logs` | Logs that match a text and a severity. |
| `list_traces` | Recent traces with duration, services, and error span count. |
| `investigate_trace` | One trace: its spans, failure evidence, and linked logs and issues. |

## Install

1. In Open WebUI, open **Workspace > Tools** and select **+**.
2. Paste the contents of [`logbrew.py`](logbrew.py) and save.
3. Create a project read key with the LogBrew CLI:
   `logbrew projects keys create <project_id> --kind read --ingest-key-file ./logbrew.read`.
   The [read key guide](https://docs.logbrew.co/guides/verify-setup) shows
   the other ways.
4. Open the tool's user settings (the valves) and paste the key into
   **LogBrew Read Key**. Each user adds their own key.
5. Turn on the LogBrew tool in a chat and ask: "What are the newest unresolved
   LogBrew issues?"

The tool needs Open WebUI 0.6.0 or later and outbound HTTPS access to
`logbrew.co`.

To confirm your project receives events before querying from Open WebUI, run:

```sh
logbrew doctor --project <project_id>
```

## Data

The tool sends the read key and the tool arguments only to the hosted LogBrew
MCP server at `https://logbrew.co/mcp`. It stores nothing. To stop access,
revoke the read key: `logbrew projects keys revoke <project_id> <key_id> --yes`.
