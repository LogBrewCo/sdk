using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Threading;

namespace LogBrew
{
    /// <summary>
    /// What one request or job learns while it runs: the user the app sets, its newest breadcrumbs, and the
    /// exceptions each client already sent as issues.
    /// The outermost <see cref="LogBrewTrace.Activate"/> opens it and nested activations share it.
    /// </summary>
    internal sealed class TraceScope
    {
        private const int MaxBreadcrumbCategory = 64;
        private readonly BreadcrumbTrail breadcrumbs = new BreadcrumbTrail();
        private readonly ConditionalWeakTable<System.Exception, List<LogBrewClient>> issueSenders =
            new ConditionalWeakTable<System.Exception, List<LogBrewClient>>();
        private TelemetryContext? user;

        internal TelemetryContext? User
        {
            get { return Volatile.Read(ref user); }
        }

        internal void SetUser(TelemetryContext value)
        {
            Volatile.Write(ref user, value);
        }

        internal bool TryAdd(IssueBreadcrumb breadcrumb)
        {
            if (!IsValid(breadcrumb))
            {
                return false;
            }

            breadcrumbs.Add(breadcrumb);
            return true;
        }

        internal bool IssueSent(LogBrewClient client, System.Exception? error)
        {
            if (error == null || !issueSenders.TryGetValue(error, out var senders))
            {
                return false;
            }

            lock (senders)
            {
                return senders.Contains(client);
            }
        }

        internal void RecordIssueSent(LogBrewClient client, System.Exception? error)
        {
            if (error == null)
            {
                return;
            }

            var senders = issueSenders.GetOrCreateValue(error);
            lock (senders)
            {
                senders.Add(client);
            }
        }

        internal List<IssueBreadcrumb> Breadcrumbs(out bool truncated)
        {
            var entries = new List<KeyValuePair<long, IssueBreadcrumb>>();
            truncated = breadcrumbs.CopyTo(entries);
            return entries.Select(entry => entry.Value).ToList();
        }

        internal static void RecordLog(string categoryName, string level, string message, string timestamp)
        {
            var activity = Activity.Current;
            var scope = LogBrewTrace.CurrentScope;
            if (activity == null && scope == null)
            {
                return;
            }

            var text = LogBrewActivitySpanTelemetry.BreadcrumbText(message);
            var category = "log." + categoryName;
            var breadcrumb = category.Length <= MaxBreadcrumbCategory ? LogBreadcrumb(timestamp, category, level, text) : null;
            breadcrumb ??= LogBreadcrumb(timestamp, "log", level, text);
            if (breadcrumb == null)
            {
                return;
            }

            LogBrewActivitySpanTelemetry.RecordBreadcrumb(activity, breadcrumb);
            scope?.TryAdd(breadcrumb);
        }

        internal static void RecordSpan(string timestamp, SpanAttributes span)
        {
            LogBrewTrace.CurrentScope?.TryAdd(IssueBreadcrumb.Create(timestamp, "span")
                .WithType("default")
                .WithLevel(span.Status == "error" ? "error" : "info")
                .WithMessage(LogBrewActivitySpanTelemetry.BreadcrumbText(span.Name)));
        }

        private static IssueBreadcrumb? LogBreadcrumb(string timestamp, string category, string level, string text)
        {
            var breadcrumb = IssueBreadcrumb.Create(timestamp, category).WithType("log").WithLevel(level).WithMessage(text);
            return IsValid(breadcrumb) ? breadcrumb : null;
        }

        private static bool IsValid(IssueBreadcrumb breadcrumb)
        {
            try
            {
                breadcrumb.ToJsonObject();
                return true;
            }
            catch (SdkException)
            {
                return false;
            }
        }
    }

    /// <summary>The newest breadcrumbs of one trail, numbered so several trails merge in the order they happened.</summary>
    internal sealed class BreadcrumbTrail
    {
        private static long sequence;
        private readonly object gate = new object();
        private readonly Queue<KeyValuePair<long, IssueBreadcrumb>> entries = new Queue<KeyValuePair<long, IssueBreadcrumb>>();
        private bool dropped;

        internal void Add(IssueBreadcrumb breadcrumb)
        {
            var entry = new KeyValuePair<long, IssueBreadcrumb>(Interlocked.Increment(ref sequence), breadcrumb);
            lock (gate)
            {
                entries.Enqueue(entry);
                if (entries.Count > IssueDiagnostics.MaxBreadcrumbs)
                {
                    entries.Dequeue();
                    dropped = true;
                }
            }
        }

        internal bool CopyTo(List<KeyValuePair<long, IssueBreadcrumb>> target)
        {
            lock (gate)
            {
                target.AddRange(entries);
                return dropped;
            }
        }
    }
}
