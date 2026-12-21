package logbrew_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"runtime/debug"
	"strings"
	"testing"

	logbrew "github.com/LogBrewCo/sdk/go/logbrew"
)

type scopeTestEvent struct {
	Type       string         `json:"type"`
	Attributes map[string]any `json:"attributes"`
}

func scopeTestEvents(t *testing.T, client *logbrew.Client) []scopeTestEvent {
	t.Helper()
	payload, err := client.PreviewJSON()
	if err != nil {
		t.Fatal(err)
	}
	var batch struct {
		Events []scopeTestEvent `json:"events"`
	}
	if err := json.Unmarshal([]byte(payload), &batch); err != nil {
		t.Fatal(err)
	}
	return batch.Events
}

func scopeTestSubject(event scopeTestEvent) any {
	context, _ := event.Attributes["context"].(map[string]any)
	subject, _ := context["subject"].(map[string]any)
	return subject["id"]
}

func scopeTestLogger(t *testing.T, client *logbrew.Client) *slog.Logger {
	t.Helper()
	handler, err := logbrew.NewSlogHandler(logbrew.SlogHandlerConfig{Client: client, Logger: "checkout"})
	if err != nil {
		t.Fatal(err)
	}
	return slog.New(handler)
}

func TestHTTPHandlerIssueCarriesItsRequestUserAndBreadcrumbs(t *testing.T) {
	client := newHTTPTestClient(t)
	logger := scopeTestLogger(t, client)
	panicValue := errors.New("private panic text")
	mux := http.NewServeMux()
	mux.HandleFunc("GET /signed-in", func(_ http.ResponseWriter, r *http.Request) {
		if ok, err := logbrew.SetLogBrewUser(r.Context(), logbrew.TelemetrySubjectContext{ID: "user_123", Kind: "user"}); !ok || err != nil {
			t.Errorf("SetLogBrewUser = %t, %v", ok, err)
		}
		logger.WarnContext(r.Context(), "payment step\nfailing", "card", "private-card")
		panic(panicValue)
	})
	mux.HandleFunc("GET /anonymous", func(_ http.ResponseWriter, _ *http.Request) {
		panic(panicValue)
	})
	handler, err := logbrew.NewHTTPHandler(mux, logbrew.HTTPHandlerConfig{Client: client})
	if err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{"/signed-in", "/anonymous"} {
		assertHTTPTestPanic(t, panicValue, func() {
			handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(context.Background(), http.MethodGet, path, nil))
		})
	}

	var issues, spans []scopeTestEvent
	for _, event := range scopeTestEvents(t, client) {
		switch event.Type {
		case "issue":
			issues = append(issues, event)
		case "span":
			spans = append(spans, event)
		}
	}
	if len(issues) != 2 || len(spans) != 2 {
		t.Fatalf("want 2 issues and 2 spans, got %d and %d", len(issues), len(spans))
	}
	if scopeTestSubject(spans[0]) != "user_123" || scopeTestSubject(issues[0]) != "user_123" {
		t.Fatalf("signed-in request lost its user: span %v issue %v", spans[0].Attributes, issues[0].Attributes)
	}
	if scopeTestSubject(spans[1]) != nil || scopeTestSubject(issues[1]) != nil {
		t.Fatalf("one request's user reached another request: %v", issues[1].Attributes)
	}
	breadcrumbs, _ := issues[0].Attributes["breadcrumbs"].([]any)
	if len(breadcrumbs) != 1 {
		t.Fatalf("want the request's 1 log as a breadcrumb, got %v", issues[0].Attributes["breadcrumbs"])
	}
	breadcrumb := breadcrumbs[0].(map[string]any)
	if breadcrumb["message"] != "payment step failing" || breadcrumb["category"] != "logging" ||
		breadcrumb["level"] != "warning" || breadcrumb["data"].(map[string]any)["logger"] != "checkout" {
		t.Fatalf("unexpected breadcrumb %v", breadcrumb)
	}
	if issues[1].Attributes["breadcrumbs"] != nil {
		t.Fatalf("one request's breadcrumbs reached another request: %v", issues[1].Attributes["breadcrumbs"])
	}
	payload, _ := json.Marshal(issues)
	assertHTTPTestPrivateMarkers(t, string(payload), "private-card", "private panic text")
}

func TestSetLogBrewUserNeedsAScopeAndAnOpaqueUser(t *testing.T) {
	user := logbrew.TelemetrySubjectContext{ID: "user_123", Kind: "user"}
	if ok, err := logbrew.SetLogBrewUser(context.Background(), user); ok || err != nil {
		t.Fatalf("outside a scope: %t, %v", ok, err)
	}
	ctx := logbrew.ContextWithLogBrewScope(context.Background())
	if logbrew.ContextWithLogBrewScope(ctx) != ctx {
		t.Fatal("a nested scope hid the outer one")
	}
	if _, err := logbrew.SetLogBrewUser(ctx, logbrew.TelemetrySubjectContext{ID: "user_123", Kind: "admin"}); err == nil {
		t.Fatal("an unknown kind was accepted")
	}
	if ok, err := logbrew.SetLogBrewUser(ctx, user); !ok || err != nil {
		t.Fatalf("inside a scope: %t, %v", ok, err)
	}
	span := logbrew.SpanAttributesWithUser(ctx, logbrew.SpanAttributes{})
	if span.Context == nil || span.Context.Subject == nil || span.Context.Subject.ID != "user_123" {
		t.Fatalf("span lost the scope user: %#v", span.Context)
	}
}

func TestIssueKeepsTheNewest64Breadcrumbs(t *testing.T) {
	client := newHTTPTestClient(t)
	logger := scopeTestLogger(t, client)
	ctx := logbrew.ContextWithLogBrewScope(context.Background())
	for step := range 70 {
		logger.InfoContext(ctx, fmt.Sprintf("step %d", step))
	}
	logger.InfoContext(ctx, strings.Repeat("x", 600))
	if err := client.IssueContext(ctx, "issue_1", "2026-12-02T10:00:00Z", logbrew.IssueAttributes{Title: "Checkout failed", Level: "error"}); err != nil {
		t.Fatal(err)
	}
	events := scopeTestEvents(t, client)
	issue := events[len(events)-1].Attributes
	breadcrumbs, _ := issue["breadcrumbs"].([]any)
	if len(breadcrumbs) != 64 || issue["breadcrumbsTruncated"] != true {
		t.Fatalf("want 64 breadcrumbs and truncated, got %d and %v", len(breadcrumbs), issue["breadcrumbsTruncated"])
	}
	if first := breadcrumbs[0].(map[string]any)["message"]; first != "step 7" {
		t.Fatalf("oldest kept breadcrumb = %v", first)
	}
	if last := breadcrumbs[63].(map[string]any)["message"].(string); len(last) != 512 {
		t.Fatalf("long message kept %d characters", len(last))
	}
}

func TestIssueStackFramesFromGoStackKeepsStructuredFramesOnly(t *testing.T) {
	frames, truncated := logbrew.IssueStackFramesFromGoStack(string(debug.Stack()))
	if truncated || len(frames) == 0 {
		t.Fatalf("frames=%d truncated=%t", len(frames), truncated)
	}
	found := false
	for _, frame := range frames {
		if strings.ContainsAny(frame.Filename, `/\`) || strings.Contains(frame.Function, "0x") {
			t.Fatalf("frame kept a path or argument values: %#v", frame)
		}
		if frame.Function == "TestIssueStackFramesFromGoStackKeepsStructuredFramesOnly" {
			found = frame.Filename == "scope_test.go" && frame.Line > 1 && frame.Module == "github.com/LogBrewCo/sdk/go/logbrew_test"
		}
	}
	if !found {
		t.Fatalf("the calling test frame is missing: %#v", frames)
	}

	frames, _ = logbrew.IssueStackFramesFromGoStack("goroutine 9 [running]:\n" +
		"main.charge(0x1, {0x2, 0x3})\r\n\tC:\\work\\app\\charge.go:12 +0x1c\r\n" +
		"created by net/http.(*Server).Serve in goroutine 1\n\t/usr/local/go/src/net/http/server.go:3454 +0x3d8\n")
	if len(frames) != 2 || frames[0].Filename != "charge.go" || frames[0].Line != 12 || frames[0].Function != "charge" ||
		*frames[0].InApp != true || frames[1].Function != "(*Server).Serve" || frames[1].Module != "net/http" {
		t.Fatalf("unexpected frames: %#v", frames)
	}

	frames, truncated = logbrew.IssueStackFramesFromGoStack(strings.Repeat("main.step()\n\t/app/main.go:1\n", 40))
	if len(frames) != 32 || !truncated {
		t.Fatalf("frames=%d truncated=%t", len(frames), truncated)
	}
}
