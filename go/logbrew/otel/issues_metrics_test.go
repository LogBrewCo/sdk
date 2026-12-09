package logbrewotel_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/LogBrewCo/sdk/go/logbrew"
	logbrewotel "github.com/LogBrewCo/sdk/go/logbrew/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	otelmetric "go.opentelemetry.io/otel/metric"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	oteltrace "go.opentelemetry.io/otel/trace"
)

type bridgeEvent struct {
	Type       string         `json:"type"`
	ID         string         `json:"id"`
	Attributes map[string]any `json:"attributes"`
}

func bridgeEvents(t *testing.T, client *logbrew.Client) ([]bridgeEvent, string) {
	t.Helper()
	payload, err := client.PreviewJSON()
	if err != nil {
		t.Fatal(err)
	}
	var batch struct {
		Events []bridgeEvent `json:"events"`
	}
	if err := json.Unmarshal([]byte(payload), &batch); err != nil {
		t.Fatal(err)
	}
	return batch.Events, payload
}

func bridgeClient(t *testing.T) *logbrew.Client {
	t.Helper()
	client, err := logbrew.NewClient(logbrew.Config{APIKey: "LOGBREW_API_KEY", SDKName: "go-otel-test", SDKVersion: "0.1.0", DisableRuntimeContext: true})
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func contextField(event bridgeEvent, path ...string) any {
	var value any = event.Attributes["context"]
	for _, key := range path {
		object, _ := value.(map[string]any)
		value = object[key]
	}
	return value
}

func TestSpanExporterSendsAnIssueForARecordedError(t *testing.T) {
	client := bridgeClient(t)
	exporter, err := logbrewotel.NewSpanExporter(client, logbrewotel.SpanExporterConfig{EventIDPrefix: "checkout_otel"})
	if err != nil {
		t.Fatal(err)
	}
	provider := sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(sdktrace.NewSimpleSpanProcessor(exporter)))
	tracer := provider.Tracer("checkout-api")

	_, span := tracer.Start(context.Background(), "GET /fail/{cartID}", oteltrace.WithAttributes(attribute.String("user.id", "user_123")))
	span.AddEvent("payment authorization started", oteltrace.WithAttributes(attribute.String("card", "private-card")))
	span.RecordError(errors.New("private error text"), oteltrace.WithStackTrace(true))
	span.SetStatus(codes.Error, "private status text")
	span.End()
	_, quiet := tracer.Start(context.Background(), "GET /checkout/{cartID}")
	quiet.End()
	if err := provider.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}

	events, payload := bridgeEvents(t, client)
	if len(events) != 3 || events[0].Type != "span" || events[1].Type != "issue" || events[2].Type != "span" {
		t.Fatalf("want span, issue, span: %s", payload)
	}
	failed, issue := events[0], events[1]
	if contextField(failed, "subject", "id") != "user_123" || contextField(issue, "subject", "id") != "user_123" {
		t.Fatalf("user.id did not reach the span and issue: %s", payload)
	}
	if contextField(events[2], "subject") != nil {
		t.Fatalf("a span without user.id got a user: %s", payload)
	}
	if issue.ID != "checkout_otel_issue_2" || issue.Attributes["title"] != "GET /fail/{cartID} failed" ||
		contextField(issue, "trace", "traceId") != failed.Attributes["traceId"] ||
		contextField(issue, "trace", "spanId") != failed.Attributes["spanId"] {
		t.Fatalf("issue is not tied to its span: %s", payload)
	}
	exception := issue.Attributes["exception"].(map[string]any)
	mechanism := exception["mechanism"].(map[string]any)
	if exception["type"] != "*errors.errorString" || mechanism["type"] != "opentelemetry.record_error" || mechanism["handled"] != true {
		t.Fatalf("unexpected exception %v", exception)
	}
	breadcrumbs, _ := issue.Attributes["breadcrumbs"].([]any)
	if len(breadcrumbs) != 1 || breadcrumbs[0].(map[string]any)["message"] != "payment authorization started" ||
		breadcrumbs[0].(map[string]any)["category"] != "otel.span_event" {
		t.Fatalf("span event did not become a breadcrumb: %v", issue.Attributes["breadcrumbs"])
	}
	found := false
	for _, frame := range issue.Attributes["stackFrames"].([]any) {
		frame := frame.(map[string]any)
		if strings.Contains(frame["filename"].(string), "/") {
			t.Fatalf("frame kept a path: %v", frame)
		}
		found = found || (frame["function"] == "TestSpanExporterSendsAnIssueForARecordedError" && frame["filename"] == "issues_metrics_test.go")
	}
	if !found {
		t.Fatalf("stack frames miss the call site: %v", issue.Attributes["stackFrames"])
	}
	for _, private := range []string{"private-card", "private error text", "private status text"} {
		if strings.Contains(payload, private) {
			t.Fatalf("payload leaked %q: %s", private, payload)
		}
	}
}

func TestMetricExporterMapsDataPointsLikeTheOTLPIntake(t *testing.T) {
	client := bridgeClient(t)
	exporter, err := logbrewotel.NewMetricExporter(client, logbrewotel.MetricExporterConfig{EventIDPrefix: "checkout_otel"})
	if err != nil {
		t.Fatal(err)
	}
	reader := sdkmetric.NewPeriodicReader(exporter)
	provider := sdkmetric.NewMeterProvider(sdkmetric.WithReader(reader))
	meter := provider.Meter("checkout-api")
	ctx := context.Background()
	route := attribute.String("http.route", "/checkout/{cartID}")

	duration, err := meter.Float64Histogram("http.server.request.duration", otelmetric.WithUnit("s"))
	must(t, err)
	duration.Record(ctx, 0.25, otelmetric.WithAttributes(route, attribute.String("url.full", "https://private.example.test")))
	duration.Record(ctx, 0.75, otelmetric.WithAttributes(route, attribute.String("url.full", "https://private.example.test")))
	orders, err := meter.Int64Counter("orders.created")
	must(t, err)
	orders.Add(ctx, 3)
	inFlight, err := meter.Int64UpDownCounter("http.server.active_requests")
	must(t, err)
	inFlight.Add(ctx, -2)
	must(t, provider.Shutdown(ctx))

	events, payload := bridgeEvents(t, client)
	got := map[string]map[string]any{}
	for _, event := range events {
		got[event.Attributes["name"].(string)] = event.Attributes
	}
	for name, want := range map[string][4]any{
		"http.server.request.duration.count": {"counter", 2.0, "1", "delta"},
		"http.server.request.duration.sum":   {"counter", 1.0, "s", "delta"},
		"orders.created":                     {"counter", 3.0, "1", "delta"},
		"http.server.active_requests":        {"gauge", -2.0, "1", "instant"},
	} {
		metric := got[name]
		if metric == nil || metric["kind"] != want[0] || metric["value"] != want[1] || metric["unit"] != want[2] || metric["temporality"] != want[3] {
			t.Fatalf("%s = %v, want %v\n%s", name, metric, want, payload)
		}
	}
	if len(events) != 4 || got["http.server.request.duration.count"]["metadata"].(map[string]any)["httpRoute"] != "/checkout/{cartID}" {
		t.Fatalf("unexpected metric events: %s", payload)
	}
	if strings.Contains(payload, "private.example.test") {
		t.Fatalf("metric kept an attribute outside the allow list: %s", payload)
	}
	if err := exporter.Export(ctx, nil); err == nil {
		t.Fatal("export after shutdown succeeded")
	}
}

func TestNewMetricExporterRequiresAClient(t *testing.T) {
	if _, err := logbrewotel.NewMetricExporter(nil, logbrewotel.MetricExporterConfig{}); err == nil {
		t.Fatal("nil client was accepted")
	}
}

func must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func TestSpanExporterTagsServerSpansWithTheVisitSource(t *testing.T) {
	client := bridgeClient(t)
	exporter, err := logbrewotel.NewSpanExporter(client, logbrewotel.SpanExporterConfig{})
	if err != nil {
		t.Fatal(err)
	}
	provider := sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(sdktrace.NewSimpleSpanProcessor(exporter)))
	tracer := provider.Tracer("checkout-api")
	visit := func(referrer string) []attribute.KeyValue {
		return []attribute.KeyValue{
			attribute.String("server.address", "shop.example.com"),
			attribute.String("url.query", "utm_source=newsletter&utm_medium=email&utm_campaign=spring&session=private-value"),
			attribute.StringSlice("http.request.header.referer", []string{referrer}),
		}
	}
	for _, request := range []struct {
		kind     oteltrace.SpanKind
		referrer string
	}{
		{oteltrace.SpanKindServer, "https://Forum.example.org/thread/42"},
		{oteltrace.SpanKindServer, "https://shop.example.com/pricing"},
		{oteltrace.SpanKindClient, "https://forum.example.org/"},
	} {
		_, span := tracer.Start(context.Background(), "GET /signup", oteltrace.WithSpanKind(request.kind),
			oteltrace.WithAttributes(visit(request.referrer)...))
		if request.referrer == "https://Forum.example.org/thread/42" {
			span.RecordError(errors.New("signup failed"))
		}
		span.End()
	}
	if err := provider.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}

	events, payload := bridgeEvents(t, client)
	campaign := map[string]any{"utm_source": "newsletter", "utm_medium": "email", "utm_campaign": "spring"}
	outside := map[string]any{"utm_source": "newsletter", "utm_medium": "email", "utm_campaign": "spring", "referrer_domain": "forum.example.org"}
	wants := []map[string]any{outside, outside, campaign, nil}
	if len(events) != len(wants) {
		t.Fatalf("want span, issue, span, span: %s", payload)
	}
	for index, event := range events {
		tags, _ := contextField(event, "tags").(map[string]any)
		if len(tags) != len(wants[index]) {
			t.Fatalf("%s %d carries tags %v, want %v", event.Type, index, tags, wants[index])
		}
		for key, value := range wants[index] {
			if tags[key] != value {
				t.Fatalf("%s %d carries tags %v, want %v", event.Type, index, tags, wants[index])
			}
		}
	}
	if strings.Contains(payload, "private-value") || strings.Contains(payload, "thread") {
		t.Fatalf("payload leaked a query value or referrer path: %s", payload)
	}
}
