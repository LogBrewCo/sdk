package logbrewotel

import (
	"strings"
	"time"
	"unicode"

	"github.com/LogBrewCo/sdk/go/logbrew"
	"go.opentelemetry.io/otel/attribute"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
)

const (
	exceptionEventName   = "exception"
	maxBreadcrumbs       = 64
	maxBreadcrumbMessage = 512
	maxExceptionType     = 256
)

// userAttributeKeys name the opaque user ID: the current OpenTelemetry key
// first, then the deprecated one.
var userAttributeKeys = []attribute.Key{"user.id", "enduser.id"}

// spanIssue turns the last exception event that RecordError added to a span
// into one issue. The other events before it become breadcrumbs. The exception
// message is left out, the same as the core SDK's error issues.
func spanIssue(span sdktrace.ReadOnlySpan, spanAttributes logbrew.SpanAttributes) (logbrew.IssueAttributes, bool) {
	events := span.Events()
	last := -1
	for index, event := range events {
		if event.Name == exceptionEventName {
			last = index
		}
	}
	if last < 0 {
		return logbrew.IssueAttributes{}, false
	}
	exceptionType, stack := "error", ""
	for _, attr := range events[last].Attributes {
		switch attr.Key {
		case "exception.type":
			if value := boundedText(attr.Value.AsString(), maxExceptionType); value != "" && !strings.ContainsAny(value, "?#") {
				exceptionType = value
			}
		case "exception.stacktrace":
			stack = attr.Value.AsString()
		}
	}
	frames, _ := logbrew.IssueStackFramesFromGoStack(stack)
	breadcrumbs := spanBreadcrumbs(events[:last])
	sampled := span.SpanContext().IsSampled()
	telemetryContext := &logbrew.TelemetryContext{
		SchemaVersion: 1,
		Trace: &logbrew.TelemetryTraceContext{
			TraceID:      spanAttributes.TraceID,
			SpanID:       spanAttributes.SpanID,
			ParentSpanID: spanAttributes.ParentSpanID,
			Sampled:      &sampled,
		},
	}
	if spanAttributes.Context != nil {
		telemetryContext.Subject = spanAttributes.Context.Subject
	}
	return logbrew.IssueAttributes{
		Title: span.Name() + " failed",
		Level: "error",
		Exception: &logbrew.IssueException{
			Type:      exceptionType,
			Mechanism: &logbrew.IssueExceptionMechanism{Type: "opentelemetry.record_error", Handled: true},
		},
		StackFrames:          frames,
		Breadcrumbs:          breadcrumbs,
		BreadcrumbsTruncated: len(events[:last]) > len(breadcrumbs),
		Metadata:             spanAttributes.Metadata,
		Context:              telemetryContext,
	}, true
}

// spanBreadcrumbs keeps the name and time of the newest span events. Event
// attributes stay out, since apps put request values in them.
func spanBreadcrumbs(events []sdktrace.Event) []logbrew.IssueBreadcrumb {
	var breadcrumbs []logbrew.IssueBreadcrumb
	for _, event := range events[max(len(events)-maxBreadcrumbs, 0):] {
		message := boundedText(event.Name, maxBreadcrumbMessage)
		if message == "" || event.Time.IsZero() {
			continue
		}
		breadcrumbs = append(breadcrumbs, logbrew.IssueBreadcrumb{
			Timestamp: event.Time.UTC().Format(time.RFC3339Nano),
			Type:      "default",
			Category:  "otel.span_event",
			Message:   message,
		})
	}
	return breadcrumbs
}

func spanUser(attributes []attribute.KeyValue) *logbrew.TelemetrySubjectContext {
	for _, key := range userAttributeKeys {
		for _, attr := range attributes {
			if attr.Key != key || attr.Value.Type() != attribute.STRING {
				continue
			}
			subject := &logbrew.TelemetrySubjectContext{ID: strings.TrimSpace(attr.Value.AsString()), Kind: "user"}
			if _, err := logbrew.ValidateTelemetryContext(&logbrew.TelemetryContext{SchemaVersion: 1, Subject: subject}); err == nil {
				return subject
			}
		}
	}
	return nil
}

// boundedText replaces control characters with spaces and keeps at most
// maximum characters.
func boundedText(value string, maximum int) string {
	cleaned := strings.TrimSpace(strings.Map(func(character rune) rune {
		if unicode.IsControl(character) || character == unicode.ReplacementChar {
			return ' '
		}
		return character
	}, value))
	if runes := []rune(cleaned); len(runes) > maximum {
		cleaned = strings.TrimSpace(string(runes[:maximum]))
	}
	return cleaned
}
