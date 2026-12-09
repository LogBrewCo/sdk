package logbrew_test

import (
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
)

type noIdleCloseTransport struct{}

func (noIdleCloseTransport) RoundTrip(*http.Request) (*http.Response, error) {
	return nil, io.ErrClosedPipe
}

func TestHTTPClientCloseIdleConnectionsClosesRealIdleConnection(t *testing.T) {
	t.Parallel()

	closed := make(chan struct{}, 1)
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusNoContent)
	}))
	server.Config.ConnState = func(_ net.Conn, state http.ConnState) {
		if state == http.StateClosed {
			select {
			case closed <- struct{}{}:
			default:
			}
		}
	}
	server.Start()
	t.Cleanup(server.Close)
	client := newHTTPTestClient(t)
	transport := newHTTPTestTransport(t, client, newHTTPTestBase(t), false)
	doer := newHTTPTestDoer(transport)
	response := doHTTPTestRequest(t, doer, newHTTPTestRequest(t.Context(), t, server.URL))

	err := response.Body.Close()
	if err != nil {
		t.Fatal(err)
	}

	doer.CloseIdleConnections()
	doer.CloseIdleConnections()
	waitHTTPTestSignal(t, closed)

	noIdle := newHTTPTestTransport(t, client, noIdleCloseTransport{}, false)
	newHTTPTestDoer(noIdle).CloseIdleConnections()

	if client.PendingEvents() != 0 {
		t.Fatal("closing idle connections created a span without a parent")
	}
}
