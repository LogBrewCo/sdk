# LogBrew Entity Framework Core

Opt-in Entity Framework Core command tracing for LogBrew .NET apps.

- Documentation: [ASP.NET Core guide](https://docs.logbrew.co/guides/aspnetcore)
- Website: [logbrew.co](https://logbrew.co)
- Package: [NuGet (LogBrew.EntityFrameworkCore)](https://www.nuget.org/packages/LogBrew.EntityFrameworkCore)
- AI coding agents & MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability) | [Docs home](https://docs.logbrew.co/introduction)

Requires .NET 10 (`net10.0`).

```bash
dotnet add package LogBrew.EntityFrameworkCore
```

```csharp
using LogBrew;
using LogBrew.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore;

// A null apiKey reads LOGBREW_SERVER_API_KEY from the environment.
var client = LogBrewClient.CreateAutomatic(
    null,
    "logbrew-dotnet",
    "0.1.17",
    new HttpTransport(),
    new LogBrewClientOptions
    {
        Context = TelemetryContext.Create()
            .WithResource(TelemetryResource.Create().WithService("checkout-service", "1.0.0").Build())
            .Build(),
    });

optionsBuilder
    .UseSqlServer(connectionString)
    .AddLogBrewCommandTelemetry(
        client,
        options => options
            .WithSystem("sqlserver")
            .WithDatabaseName("checkout")
            .WithOperationNamePrefix("orders"));

// Drain pending events during graceful shutdown:
// client.Shutdown();
```

`AddLogBrewCommandTelemetry(...)` installs `LogBrewEntityFrameworkCoreCommandInterceptor`. The interceptor captures one sanitized span per EF Core command and keeps the active LogBrew trace correlated while the command executes. It records command method, EF command source, command type, duration, row count for non-query commands, provider failure or cancellation type, release/environment correlation from the parent client payload, and primitive caller metadata.

Each command also sends one `db.client.operation.duration` histogram in milliseconds with the span fields and `status`. A command that fails, other than a cancellation, sends one handled issue (`entity_framework_core.command:<operation> failed`) with structured stack frames and the breadcrumbs of the active request.

It does not capture raw database statements, bind values, connection details, network names, raw trace headers, payloads, baggage, tracestate, exception messages, or raw stack text. Use `WithCommandFilter(...)` for noisy commands and `WithMetadataProvider(...)` for low-cardinality primitive context.

The package includes `examples/EntityFrameworkCoreCommandTelemetry.cs` as a copyable setup snippet.

## Check Setup with the LogBrew CLI

After your app sends events to LogBrew, check your project setup with the CLI:

```bash
logbrew doctor --project <project_id>
```
