# LogBrew for Dify

Read the issues, logs, and traces of 1 LogBrew project in your Dify agents and
workflows. The plugin uses a project read key, so it only reads. It never
changes your project. Start on LogBrew's generous free tier, no card needed.

- Documentation: [MCP guide](https://docs.logbrew.co/guides/mcp), [Docs home](https://docs.logbrew.co/introduction)
- AI coding agents and MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server), [MCP server card](https://logbrew.co/.well-known/mcp/server-card.json), [Agent skills](https://www.skills.sh/logbrewco/observability)
- Source: [LogBrewCo/sdk](https://github.com/LogBrewCo/sdk/tree/main/apps/dify)

## Tools

| Tool | What it reads |
| --- | --- |
| List issues | Grouped issues, newest first, with severity, status, and occurrence count. |
| Investigate issue | One issue: stack trace, breadcrumbs, related issues, suspect commits, and affected users. |
| Search logs | Logs that match a text and a severity. |
| List traces | Recent traces with duration, services, and error span count. |
| Investigate trace | One trace: its spans, failure evidence, and linked logs and issues. |

## Set up

1. Create a project read key with the LogBrew CLI:
   `logbrew projects keys create <project_id> --kind read --ingest-key-file ./logbrew.read`.
   The [read key guide](https://docs.logbrew.co/guides/verify-setup) shows
   the other ways.
2. In Dify, open **Tools**, select **LogBrew**, and select **Authorize**.
3. Paste the read key into **Project read key** and save. The plugin checks the
   key with 1 read.
4. Add a LogBrew tool to an agent or a workflow.

Ask the agent: "What are the newest unresolved LogBrew issues?"

To confirm your project receives events before querying from Dify, run:

```sh
logbrew doctor --project <project_id>
```

## Connection

The plugin calls the hosted LogBrew MCP server at `https://logbrew.co/mcp`
over HTTPS. The Dify plugin runtime needs outbound access to `logbrew.co`.
Each call has a 30 second timeout.

## Data

The plugin sends the read key and the tool arguments only to
`https://logbrew.co/mcp`. It stores and logs nothing. To stop access, revoke
the read key: `logbrew projects keys revoke <project_id> <key_id> --yes`. The
[LogBrew privacy policy](https://logbrew.co/en/privacy-policy) covers the data that
LogBrew keeps.
