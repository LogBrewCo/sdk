# LogBrew for Hangfire

`LogBrew.Hangfire` adds one opt-in Hangfire server filter. Every performed job
gets a named `job.execute` root span and one `messaging.process.duration`
histogram in milliseconds. Logs written through LogBrew's
`Microsoft.Extensions.Logging` provider inherit that trace, and an escaped job
exception creates a typed unhandled issue on the same root. The issue carries
the job's log and span breadcrumbs.

- Documentation: [ASP.NET Core guide](https://docs.logbrew.co/guides/aspnetcore)
- Website: [logbrew.co](https://logbrew.co)
- Package: [NuGet (LogBrew.Hangfire)](https://www.nuget.org/packages/LogBrew.Hangfire)
- AI coding agents & MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability) | [Docs home](https://docs.logbrew.co/introduction)

```bash
dotnet add package LogBrew.Hangfire
```

```csharp
using Hangfire;
using LogBrew;
using LogBrew.Hangfire;

// A null apiKey reads LOGBREW_SERVER_API_KEY.
var client = LogBrewClient.CreateAutomatic(
    null,
    "logbrew-dotnet",
    "0.1.17",
    new HttpTransport(),
    new LogBrewClientOptions
    {
        Context = TelemetryContext.Create()
            .WithResource(TelemetryResource.Create().WithService("checkout-worker", "1.0.0").Build())
            .Build(),
    });

GlobalConfiguration.Configuration.UseLogBrewHangfire(client);
```

See `examples/HangfireJobTelemetry.cs` for the complete registration.

Register the filter once before starting Hangfire workers. Use the same client
with `AddLogBrew(...)` when job code logs through `ILogger`; those records then
carry the job root's exact trace and span IDs. App-owned child instrumentation
also inherits the active job trace.

Call `LogBrewTrace.SetUser(userId)` in the job when it acts for a user. The
job's later logs, issue, span, and metric then carry that opaque ID, and the
next job starts without one.

The adapter records only the bounded job type and method, duration, outcome,
framework/source/operation classification, and exception type. It never reads
serialized arguments, job IDs, storage connections, or headers. It omits
exception messages and raw stack text. Capture failures are isolated from the
job and can be observed locally through the optional third
`UseLogBrewHangfire(...)` callback.

## Privacy Defaults

- Job spans and `messaging.process.duration` metrics record only the job type, method name, duration, and outcome, never serialized arguments, job IDs, storage connections, or headers.
- Unhandled job issues record the exception type and sanitized stack frames without exception messages or raw stack text.
- User attribution is opt-in through `LogBrewTrace.SetUser(userId)` with an opaque app-owned ID that clears when the job scope ends.

## Check Setup with the LogBrew CLI

After your app sends events to LogBrew, check your project setup with the CLI:

```bash
logbrew doctor --project <project_id>
```
