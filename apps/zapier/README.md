# LogBrew for Zapier

Connect [LogBrew](https://logbrew.co) error tracking and logs to your Zaps. Start a Zap when LogBrew finds a new issue or an alert fires, send logs from any Zap, and resolve issues when a fix ships. Start on LogBrew's generous free tier, no card needed.

- Documentation: [SDK ingestion guide](https://docs.logbrew.co/guides/sdk-ingestion), [Docs home](https://docs.logbrew.co/introduction)
- AI coding agents and MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server), [Agent skills](https://www.skills.sh/logbrewco/observability)

## Triggers and actions

| Type | Name | What it does |
| --- | --- | --- |
| Trigger | New Issue | Starts the Zap for each issue LogBrew sees for the first time in the project. Each issue has the title, severity, occurrence count, and a link to the issue in LogBrew. |
| Trigger | New Alert | Starts the Zap each time one of the project's alert rules fires. |
| Action | Send Log | Sends one log line with a level, a message, and your own attributes. |
| Action | Resolve Issue | Marks an issue resolved. LogBrew opens it again if the error comes back. |

## Connect LogBrew

1. In LogBrew, open **Settings**, then **API Tokens** (`logbrew.co/en/account/api`), and create a token. Set **Projects** to Read, **Issues, logs & traces** to Read & Write, **Alert rules** to Read, and **Sending logs & events** to Write. See the [setup guide](https://docs.logbrew.co/guides/verify-setup) for project key details.
2. In Zapier, add LogBrew to a Zap and connect a new account. Paste the API token.

## Example Zaps

- **New issue to Slack.** New Issue, then a Slack step that posts the title, severity, and link.
- **Alert to a ticket.** New Alert, then a Linear or Jira step that opens a ticket.
- **Log each run.** Add Send Log at the end of a Zap, with the order ID as an attribute.
- **Close the loop.** A deploy or ticket trigger, then Resolve Issue with the issue ID from New Issue.

## Check your project setup

Run the LogBrew CLI to confirm your project receives events:

```sh
logbrew doctor --project <project_id>
```

## Errors

Each step shows the LogBrew error and its next step, for example `Invalid or expired token. send Authorization: Bearer <token> (HTTP 401)`.

## License

MIT
