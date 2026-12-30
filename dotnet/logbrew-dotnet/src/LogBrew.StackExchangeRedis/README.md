# LogBrew StackExchange.Redis

Opt-in StackExchange.Redis command tracing for LogBrew .NET apps.

- Documentation: [ASP.NET Core guide](https://docs.logbrew.co/guides/aspnetcore)
- Website: [logbrew.co](https://logbrew.co)
- Package: [NuGet (LogBrew.StackExchangeRedis)](https://www.nuget.org/packages/LogBrew.StackExchangeRedis)
- AI coding agents & MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability) | [Docs home](https://docs.logbrew.co/introduction)

```bash
dotnet add package LogBrew.StackExchangeRedis
```

```csharp
using LogBrew;
using LogBrew.StackExchangeRedis;
using StackExchange.Redis;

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
IDatabase redis = multiplexer.GetDatabase();

var value = redis.TraceLogBrewCommand(
    client,
    "GET",
    db => db.StringGet("cart:123"),
    LogBrewStackExchangeRedisCommandOptions.Create()
        .WithCacheName("checkout-cache")
        .WithMetadata(new Dictionary<string, object?> { ["routeTemplate"] = "/cart/:id" }));

client.Shutdown();
```

`TraceLogBrewCommand(...)` and `TraceLogBrewCommandAsync(...)` capture one sanitized `stackexchange_redis.command:<COMMAND>` span around the app-owned Redis call. They keep the active `LogBrewTrace.Current` child trace available while the command runs, preserve the original result or exception, infer safe coarse result metadata for Redis values, and report SDK capture failures through optional `OnError(...)`.

Each command also sends one `cache.operation.duration` histogram in milliseconds with the span fields and `status`. A command that throws, other than a cancellation, sends one handled issue (`stackexchange_redis.command:<COMMAND> failed`) with structured stack frames and the breadcrumbs of the active request.

The helper records the normalized Redis command name, operation kind, optional cache name, database index when available, duration, sampled state, coarse hit/count/size metadata, and type-only failures. It does not capture Redis keys, values, command arguments, raw command text, connection strings, endpoints, server names, arbitrary headers, payloads, exception messages, raw stack text, baggage, tracestate, profiler sessions, or support tickets.

The package includes `examples/StackExchangeRedisCommandTelemetry.cs` as a copyable example that compiles from the installed NuGet package without requiring a live Redis server.

## Check Setup with the LogBrew CLI

After your app sends events to LogBrew, check your project setup with the CLI:

```bash
logbrew doctor --project <project_id>
```
