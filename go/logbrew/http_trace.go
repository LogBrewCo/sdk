package logbrew

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"sync/atomic"
	"time"
)

// HTTPHandlerConfig configures dependency-free net/http request telemetry.
type HTTPHandlerConfig struct {
	Client               *Client
	RouteTemplate        string
	CaptureRequestMetric bool
	EventIDPrefix        string
	Metadata             map[string]any
	SpanIDFactory        func() string
	Now                  func() time.Time
	OnError              func(error)
}

// HTTPHandlerOption adds explicit behavior without changing the stable
// HTTPHandlerConfig layout.
type HTTPHandlerOption interface {
	applyHTTPHandlerOption(*httpHandlerOptions)
}

type httpHandlerOptionFunc func(*httpHandlerOptions)

func (option httpHandlerOptionFunc) applyHTTPHandlerOption(options *httpHandlerOptions) {
	option(options)
}

type httpHandlerOptions struct {
	captureServerErrorIssue bool
}

// WithHTTPServerErrorIssues adds one generic correlated issue for ordinary
// 5xx responses. Panics always add a generic issue before being re-panicked.
func WithHTTPServerErrorIssues() HTTPHandlerOption {
	return httpHandlerOptionFunc(func(options *httpHandlerOptions) {
		options.captureServerErrorIssue = true
	})
}

// NewHTTPHandler wraps an app-owned net/http handler with privacy-safe request
// span telemetry and request-local trace context.
func NewHTTPHandler(next http.Handler, config HTTPHandlerConfig) (http.Handler, error) {
	return newHTTPHandler(next, config, nil)
}

// NewHTTPHandlerWithOptions wraps an app-owned handler with explicit additive
// behavior while preserving the stable HTTPHandlerConfig layout.
func NewHTTPHandlerWithOptions(
	next http.Handler,
	config HTTPHandlerConfig,
	options ...HTTPHandlerOption,
) (http.Handler, error) {
	return newHTTPHandler(next, config, options)
}

func newHTTPHandler(
	next http.Handler,
	config HTTPHandlerConfig,
	options []HTTPHandlerOption,
) (http.Handler, error) {
	if next == nil {
		return nil, &SdkError{Code: "configuration_error", Message: "HTTP handler must be non-nil"}
	}
	if config.Client == nil {
		return nil, &SdkError{Code: "configuration_error", Message: "HTTP handler client must be non-nil"}
	}
	prefix := config.EventIDPrefix
	if prefix == "" {
		prefix = "go_http"
	}
	now := config.Now
	if now == nil {
		now = time.Now
	}
	config.Metadata = safeOperationMetadata(config.Metadata)
	if strings.TrimSpace(config.RouteTemplate) != "" {
		config.RouteTemplate = safeHTTPRoutePattern(config.RouteTemplate)
	}
	appliedOptions := httpHandlerOptions{}
	for _, option := range options {
		if option == nil {
			return nil, &SdkError{Code: "configuration_error", Message: "HTTP handler option must be non-nil"}
		}
		option.applyHTTPHandlerOption(&appliedOptions)
	}
	handler := &httpTraceHandler{
		next:                    next,
		config:                  config,
		captureServerErrorIssue: appliedOptions.captureServerErrorIssue,
		prefix:                  prefix,
		now:                     now,
	}
	return handler, nil
}

// NewHTTPHandlerFunc wraps an app-owned net/http handler function.
func NewHTTPHandlerFunc(next http.HandlerFunc, config HTTPHandlerConfig) (http.Handler, error) {
	if next == nil {
		return nil, &SdkError{Code: "configuration_error", Message: "HTTP handler must be non-nil"}
	}
	return NewHTTPHandler(http.HandlerFunc(next), config)
}

// NewHTTPHandlerFuncWithOptions wraps an app-owned handler function with
// explicit additive behavior.
func NewHTTPHandlerFuncWithOptions(
	next http.HandlerFunc,
	config HTTPHandlerConfig,
	options ...HTTPHandlerOption,
) (http.Handler, error) {
	if next == nil {
		return nil, &SdkError{Code: "configuration_error", Message: "HTTP handler must be non-nil"}
	}
	return NewHTTPHandlerWithOptions(http.HandlerFunc(next), config, options...)
}

type httpTraceHandler struct {
	next                    http.Handler
	config                  HTTPHandlerConfig
	captureServerErrorIssue bool
	prefix                  string
	now                     func() time.Time
	counter                 atomic.Uint64
}

type httpTraceOwnerContextKey struct{}

func (h *httpTraceHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Context().Value(httpTraceOwnerContextKey{}) != nil {
		h.next.ServeHTTP(w, r)
		return
	}
	start, trace, traceErr := h.initializeRequestTelemetry(r)
	if traceErr != nil {
		h.report(traceErr)
	}
	if trace.TraceID == "" {
		h.next.ServeHTTP(w, r)
		return
	}

	recorder := newStatusRecordingResponseWriter(w)
	wrappedWriter := wrapStatusRecordingResponseWriter(w, recorder)
	requestContext := ContextWithLogBrewScope(context.WithValue(r.Context(), httpTraceOwnerContextKey{}, struct{}{}))
	requestWithTrace := r.WithContext(ContextWithLogBrewTrace(requestContext, trace))
	SetLogBrewRequestSource(requestContext, r)
	defer func() {
		if recovered := recover(); recovered != nil {
			panicType := httpServerPanicType(recovered)
			h.captureRequestTelemetrySafely(
				requestWithTrace,
				trace,
				start,
				recorder.StatusForPanic(),
				map[string]any{"panic": true, "panicType": panicType},
				recovered,
				panicType,
				CaptureIssueStackFrames(),
			)
			panic(recovered)
		}
	}()
	h.next.ServeHTTP(wrappedWriter, requestWithTrace)

	h.captureRequestTelemetrySafely(requestWithTrace, trace, start, recorder.Status(), nil, nil, "", nil)
}

func (h *httpTraceHandler) initializeRequestTelemetry(r *http.Request) (
	start time.Time,
	trace TraceContext,
	err error,
) {
	defer func() {
		if recover() != nil {
			start = time.Time{}
			trace = TraceContext{}
			err = &SdkError{Code: httpCaptureErrorCode, Message: "HTTP request telemetry skipped"}
		}
	}()

	start = h.now()
	trace, err = h.requestTrace(r)

	return start, trace, err
}

func (h *httpTraceHandler) captureRequestTelemetrySafely(
	request *http.Request,
	trace TraceContext,
	start time.Time,
	statusCode int,
	extraMetadata map[string]any,
	panicValue any,
	panicType string,
	panicFrames []IssueStackFrame,
) {
	defer func() {
		if recover() != nil {
			h.report(&SdkError{Code: httpCaptureErrorCode, Message: "HTTP request telemetry skipped"})
		}
	}()

	h.captureRequestTelemetry(request, trace, start, statusCode, extraMetadata, panicValue, panicType, panicFrames)
}

func (h *httpTraceHandler) captureRequestTelemetry(
	request *http.Request,
	trace TraceContext,
	start time.Time,
	statusCode int,
	extraMetadata map[string]any,
	panicValue any,
	panicType string,
	panicFrames []IssueStackFrame,
) {
	panicked := panicType != ""
	finished := h.now()
	durationMs := float64(finished.Sub(start).Microseconds()) / 1000
	if durationMs < 0 {
		durationMs = 0
	}
	method := safeHTTPServerMethod(request.Method)
	routeTemplate := h.routeTemplate(request)
	metadata := mergeMetadata(safeOperationMetadata(h.config.Metadata), map[string]any{
		"method":        method,
		"routeTemplate": routeTemplate,
		"sampled":       trace.Sampled,
		"statusCode":    statusCode,
	})
	metadata = mergeMetadata(metadata, extraMetadata)
	spanStatus := httpServerSpanStatus(request.Context(), statusCode, panicked, metadata)

	span, err := SpanAttributesFromTraceContext(TraceContextSpanInput{
		Trace:      trace,
		Name:       fmt.Sprintf("%s %s", method, routeTemplate),
		Status:     spanStatus,
		DurationMs: &durationMs,
		Metadata:   metadata,
	})
	if err != nil {
		h.report(err)
		return
	}
	if err := h.config.Client.Span(h.eventID("span"), start.UTC().Format(time.RFC3339Nano), SpanAttributesWithUser(request.Context(), span)); err != nil {
		h.report(err)
	}

	timestamp := finished.UTC().Format(time.RFC3339Nano)
	h.captureRequestIssue(request, statusCode, metadata, timestamp, panicValue, panicType, panicFrames)
	h.captureRequestMetric(request.Context(), trace, metadata, timestamp, durationMs)
}

func httpServerSpanStatus(ctx context.Context, statusCode int, panicked bool, metadata map[string]any) string {
	status := spanStatusFromHTTPStatus(statusCode)

	requestErr := ctx.Err()
	if errors.Is(requestErr, context.Canceled) || errors.Is(requestErr, context.DeadlineExceeded) {
		metadata["errorType"] = classifyHTTPClientError(requestErr)
		if errors.Is(requestErr, context.Canceled) {
			metadata["cancelled"] = true
		}

		status = httpErrorOutcome
	}

	if panicked {
		status = httpErrorOutcome
	}

	return status
}

func (h *httpTraceHandler) captureRequestIssue(
	request *http.Request,
	statusCode int,
	metadata map[string]any,
	timestamp string,
	panicValue any,
	panicType string,
	panicFrames []IssueStackFrame,
) {
	panicked := panicType != ""
	if !panicked && (statusCode < http.StatusInternalServerError || !h.captureServerErrorIssue) {
		return
	}

	issueAttributes := IssueAttributes{
		Title:    "HTTP server error response",
		Level:    httpErrorOutcome,
		Metadata: metadata,
	}

	if panicked {
		panicAttributes, panicErr := IssueAttributesFromPanic(
			panicValue, "HTTP server panic", "net_http.middleware", false, panicFrames,
		)
		if panicErr != nil {
			h.report(panicErr)
		} else {
			issueAttributes = panicAttributes
		}

		issueAttributes.Metadata = metadata
	}

	issue := IssueAttributesWithTrace(request.Context(), issueAttributes)
	if err := h.config.Client.Issue(h.eventID("issue"), timestamp, issue); err != nil {
		h.report(err)
	}
}

func (h *httpTraceHandler) captureRequestMetric(
	ctx context.Context,
	trace TraceContext,
	metadata map[string]any,
	timestamp string,
	durationMs float64,
) {
	if !h.config.CaptureRequestMetric {
		return
	}

	metricMetadata := mergeMetadata(metadata, trace.Metadata())

	metric := MetricAttributesWithTrace(ctx, MetricAttributes{
		Name:        "http.server.duration",
		Description: "Duration of one completed server request.",
		Kind:        "histogram",
		Value:       durationMs,
		Unit:        "ms",
		Temporality: "delta",
		Metadata:    metricMetadata,
	})
	if err := h.config.Client.Metric(h.eventID("metric"), timestamp, metric); err != nil {
		h.report(err)
	}
}

func httpServerPanicType(recovered any) string {
	switch typed := recovered.(type) {
	case error:
		return safeGoExceptionType(typed)
	case string:
		return "string"
	default:
		return "other"
	}
}

func panicMetadata(recovered any) map[string]any {
	metadata := map[string]any{"panic": true}
	if recovered != nil {
		metadata["panicType"] = reflect.TypeOf(recovered).String()
	}
	return metadata
}

func (h *httpTraceHandler) requestTrace(r *http.Request) (TraceContext, error) {
	spanID, err := operationSpanID(h.config.SpanIDFactory)
	if err != nil {
		return TraceContext{}, err
	}
	traceparents := r.Header.Values("traceparent")
	if len(traceparents) == 0 {
		return operationChildTraceWithSpanID(r.Context(), spanID)
	}
	if len(traceparents) == 1 {
		if parent, ok := strictHTTPTraceparent(traceparents[0]); ok {
			return TraceContext{
				TraceID:      parent.TraceID,
				SpanID:       spanID,
				ParentSpanID: parent.ParentSpanID,
				TraceFlags:   parent.TraceFlags,
				Sampled:      parent.Sampled,
			}, nil
		}
	}
	fallback, fallbackErr := NewTraceContext(TraceContextInput{SpanID: spanID})
	if fallbackErr != nil {
		return TraceContext{}, fallbackErr
	}

	return fallback, &SdkError{Code: httpCaptureErrorCode, Message: "HTTP traceparent skipped"}
}

func strictHTTPTraceparent(value string) (TraceparentContext, bool) {
	if len(value) < 55 || strings.TrimSpace(value) != value || strings.Contains(value, ",") ||
		value[2] != '-' || value[35] != '-' || value[52] != '-' {
		return TraceparentContext{}, false
	}
	base := value[:55]
	if !isLowerHexASCII(base[0:2]) ||
		!isLowerHexASCII(base[3:35]) ||
		!isLowerHexASCII(base[36:52]) ||
		!isLowerHexASCII(base[53:55]) {
		return TraceparentContext{}, false
	}
	if base[0:2] == "00" {
		if len(value) != len(base) {
			return TraceparentContext{}, false
		}
	} else if len(value) > len(base) {
		if value[len(base)] != '-' || len(value) == len(base)+1 {
			return TraceparentContext{}, false
		}
		for _, char := range value[len(base)+1:] {
			if char <= ' ' || char > '~' || char == ',' {
				return TraceparentContext{}, false
			}
		}
	}
	parsed, err := ParseTraceparent(base)
	return parsed, err == nil
}

func isLowerHexASCII(value string) bool {
	for _, char := range value {
		if (char < '0' || char > '9') && (char < 'a' || char > 'f') {
			return false
		}
	}
	return true
}

func (h *httpTraceHandler) routeTemplate(r *http.Request) string {
	if h.config.RouteTemplate != "" {
		return h.config.RouteTemplate
	}
	return safeHTTPRoutePattern(r.Pattern)
}

func (h *httpTraceHandler) eventID(kind string) string {
	return fmt.Sprintf("%s_%s_%d", h.prefix, kind, h.counter.Add(1))
}

func (h *httpTraceHandler) report(err error) {
	if err != nil && h.config.OnError != nil {
		func() {
			defer func() {
				_ = recover()
			}()
			h.config.OnError(err)
		}()
	}
}

func safeHTTPServerMethod(method string) string {
	switch strings.ToUpper(strings.TrimSpace(method)) {
	case http.MethodConnect, http.MethodDelete, http.MethodGet, http.MethodHead,
		http.MethodOptions, http.MethodPatch, http.MethodPost, http.MethodPut, http.MethodTrace:
		return strings.ToUpper(strings.TrimSpace(method))
	default:
		return "OTHER"
	}
}

func safeHTTPRoutePattern(pattern string) string {
	sanitized := sanitizeRouteTemplate(pattern)
	if strings.HasPrefix(sanitized, "/") {
		return sanitized
	}
	if slash := strings.Index(sanitized, "/"); slash >= 0 {
		return sanitizeRouteTemplate(sanitized[slash:])
	}
	return "/"
}

func spanStatusFromHTTPStatus(statusCode int) string {
	if statusCode >= 500 {
		return httpErrorOutcome
	}

	return "ok"
}
