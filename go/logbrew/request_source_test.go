package logbrew_test

import (
	"context"
	"encoding/json"
	"maps"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	logbrew "github.com/LogBrewCo/sdk/go/logbrew"
)

func TestHTTPHandlerTagsRequestEventsWithTheVisitSourceOnly(t *testing.T) {
	client := newHTTPTestClient(t)
	logger := scopeTestLogger(t, client)
	handler, err := logbrew.NewHTTPHandler(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		logger.InfoContext(r.Context(), "signup started")
	}), logbrew.HTTPHandlerConfig{Client: client})
	if err != nil {
		t.Fatal(err)
	}
	long := strings.Repeat("a", 101)
	for _, visit := range [][2]string{
		{"/signup?utm_source=newsletter&utm_medium=email&utm_campaign=spring&session=private-value", "https://Forum.example.org/thread/42"},
		{"/signup?utm_source=" + long, "http://example.com/pricing"},
		{"/signup", "https://" + long + ".example.org/"},
	} {
		request := httptest.NewRequestWithContext(context.Background(), http.MethodGet, visit[0], nil)
		request.Header.Set("Referer", visit[1])
		handler.ServeHTTP(httptest.NewRecorder(), request)
	}

	want := map[string]string{"utm_source": "newsletter", "utm_medium": "email", "utm_campaign": "spring", "referrer_domain": "forum.example.org"}
	var tagged []map[string]string
	for _, event := range scopeTestEvents(t, client) {
		context, _ := event.Attributes["context"].(map[string]any)
		tags, _ := context["tags"].(map[string]any)
		got := map[string]string{}
		for key, value := range tags {
			got[key], _ = value.(string)
		}
		if len(got) > 0 {
			tagged = append(tagged, got)
		}
		if len(got) > 0 && !maps.Equal(got, want) {
			t.Fatalf("%s carries tags %v, want %v", event.Type, got, want)
		}
	}
	if len(tagged) != 2 {
		t.Fatalf("want the log and span of the campaign request tagged, got %d tagged events", len(tagged))
	}
	payload, _ := json.Marshal(scopeTestEvents(t, client))
	assertHTTPTestPrivateMarkers(t, string(payload), "private-value", "thread")
}
