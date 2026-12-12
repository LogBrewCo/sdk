package logbrew

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func sentAuthorization(t *testing.T, serverAPIKey string, config Config) string {
	t.Helper()
	t.Setenv(ServerAPIKeyVariable, serverAPIKey)
	client, err := NewClient(config)
	if err != nil {
		t.Fatalf("build client: %v", err)
	}
	if err := client.Log("evt_server_key_001", "2026-11-27T10:00:00Z", LogAttributes{Message: "first event", Level: "info"}); err != nil {
		t.Fatalf("log: %v", err)
	}
	authorizations := make(chan string, 1)
	intake := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		authorizations <- request.Header.Get("authorization")
		writer.WriteHeader(http.StatusAccepted)
	}))
	defer intake.Close()
	transport, err := NewHTTPTransport(HTTPTransportConfig{Endpoint: intake.URL + "/v1/events"})
	if err != nil {
		t.Fatalf("build transport: %v", err)
	}
	response, err := client.Flush(transport)
	if err != nil || response.StatusCode != http.StatusAccepted {
		t.Fatalf("flush = %v, %v, want HTTP 202", response, err)
	}
	return <-authorizations
}

func TestServerAPIKeyResolution(t *testing.T) {
	if got := sentAuthorization(t, " env-server-key\n", Config{}); got != "Bearer env-server-key" {
		t.Fatalf("authorization = %q, want Bearer env-server-key", got)
	}
	if got := sentAuthorization(t, "env-server-key", Config{APIKey: "explicit-key"}); got != "Bearer explicit-key" {
		t.Fatalf("authorization = %q, want Bearer explicit-key", got)
	}

	t.Setenv(ServerAPIKeyVariable, " ")
	_, err := NewClient(Config{})
	var sdkErr *SdkError
	if !errors.As(err, &sdkErr) || sdkErr.Code != "configuration_error" || !strings.Contains(sdkErr.Message, ServerAPIKeyVariable) {
		t.Fatalf("err = %v, want configuration_error naming %s", err, ServerAPIKeyVariable)
	}
}
