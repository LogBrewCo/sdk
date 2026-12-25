# n8n-nodes-logbrew

Connect [LogBrew](https://logbrew.co) error tracking and logs to your n8n workflows. Start a workflow when LogBrew finds a new issue or an alert fires, send logs from any workflow, and resolve issues when a fix ships. Start on LogBrew's generous free tier, no card needed.

- Documentation: [n8n guide](https://docs.logbrew.co/guides/n8n), [Docs home](https://docs.logbrew.co/introduction)
- AI coding agents and MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server), [Agent skills](https://www.skills.sh/logbrewco/observability)
- Package: [npm (n8n-nodes-logbrew)](https://www.npmjs.com/package/n8n-nodes-logbrew)

## Installation

You need a self-hosted n8n and the owner or admin role. n8n Cloud does not offer this community node.

In n8n, open **Settings**, then **Community Nodes**, choose **Install**, and enter `n8n-nodes-logbrew`. The n8n docs explain [community node installation](https://docs.n8n.io/integrations/community-nodes/installation-and-management).

## Nodes

| Node | Operation | What it does |
| --- | --- | --- |
| LogBrew Trigger | New Issue | Starts the workflow for each issue LogBrew sees for the first time in the project. Each item has the title, severity, occurrence count, and a link to the issue in LogBrew. |
| LogBrew Trigger | Alert Fired | Starts the workflow when one of the project's alert rules fires. |
| LogBrew | Send a log | Sends one log line with a level, a message, and your own attributes. |
| LogBrew | Resolve an issue | Marks an issue resolved. LogBrew opens it again if the error comes back. |

The LogBrew node also works as a tool for the n8n AI Agent node.

## Credentials

1. In LogBrew, open **Settings**, then **API Tokens** (`logbrew.co/en/account/api`). Under **Purpose**, choose **Automation**. Under **Project access**, keep **All projects** or choose the projects your workflows use. Select **Create Token**. Copy the token now, because LogBrew shows it only once. See the [n8n guide](https://docs.logbrew.co/guides/n8n) for screenshots and scope details.
2. To send logs, open **API Keys** in your LogBrew project and create an ingest key.
3. In n8n, create a **LogBrew API** credential. Paste the token into **API Token**, and the ingest key into **Ingest Key** if you send logs. Save it. n8n shows **Connection tested successfully**.

An Automation token reads projects, issues, logs, traces, and alert rules, and it can update issues. Resolve an issue needs the update access. If your workflows never resolve issues, choose **Custom** after **Automation** and set **Issues, logs & traces** to **Read**.

Keep the API URL `https://api.logbrew.co`. Change it only when your team runs LogBrew at another address. The [LogBrew n8n guide](https://docs.logbrew.co/guides/n8n) has each step in detail.

## Example workflows

- **New issue to Slack.** LogBrew Trigger (New Issue) followed by a Slack node that posts the title, severity, and link.
- **Alert to a ticket.** LogBrew Trigger (Alert Fired) followed by a Linear or Jira node that opens a ticket.
- **Log each run.** Add LogBrew (Send a log) at the end of a workflow, with the order ID or account ID as attributes.

## Check your project setup

Run the LogBrew CLI to confirm your project accepts events and queries:

```sh
logbrew doctor --project <project_id>
```

## Errors

The nodes show the LogBrew error and its next step, for example `Invalid or expired token. send Authorization: Bearer <token> (HTTP 401)`. Turn on **Continue On Fail** to keep the workflow running and get the error on the item.

## License

MIT
