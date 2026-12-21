package logbrew

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sort"
	"testing"
	"time"
)

type spanTestClock struct{ now time.Time }

func (c *spanTestClock) Now() time.Time          { return c.now }
func (c *spanTestClock) advance(d time.Duration) { c.now = c.now.Add(d) }

type spanTestWindow struct {
	name       string
	start, end time.Time
}

func TestA173MsRequestTraceLasts173MsAndItsSpansSortInRunOrder(t *testing.T) {
	client := sampleClient(t)
	base := time.Date(2026, 6, 2, 10, 0, 0, 0, time.UTC)
	clock := &spanTestClock{now: base}
	transport, err := NewHTTPClientTransport(HTTPClientTransportConfig{
		Client: client,
		Base: roundTripFunc(func(request *http.Request) (*http.Response, error) {
			clock.advance(82 * time.Millisecond)
			return &http.Response{StatusCode: http.StatusOK, Body: http.NoBody, Request: request}, nil
		}),
		Now: clock.Now,
	})
	if err != nil {
		t.Fatal(err)
	}
	handler := mustHTTPServerHandler(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		clock.advance(5 * time.Millisecond)
		outgoing, requestErr := http.NewRequestWithContext(r.Context(), http.MethodGet, "http://inventory.example.test/stock", nil)
		if requestErr != nil {
			t.Fatal(requestErr)
		}
		resp, roundTripErr := transport.RoundTrip(outgoing)
		if roundTripErr != nil {
			t.Fatal(roundTripErr)
		}
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		if _, queryErr := DatabaseOperationWithLogBrewSpan(r.Context(), client, "orders.recent", func(context.Context) (struct{}, error) {
			clock.advance(79 * time.Millisecond)
			return struct{}{}, nil
		}, DatabaseOperationConfig{System: "postgresql", Now: clock.Now}); queryErr != nil {
			t.Fatal(queryErr)
		}
		clock.advance(7 * time.Millisecond)
		w.WriteHeader(http.StatusOK)
	}), HTTPHandlerConfig{Client: client, RouteTemplate: "/orders/:id", Now: clock.Now})

	handler.ServeHTTP(httptest.NewRecorder(), httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/orders/42", nil))

	spans := previewSpanWindows(t, client)
	want := []spanTestWindow{
		{"GET /orders/:id", base, base.Add(173 * time.Millisecond)},
		{"HTTP GET", base.Add(5 * time.Millisecond), base.Add(87 * time.Millisecond)},
		{"database:orders.recent", base.Add(87 * time.Millisecond), base.Add(166 * time.Millisecond)},
	}
	if len(spans) != len(want) {
		t.Fatalf("got %d spans, want %d: %#v", len(spans), len(want), spans)
	}
	for index, span := range spans {
		if span.name != want[index].name || !span.start.Equal(want[index].start) || !span.end.Equal(want[index].end) {
			t.Fatalf("span %d = %s [%s, %s], want %s [%s, %s]", index,
				span.name, span.start.Format(time.RFC3339Nano), span.end.Format(time.RFC3339Nano),
				want[index].name, want[index].start.Format(time.RFC3339Nano), want[index].end.Format(time.RFC3339Nano))
		}
	}
}

// previewSpanWindows returns each queued span's [timestamp, timestamp+durationMs]
// window, sorted by timestamp as LogBrew sorts a trace timeline.
func previewSpanWindows(t *testing.T, client *Client) []spanTestWindow {
	t.Helper()
	payload, err := client.PreviewJSON()
	if err != nil {
		t.Fatal(err)
	}
	var batch struct {
		Events []Event `json:"events"`
	}
	if err := json.Unmarshal([]byte(payload), &batch); err != nil {
		t.Fatal(err)
	}
	var spans []spanTestWindow
	for _, event := range batch.Events {
		if event.Type != "span" {
			continue
		}
		start, parseErr := time.Parse(time.RFC3339Nano, event.Timestamp)
		durationMs, ok := event.Attributes["durationMs"].(float64)
		if parseErr != nil || !ok {
			t.Fatalf("span without a start or duration: %#v", event)
		}
		name, _ := event.Attributes["name"].(string)
		spans = append(spans, spanTestWindow{name, start, start.Add(time.Duration(durationMs * float64(time.Millisecond)))})
	}
	sort.SliceStable(spans, func(i, j int) bool { return spans[i].start.Before(spans[j].start) })
	return spans
}
