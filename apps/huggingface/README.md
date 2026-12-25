---
title: LogBrew
emoji: 🍺
colorFrom: yellow
colorTo: gray
sdk: gradio
sdk_version: 6.32.0
app_file: app.py
pinned: false
license: mit
short_description: Read LogBrew issues, logs, and traces from any MCP client
tags:
  - mcp-server
  - observability
  - error-tracking
  - logs
  - tracing
  - metrics
  - ai-agents
---

# LogBrew MCP Space

This Space is an MCP server that reads the issues, logs, and traces of 1
LogBrew project. It uses your own project read key, so it only reads. It never
changes your project. Start on LogBrew's generous free tier, no card needed.

- Documentation: [MCP guide](https://docs.logbrew.co/guides/mcp), [Docs home](https://docs.logbrew.co/introduction)
- AI coding agents and MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server), [MCP server card](https://logbrew.co/.well-known/mcp/server-card.json), [Agent skills](https://www.skills.sh/logbrewco/observability)
- Source: [LogBrewCo/sdk](https://github.com/LogBrewCo/sdk/tree/main/apps/huggingface)

## Tools

| Tool | What it reads |
| --- | --- |
| `logbrew_list_issues` | Grouped issues, newest first, with severity, status, and occurrence count. |
| `logbrew_investigate_issue` | One issue: stack trace, breadcrumbs, related issues, suspect commits, and affected users. |
| `logbrew_search_logs` | Logs that match a text and a severity. |
| `logbrew_list_traces` | Recent traces with duration, services, and error span count. |
| `logbrew_investigate_trace` | One trace: its spans, failure evidence, and linked logs and issues. |

## Connect

1. Create a project read key with the LogBrew CLI:
   `logbrew projects keys create <project_id> --kind read --ingest-key-file ./logbrew.read`.
   The [read key guide](https://docs.logbrew.co/guides/verify-setup) shows
   the other ways.
2. Add the MCP URL of this Space to your MCP client:
   `https://furkkann1-logbrew.hf.space/gradio_api/mcp/`.
3. Add the header `X-LogBrew-Key: <read_key>`. Replace `<read_key>` with the
   key.

For example, in Claude Code:

```sh
claude mcp add --transport http logbrew-space https://furkkann1-logbrew.hf.space/gradio_api/mcp/ \
  --header "X-LogBrew-Key: <read_key>"
```

If your client cannot send a header, duplicate this Space as a private Space
and add the read key as the `LOGBREW_TOKEN` secret.

To confirm your project receives events before querying from an MCP client, run:

```sh
logbrew doctor --project <project_id>
```

## Data

The Space sends your key and your tool arguments only to the hosted LogBrew
MCP server at `https://logbrew.co/mcp`. It stores nothing. To stop access,
revoke the read key: `logbrew projects keys revoke <project_id> <key_id> --yes`.

A client that can sign in with OAuth can connect to `https://logbrew.co/mcp`
directly. See [Connect an AI agent with MCP](https://docs.logbrew.co/guides/mcp).
