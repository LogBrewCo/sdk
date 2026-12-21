#nullable enable

using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text.Json;
using LogBrew.Unity;

namespace LogBrew.Unity.Tests
{
    internal static class Program
    {
        public static void Main()
        {
            Run("preview_json_contains_all_supported_event_types", PreviewJsonContainsAllSupportedEventTypes);
            Run("flush_success_clears_queue", FlushSuccessClearsQueue);
            Run("empty_flush_is_noop", EmptyFlushIsNoop);
            Run("bounded_queue_counts_newest_drops_with_reasons", BoundedQueueCountsNewestDropsWithReasons);
            Run("drop_callback_failures_never_reach_the_app", DropCallbackFailuresNeverReachTheApp);
            Run("invalid_timestamp_fails_validation", InvalidTimestampFailsValidation);
            Run("invalid_issue_level_fails_validation", InvalidIssueLevelFailsValidation);
            Run("negative_span_duration_fails_validation", NegativeSpanDurationFailsValidation);
            Run("null_public_arguments_fail_fast", NullPublicArgumentsFailFast);
            Run("unauthenticated_response_surfaces_clean_error", UnauthenticatedResponseSurfacesCleanError);
            Run("network_failure_retries_before_succeeding", NetworkFailureRetriesBeforeSucceeding);
            Run("http_transport_sends_post_json_with_authorization_and_custom_headers", HttpTransportSendsPostJsonWithAuthorizationAndCustomHeaders);
            Run("http_transport_validates_endpoint_headers_and_timeout", HttpTransportValidatesEndpointHeadersAndTimeout);
            Run("network_failure_returns_error_after_retry_budget", NetworkFailureReturnsErrorAfterRetryBudget);
            Run("non_retryable_status_preserves_queue", NonRetryableStatusPreservesQueue);
            Run("shutdown_flushes_and_prevents_future_events", ShutdownFlushesAndPreventsFutureEvents);
            Run("unity_helpers_add_context_metadata", UnityHelpersAddContextMetadata);
            Run("trace_context_helpers_validate_and_correlate", TraceContextHelpersValidateAndCorrelate);
            Run("unity_lifecycle_span_uses_active_trace", UnityLifecycleSpanUsesActiveTrace);
            Run("unity_lifecycle_tracker_records_deduplicated_transitions", UnityLifecycleTrackerRecordsDeduplicatedTransitions);
            Run("unity_request_span_uses_child_trace", UnityRequestSpanUsesChildTrace);
            Run("unity_request_tracker_applies_headers_and_captures_duration", UnityRequestTrackerAppliesHeadersAndCapturesDuration);
            Run("unity_request_timings_are_fixed_and_privacy_bounded", UnityRequestTimingsAreFixedAndPrivacyBounded);
            Run("unity_coroutine_wrapper_reactivates_trace_per_step", UnityCoroutineWrapperReactivatesTracePerStep);
            Run("unity_coroutine_tracker_records_completion_and_failure_spans", UnityCoroutineTrackerRecordsCompletionAndFailureSpans);
            Run("unity_tracked_coroutine_captures_once_and_stops_after_dispose", UnityTrackedCoroutineCapturesOnceAndStopsAfterDispose);
            Run("shared_context_and_metrics_serialize", SharedContextAndMetricsSerialize);
            Run("issue_diagnostics_and_breadcrumbs_serialize", IssueDiagnosticsAndBreadcrumbsSerialize);
            Run("span_events_and_links_serialize", SpanEventsAndLinksSerialize);
            Run("default_unity_context_covers_every_signal", DefaultUnityContextCoversEverySignal);
            Run("active_trace_covers_every_signal", ActiveTraceCoversEverySignal);
            Run("context_scopes_merge_with_trace_precedence", ContextScopesMergeWithTracePrecedence);
            Run("context_validation_fails_closed", ContextValidationFailsClosed);
            Run("metadata_numbers_are_finite_and_serializable", MetadataNumbersAreFiniteAndSerializable);
            Run("exception_projection_omits_private_message_and_paths", ExceptionProjectionOmitsPrivateMessageAndPaths);
            Run("exception_chain_preserves_inner_error_evidence", ExceptionChainPreservesInnerErrorEvidence);
            Run("manual_exception_chain_validates_root_evidence", ManualExceptionChainValidatesRootEvidence);
            Run("breadcrumb_buffer_is_bounded_and_clearable", BreadcrumbBufferIsBoundedAndClearable);
            Run("unity_stack_trace_parser_emits_typed_frames", UnityStackTraceParserEmitsTypedFrames);
            Run("visit_source_tags_every_event_from_the_opening_link", VisitSourceTagsEveryEventFromTheOpeningLink);
            Run("visit_source_app_tags_win_and_next_link_replaces", VisitSourceAppTagsWinAndNextLinkReplaces);
            Run("visit_source_skips_unsafe_values_and_referrers", VisitSourceSkipsUnsafeValuesAndReferrers);
            Run("visit_source_full_tag_set_keeps_app_tags", VisitSourceFullTagSetKeepsAppTags);
            Console.WriteLine("unity package tests ok (43 tests)");
        }

        private static void Run(string name, Action test)
        {
            try
            {
                test();
            }
            catch (Exception error)
            {
                throw new InvalidOperationException(name + " failed", error);
            }
        }

        private static LogBrewClient NewClient(int maxRetries = 2)
        {
            return LogBrewUnity.CreateClient("LOGBREW_API_KEY", "logbrew-unity-tests", maxRetries);
        }

        private static LogBrewClient BoundedClient(Action<DroppedEvent> onEventDropped, int maxQueueSize = LogBrewClient.DefaultMaxQueueSize, int maxQueueBytes = LogBrewClient.DefaultMaxQueueBytes)
        {
            return LogBrewUnity.CreateClient("LOGBREW_API_KEY", "logbrew-unity-tests", maxQueueSize: maxQueueSize, maxQueueBytes: maxQueueBytes, onEventDropped: onEventDropped);
        }

        private static void LogEvent(LogBrewClient client, string id)
        {
            client.Log(id, "2026-06-02T10:00:03Z", LogAttributes.Create("same size", "info"));
        }

        private static void AssertDrop(DroppedEvent drop, string eventId, string reason, int droppedEvents)
        {
            AssertEqual(eventId, drop.EventId);
            AssertEqual("log", drop.EventType);
            AssertEqual(reason, drop.Reason);
            AssertEqual(droppedEvents, drop.DroppedEvents);
        }

        private static void EnqueueAll(LogBrewClient client)
        {
            client.Release("evt_release_001", "2026-06-02T10:00:00Z", ReleaseAttributes.Create("1.2.3").WithCommit("abc123def456").WithNotes("Public release marker"));
            client.Environment("evt_environment_001", "2026-06-02T10:00:01Z", EnvironmentAttributes.Create("production").WithRegion("global"));
            client.Issue("evt_issue_001", "2026-06-02T10:00:02Z", IssueAttributes.Create("Checkout timeout", "error").WithMessage("Request timed out after retry budget"));
            client.Log("evt_log_001", "2026-06-02T10:00:03Z", LogAttributes.Create("worker started", "info").WithLogger("job-runner"));
            client.Span("evt_span_001", "2026-06-02T10:00:04Z", SpanAttributes.Create("GET /health", "trace_001", "span_001", "ok").WithDurationMs(12.5));
            client.Action("evt_action_001", "2026-06-02T10:00:05Z", ActionAttributes.Create("deploy", "success"));
        }

        private static void Expect(string code, Action callback)
        {
            try
            {
                callback();
            }
            catch (SdkException error) when (error.Code == code)
            {
                return;
            }

            throw new InvalidOperationException("expected " + code);
        }

        private static void ExpectArgumentNull(string parameterName, Action callback)
        {
            try
            {
                callback();
            }
            catch (ArgumentNullException error) when (error.ParamName == parameterName)
            {
                return;
            }

            throw new InvalidOperationException("expected ArgumentNullException for " + parameterName);
        }

        private static void PreviewJsonContainsAllSupportedEventTypes()
        {
            var client = NewClient();
            EnqueueAll(client);
            var body = client.PreviewJson();
            AssertContains(body, "\"language\": \"unity\"");
            AssertContains(body, "\"type\": \"release\"");
            AssertContains(body, "\"type\": \"environment\"");
            AssertContains(body, "\"type\": \"issue\"");
            AssertContains(body, "\"type\": \"log\"");
            AssertContains(body, "\"type\": \"span\"");
            AssertContains(body, "\"type\": \"action\"");
        }

        private static void FlushSuccessClearsQueue()
        {
            var client = NewClient();
            EnqueueAll(client);
            var transport = RecordingTransport.AlwaysAccept();
            var response = client.Flush(transport);
            AssertEqual(202, response.StatusCode);
            AssertEqual(1, response.Attempts);
            AssertEqual(0, client.PendingEvents());
            AssertEqual(1, transport.SentBodies.Count);
        }

        private static void BoundedQueueCountsNewestDropsWithReasons()
        {
            var drops = new List<DroppedEvent>();
            var defaults = BoundedClient(drops.Add);
            for (var index = 0; index <= LogBrewClient.DefaultMaxQueueSize; index++)
            {
                LogEvent(defaults, "evt_" + index.ToString(CultureInfo.InvariantCulture));
            }

            AssertEqual(1000, defaults.PendingEvents());
            AssertEqual(1, defaults.DroppedEvents());
            AssertEqual(1, drops.Count);
            AssertDrop(drops[0], "evt_1000", "queue_overflow", 1);

            var probe = NewClient();
            LogEvent(probe, "evt_a");
            var eventBytes = probe.PendingEventBytes();
            foreach (var (reason, maxQueueBytes) in new[] { ("queue_bytes_overflow", eventBytes), ("event_too_large", eventBytes - 1) })
            {
                drops.Clear();
                var client = BoundedClient(drops.Add, maxQueueBytes: maxQueueBytes);
                LogEvent(client, "evt_a");
                LogEvent(client, "evt_b");
                AssertDrop(drops[drops.Count - 1], "evt_b", reason, client.DroppedEvents());
            }

            defaults.Flush(RecordingTransport.AlwaysAccept());
            AssertEqual(0, defaults.PendingEventBytes());
            AssertEqual(1, defaults.DroppedEvents());
            Expect("validation_error", () => BoundedClient(drops.Add, maxQueueSize: 0));
            Expect("validation_error", () => BoundedClient(drops.Add, maxQueueBytes: 0));
        }

        private static void DropCallbackFailuresNeverReachTheApp()
        {
            var calls = new List<DroppedEvent>();
            LogBrewClient? client = null;
            client = BoundedClient(
                drop =>
                {
                    calls.Add(drop);
                    LogEvent(client!, "evt_nested");
                    throw new InvalidOperationException("callback failed");
                },
                maxQueueSize: 1);
            LogEvent(client, "evt_a");
            LogEvent(client, "evt_b");
            AssertEqual(1, calls.Count);
            AssertEqual("evt_b", calls[0].EventId);
            AssertEqual(2, client.DroppedEvents());
            AssertEqual(1, client.PendingEvents());
        }

        private static void EmptyFlushIsNoop()
        {
            var response = NewClient().Flush(RecordingTransport.AlwaysAccept());
            AssertEqual(204, response.StatusCode);
            AssertEqual(0, response.Attempts);
        }

        private static void InvalidTimestampFailsValidation()
        {
            Expect("validation_error", () => NewClient().Log("evt_bad", "2026-06-02T10:00:03", LogAttributes.Create("worker started", "info")));
        }

        private static void InvalidIssueLevelFailsValidation()
        {
            Expect("validation_error", () => NewClient().Issue("evt_bad", "2026-06-02T10:00:03Z", IssueAttributes.Create("bad", "fatal")));
        }

        private static void NegativeSpanDurationFailsValidation()
        {
            Expect("validation_error", () => NewClient().Span("evt_bad", "2026-06-02T10:00:03Z", SpanAttributes.Create("bad", "trace", "span", "ok").WithDurationMs(-1)));
        }

        private static void NullPublicArgumentsFailFast()
        {
            var client = NewClient();
            ExpectArgumentNull("attributes", () => client.Release("evt_bad", "2026-06-02T10:00:03Z", null!));
            ExpectArgumentNull("transport", () => client.Flush(null!));
            ExpectArgumentNull("transport", () => client.Shutdown(null!));
            ExpectArgumentNull("client", () => LogBrewUnity.CaptureSceneLoaded(null!, "evt_bad", "2026-06-02T10:00:03Z", "MainMenu"));
        }

        private static void UnauthenticatedResponseSurfacesCleanError()
        {
            var client = NewClient();
            EnqueueAll(client);
            Expect("unauthenticated", () => client.Flush(new RecordingTransport(new object[] { 401 })));
            AssertEqual(6, client.PendingEvents());
        }

        private static void NetworkFailureRetriesBeforeSucceeding()
        {
            var client = NewClient();
            EnqueueAll(client);
            var response = client.Flush(new RecordingTransport(new object[] { TransportException.Network("temporary outage"), 202 }));
            AssertEqual(202, response.StatusCode);
            AssertEqual(2, response.Attempts);
            AssertEqual(0, client.PendingEvents());
        }

        private static void HttpTransportSendsPostJsonWithAuthorizationAndCustomHeaders()
        {
            var client = NewClient(maxRetries: 1);
            client.Log(
                "evt_http_transport_001",
                "2026-06-02T10:00:03Z",
                LogAttributes.Create("http transport sent", "info").WithLogger("unity-test"));
            var capturedRequests = new List<HttpTransportRequest>();
            using var transport = new HttpTransport(
                new Uri("https://example.logbrew.test/v1/events"),
                new Dictionary<string, string> { ["x-logbrew-source"] = "unity-test" },
                TimeSpan.FromSeconds(3),
                requester: request =>
                {
                    capturedRequests.Add(request);
                    return capturedRequests.Count == 1 ? 503 : 202;
                });

            var response = client.Flush(transport);
            var firstRequest = capturedRequests[0];

            AssertEqual(202, response.StatusCode);
            AssertEqual(2, response.Attempts);
            AssertEqual(0, client.PendingEvents());
            AssertEqual(2, capturedRequests.Count);
            AssertEqual("https://example.logbrew.test/v1/events", firstRequest.Endpoint.ToString());
            AssertEqual(3, (int)firstRequest.Timeout.TotalSeconds);
            AssertEqual("application/json", firstRequest.Headers["content-type"]);
            AssertEqual("Bearer LOGBREW_API_KEY", firstRequest.Headers["authorization"]);
            AssertEqual("unity-test", firstRequest.Headers["x-logbrew-source"]);
            AssertContains(firstRequest.Body, "\"id\": \"evt_http_transport_001\"");
        }

        private static void HttpTransportValidatesEndpointHeadersAndTimeout()
        {
            Expect("configuration_error", () => CreateInvalidHttpTransport(new Uri("file:///tmp/events")));
            Expect("configuration_error", () => CreateInvalidHttpTransport(
                new Uri("https://example.logbrew.test/v1/events"),
                new Dictionary<string, string> { [""] = "value" }));
            Expect("configuration_error", () => CreateInvalidHttpTransport(
                new Uri("https://example.logbrew.test/v1/events"),
                null,
                TimeSpan.Zero));
        }

        private static void CreateInvalidHttpTransport(
            Uri endpoint,
            IDictionary<string, string>? headers = null,
            TimeSpan? timeout = null)
        {
            using var transport = timeout == null
                ? new HttpTransport(endpoint, headers)
                : new HttpTransport(endpoint, headers, timeout.Value);
        }

        private static void NetworkFailureReturnsErrorAfterRetryBudget()
        {
            var client = NewClient(maxRetries: 1);
            EnqueueAll(client);
            Expect("network_failure", () => client.Flush(new RecordingTransport(new object[]
            {
                TransportException.Network("temporary outage"),
                TransportException.Network("still down")
            })));
            AssertEqual(6, client.PendingEvents());
        }

        private static void NonRetryableStatusPreservesQueue()
        {
            var client = NewClient();
            EnqueueAll(client);
            Expect("transport_error", () => client.Flush(new RecordingTransport(new object[] { 400 })));
            AssertEqual(6, client.PendingEvents());
        }

        private static void ShutdownFlushesAndPreventsFutureEvents()
        {
            var client = NewClient();
            EnqueueAll(client);
            Expect("transport_error", () => client.Shutdown(new RecordingTransport(new object[] { 400 })));
            client.Action("evt_after_failed_shutdown", "2026-06-02T10:00:06Z", ActionAttributes.Create("deploy", "success"));
            var transport = RecordingTransport.AlwaysAccept();
            var response = client.Shutdown(transport);
            AssertEqual(202, response.StatusCode);
            AssertEqual(0, client.PendingEvents());
            AssertContains(transport.LastBody ?? string.Empty, "\"evt_after_failed_shutdown\"");
            Expect("shutdown_error", () => client.Action("evt_after_shutdown", "2026-06-02T10:00:07Z", ActionAttributes.Create("deploy", "success")));
            Expect("shutdown_error", client.ClearBreadcrumbs);
            Expect("shutdown_error", () => client.Flush(transport));
            Expect("shutdown_error", () => client.Shutdown(transport));
            AssertEqual(1, transport.SentBodies.Count);
        }

        private static void UnityHelpersAddContextMetadata()
        {
            var client = NewClient();
            var context = UnityContext.Create()
                .WithPlatform("ios")
                .WithSceneName("MainMenu")
                .WithGameObjectName("Player")
                .WithSessionId("session_001")
                .WithFrame(42);

            LogBrewUnity.CaptureSceneLoaded(client, "evt_scene_loaded_001", "2026-06-02T10:00:06Z", "MainMenu", 1, context);
            LogBrewUnity.CaptureLogMessage(client, "evt_unity_log_001", "2026-06-02T10:00:07Z", "button clicked", "Warning", context);
            LogBrewUnity.CaptureException(client, "evt_unity_exception_001", "2026-06-02T10:00:08Z", "NullReferenceException", "stack trace", context);
            LogBrewUnity.CaptureFrameSpan(client, "evt_frame_001", "2026-06-02T10:00:09Z", "frame", "trace_001", "span_002", 16.6, context);

            var body = client.PreviewJson();
            AssertContains(body, "\"name\": \"scene_loaded\"");
            AssertContains(body, "\"level\": \"warning\"");
            AssertContains(body, "\"sceneName\": \"MainMenu\"");
            AssertContains(body, "\"gameObjectName\": \"Player\"");
            AssertContains(body, "\"frame\": 42");
            AssertContains(body, "\"source\": \"unity\"");
        }

        private static void TraceContextHelpersValidateAndCorrelate()
        {
            const string traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
            const string parentSpanId = "00f067aa0ba902b7";
            const string incoming = "00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01";

            AssertFalse(LogBrewTraceContext.TryFromTraceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01", out _), "zero trace id should fail");
            AssertFalse(LogBrewTraceContext.TryFromTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01", out _), "zero parent span should fail");
            AssertFalse(LogBrewTraceContext.TryFromTraceparent("ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01", out _), "unsupported version should fail");
            AssertFalse(LogBrewTraceContext.TryFromTraceparent("not-a-traceparent", out _), "malformed traceparent should fail");

            var context = LogBrewTraceContext.FromTraceparent(incoming);
            AssertEqual(traceId, context.TraceId);
            AssertEqual(parentSpanId, context.ParentSpanId ?? string.Empty);
            AssertEqual("01", context.TraceFlags);
            AssertTrue(context.Sampled, "sampled flag should be true");
            AssertNotEqual(parentSpanId, context.SpanId);
            AssertContains(LogBrewTrace.OutgoingHeaders(context)["traceparent"], traceId);

            var fallback = LogBrewTraceContext.ContinueOrCreate("not-a-traceparent");
            AssertEqual(string.Empty, fallback.ParentSpanId ?? string.Empty);
            AssertTrue(fallback.Traceparent.StartsWith("00-", StringComparison.Ordinal), "fallback should create W3C traceparent");

            var client = NewClient();
            using (LogBrewTrace.Activate(context))
            {
                var child = LogBrewTraceContext.CreateChild(context);
                using (LogBrewTrace.Activate(child))
                {
                    AssertEqual(child.SpanId, LogBrewTrace.Current?.SpanId ?? string.Empty);
                }

                AssertEqual(context.SpanId, LogBrewTrace.Current?.SpanId ?? string.Empty);
                client.Issue(
                    "evt_unity_trace_issue_001",
                    "2026-06-02T10:00:10Z",
                    IssueAttributes.Create("Unity checkout timeout", "error").WithMessage("request timed out").WithMetadata(new Dictionary<string, object?>
                    {
                        ["traceId"] = "spoofed_trace",
                        ["spanId"] = "spoofed_span",
                        ["parentSpanId"] = "spoofed_parent",
                        ["traceFlags"] = "ff",
                        ["traceSampled"] = false,
                        ["sceneName"] = "Checkout"
                    }));
                client.Log(
                    "evt_unity_trace_log_001",
                    "2026-06-02T10:00:11Z",
                    LogAttributes.Create("checkout button tapped", "info").WithLogger("unity-ui"));
                client.Action(
                    "evt_unity_trace_action_001",
                    "2026-06-02T10:00:12Z",
                    ActionAttributes.Create("checkout_submit", "running"));
                client.Span(
                    "evt_unity_trace_span_001",
                    "2026-06-02T10:00:13Z",
                    LogBrewTrace.SpanAttributes(
                        "POST /checkout/{cart_id}",
                        "error",
                        37.5,
                        new Dictionary<string, object?> { ["route"] = "POST /checkout/{cart_id}" }));
                LogBrewUnity.CaptureSceneLoaded(client, "evt_unity_trace_scene_001", "2026-06-02T10:00:14Z", "Checkout", 2);
                LogBrewUnity.CaptureLogMessage(client, "evt_unity_trace_helper_log_001", "2026-06-02T10:00:15Z", "Unity warning", "Warning");
                LogBrewUnity.CaptureException(client, "evt_unity_trace_exception_001", "2026-06-02T10:00:16Z", "NullReferenceException", "stack trace");
            }

            AssertEqual(string.Empty, LogBrewTrace.Current?.SpanId ?? string.Empty);
            var body = client.PreviewJson();
            AssertContains(body, "\"traceId\": \"" + traceId + "\"");
            AssertContains(body, "\"spanId\": \"" + context.SpanId + "\"");
            AssertContains(body, "\"parentSpanId\": \"" + parentSpanId + "\"");
            AssertContains(body, "\"traceFlags\": \"01\"");
            AssertContains(body, "\"traceSampled\": true");
            AssertContains(body, "\"type\": \"span\"");
            AssertContains(body, "\"name\": \"POST /checkout/{cart_id}\"");
            AssertContains(body, "\"durationMs\": 37.5");
            AssertContains(body, "\"name\": \"scene_loaded\"");
            AssertContains(body, "\"unityLogType\": \"Warning\"");
            AssertDoesNotContain(body, "spoofed_trace");
            AssertDoesNotContain(body, "spoofed_span");
            AssertDoesNotContain(body, "spoofed_parent");
            AssertDoesNotContain(body, "4BF92F");
            AssertDoesNotContain(body, "traceparent");
        }

        private static void UnityLifecycleSpanUsesActiveTrace()
        {
            const string traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
            const string parentSpanId = "00f067aa0ba902b7";
            var client = NewClient();
            var trace = LogBrewTraceContext.FromTraceparent("00-" + traceId + "-" + parentSpanId + "-01");
            using (LogBrewTrace.Activate(trace))
            {
                LogBrewUnity.CaptureLifecycleSpan(
                    client,
                    "evt_unity_lifecycle_001",
                    "2026-06-02T10:00:17Z",
                    "active",
                    "paused",
                    1532.25,
                    UnityContext.Create()
                        .WithPlatform("ios")
                        .WithSceneName("Checkout")
                        .WithSessionId("session_123")
                        .WithMetadata("traceId", "spoofed_trace"));
            }

            Expect("validation_error", () => LogBrewUnity.CaptureLifecycleSpan(
                client,
                "evt_bad_lifecycle",
                "2026-06-02T10:00:18Z",
                "active",
                "paused",
                -1));

            var body = client.PreviewJson();
            AssertContains(body, "\"type\": \"span\"");
            AssertContains(body, "\"name\": \"unity.lifecycle:active->paused\"");
            AssertContains(body, "\"traceId\": \"" + traceId + "\"");
            AssertContains(body, "\"spanId\": \"" + trace.SpanId + "\"");
            AssertContains(body, "\"parentSpanId\": \"" + parentSpanId + "\"");
            AssertContains(body, "\"durationMs\": 1532.25");
            AssertContains(body, "\"previousState\": \"active\"");
            AssertContains(body, "\"currentState\": \"paused\"");
            AssertContains(body, "\"durationSource\": \"previous_state\"");
            AssertContains(body, "\"sceneName\": \"Checkout\"");
            AssertDoesNotContain(body, "spoofed_trace");
            AssertDoesNotContain(body, "traceparent");
        }

        private static void UnityRequestSpanUsesChildTrace()
        {
            const string traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
            const string parentSpanId = "00f067aa0ba902b7";
            var client = NewClient();
            var trace = LogBrewTraceContext.FromTraceparent("00-" + traceId + "-" + parentSpanId + "-01");
            UnityRequestSpan requestSpan;
            using (LogBrewTrace.Activate(trace))
            {
                requestSpan = LogBrewUnity.StartRequestSpan(
                    "post",
                    "https://api.example.test/api/checkout?cache=1#frag");
                AssertEqual(traceId, requestSpan.TraceContext.TraceId);
                AssertEqual(trace.SpanId, requestSpan.TraceContext.ParentSpanId ?? string.Empty);
                AssertNotEqual(trace.SpanId, requestSpan.TraceContext.SpanId);
                AssertEqual(1, requestSpan.Headers.Count);
                AssertEqual(requestSpan.TraceContext.Traceparent, requestSpan.Headers["traceparent"]);

                LogBrewUnity.CaptureRequestSpan(
                    client,
                    "evt_unity_request_001",
                    "2026-06-02T10:00:18Z",
                    requestSpan,
                    503,
                    184.5,
                    "UnityWebRequestError",
                    context: UnityContext.Create()
                        .WithSceneName("Checkout")
                        .WithMetadata("traceId", "spoofed_trace")
                        .WithMetadata("traceparent", "spoofed_traceparent"),
                    timings: UnityRequestTimings.Create()
                        .WithNameLookupMs(2.25)
                        .WithConnectMs(8.5)
                        .WithTlsMs(11.75));
            }

            Expect("validation_error", () => LogBrewUnity.StartRequestSpan("GET", "ftp://example.test/path"));
            Expect("validation_error", () => LogBrewUnity.CaptureRequestSpan(
                client,
                "evt_bad_status",
                "2026-06-02T10:00:19Z",
                requestSpan,
                99));
            Expect("validation_error", () => LogBrewUnity.CaptureRequestSpan(
                client,
                "evt_bad_duration",
                "2026-06-02T10:00:19Z",
                requestSpan,
                200,
                -1));

            var body = client.PreviewJson();
            AssertContains(body, "\"type\": \"span\"");
            AssertContains(body, "\"name\": \"POST /api/checkout\"");
            AssertContains(body, "\"traceId\": \"" + traceId + "\"");
            AssertContains(body, "\"spanId\": \"" + requestSpan.TraceContext.SpanId + "\"");
            AssertContains(body, "\"parentSpanId\": \"" + trace.SpanId + "\"");
            AssertContains(body, "\"status\": \"error\"");
            AssertContains(body, "\"durationMs\": 184.5");
            AssertContains(body, "\"source\": \"unity.request\"");
            AssertContains(body, "\"method\": \"POST\"");
            AssertContains(body, "\"routeTemplate\": \"/api/checkout\"");
            AssertContains(body, "\"statusCode\": 503");
            AssertContains(body, "\"errorType\": \"UnityWebRequestError\"");
            AssertContains(body, "\"requestNameLookupMs\": 2.25");
            AssertContains(body, "\"requestConnectMs\": 8.5");
            AssertContains(body, "\"requestTlsMs\": 11.75");
            AssertContains(body, "\"sceneName\": \"Checkout\"");
            AssertDoesNotContain(body, "api.example.test");
            AssertDoesNotContain(body, "cache=1");
            AssertDoesNotContain(body, "#frag");
            AssertDoesNotContain(body, "spoofed_trace");
            AssertDoesNotContain(body, "spoofed_traceparent");
            AssertDoesNotContain(body, "traceparent");
        }

        private static void UnityRequestTrackerAppliesHeadersAndCapturesDuration()
        {
            const string traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
            const string parentSpanId = "00f067aa0ba902b7";
            var client = NewClient();
            var ids = new Queue<string>();
            ids.Enqueue("evt_unity_request_tracker_001");
            var timestamps = new Queue<string>();
            timestamps.Enqueue("2026-06-02T10:00:40Z");
            var now = 1000.0;
            var headers = new Dictionary<string, string>();
            var setHeaderCalls = 0;
            var tracker = new UnityRequestTracker(
                client,
                () => ids.Dequeue(),
                () => timestamps.Dequeue(),
                () => now,
                UnityContext.Create().WithPlatform("ios").WithSceneName("Checkout"));
            var trace = LogBrewTraceContext.FromTraceparent("00-" + traceId + "-" + parentSpanId + "-01");
            var requestContext = TelemetryContext.Create().WithSession("request_session").Build();
            UnityTrackedRequest request;

            using (LogBrewTelemetry.ActivateContext(requestContext))
            using (LogBrewTrace.Activate(trace))
            {
                request = tracker.Start(
                    "put",
                    "https://api.example.test/api/checkout?cache=1#poll",
                    (name, value) =>
                    {
                        setHeaderCalls++;
                        headers[name] = value;
                    });
                AssertEqual(1, setHeaderCalls);
                AssertEqual(1, headers.Count);
                AssertEqual(request.Headers["traceparent"], headers["traceparent"]);
                AssertEqual(traceId, request.RequestSpan.TraceContext.TraceId);
                AssertEqual(trace.SpanId, request.RequestSpan.TraceContext.ParentSpanId ?? string.Empty);
            }

            now = 1184.5;
            tracker.Capture(
                request,
                503,
                "UnityWebRequestError",
                UnityContext.Create()
                    .WithFrame(128)
                    .WithMetadata("traceparent", "spoofed_traceparent")
                    .WithMetadata("traceId", "spoofed_trace"));

            ExpectArgumentNull("client", () =>
            {
                var unused = new UnityRequestTracker(null!, () => "evt", () => "2026-06-02T10:00:40Z", () => 0);
                AssertNotEqual(string.Empty, unused.ToString() ?? string.Empty);
            });
            ExpectArgumentNull("idFactory", () =>
            {
                var unused = new UnityRequestTracker(client, null!, () => "2026-06-02T10:00:40Z", () => 0);
                AssertNotEqual(string.Empty, unused.ToString() ?? string.Empty);
            });
            ExpectArgumentNull("timestampFactory", () =>
            {
                var unused = new UnityRequestTracker(client, () => "evt", null!, () => 0);
                AssertNotEqual(string.Empty, unused.ToString() ?? string.Empty);
            });
            ExpectArgumentNull("realtimeMilliseconds", () =>
            {
                var unused = new UnityRequestTracker(client, () => "evt", () => "2026-06-02T10:00:40Z", null!);
                AssertNotEqual(string.Empty, unused.ToString() ?? string.Empty);
            });
            Expect("validation_error", () =>
            {
                var unused = new UnityRequestTracker(client, () => "evt", () => "2026-06-02T10:00:40Z", () => double.NaN);
                AssertNotEqual(string.Empty, unused.ToString() ?? string.Empty);
            });
            ExpectArgumentNull("request", () => tracker.Capture(null!));

            AssertEqual(1, client.PendingEvents());
            var body = client.PreviewJson();
            AssertContains(body, "\"evt_unity_request_tracker_001\"");
            AssertContains(body, "\"name\": \"PUT /api/checkout\"");
            AssertContains(body, "\"traceId\": \"" + traceId + "\"");
            AssertContains(body, "\"parentSpanId\": \"" + trace.SpanId + "\"");
            AssertContains(body, "\"status\": \"error\"");
            AssertContains(body, "\"durationMs\": 184.5");
            AssertContains(body, "\"source\": \"unity.request\"");
            AssertContains(body, "\"method\": \"PUT\"");
            AssertContains(body, "\"routeTemplate\": \"/api/checkout\"");
            AssertContains(body, "\"statusCode\": 503");
            AssertContains(body, "\"errorType\": \"UnityWebRequestError\"");
            AssertContains(body, "\"platform\": \"ios\"");
            AssertContains(body, "\"sceneName\": \"Checkout\"");
            AssertContains(body, "\"frame\": 128");
            AssertContains(body, "\"id\": \"request_session\"");
            AssertDoesNotContain(body, "api.example.test");
            AssertDoesNotContain(body, "cache=1");
            AssertDoesNotContain(body, "#poll");
            AssertDoesNotContain(body, "spoofed_trace");
            AssertDoesNotContain(body, "spoofed_traceparent");
            AssertDoesNotContain(body, "traceparent");
        }

        private static void UnityRequestTimingsAreFixedAndPrivacyBounded()
        {
            const string traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
            const string parentSpanId = "00f067aa0ba902b7";
            var client = NewClient();
            var ids = new Queue<string>();
            ids.Enqueue("evt_unity_request_timing_001");
            var timestamps = new Queue<string>();
            timestamps.Enqueue("2026-06-02T10:00:41Z");
            var now = 2000.0;
            var tracker = new UnityRequestTracker(
                client,
                () => ids.Dequeue(),
                () => timestamps.Dequeue(),
                () => now);
            var trace = LogBrewTraceContext.FromTraceparent("00-" + traceId + "-" + parentSpanId + "-01");

            using (LogBrewTrace.Activate(trace))
            {
                var request = tracker.Start("GET", "/api/catalog");
                now = 2142.25;
                tracker.Capture(
                    request,
                    statusCode: 200,
                    timings: UnityRequestTimings.Create()
                        .WithQueuedMs(4.25)
                        .WithSendMs(12.5)
                        .WithWaitMs(80)
                        .WithReceiveMs(45.5)
                        .WithResponseBodyBytes(2048));
            }

            Expect("validation_error", () => UnityRequestTimings.Create().WithQueuedMs(-1));
            Expect("validation_error", () => UnityRequestTimings.Create().WithWaitMs(double.PositiveInfinity));
            Expect("validation_error", () => UnityRequestTimings.Create().WithResponseBodyBytes(-1));

            var body = client.PreviewJson();
            AssertContains(body, "\"evt_unity_request_timing_001\"");
            AssertContains(body, "\"name\": \"GET /api/catalog\"");
            AssertContains(body, "\"status\": \"ok\"");
            AssertContains(body, "\"durationMs\": 142.25");
            AssertContains(body, "\"requestQueuedMs\": 4.25");
            AssertContains(body, "\"requestSendMs\": 12.5");
            AssertContains(body, "\"requestWaitMs\": 80");
            AssertContains(body, "\"requestReceiveMs\": 45.5");
            AssertContains(body, "\"responseBodyBytes\": 2048");
            AssertDoesNotContain(body, "traceparent");
            AssertDoesNotContain(body, "api.example.test");
            AssertDoesNotContain(body, "Authorization");
            AssertDoesNotContain(body, "payload");
        }

        private static void UnityLifecycleTrackerRecordsDeduplicatedTransitions()
        {
            const string traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
            const string parentSpanId = "00f067aa0ba902b7";
            var client = NewClient();
            var ids = new Queue<string>();
            ids.Enqueue("evt_unity_lifecycle_tracker_active_paused_001");
            ids.Enqueue("evt_unity_lifecycle_tracker_paused_active_001");
            var timestamps = new Queue<string>();
            timestamps.Enqueue("2026-06-02T10:00:30Z");
            timestamps.Enqueue("2026-06-02T10:00:31Z");
            var now = 1000.0;
            var tracker = new UnityLifecycleTracker(
                client,
                () => ids.Dequeue(),
                () => timestamps.Dequeue(),
                () => now,
                context: UnityContext.Create().WithPlatform("ios").WithSceneName("Checkout"));
            var trace = LogBrewTraceContext.FromTraceparent("00-" + traceId + "-" + parentSpanId + "-01");

            using (LogBrewTrace.Activate(trace))
            {
                now = 2532.25;
                AssertTrue(tracker.CapturePause(true), "pause transition should be captured");
                AssertFalse(tracker.CaptureFocus(false), "duplicate pause/focus transition should not be captured");
                now = 2954.75;
                AssertTrue(
                    tracker.CapturePause(false, UnityContext.Create().WithFrame(128).WithMetadata("traceId", "spoofed_trace")),
                    "resume transition should be captured");
            }

            ExpectArgumentNull("client", () =>
            {
                var unused = new UnityLifecycleTracker(null!, () => "evt", () => "2026-06-02T10:00:30Z", () => 0);
                AssertEqual("active", unused.CurrentState);
            });
            ExpectArgumentNull("idFactory", () =>
            {
                var unused = new UnityLifecycleTracker(client, null!, () => "2026-06-02T10:00:30Z", () => 0);
                AssertEqual("active", unused.CurrentState);
            });
            ExpectArgumentNull("timestampFactory", () =>
            {
                var unused = new UnityLifecycleTracker(client, () => "evt", null!, () => 0);
                AssertEqual("active", unused.CurrentState);
            });
            ExpectArgumentNull("realtimeMilliseconds", () =>
            {
                var unused = new UnityLifecycleTracker(client, () => "evt", () => "2026-06-02T10:00:30Z", null!);
                AssertEqual("active", unused.CurrentState);
            });
            Expect("validation_error", () =>
            {
                var unused = new UnityLifecycleTracker(client, () => "evt", () => "2026-06-02T10:00:30Z", () => double.NaN);
                AssertEqual("active", unused.CurrentState);
            });
            Expect("validation_error", () => tracker.CaptureState(" "));

            AssertEqual("active", tracker.CurrentState);
            AssertEqual(2, client.PendingEvents());
            var body = client.PreviewJson();
            AssertContains(body, "\"evt_unity_lifecycle_tracker_active_paused_001\"");
            AssertContains(body, "\"evt_unity_lifecycle_tracker_paused_active_001\"");
            AssertContains(body, "\"name\": \"unity.lifecycle:active->paused\"");
            AssertContains(body, "\"name\": \"unity.lifecycle:paused->active\"");
            AssertContains(body, "\"durationMs\": 1532.25");
            AssertContains(body, "\"durationMs\": 422.5");
            AssertContains(body, "\"traceId\": \"" + traceId + "\"");
            AssertContains(body, "\"spanId\": \"" + trace.SpanId + "\"");
            AssertContains(body, "\"parentSpanId\": \"" + parentSpanId + "\"");
            AssertContains(body, "\"platform\": \"ios\"");
            AssertContains(body, "\"sceneName\": \"Checkout\"");
            AssertContains(body, "\"frame\": 128");
            AssertDoesNotContain(body, "spoofed_trace");
            AssertDoesNotContain(body, "traceparent");
        }

        private static void UnityCoroutineWrapperReactivatesTracePerStep()
        {
            const string traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
            const string parentSpanId = "00f067aa0ba902b7";
            var client = NewClient();
            var trace = LogBrewTraceContext.FromTraceparent("00-" + traceId + "-" + parentSpanId + "-01");
            var telemetryContext = TelemetryContext.Create().WithSession("coroutine_session").Build();
            UnityTraceCoroutine coroutine;
            using (LogBrewTelemetry.ActivateContext(telemetryContext))
            using (LogBrewTrace.Activate(trace))
            {
                coroutine = LogBrewUnity.TraceCoroutine(TraceAwareCoroutine(client));
            }

            using (coroutine)
            {
                AssertEqual(string.Empty, LogBrewTrace.Current?.SpanId ?? string.Empty);
                AssertTrue(coroutine.MoveNext(), "coroutine should yield once");
                AssertEqual("frame_1", coroutine.Current?.ToString() ?? string.Empty);
                AssertEqual(string.Empty, LogBrewTrace.Current?.SpanId ?? string.Empty);
                AssertFalse(coroutine.MoveNext(), "coroutine should complete after the resume step");
                AssertEqual(string.Empty, LogBrewTrace.Current?.SpanId ?? string.Empty);
            }

            ExpectArgumentNull("routine", () => LogBrewUnity.TraceCoroutine(null!));
            var body = client.PreviewJson();
            AssertContains(body, "\"evt_unity_coroutine_log_001\"");
            AssertContains(body, "\"evt_unity_coroutine_action_001\"");
            AssertContains(body, "\"traceId\": \"" + traceId + "\"");
            AssertContains(body, "\"spanId\": \"" + trace.SpanId + "\"");
            AssertContains(body, "\"parentSpanId\": \"" + parentSpanId + "\"");
            AssertContains(body, "\"id\": \"coroutine_session\"");
            AssertContains(body, "\"phase\": \"resume\"");
            AssertDoesNotContain(body, "spoofed_trace");
            AssertDoesNotContain(body, "spoofed_span");
            AssertDoesNotContain(body, "traceparent");
        }

        private static void UnityCoroutineTrackerRecordsCompletionAndFailureSpans()
        {
            const string traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
            const string parentSpanId = "00f067aa0ba902b7";
            var client = NewClient();
            var trace = LogBrewTraceContext.FromTraceparent("00-" + traceId + "-" + parentSpanId + "-01");
            var clockMs = 1000.0;
            var eventIds = new Queue<string>();
            eventIds.Enqueue("evt_unity_coroutine_tracker_complete_001");
            var timestamps = new Queue<string>();
            timestamps.Enqueue("2026-06-02T10:00:22Z");
            var tracker = new UnityCoroutineTracker(
                client,
                idFactory: () => eventIds.Dequeue(),
                timestampFactory: () => timestamps.Dequeue(),
                realtimeMilliseconds: () => clockMs,
                context: UnityContext.Create().WithPlatform("ios").WithSceneName("Checkout").WithSessionId("tracked_session"));

            UnityTrackedCoroutine coroutine;
            var coroutineContext = TelemetryContext.Create()
                .WithSubject("opaque_coroutine_player", "anonymous")
                .Build();
            using (LogBrewTelemetry.ActivateContext(coroutineContext))
            using (LogBrewTrace.Activate(trace))
            {
                coroutine = tracker.Trace(
                    "checkout.upload",
                    TraceAwareCoroutine(client),
                    context: UnityContext.Create()
                        .WithFrame(128)
                        .WithMetadata("traceparent", "spoofed_traceparent"));
            }

            using (coroutine)
            {
                AssertTrue(coroutine.MoveNext(), "tracked coroutine should yield once");
                clockMs = 1250.75;
                AssertFalse(coroutine.MoveNext(), "tracked coroutine should complete after resume");
            }

            var body = client.PreviewJson();
            AssertContains(body, "\"evt_unity_coroutine_tracker_complete_001\"");
            AssertContains(body, "\"name\": \"unity.coroutine:checkout.upload\"");
            AssertContains(body, "\"durationMs\": 250.75");
            AssertContains(body, "\"status\": \"ok\"");
            AssertContains(body, "\"source\": \"unity.coroutine\"");
            AssertContains(body, "\"coroutineName\": \"checkout.upload\"");
            AssertContains(body, "\"outcome\": \"completed\"");
            AssertContains(body, "\"traceId\": \"" + traceId + "\"");
            AssertContains(body, "\"parentSpanId\": \"" + trace.SpanId + "\"");
            AssertContains(body, "\"id\": \"tracked_session\"");
            AssertContains(body, "\"id\": \"opaque_coroutine_player\"");
            AssertContains(body, "\"platform\": \"ios\"");
            AssertContains(body, "\"sceneName\": \"Checkout\"");
            AssertContains(body, "\"frame\": 128");
            AssertDoesNotContain(body, "spoofed_traceparent");
            AssertDoesNotContain(body, "traceparent");

            var failureClient = NewClient();
            clockMs = 2000.0;
            eventIds = new Queue<string>();
            eventIds.Enqueue("evt_unity_coroutine_tracker_failure_001");
            timestamps = new Queue<string>();
            timestamps.Enqueue("2026-06-02T10:00:23Z");
            tracker = new UnityCoroutineTracker(
                failureClient,
                idFactory: () => eventIds.Dequeue(),
                timestampFactory: () => timestamps.Dequeue(),
                realtimeMilliseconds: () => clockMs);
            using (LogBrewTrace.Activate(trace))
            using (var failingCoroutine = tracker.Trace("checkout.fail", FailingCoroutine()))
            {
                AssertTrue(failingCoroutine.MoveNext(), "failing coroutine should yield before throwing");
                clockMs = 2033.5;
                try
                {
                    failingCoroutine.MoveNext();
                    throw new InvalidOperationException("expected coroutine failure");
                }
                catch (FormatException)
                {
                }
            }

            var failureBody = failureClient.PreviewJson();
            AssertContains(failureBody, "\"evt_unity_coroutine_tracker_failure_001\"");
            AssertContains(failureBody, "\"name\": \"unity.coroutine:checkout.fail\"");
            AssertContains(failureBody, "\"durationMs\": 33.5");
            AssertContains(failureBody, "\"status\": \"error\"");
            AssertContains(failureBody, "\"outcome\": \"exception\"");
            AssertContains(failureBody, "\"errorType\": \"FormatException\"");
            AssertDoesNotContain(failureBody, "boom");
            AssertDoesNotContain(failureBody, "traceparent");

            ExpectArgumentNull("client", () =>
            {
                var unused = new UnityCoroutineTracker(null!, () => "evt", () => "2026-06-02T10:00:22Z", () => 0);
                AssertEqual(0, unused.GetHashCode());
            });
            ExpectArgumentNull("idFactory", () =>
            {
                var unused = new UnityCoroutineTracker(client, null!, () => "2026-06-02T10:00:22Z", () => 0);
                AssertEqual(0, unused.GetHashCode());
            });
            ExpectArgumentNull("timestampFactory", () =>
            {
                var unused = new UnityCoroutineTracker(client, () => "evt", null!, () => 0);
                AssertEqual(0, unused.GetHashCode());
            });
            ExpectArgumentNull("realtimeMilliseconds", () =>
            {
                var unused = new UnityCoroutineTracker(client, () => "evt", () => "2026-06-02T10:00:22Z", null!);
                AssertEqual(0, unused.GetHashCode());
            });
            Expect("validation_error", () =>
            {
                var unused = new UnityCoroutineTracker(client, () => "evt", () => "2026-06-02T10:00:22Z", () => double.NaN);
                AssertEqual(0, unused.GetHashCode());
            });
            ExpectArgumentNull("name", () => tracker.Trace(null!, EmptyCoroutine()));
            ExpectArgumentNull("routine", () => tracker.Trace("checkout.empty", null!));
            Expect("validation_error", () => tracker.Trace(" ", EmptyCoroutine()));
        }

        private static IEnumerator TraceAwareCoroutine(LogBrewClient client)
        {
            var firstStepSpanId = LogBrewTrace.Current?.SpanId ?? string.Empty;
            AssertNotEqual(string.Empty, firstStepSpanId);
            client.Log(
                "evt_unity_coroutine_log_001",
                "2026-06-02T10:00:20Z",
                LogAttributes.Create("coroutine started", "info").WithLogger("unity-coroutine"));
            yield return "frame_1";
            AssertEqual(firstStepSpanId, LogBrewTrace.Current?.SpanId ?? string.Empty);
            client.Action(
                "evt_unity_coroutine_action_001",
                "2026-06-02T10:00:21Z",
                ActionAttributes.Create("unity.coroutine.resume", "success").WithMetadata(new Dictionary<string, object?>
                {
                    ["phase"] = "resume",
                    ["traceId"] = "spoofed_trace",
                    ["spanId"] = "spoofed_span"
                }));
        }

        private static void UnityTrackedCoroutineCapturesOnceAndStopsAfterDispose()
        {
            var client = NewClient();
            var tracker = new UnityCoroutineTracker(
                client,
                idFactory: () => "evt_unity_coroutine_once_" + client.PendingEvents().ToString(CultureInfo.InvariantCulture),
                timestampFactory: () => "2026-06-02T10:00:24Z",
                realtimeMilliseconds: () => 0);
            var completed = new CountingRoutine(1);
            using (var coroutine = tracker.Trace("checkout.once", completed))
            {
                AssertTrue(coroutine.MoveNext(), "tracked coroutine should yield once");
                AssertFalse(coroutine.MoveNext(), "tracked coroutine should complete");
                AssertFalse(coroutine.MoveNext(), "completed coroutine should stay complete");
            }

            var abandoned = new CountingRoutine(2);
            var abandonedCoroutine = tracker.Trace("checkout.abandoned", abandoned);
            AssertTrue(abandonedCoroutine.MoveNext(), "abandoned coroutine should yield once");
            abandonedCoroutine.Dispose();
            abandonedCoroutine.Dispose();
            AssertFalse(abandonedCoroutine.MoveNext(), "disposed coroutine should not resume");
            AssertTrue(abandonedCoroutine.Current == null, "disposed coroutine should expose no current value");

            var body = client.PreviewJson();
            AssertEqual(1, CountOccurrences(body, "\"unity.coroutine:checkout.once\""));
            AssertEqual(0, CountOccurrences(body, "checkout.abandoned"));
            AssertEqual(1, completed.Disposals);
            AssertEqual(1, abandoned.Steps);
            AssertEqual(1, abandoned.Disposals);
        }

        private static IEnumerator FailingCoroutine()
        {
            yield return "before_failure";
            throw new FormatException("boom");
        }

        private static void SharedContextAndMetricsSerialize()
        {
            var baseContext = TelemetryContext.Create()
                .WithResource(TelemetryResource.Create()
                    .WithService("checkout-game", "1.4.0")
                    .WithFramework("unity", "6000.1")
                    .WithApplication("Checkout Game", "2.3.0", "204")
                    .Build())
                .WithSession("session_001")
                .WithSubject("opaque_player_001", "user")
                .WithTag("journey", "checkout")
                .Build();
            var eventContext = TelemetryContext.Create()
                .WithTag("journey", "payment")
                .WithTag("feature", "one-click")
                .Build();
            var client = LogBrewUnity.CreateClient(
                "LOGBREW_API_KEY",
                "checkout-game",
                context: baseContext,
                includeAutomaticContext: false);

            client.Metric(
                "evt_metric_001",
                "2026-06-02T10:00:06Z",
                MetricAttributes.Create("frame.duration", "histogram", 16.6, "ms", "delta")
                    .WithDescription("  Duration of one rendered frame.  ")
                    .WithMetadata(new Dictionary<string, object?> { ["scene"] = "Checkout" })
                    .WithContext(eventContext));

            var body = client.PreviewJson();
            AssertContains(body, "\"type\": \"metric\"");
            AssertContains(body, "\"name\": \"frame.duration\"");
            AssertContains(body, "\"description\": \"Duration of one rendered frame.\"");
            AssertContains(body, "\"schemaVersion\": 1");
            AssertContains(body, "\"service\"");
            AssertContains(body, "\"name\": \"checkout-game\"");
            AssertContains(body, "\"framework\"");
            AssertContains(body, "\"version\": \"6000.1\"");
            AssertContains(body, "\"id\": \"session_001\"");
            AssertContains(body, "\"id\": \"opaque_player_001\"");
            AssertContains(body, "\"journey\": \"payment\"");
            AssertContains(body, "\"feature\": \"one-click\"");
            AssertContains(body, "\"scene\": \"Checkout\"");

            Expect("validation_error", () => client.Metric(
                "evt_metric_bad",
                "2026-06-02T10:00:07Z",
                MetricAttributes.Create("frame.duration", "histogram", -1, "ms", "delta")));
            foreach (var description in new[] { "   ", new string('M', 1025), "frame\u0085duration", "frame\u2028duration" })
            {
                Expect("validation_error", () => client.Metric(
                    "evt_metric_bad_description",
                    "2026-06-02T10:00:07Z",
                    MetricAttributes.Create("frame.duration", "histogram", 16.6, "ms", "delta")
                        .WithDescription(description)));
            }
        }

        private static void IssueDiagnosticsAndBreadcrumbsSerialize()
        {
            var client = LogBrewUnity.CreateClient(
                "LOGBREW_API_KEY",
                "checkout-game",
                includeAutomaticContext: false);
            client.AddBreadcrumb(
                IssueBreadcrumb.Create("2026-08-02T08:15:29.123Z", "checkout.request")
                    .WithType("http")
                    .WithLevel("info")
                    .WithMessage("payment retry started")
                    .WithData(new Dictionary<string, object?>
                    {
                        ["attempt"] = 2,
                        ["cached"] = false
                    }));
            client.Issue(
                "evt_issue_diagnostics",
                "2026-08-02T08:15:31Z",
                IssueAttributes.Create("Checkout failed", "error")
                    .WithException(
                        IssueExceptionInfo.Create("NullReferenceException")
                            .WithMechanism(IssueExceptionMechanism.Create("unity.log_callback", true)))
                    .WithStackFrame(
                        IssueStackFrame.Create("/workspace/game/Assets/Scripts/Checkout.cs?debug=true#frame", 42, 7)
                            .WithFunction("Checkout.Submit")
                            .WithModule("Assembly-CSharp")
                            .WithInApp(true)));

            var body = client.PreviewJson();
            AssertContains(body, "\"exception\"");
            AssertContains(body, "\"type\": \"NullReferenceException\"");
            AssertContains(body, "\"type\": \"unity.log_callback\"");
            AssertContains(body, "\"handled\": true");
            AssertContains(body, "\"stackFrames\"");
            AssertContains(body, "\"filename\": \"Checkout.cs\"");
            AssertContains(body, "\"function\": \"Checkout.Submit\"");
            AssertContains(body, "\"breadcrumbs\"");
            AssertContains(body, "\"category\": \"checkout.request\"");
            AssertContains(body, "\"attempt\": 2");
            AssertDoesNotContain(body, "/workspace/game");
            AssertDoesNotContain(body, "debug=true");
        }

        private static void SpanEventsAndLinksSerialize()
        {
            var client = LogBrewUnity.CreateClient(
                "LOGBREW_API_KEY",
                "checkout-game",
                includeAutomaticContext: false);
            client.Span(
                "evt_span_evidence",
                "2026-08-02T08:15:31Z",
                SpanAttributes.Create(
                        "checkout.submit",
                        "4bf92f3577b34da6a3ce929d0e0e4736",
                        "00f067aa0ba902b7",
                        "error")
                    .WithEvent(
                        SpanEventSummary.Create("retry")
                            .WithTimestamp("2026-08-02T08:15:30Z")
                            .WithMetadata(new Dictionary<string, object?> { ["attempt"] = 2 }))
                    .WithLink(
                        SpanLinkSummary.Create(
                                "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                                "bbbbbbbbbbbbbbbb")
                            .WithSampled(false)));

            var body = client.PreviewJson();
            AssertContains(body, "\"events\"");
            AssertContains(body, "\"name\": \"retry\"");
            AssertContains(body, "\"attempt\": 2");
            AssertContains(body, "\"links\"");
            AssertContains(body, "\"traceId\": \"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"");
            AssertContains(body, "\"spanId\": \"bbbbbbbbbbbbbbbb\"");
            AssertContains(body, "\"sampled\": false");
        }

        private static void DefaultUnityContextCoversEverySignal()
        {
            var client = NewClient();
            EnqueueAll(client);
            client.Metric(
                "evt_metric_default_context",
                "2026-06-02T10:00:06Z",
                MetricAttributes.Create("frame.duration", "histogram", 16.6, "ms", "delta"));
            var body = client.PreviewJson();
            AssertEqual(7, CountOccurrences(body, "\"context\""));
            AssertContains(body, "\"name\": \"logbrew-unity\"");
            AssertContains(body, "\"version\": \"0.2.2\"");
            AssertContains(body, "\"service\"");
            AssertContains(body, "\"name\": \"logbrew-unity-tests\"");
            AssertContains(body, "\"framework\"");
            AssertContains(body, "\"name\": \"unity\"");
            AssertContains(body, "\"runtime\"");
            AssertContains(body, "\"name\": \"dotnet\"");
        }

        private static void ActiveTraceCoversEverySignal()
        {
            var client = LogBrewUnity.CreateClient(
                "LOGBREW_API_KEY",
                "checkout-game",
                includeAutomaticContext: false);
            var trace = LogBrewTraceContext.CreateRoot();
            using (LogBrewTrace.Activate(trace))
            {
                client.Release("evt_trace_release", "2026-08-02T08:15:30Z", ReleaseAttributes.Create("2.3.0"));
                client.Environment("evt_trace_environment", "2026-08-02T08:15:30Z", EnvironmentAttributes.Create("production"));
                client.Issue("evt_trace_issue", "2026-08-02T08:15:30Z", IssueAttributes.Create("Checkout failed", "error"));
                client.Log("evt_trace_log", "2026-08-02T08:15:30Z", LogAttributes.Create("checkout failed", "error"));
                client.Span("evt_trace_span", "2026-08-02T08:15:30Z", LogBrewTrace.SpanAttributes("checkout.submit"));
                client.Metric(
                    "evt_trace_metric",
                    "2026-08-02T08:15:30Z",
                    MetricAttributes.Create("checkout.duration", "histogram", 42, "ms", "delta"));
                client.Action("evt_trace_action", "2026-08-02T08:15:30Z", ActionAttributes.Create("checkout.submit", "failure"));
            }

            var body = client.PreviewJson();
            AssertEqual(7, CountOccurrences(body, "\"trace\": {"));
            AssertContains(body, "\"traceId\": \"" + trace.TraceId + "\"");
        }

        private static void ContextScopesMergeWithTracePrecedence()
        {
            const string traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
            const string parentSpanId = "00f067aa0ba902b7";
            var baseContext = TelemetryContext.Create()
                .WithSession("base_session")
                .WithTag("journey", "checkout")
                .Build();
            var ambient = TelemetryContext.Create()
                .WithSubject("opaque_player", "anonymous")
                .WithTag("surface", "store")
                .Build();
            var eventOverride = TelemetryContext.Create()
                .WithTag("journey", "payment")
                .Build();
            var trace = LogBrewTraceContext.FromTraceparent("00-" + traceId + "-" + parentSpanId + "-01");
            var client = LogBrewUnity.CreateClient(
                "LOGBREW_API_KEY",
                "checkout-game",
                context: baseContext,
                includeAutomaticContext: false);

            using (LogBrewTelemetry.ActivateContext(ambient))
            using (LogBrewTrace.Activate(trace))
            {
                client.Log(
                    "evt_context_merge",
                    "2026-08-02T08:15:31Z",
                    LogAttributes.Create("checkout failed", "error").WithContext(eventOverride));
            }

            AssertTrue(LogBrewTelemetry.CurrentContext == null, "context scope should unwind");
            var body = client.PreviewJson();
            AssertContains(body, "\"id\": \"base_session\"");
            AssertContains(body, "\"id\": \"opaque_player\"");
            AssertContains(body, "\"surface\": \"store\"");
            AssertContains(body, "\"journey\": \"payment\"");
            AssertContains(body, "\"traceId\": \"" + traceId + "\"");
            AssertContains(body, "\"spanId\": \"" + trace.SpanId + "\"");
            AssertContains(body, "\"traceSampled\": true");
        }

        private static void ContextValidationFailsClosed()
        {
            Expect("validation_error", () => TelemetryContext.Create().Build());
            Expect("validation_error", () => TelemetryContext.Create().WithSession("same", "same").Build());
            Expect("validation_error", () => TelemetryContext.Create().WithSubject("opaque", "email").Build());
            Expect("validation_error", () => TelemetryContext.Create().WithTag("bad key", "value").Build());
            Expect("validation_error", () => TelemetryContext.Create().WithTag("safe", "line\nvalue").Build());
            var tooManyTags = TelemetryContext.Create();
            for (var index = 0; index < 33; index++)
            {
                tooManyTags.WithTag("tag" + index.ToString(CultureInfo.InvariantCulture), "value");
            }

            Expect("validation_error", () => tooManyTags.Build());
            Expect("validation_error", () => NewClient().Metric(
                "evt_metric_temporality",
                "2026-08-02T08:15:31Z",
                MetricAttributes.Create("queue.depth", "gauge", 2, "items", "delta")));
            Expect("validation_error", () => NewClient().Metric(
                "evt_metric_nan",
                "2026-08-02T08:15:31Z",
                MetricAttributes.Create("queue.depth", "gauge", double.NaN, "items", "instant")));
        }

        private static void MetadataNumbersAreFiniteAndSerializable()
        {
            var client = LogBrewClient.Create(
                apiKey: "LOGBREW_API_KEY",
                gameName: "named-argument-client",
                sdkVersion: "0.2.0",
                includeAutomaticContext: false);
            client.Log(
                "evt_metadata_numbers",
                "2026-08-02T08:15:31Z",
                LogAttributes.Create("numeric metadata", "info").WithMetadata(new Dictionary<string, object?>
                {
                    ["byteValue"] = (byte)7,
                    ["shortValue"] = (short)9
                }));
            var body = client.PreviewJson();
            AssertContains(body, "\"byteValue\": 7");
            AssertContains(body, "\"shortValue\": 9");
            Expect("validation_error", () => client.Log(
                "evt_metadata_nan",
                "2026-08-02T08:15:32Z",
                LogAttributes.Create("invalid metadata", "info").WithMetadata(
                    new Dictionary<string, object?> { ["value"] = double.NaN })));
        }

        private static void ExceptionProjectionOmitsPrivateMessageAndPaths()
        {
            Exception captured;
            try
            {
                ThrowSensitiveException();
                throw new InvalidOperationException("expected exception");
            }
            catch (InvalidOperationException error) when (error.Message == "payment details must not be captured")
            {
                captured = error;
            }

            var client = LogBrewUnity.CreateClient(
                "LOGBREW_API_KEY",
                "checkout-game",
                includeAutomaticContext: false);
            LogBrewUnity.CaptureException(
                client,
                "evt_exception_projection",
                "2026-08-02T08:15:31Z",
                captured,
                handled: false);
            var body = client.PreviewJson();
            AssertContains(body, "\"type\": \"System.InvalidOperationException\"");
            AssertContains(body, "\"type\": \"unity.exception\"");
            AssertContains(body, "\"handled\": false");
            AssertContains(body, "\"stackFrames\"");
            AssertContains(body, "\"exceptionChain\"");
            AssertContains(body, "\"relationship\": \"reported\"");
            AssertContains(body, "\"messageState\": \"redacted\"");
            AssertContains(body, "\"stackFramesState\": \"captured\"");
            AssertContains(body, "\"function\": \"ThrowSensitiveException\"");
            AssertDoesNotContain(body, "payment details must not be captured");
            AssertDoesNotContain(body, "/" + "Users/");
        }

        private static void ExceptionChainPreservesInnerErrorEvidence()
        {
            var captured = CaptureNestedException();
            var client = LogBrewUnity.CreateClient(
                "LOGBREW_API_KEY",
                "checkout-game",
                includeAutomaticContext: false);
            LogBrewUnity.CaptureException(
                client,
                "evt_exception_chain",
                "2026-08-02T08:15:31Z",
                captured,
                handled: true);

            var body = client.PreviewJson();
            AssertContains(body, "\"type\": \"System.IO.InvalidDataException\"");
            AssertContains(body, "\"type\": \"System.InvalidOperationException\"");
            AssertContains(body, "\"relationship\": \"cause\"");
            AssertContains(body, "\"parentId\": 0");
            AssertContains(body, "\"type\": \"unity.inner_exception\"");
            AssertEqual(2, CountOccurrences(body, "\"messageState\": \"redacted\""));
            AssertDoesNotContain(body, "private checkout wrapper");
            AssertDoesNotContain(body, "private payment provider response");
        }

        private static void ManualExceptionChainValidatesRootEvidence()
        {
            var client = NewClient();
            var mechanism = IssueExceptionMechanism.Create("unity.manual", true);
            var rootFrame = IssueStackFrame.Create("Checkout.cs", 42, 7)
                .WithFunction("Checkout.Submit")
                .WithInApp(true);
            var chain = IssueExceptionChain.Create(new[]
            {
                IssueExceptionChainEntry.Create(
                        0,
                        IssueExceptionRelationship.Reported,
                        "CheckoutFailure")
                    .WithMechanism(mechanism)
                    .WithRedactedMessage()
                    .WithStackFrames(new[] { rootFrame }, true),
                IssueExceptionChainEntry.Create(
                        1,
                        IssueExceptionRelationship.Cause,
                        "AuthorizationFailure")
                    .WithParentId(0)
                    .WithMessage("provider rejected the authorization")
            });
            client.Issue(
                "evt_manual_chain",
                "2026-08-02T08:15:31Z",
                IssueAttributes.Create("Checkout failed", "error")
                    .WithException(IssueExceptionInfo.Create("CheckoutFailure").WithMechanism(mechanism))
                    .WithStackFrame(rootFrame)
                    .WithExceptionChain(chain));

            var body = client.PreviewJson();
            AssertContains(body, "\"stackFramesState\": \"truncated\"");
            AssertContains(body, "\"message\": \"provider rejected the authorization\"");
            AssertContains(body, "\"messageState\": \"captured\"");
            Expect("validation_error", () => NewClient().Issue(
                "evt_mismatched_chain",
                "2026-08-02T08:15:31Z",
                IssueAttributes.Create("Mismatch", "error")
                    .WithException(IssueExceptionInfo.Create("OtherFailure").WithMechanism(mechanism))
                    .WithStackFrame(rootFrame)
                    .WithExceptionChain(chain)));
        }

        private static void BreadcrumbBufferIsBoundedAndClearable()
        {
            var client = LogBrewUnity.CreateClient(
                "LOGBREW_API_KEY",
                "checkout-game",
                includeAutomaticContext: false);
            for (var index = 0; index < 65; index++)
            {
                client.AddBreadcrumb(IssueBreadcrumb.Create(
                    "2026-08-02T08:15:30Z",
                    "checkout.step" + index.ToString(CultureInfo.InvariantCulture)));
            }

            client.Issue(
                "evt_breadcrumb_buffer",
                "2026-08-02T08:15:31Z",
                IssueAttributes.Create("Checkout failed", "error"));
            var body = client.PreviewJson();
            AssertEqual(64, CountOccurrences(body, "\"category\""));
            AssertContains(body, "\"breadcrumbsTruncated\": true");
            AssertDoesNotContain(body, "checkout.step0\"");
            AssertContains(body, "checkout.step64\"");

            client.Flush(RecordingTransport.AlwaysAccept());
            client.ClearBreadcrumbs();
            client.Issue(
                "evt_breadcrumb_cleared",
                "2026-08-02T08:15:32Z",
                IssueAttributes.Create("Checkout failed again", "error"));
            AssertDoesNotContain(client.PreviewJson(), "\"breadcrumbs\"");
        }

        private static void UnityStackTraceParserEmitsTypedFrames()
        {
            var client = LogBrewUnity.CreateClient(
                "LOGBREW_API_KEY",
                "checkout-game",
                includeAutomaticContext: false);
            LogBrewUnity.CaptureException(
                client,
                "evt_unity_stack",
                "2026-08-02T08:15:31Z",
                "CheckoutFailure: checkout state missing",
                "Checkout.Submit () (at /workspace/game/Assets/Scripts/Checkout.cs:42)\nUnityEngine.Debug:LogException(Exception)");
            var body = client.PreviewJson();
            AssertContains(body, "\"type\": \"CheckoutFailure\"");
            AssertContains(body, "\"exceptionChain\"");
            AssertContains(body, "\"messageState\": \"redacted\"");
            AssertContains(body, "\"stackFramesState\": \"captured\"");
            AssertContains(body, "\"filename\": \"Checkout.cs\"");
            AssertContains(body, "\"line\": 42");
            AssertContains(body, "\"function\": \"Checkout.Submit\"");
            AssertDoesNotContain(body, "/workspace/game");
            AssertDoesNotContain(body, "UnityEngine.Debug:LogException");

            var lines = new List<string>();
            for (var index = 0; index < 33; index++)
            {
                lines.Add("Checkout.Step" + index.ToString(CultureInfo.InvariantCulture)
                    + " () (at Assets/Scripts/Checkout.cs:"
                    + (index + 1).ToString(CultureInfo.InvariantCulture)
                    + ")");
            }

            var denseClient = NewClient();
            LogBrewUnity.CaptureException(
                denseClient,
                "evt_unity_stack_truncated",
                "2026-08-02T08:15:31Z",
                "CheckoutFailure: checkout state missing",
                string.Join("\n", lines));
            AssertContains(denseClient.PreviewJson(), "\"stackFramesState\": \"truncated\"");
        }

        private static void ThrowSensitiveException()
        {
            throw new InvalidOperationException("payment details must not be captured");
        }

        private static InvalidDataException CaptureNestedException()
        {
            try
            {
                try
                {
                    throw new InvalidOperationException("private payment provider response");
                }
                catch (InvalidOperationException error)
                {
                    throw new InvalidDataException("private checkout wrapper", error);
                }
            }
            catch (InvalidDataException error)
            {
                return error;
            }
        }

        private static IEnumerator EmptyCoroutine()
        {
            yield break;
        }

        private static void VisitSourceTagsEveryEventFromTheOpeningLink()
        {
            var client = VisitSourceClient(null);
            client.SetVisitSource(
                "https://user@Shop.example:8443/products/42?utm_source=newsletter&utm_medium=email"
                    + "&utm_campaign=spring+sale%21&utm_term=boots&email=ada%40example.com#reviews",
                "https://reader@News.Example.org:8443/story/9?ref=1");
            VisitSourceLog(client, "evt_log_open");
            client.Issue("evt_issue_open", VisitSourceTimestamp, IssueAttributes.Create("Checkout failed", "error"));
            client.Span(
                "evt_span_open",
                VisitSourceTimestamp,
                SpanAttributes.Create("GET /products/:id", "4bf92f3577b34da6a3ce929d0e0e4736", "00f067aa0ba902b7", "ok"));

            var expected = "referrer_domain=news.example.org,utm_campaign=spring sale!,utm_medium=email,utm_source=newsletter";
            AssertEventTags(client, expected, expected, expected);
        }

        private static void VisitSourceAppTagsWinAndNextLinkReplaces()
        {
            var client = VisitSourceClient(new Dictionary<string, string> { ["utm_source"] = "partner" });
            client.SetVisitSource("checkout://cart?utm_source=ads&utm_medium=cpc");
            VisitSourceLog(client, "evt_log_campaign");
            var eventContext = TelemetryContext.Create().WithTag("utm_medium", "push").Build();
            client.Log("evt_log_event_tag", VisitSourceTimestamp, LogAttributes.Create("opened", "info").WithContext(eventContext));
            client.SetVisitSource("checkout://orders");
            VisitSourceLog(client, "evt_log_direct");

            AssertEventTags(client, "utm_medium=cpc,utm_source=partner", "utm_medium=push,utm_source=partner", "utm_source=partner");
        }

        private static void VisitSourceSkipsUnsafeValuesAndReferrers()
        {
            var client = VisitSourceClient(null);
            var link = "https://shop.example/?utm_source=" + new string('a', 101) + "&utm_source=second&utm_medium="
                + string.Concat(Enumerable.Repeat("%F0%9F%8D%BA", 100)) + "&utm_campaign=%20%0A";
            client.SetVisitSource(link, "https://SHOP.example/home");
            VisitSourceLog(client, "evt_log_same_site");
            client.SetVisitSource(link, "android-app://com.example.reader");
            VisitSourceLog(client, "evt_log_app_referrer");
            client.SetVisitSource("https://shop.example/?utm_source=%E0%A4%A&utm_medium=email&utm_campaign=%FF", "not a link");
            VisitSourceLog(client, "evt_log_malformed");
            client.SetVisitSource("https://shop.example/?utm_source=bell%07ring&utm_medium=email&utm_campaign=50%off");
            VisitSourceLog(client, "evt_log_control");
            client.SetVisitSource("not a link");
            VisitSourceLog(client, "evt_log_not_a_link");
            client.SetVisitSource(string.Empty);
            VisitSourceLog(client, "evt_log_no_link");

            var beers = "utm_medium=" + string.Concat(Enumerable.Repeat("\U0001F37A", 100));
            AssertEventTags(client, beers, beers, "utm_medium=email", "utm_medium=email", string.Empty, string.Empty);
            ExpectArgumentNull("link", () => client.SetVisitSource(null!));
        }

        private static void VisitSourceFullTagSetKeepsAppTags()
        {
            var appTags = Enumerable.Range(1, 30).ToDictionary(index => "tag_" + index.ToString(CultureInfo.InvariantCulture), _ => "value");
            var client = VisitSourceClient(appTags);
            client.SetVisitSource("https://shop.example/?utm_source=ads&utm_medium=cpc&utm_campaign=spring");
            VisitSourceLog(client, "evt_log_full");

            AssertEventTags(client, string.Join(",", appTags.OrderBy(tag => tag.Key, StringComparer.Ordinal).Select(tag => tag.Key + "=" + tag.Value)));
        }

        private const string VisitSourceTimestamp = "2026-12-12T10:00:00Z";

        private static LogBrewClient VisitSourceClient(Dictionary<string, string>? tags)
        {
            var context = tags == null ? null : TelemetryContext.Create().WithTags(tags).Build();
            return LogBrewUnity.CreateClient("LOGBREW_API_KEY", "logbrew-unity-tests", context: context, includeAutomaticContext: false);
        }

        private static void VisitSourceLog(LogBrewClient client, string id)
        {
            client.Log(id, VisitSourceTimestamp, LogAttributes.Create("opened", "info"));
        }

        private static void AssertEventTags(LogBrewClient client, params string[] expected)
        {
            using var body = JsonDocument.Parse(client.PreviewJson());
            var actual = body.RootElement.GetProperty("events").EnumerateArray().Select(item =>
                item.GetProperty("attributes").TryGetProperty("context", out var context) && context.TryGetProperty("tags", out var tags)
                    ? string.Join(",", tags.EnumerateObject().Select(tag => tag.Name + "=" + tag.Value.GetString()))
                    : string.Empty).ToArray();
            if (!actual.SequenceEqual(expected, StringComparer.Ordinal))
            {
                throw new InvalidOperationException("expected tags [" + string.Join(" | ", expected) + "] but was [" + string.Join(" | ", actual) + "]");
            }
        }

        private static void AssertContains(string haystack, string needle)
        {
            if (!haystack.Contains(needle, StringComparison.Ordinal))
            {
                throw new InvalidOperationException("missing " + needle);
            }
        }

        private static int CountOccurrences(string haystack, string needle)
        {
            var count = 0;
            var index = 0;
            while ((index = haystack.IndexOf(needle, index, StringComparison.Ordinal)) >= 0)
            {
                count++;
                index += needle.Length;
            }

            return count;
        }

        private static void AssertDoesNotContain(string haystack, string needle)
        {
            if (haystack.Contains(needle, StringComparison.Ordinal))
            {
                throw new InvalidOperationException("unexpected " + needle);
            }
        }

        private static void AssertEqual(int expected, int actual)
        {
            if (expected != actual)
            {
                throw new InvalidOperationException("expected " + expected + " but got " + actual);
            }
        }

        private static void AssertEqual(string expected, string actual)
        {
            if (!string.Equals(expected, actual, StringComparison.Ordinal))
            {
                throw new InvalidOperationException("expected " + expected + " but got " + actual);
            }
        }

        private static void AssertNotEqual(string notExpected, string actual)
        {
            if (string.Equals(notExpected, actual, StringComparison.Ordinal))
            {
                throw new InvalidOperationException("did not expect " + notExpected);
            }
        }

        private static void AssertTrue(bool value, string message)
        {
            if (!value)
            {
                throw new InvalidOperationException(message);
            }
        }

        private sealed class CountingRoutine : IEnumerator, IDisposable
        {
            private readonly int length;

            internal CountingRoutine(int length)
            {
                this.length = length;
            }

            public object Current
            {
                get { return Steps; }
            }

            internal int Steps { get; private set; }

            internal int Disposals { get; private set; }

            public bool MoveNext()
            {
                if (Steps == length)
                {
                    return false;
                }

                Steps++;
                return true;
            }

            public void Reset()
            {
                Steps = 0;
            }

            public void Dispose()
            {
                Disposals++;
            }
        }

        private static void AssertFalse(bool value, string message)
        {
            if (value)
            {
                throw new InvalidOperationException(message);
            }
        }
    }
}
