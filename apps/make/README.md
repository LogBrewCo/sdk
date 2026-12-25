# LogBrew for Make

Connect [LogBrew](https://logbrew.co) error tracking and logs to your Make scenarios. Start a scenario when LogBrew finds a new issue or an alert fires, send logs from any scenario, and resolve issues when a fix ships. Start on LogBrew's generous free tier, no card needed.

- Documentation: [SDK ingestion guide](https://docs.logbrew.co/guides/sdk-ingestion), [Docs home](https://docs.logbrew.co/introduction)
- AI coding agents and MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server), [Agent skills](https://www.skills.sh/logbrewco/observability)

## Modules

| Type | Name | What it does |
| --- | --- | --- |
| Trigger | Watch New Issues | Starts the scenario for each issue LogBrew sees for the first time in the project. Each bundle has the title, severity, occurrence count, and a link to the issue in LogBrew. |
| Trigger | Watch New Alerts | Starts the scenario when one of the project's alert rules fires. |
| Action | Send a Log | Sends 1 log line with a level, a message, and your own attributes. |
| Action | Resolve an Issue | Marks an issue resolved. LogBrew opens it again if the error comes back. |
| Universal | Make an API Call | Sends any LogBrew API request with your connection. |

## Connect LogBrew

1. In LogBrew, open **Settings**, then **API Tokens** (`logbrew.co/en/account/api`), and create a token. Set **Projects** to Read, **Issues, logs & traces** to Read & Write, **Alert rules** to Read, and **Sending logs & events** to Write. See the [setup guide](https://docs.logbrew.co/guides/verify-setup) for project key details.
2. If you want Send a Log to use a project ingest key, open **API Keys** in your LogBrew project and create one.
3. In Make, add a LogBrew module to a scenario and create a connection. Paste the API token, and the ingest key if you made one. Make reads your project list to confirm the connection.

Watch New Issues reads the issues seen in the last 7 days on each run, so schedule the scenario to run at least once a week.

Watch New Alerts reads all of the project's alert rules on each run. If a rule fires more than once between 2 runs, the next run returns 1 bundle for it, with the latest firing time.

## Example scenarios

- **New issue to Slack.** Watch New Issues, then a Slack module that posts the title, severity, and link.
- **Alert to a ticket.** Watch New Alerts, then a Linear or Jira module that opens a ticket.
- **Log each run.** Add Send a Log at the end of a scenario, with the order ID as an attribute.
- **Close the loop.** A deploy or ticket trigger, then Resolve an Issue with the issue ID from Watch New Issues.

## Check your project setup

Run the LogBrew CLI to confirm your project receives events:

```sh
logbrew doctor --project <project_id>
```

## Errors

Each module shows the HTTP status, the LogBrew error, and its next step, for example `[401] Invalid or expired token. send Authorization: Bearer <token>`.

## License

MIT
