package logbrew

import (
	"bytes"
	"context"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestHTTPHandlerCorrelatesRequestLogsIssuesSpansAndMetrics(t *testing.T) {
	client := sampleClient(t)
	baseTime := time.Date(2026, 6, 2, 10, 0, 0, 0, time.UTC)
	now := testNow(25 * time.Millisecond)

	handler, err := NewHTTPHandler(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		trace, ok := LogBrewTraceFromContext(r.Context())
		if !ok {
			t.Fatalf("expected active trace context")
		}
		if trace.TraceID != "4bf92f3577b34da6a3ce929d0e0e4736" ||
			trace.ParentSpanID != "00f067aa0ba902b7" ||
			trace.SpanID != "b7ad6b7169203331" ||
			!trace.Sampled {
			t.Fatalf("unexpected request trace: %#v", trace)
		}
		if err := client.LogContext(r.Context(), "evt_go_http_log", baseTime.Format(time.RFC3339Nano), LogAttributes{
			Message: "checkout handler reached",
			Level:   "info",
			Logger:  "checkout-service",
			Metadata: map[string]any{
				"routeTemplate": "/checkout/:cart_id",
				"nested":        map[string]any{"drop": true},
			},
		}); err != nil {
			t.Fatal(err)
		}
		if err := client.IssueContext(r.Context(), "evt_go_http_issue", baseTime.Format(time.RFC3339Nano), IssueAttributes{
			Title:   "checkout upstream failed",
			Level:   "error",
			Message: "upstream timeout",
		}); err != nil {
			t.Fatal(err)
		}
		http.Error(w, "upstream failed", http.StatusBadGateway)
	}), HTTPHandlerConfig{
		Client:               client,
		RouteTemplate:        "https://api.example/checkout/:cart_id?coupon=sale#fragment",
		CaptureRequestMetric: true,
		EventIDPrefix:        "go_http_test",
		SpanIDFactory: func() string {
			return "b7ad6b7169203331"
		},
		Now: now,
	})
	if err != nil {
		t.Fatal(err)
	}

	request := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/checkout/cart_123?coupon=sale", nil)
	request.Header.Set("traceparent", "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	if recorder.Code != http.StatusBadGateway {
		t.Fatalf("unexpected status code: %d", recorder.Code)
	}

	payload, events := previewEvents(t, client)
	if got, want := len(events), 4; got != want {
		t.Fatalf("unexpected event count: got %d want %d\n%s", got, want, payload)
	}
	if got := []string{events[0].Type, events[1].Type, events[2].Type, events[3].Type}; !reflect.DeepEqual(got, []string{"log", "issue", "span", "metric"}) {
		t.Fatalf("unexpected event order: %#v", got)
	}
	logMetadata := events[0].Attributes["metadata"].(map[string]any)
	issueMetadata := events[1].Attributes["metadata"].(map[string]any)
	spanMetadata := events[2].Attributes["metadata"].(map[string]any)
	metricMetadata := events[3].Attributes["metadata"].(map[string]any)
	for name, metadata := range map[string]map[string]any{
		"log":    logMetadata,
		"issue":  issueMetadata,
		"metric": metricMetadata,
	} {
		if metadata["traceId"] != "4bf92f3577b34da6a3ce929d0e0e4736" ||
			metadata["spanId"] != "b7ad6b7169203331" ||
			metadata["parentSpanId"] != "00f067aa0ba902b7" ||
			metadata["sampled"] != true {
			t.Fatalf("%s metadata missing request trace: %#v", name, metadata)
		}
	}
	if logMetadata["nested"] != nil {
		t.Fatalf("log metadata leaked non-primitive field: %#v", logMetadata)
	}
	if spanMetadata["routeTemplate"] != "/checkout/:cart_id" || spanMetadata["statusCode"] != float64(http.StatusBadGateway) {
		t.Fatalf("unexpected span metadata: %#v", spanMetadata)
	}
	if events[2].Attributes["traceId"] != "4bf92f3577b34da6a3ce929d0e0e4736" ||
		events[2].Attributes["spanId"] != "b7ad6b7169203331" ||
		events[2].Attributes["parentSpanId"] != "00f067aa0ba902b7" ||
		events[2].Attributes["status"] != "error" {
		t.Fatalf("request span is not correlated: %#v", events[2].Attributes)
	}
	if events[3].Attributes["name"] != "http.server.duration" ||
		events[3].Attributes["description"] != "Duration of one completed server request." ||
		events[3].Attributes["kind"] != "histogram" ||
		events[3].Attributes["unit"] != "ms" {
		t.Fatalf("unexpected request duration metric: %#v", events[3].Attributes)
	}
	assertText(t, payload, nil, []string{"coupon=sale", "fragment"})
}

func TestHTTPClientTransportFinishesSpanOnResponseBodyEOFOrClose(t *testing.T) {
	cases := []struct {
		name           string
		readBody       bool
		statusCode     int
		bodyText       string
		elapsed        time.Duration
		spanID         string
		eventIDPrefix  string
		forbiddenExtra []string
	}{
		{
			name:          "eof",
			readBody:      true,
			statusCode:    http.StatusOK,
			bodyText:      "private response body",
			elapsed:       80 * time.Millisecond,
			spanID:        "b7ad6b7169203331",
			eventIDPrefix: "go_http_client_body",
		},
		{
			name:           "close_without_read",
			readBody:       false,
			statusCode:     http.StatusNoContent,
			bodyText:       "body not read",
			elapsed:        35 * time.Millisecond,
			spanID:         "b7ad6b7169203332",
			eventIDPrefix:  "go_http_client_body_close",
			forbiddenExtra: []string{"responseBodyCompletion"},
		},
	}

	for _, testCase := range cases {
		client := sampleClient(t)
		parentTrace := testTrace(t, "A7AD6B7169203330")
		ctx := ContextWithLogBrewTrace(context.Background(), parentTrace)
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://api.example.test/payments/123?coupon=summer#receipt", nil)
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("traceparent", "spoofed")
		request.Header.Set("authorization", "Bearer private")

		transport, err := NewHTTPClientTransport(HTTPClientTransportConfig{
			Client: client,
			Base: roundTripFunc(func(cloned *http.Request) (*http.Response, error) {
				return &http.Response{
					StatusCode: testCase.statusCode,
					Body:       io.NopCloser(strings.NewReader(testCase.bodyText)),
					Request:    cloned,
				}, nil
			}),
			RouteTemplate:                 "/payments/:payment_id",
			EventIDPrefix:                 testCase.eventIDPrefix,
			FinishSpanOnResponseBodyClose: true,
			SpanIDFactory: func() string {
				return testCase.spanID
			},
			Now: testNow(testCase.elapsed),
		})
		if err != nil {
			t.Fatal(err)
		}

		response, err := transport.RoundTrip(request)
		if err != nil {
			t.Fatal(err)
		}
		if got := client.PendingEvents(); got != 0 {
			t.Fatalf("%s: expected body completion to defer span capture, queued %d events", testCase.name, got)
		}
		if testCase.readBody {
			body, readErr := io.ReadAll(response.Body)
			if readErr != nil {
				t.Fatal(readErr)
			}
			if string(body) != testCase.bodyText {
				t.Fatalf("%s: response body was not preserved: %q", testCase.name, body)
			}
		}
		if err := response.Body.Close(); err != nil {
			t.Fatal(err)
		}

		payload, event := previewEvent(t, client)
		attributes := event.Attributes
		metadata := attributes["metadata"].(map[string]any)
		if attributes["durationMs"] != float64(testCase.elapsed/time.Millisecond) ||
			attributes["status"] != "ok" ||
			metadata["statusCode"] != float64(testCase.statusCode) {
			t.Fatalf("%s: unexpected body completion span: attributes=%#v metadata=%#v", testCase.name, attributes, metadata)
		}
		forbidden := append([]string{testCase.bodyText, "coupon=summer", "receipt", "authorization", "Bearer private", "traceparent", "spoofed"}, testCase.forbiddenExtra...)
		assertText(t, payload, nil, forbidden)
	}
}

func TestSlogHandlerCorrelatesActiveTraceAndPreservesWrappedHandler(t *testing.T) {
	client := sampleClient(t)
	trace := testTrace(t, "B7AD6B7169203331")
	ctx := ContextWithLogBrewTrace(context.Background(), trace)
	var appLog bytes.Buffer
	handler, err := NewSlogHandler(SlogHandlerConfig{
		Client:        client,
		Wrapped:       slog.NewJSONHandler(&appLog, nil),
		Logger:        "checkout-service",
		EventIDPrefix: "go_slog_test",
		Now: func() time.Time {
			return time.Date(2026, 6, 2, 10, 0, 0, 0, time.UTC)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	logger := slog.New(handler)
	logger.WarnContext(ctx, "payment retry", slog.String("cartId", "cart_123"), slog.Any("nested", map[string]any{"drop": true}))

	_, event := previewEvent(t, client)
	attributes := event.Attributes
	metadata := attributes["metadata"].(map[string]any)
	if event.Type != "log" ||
		attributes["message"] != "payment retry" ||
		attributes["level"] != "warning" ||
		attributes["logger"] != "checkout-service" {
		t.Fatalf("unexpected slog event: %#v", event)
	}
	if metadata["source"] != "slog" ||
		metadata["cartId"] != "cart_123" ||
		metadata["traceId"] != trace.TraceID ||
		metadata["spanId"] != trace.SpanID ||
		metadata["parentSpanId"] != trace.ParentSpanID {
		t.Fatalf("slog metadata missing trace correlation: %#v", metadata)
	}
	if metadata["nested"] != nil {
		t.Fatalf("slog metadata leaked non-primitive field: %#v", metadata)
	}
	wrappedOutput := appLog.String()
	if !strings.Contains(wrappedOutput, `"traceId":"4bf92f3577b34da6a3ce929d0e0e4736"`) ||
		!strings.Contains(wrappedOutput, `"spanId":"b7ad6b7169203331"`) ||
		!strings.Contains(wrappedOutput, `"parentSpanId":"00f067aa0ba902b7"`) {
		t.Fatalf("wrapped slog handler did not receive trace fields: %s", wrappedOutput)
	}
}
