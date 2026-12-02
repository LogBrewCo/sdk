using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;
using LogBrew;
using Microsoft.Extensions.Logging;

internal static class TraceScopeTests
{
    private const string Now = "2026-06-02T10:00:00Z";

    private static readonly string[] RequestBreadcrumbs =
    {
        "log.Checkout|warning|payment step failing for cart-1",
        "span|error|HTTP GET",
        "checkout||cart priced",
    };

    private static readonly string[] OwnBreadcrumbs = { "own||own step" };

    private static readonly string[] HandlerBreadcrumbs = { "log.Checkout|warning|payment step failing for cart-2" };

    private static readonly string[] UserEventIds = { "evt_log", "evt_span", "evt_metric", "evt_issue" };

    private static readonly string[] OneIssuePerException =
    {
        "evt_first", "evt_other", "evt_plain", "evt_plain_again", "evt_next_request", "evt_untraced", "evt_untraced_again",
    };

    private static readonly Action<ILogger, string, Exception?> PaymentFailing =
        LoggerMessage.Define<string>(LogLevel.Warning, new EventId(1, "PaymentFailing"), "payment step failing for {CartId}");

    internal static int Run()
    {
        IssuesCarryTheBreadcrumbsOfTheirRequest();
        SetUserReachesEveryEventOfItsRequestOnly();
        RequestIssuesCarryHandlerBreadcrumbs();
        OneExceptionBecomesOneIssue();
        return 4;
    }

    private static void IssuesCarryTheBreadcrumbsOfTheirRequest()
    {
        var client = LogBrewClient.Create("LOGBREW_API_KEY", "scope-tests", "0.1.0");
        Require(!LogBrewTrace.AddBreadcrumb(IssueBreadcrumb.Create(Now, "checkout")), "expected no breadcrumb outside a trace");
        using (var factory = LoggerFactory.Create(builder => builder.AddLogBrew(client)))
        {
            var logger = factory.CreateLogger("Checkout");
            PaymentFailing(logger, "cart-0", null);
            using (LogBrewTrace.Activate(LogBrewTraceContext.CreateRoot()))
            {
                PaymentFailing(logger, "cart-1", null);
                var child = LogBrewTraceContext.CreateChild(LogBrewTrace.Current!);
                using (LogBrewTrace.Activate(child))
                {
                    client.Span("evt_span", Now, SpanAttributes.Create("HTTP GET", child.TraceId, child.SpanId, "error"));
                }

                var added = Task.Run(() => LogBrewTrace.AddBreadcrumb(IssueBreadcrumb.Create(Now, "checkout").WithMessage("cart priced")))
                    .GetAwaiter().GetResult();
                Require(added, "expected an app breadcrumb from async work inside the trace");
                Require(!LogBrewTrace.AddBreadcrumb(IssueBreadcrumb.Create(Now, "not a name")), "expected an invalid breadcrumb to be refused");
                client.Issue("evt_issue", Now, IssueAttributes.Create("Checkout failed", "error"));
                client.Issue(
                    "evt_own",
                    Now,
                    IssueAttributes.Create("Own breadcrumbs", "error").WithBreadcrumb(IssueBreadcrumb.Create(Now, "own").WithMessage("own step")));
            }

            using (LogBrewTrace.Activate(LogBrewTraceContext.CreateRoot()))
            {
                client.Issue("evt_next", Now, IssueAttributes.Create("Next request failed", "error"));
            }
        }

        var issues = Events(client, "issue");
        Require(
            Breadcrumbs(issues["evt_issue"]).SequenceEqual(RequestBreadcrumbs),
            "expected the request's log, span, and app breadcrumbs in order: " + string.Join(", ", Breadcrumbs(issues["evt_issue"])));
        Require(Breadcrumbs(issues["evt_own"]).SequenceEqual(OwnBreadcrumbs), "expected an issue's own breadcrumbs to win");
        Require(Breadcrumbs(issues["evt_next"]).Count == 0, "expected a new request to start without breadcrumbs");
    }

    private static void SetUserReachesEveryEventOfItsRequestOnly()
    {
        var client = LogBrewClient.Create("LOGBREW_API_KEY", "scope-tests", "0.1.0");
        Require(!LogBrewTrace.SetUser("user_123"), "expected no user outside a trace");
        var trace = LogBrewTraceContext.CreateRoot();
        using (LogBrewTrace.Activate(trace))
        {
            Require(Task.Run(() => LogBrewTrace.SetUser("user_123")).GetAwaiter().GetResult(), "expected a user from async work inside the trace");
            client.Log("evt_log", Now, LogAttributes.Create("charging", "info"));
            client.Span("evt_span", Now, SpanAttributes.Create("job", trace.TraceId, trace.SpanId, "ok"));
            client.Metric("evt_metric", Now, MetricAttributes.Create("job.duration", "histogram", 1, "ms", "delta"));
            client.Issue("evt_issue", Now, IssueAttributes.Create("Job failed", "error"));
            using (LogBrewTelemetry.ActivateContext(TelemetryContext.Create().WithSubject("anon_1", "anonymous").Build()))
            {
                client.Log("evt_activated", Now, LogAttributes.Create("anonymous step", "info"));
            }
        }

        using (LogBrewTrace.Activate(LogBrewTraceContext.CreateRoot()))
        {
            client.Issue("evt_other", Now, IssueAttributes.Create("Other job failed", "error"));
        }

        var events = Events(client, null);
        foreach (var id in UserEventIds)
        {
            Require(Subject(events[id]) == "user:user_123", "expected the request user on " + id);
        }

        Require(Subject(events["evt_activated"]) == "anonymous:anon_1", "expected an activated context subject to win");
        Require(Subject(events["evt_other"]) == null, "expected another request to carry no user");
    }

    private static void RequestIssuesCarryHandlerBreadcrumbs()
    {
        var client = LogBrewClient.Create("LOGBREW_API_KEY", "scope-tests", "0.1.0");
        using (var factory = LoggerFactory.Create(builder => builder.AddLogBrew(client)))
        {
            var logger = factory.CreateLogger("Checkout");
            try
            {
                LogBrewServerRequestTelemetry.CaptureAsync(
                    client,
                    "POST",
                    "/checkout/:cart_id",
                    null,
                    async _ =>
                    {
                        await Task.Yield();
                        PaymentFailing(logger, "cart-2", null);
                        throw new InvalidOperationException("payment declined");
                    }).GetAwaiter().GetResult();
                throw new InvalidOperationException("expected the handler error to reach the caller");
            }
            catch (InvalidOperationException error) when (error.Message == "payment declined")
            {
            }
        }

        var issue = Events(client, "issue").Values.Single();
        Require(
            Breadcrumbs(issue).SequenceEqual(HandlerBreadcrumbs),
            "expected the request issue to carry the handler's log breadcrumb");
    }

    private static void OneExceptionBecomesOneIssue()
    {
        var client = LogBrewClient.Create("LOGBREW_API_KEY", "scope-tests", "0.1.0");
        var otherClient = LogBrewClient.Create("LOGBREW_API_KEY", "scope-tests", "0.1.0");
        var error = Thrown("payment declined");
        using (LogBrewTrace.Activate(LogBrewTraceContext.CreateRoot()))
        {
            client.Issue("evt_first", Now, IssueAttributes.FromException(error, "Command failed", "dotnet.test", true));
            client.Issue("evt_again", Now, IssueAttributes.FromException(error, "Request failed", "dotnet.test", false));
            client.Issue("evt_other", Now, IssueAttributes.FromException(Thrown("payment declined"), "Command failed", "dotnet.test", true));
            client.Issue("evt_plain", Now, IssueAttributes.Create("Checkout failed", "error"));
            client.Issue("evt_plain_again", Now, IssueAttributes.Create("Checkout failed", "error"));
            otherClient.Issue("evt_other_client", Now, IssueAttributes.FromException(error, "Request failed", "dotnet.test", false));
        }

        using (LogBrewTrace.Activate(LogBrewTraceContext.CreateRoot()))
        {
            client.Issue("evt_next_request", Now, IssueAttributes.FromException(error, "Request failed", "dotnet.test", false));
        }

        client.Issue("evt_untraced", Now, IssueAttributes.FromException(error, "Command failed", "dotnet.test", true));
        client.Issue("evt_untraced_again", Now, IssueAttributes.FromException(error, "Request failed", "dotnet.test", false));

        Require(
            Events(client, "issue").Keys.SequenceEqual(OneIssuePerException),
            "expected one issue per exception in a request and every untraced issue");
        Require(Events(otherClient, "issue").Count == 1, "expected another client to send its own issue for the exception");
    }

    private static InvalidOperationException Thrown(string message)
    {
        try
        {
            throw new InvalidOperationException(message);
        }
        catch (InvalidOperationException error)
        {
            return error;
        }
    }

    private static Dictionary<string, JsonElement> Events(LogBrewClient client, string? type)
    {
        using var document = JsonDocument.Parse(client.PreviewJson());
        return document.RootElement.GetProperty("events").EnumerateArray()
            .Where(item => type == null || item.GetProperty("type").GetString() == type)
            .ToDictionary(item => item.GetProperty("id").GetString()!, item => item.Clone());
    }

    private static List<string> Breadcrumbs(JsonElement issue)
    {
        if (!issue.GetProperty("attributes").TryGetProperty("breadcrumbs", out var breadcrumbs))
        {
            return new List<string>();
        }

        return breadcrumbs.EnumerateArray()
            .Select(item => item.GetProperty("category").GetString() + "|" + Text(item, "level") + "|" + Text(item, "message"))
            .ToList();
    }

    private static string? Subject(JsonElement telemetryEvent)
    {
        return telemetryEvent.GetProperty("attributes").TryGetProperty("context", out var context)
            && context.TryGetProperty("subject", out var subject)
            ? subject.GetProperty("kind").GetString() + ":" + subject.GetProperty("id").GetString()
            : null;
    }

    private static string Text(JsonElement item, string name)
    {
        return item.TryGetProperty(name, out var value) ? value.GetString() ?? string.Empty : string.Empty;
    }

    private static void Require(bool condition, string message)
    {
        if (!condition)
        {
            throw new InvalidOperationException(message);
        }
    }
}
