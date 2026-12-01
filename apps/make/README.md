# LogBrew for Make

Connect [LogBrew](https://logbrew.co) error tracking and logs to your Make scenarios. Start a scenario when LogBrew finds a new issue or an alert fires, send logs from any scenario, and resolve issues when a fix ships. You can start on the LogBrew free plan.

## Modules

| Type | Name | What it does |
| --- | --- | --- |
| Trigger | Watch New Issues | Starts the scenario for each issue LogBrew sees for the first time in the project. Each issue has the title, severity, occurrence count, and a link to the issue in LogBrew. |
| Trigger | Watch New Alerts | Starts the scenario each time one of the project's alert rules fires. |
| Action | Send a Log | Sends one log line with a level, a message, and your own attributes. |
| Action | Resolve an Issue | Marks an issue resolved. LogBrew opens it again if the error comes back. |
| Universal | Make an API Call | Calls any [LogBrew API](https://docs.logbrew.co/reference/telemetry-api) route with your connection. |

## Connect LogBrew

1. On the [API page](https://logbrew.co/account/api) of your LogBrew account, create a token with **Projects** read, **Telemetry** read, **Issues** write, and **Alerts** read access.
2. To send logs, open your project in [LogBrew projects](https://logbrew.co/dashboard/projects) and create an ingest key.
3. In Make, add a LogBrew module to a scenario and create a connection. Paste the API token, and the ingest key if you send logs.

## Example scenarios

- **New issue to Slack.** Watch New Issues, then a Slack module that posts the title, severity, and link.
- **Alert to a ticket.** Watch New Alerts, then a Linear or Jira module that opens a ticket.
- **Log each run.** Add Send a Log at the end of a scenario, with the order ID as an attribute.
- **Close the loop.** A deploy or ticket trigger, then Resolve an Issue with the issue ID from Watch New Issues.

## Errors

Each module shows the HTTP status, the LogBrew error, and its next step, for example `[401] Invalid or expired token. send Authorization: Bearer <token>`.

## Develop

This folder is a Make custom app in the [local development](https://developers.make.com/custom-apps-documentation/get-started/choose-how-to-build-your-custom-app/apps-sdk/local-development-for-apps) layout. `makecomapp.json` names the code file of each component. Open the folder in Visual Studio Code with the Make Apps Editor extension, add your app as an origin, and deploy. `logo.png` is the app logo, and `bun test` checks the files.

## License

MIT
