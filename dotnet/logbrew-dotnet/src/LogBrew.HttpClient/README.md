# LogBrew HttpClient integration

Optional `IHttpClientFactory` correlation for explicitly selected named and typed clients.

- Documentation: [ASP.NET Core guide](https://docs.logbrew.co/guides/aspnetcore)
- Website: [logbrew.co](https://logbrew.co)
- Package: [NuGet (LogBrew.HttpClient)](https://www.nuget.org/packages/LogBrew.HttpClient)
- AI coding agents & MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability) | [Docs home](https://docs.logbrew.co/introduction)

## Install

```bash
dotnet add package LogBrew.HttpClient
```

## Usage

```csharp
using LogBrew;
using LogBrew.HttpClient;
using Microsoft.Extensions.DependencyInjection;

// A null apiKey reads LOGBREW_SERVER_API_KEY from the environment.
var telemetry = LogBrewClient.CreateAutomatic(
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

services
    .AddHttpClient("catalog")
    .AddLogBrewCorrelation(telemetry);

// Drain pending events during graceful shutdown:
// telemetry.Shutdown();
```

The extension changes only the named or typed builder on which it is called. Repeating it for the same builder name is idempotent and the first registration wins. Unselected clients remain unchanged, and no process-wide diagnostics listener or handler filter is installed.

Correlation requires an active `LogBrewTrace.Current`. Without one, the handler delegates literally: it does not evaluate its filter, inspect request metadata, change headers, emit a span, or invoke the diagnostics callback. With a parent, each handler execution receives a distinct W3C child `traceparent`; the caller's original header and active trace are returned before the task completes.

Add correlation after an app-owned retry handler when every retry execution should own a separate child span. Handler completion is the timing boundary, so response identity, streaming content, cancellation, and disposal remain app-owned.

Each request sends one span and one `http.client.duration` histogram in milliseconds with the same fields and `status`. A request that throws, other than a real cancellation, also sends one handled issue (`HTTP <METHOD> failed`, mechanism `http.client.factory`) with structured stack frames and the breadcrumbs of the active request. Captured fields are limited to method, normalized DNS host without scheme or port, status code, duration, source, sampled state, real cancellation, and exception type. The integration never records URL paths, query strings, fragments, IP addresses, arbitrary headers, bodies, exception messages, raw stack text, authentication material, baggage, tracestate, client names, or arbitrary metadata. Capture and filter failures are advisory and do not replace HTTP responses or exceptions. LogBrew SDK delivery requests are excluded to prevent self-correlation.

The packaged `examples/HttpClientFactoryCorrelation.cs` file contains a complete selected-client registration.

## Check Setup with the LogBrew CLI

After your app sends events to LogBrew, check your project setup with the CLI:

```bash
logbrew doctor --project <project_id>
```
