package logbrew

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestParseRetryAfterRequiresOneRFCValueAndClamps(t *testing.T) {
	now := time.Date(2026, 7, 16, 10, 0, 0, 0, time.UTC)
	maximum := 5 * time.Second
	tests := []struct {
		name        string
		values      []string
		wantPresent bool
		wantValid   bool
		wantDelay   time.Duration
		wantClamped bool
	}{
		{name: "absent"},
		{name: "delta", values: []string{"3"}, wantPresent: true, wantValid: true, wantDelay: 3 * time.Second},
		{name: "zero_delta", values: []string{"0"}, wantPresent: true, wantValid: true},
		{name: "delta_ows", values: []string{"\t4 "}, wantPresent: true, wantValid: true, wantDelay: 4 * time.Second},
		{name: "delta_clamped", values: []string{"999999999999999999999999999999"}, wantPresent: true, wantValid: true, wantDelay: maximum, wantClamped: true},
		{name: "imf_fixdate", values: []string{now.Add(2 * time.Second).Format(http.TimeFormat)}, wantPresent: true, wantValid: true, wantDelay: 2 * time.Second},
		{name: "imf_fixdate_clamped", values: []string{now.Add(time.Minute).Format(http.TimeFormat)}, wantPresent: true, wantValid: true, wantDelay: maximum, wantClamped: true},
		{name: "duplicate", values: []string{"1", "2"}, wantPresent: true},
		{name: "comma_joined_delta", values: []string{"1, 2"}, wantPresent: true},
		{name: "malformed", values: []string{"later"}, wantPresent: true},
		{name: "negative", values: []string{"-1"}, wantPresent: true},
		{name: "fractional", values: []string{"1.5"}, wantPresent: true},
		{name: "past_date", values: []string{now.Add(-time.Second).Format(http.TimeFormat)}, wantPresent: true},
		{name: "legacy_rfc850_date", values: []string{"Sunday, 06-Nov-94 08:49:37 GMT"}, wantPresent: true},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got := parseRetryAfter(test.values, now, maximum)
			if got.present != test.wantPresent || got.valid != test.wantValid || got.delay != test.wantDelay || got.clamped != test.wantClamped {
				t.Fatalf("unexpected directive: %#v", got)
			}
		})
	}
}

type retryAfterTestResponse struct {
	status    int
	directive retryAfterDirective
}

type retryAfterTestTransport struct {
	mu        sync.Mutex
	responses []retryAfterTestResponse
	bodies    [][]byte
	sent      chan struct{}
	block     <-chan struct{}
}

func newRetryAfterTestTransport(responses ...retryAfterTestResponse) *retryAfterTestTransport {
	return &retryAfterTestTransport{
		responses: append([]retryAfterTestResponse(nil), responses...),
		sent:      make(chan struct{}, 16),
	}
}

func (t *retryAfterTestTransport) Send(apiKey string, body []byte) (*TransportResponse, error) {
	response, _, err := t.sendWithRetryAfter(apiKey, body, defaultRetryMaxDelay)
	return response, err
}

func (t *retryAfterTestTransport) sendWithRetryAfter(_ string, body []byte, _ time.Duration) (*TransportResponse, retryAfterDirective, error) {
	t.mu.Lock()
	response := retryAfterTestResponse{status: http.StatusAccepted}
	if len(t.responses) > 0 {
		response = t.responses[0]
		t.responses = t.responses[1:]
	}
	t.bodies = append(t.bodies, append([]byte(nil), body...))
	t.mu.Unlock()
	t.sent <- struct{}{}
	if t.block != nil {
		<-t.block
	}
	return &TransportResponse{StatusCode: response.status, Attempts: 1}, response.directive, nil
}

func (t *retryAfterTestTransport) waitForSend(testingT *testing.T) {
	testingT.Helper()
	select {
	case <-t.sent:
	case <-time.After(time.Second):
		testingT.Fatal("timed out waiting for transport send")
	}
}

func (t *retryAfterTestTransport) bodiesSnapshot() [][]byte {
	t.mu.Lock()
	defer t.mu.Unlock()
	bodies := make([][]byte, len(t.bodies))
	for index := range t.bodies {
		bodies[index] = append([]byte(nil), t.bodies[index]...)
	}
	return bodies
}

func TestAutomaticDeliveryRetryAfterBackoffSelection(t *testing.T) {
	fullJitter := func(delay time.Duration) time.Duration { return delay }
	halfJitter := func(delay time.Duration) time.Duration { return delay / 2 }

	cases := []struct {
		name               string
		directive          retryAfterDirective
		retryBaseDelay     time.Duration
		retryMaxDelay      time.Duration
		jitter             func(time.Duration) time.Duration
		guardWait          time.Duration
		queueLater         bool
		wantSource         string
		wantOutcome        string
		wantDelayMillis    uint64
		wantServerBackoffs uint64
		wantClientBackoffs uint64
		wantInvalidBackoff uint64
	}{
		{
			name:               "honored_server_delay",
			directive:          retryAfterDirective{present: true, valid: true, delay: 30 * time.Millisecond},
			retryBaseDelay:     5 * time.Millisecond,
			retryMaxDelay:      50 * time.Millisecond,
			jitter:             fullJitter,
			guardWait:          10 * time.Millisecond,
			queueLater:         true,
			wantSource:         DeliveryBackoffSourceServer,
			wantOutcome:        DeliveryBackoffOutcomeHonored,
			wantDelayMillis:    30,
			wantServerBackoffs: 1,
		},
		{
			name:               "malformed_client_fallback",
			directive:          retryAfterDirective{present: true},
			retryBaseDelay:     20 * time.Millisecond,
			retryMaxDelay:      20 * time.Millisecond,
			jitter:             halfJitter,
			guardWait:          5 * time.Millisecond,
			wantSource:         DeliveryBackoffSourceClient,
			wantOutcome:        DeliveryBackoffOutcomeFallback,
			wantDelayMillis:    10,
			wantClientBackoffs: 1,
			wantInvalidBackoff: 1,
		},
		{
			name:               "clamped_server_delay",
			directive:          retryAfterDirective{present: true, valid: true, delay: 20 * time.Millisecond, clamped: true},
			retryBaseDelay:     5 * time.Millisecond,
			retryMaxDelay:      20 * time.Millisecond,
			jitter:             fullJitter,
			wantSource:         DeliveryBackoffSourceServer,
			wantOutcome:        DeliveryBackoffOutcomeClamped,
			wantDelayMillis:    20,
			wantServerBackoffs: 1,
		},
		{
			name:               "below_client_backoff_floor",
			directive:          retryAfterDirective{present: true, valid: true, delay: time.Millisecond},
			retryBaseDelay:     20 * time.Millisecond,
			retryMaxDelay:      20 * time.Millisecond,
			jitter:             fullJitter,
			guardWait:          5 * time.Millisecond,
			wantSource:         DeliveryBackoffSourceClient,
			wantOutcome:        DeliveryBackoffOutcomeFallback,
			wantDelayMillis:    20,
			wantClientBackoffs: 1,
		},
	}

	for _, current := range cases {
		t.Run(current.name, func(t *testing.T) {
			t.Parallel()
			responses := []retryAfterTestResponse{
				{status: http.StatusServiceUnavailable, directive: current.directive},
				{status: http.StatusAccepted},
			}
			if current.queueLater {
				responses = append(responses, retryAfterTestResponse{status: http.StatusAccepted})
			}
			transport := newRetryAfterTestTransport(responses...)
			client := newLifecycleClient(t, &AutomaticDeliveryConfig{
				Transport:      transport,
				FlushInterval:  time.Hour,
				FlushThreshold: 1,
				RetryBaseDelay: current.retryBaseDelay,
				RetryMaxDelay:  current.retryMaxDelay,
			})
			client.automatic.jitter = current.jitter
			queueLifecycleLog(t, client, "evt_retry_after_"+current.name)
			transport.waitForSend(t)

			if current.guardWait > 0 {
				select {
				case <-transport.sent:
					t.Fatal("retry bypassed the expected delay")
				case <-time.After(current.guardWait):
				}
			}
			if current.queueLater {
				queueLifecycleLog(t, client, "evt_server_retry_later")
			}
			transport.waitForSend(t)
			if current.queueLater {
				transport.waitForSend(t)
			}
			waitForPendingEvents(t, client, 0)

			if current.queueLater {
				bodies := transport.bodiesSnapshot()
				if len(bodies) != 3 || !bytes.Equal(bodies[0], bodies[1]) {
					t.Fatalf("failed prefix changed across server-directed retry: %d", len(bodies))
				}
				if bytes.Contains(bodies[1], []byte("evt_server_retry_later")) || !bytes.Contains(bodies[2], []byte("evt_server_retry_later")) {
					t.Fatal("later capture was not retained behind the frozen failed prefix")
				}
			}
			health := client.DeliveryHealth()
			if health.BackoffSource != current.wantSource ||
				health.BackoffOutcome != current.wantOutcome ||
				health.BackoffDelayMillis != current.wantDelayMillis ||
				health.ServerBackoffs != current.wantServerBackoffs ||
				health.ClientBackoffs != current.wantClientBackoffs ||
				health.InvalidServerBackoffs != current.wantInvalidBackoff {
				t.Fatalf("unexpected backoff health: %#v", health)
			}
		})
	}
}

func TestRetryAfterDoesNotOverrideUsageLimitExceededPause(t *testing.T) {
	transport := newRetryAfterTestTransport(
		retryAfterTestResponse{status: http.StatusTooManyRequests, directive: retryAfterDirective{present: true, valid: true, delay: time.Millisecond, code: rateLimitCodeExhausted}},
		retryAfterTestResponse{status: http.StatusAccepted},
	)
	client := newLifecycleClient(t, &AutomaticDeliveryConfig{
		Transport: transport, FlushInterval: time.Hour, FlushThreshold: 1,
	})
	queueLifecycleLog(t, client, "evt_quota_retry_after")
	transport.waitForSend(t)
	waitForState(t, client, DeliveryStatePaused)
	select {
	case <-transport.sent:
		t.Fatal("Retry-After bypassed the terminal quota pause")
	case <-time.After(20 * time.Millisecond):
	}
	health := client.DeliveryHealth()
	if health.LastOutcome != DeliveryOutcomeQuotaPause || health.RetrySchedules != 0 || health.ServerBackoffs != 0 {
		t.Fatalf("unexpected quota health: %#v", health)
	}
}

func TestResumeInvalidatesStaleServerResponseAndTimer(t *testing.T) {
	release := make(chan struct{})
	transport := newRetryAfterTestTransport(
		retryAfterTestResponse{status: http.StatusServiceUnavailable, directive: retryAfterDirective{present: true, valid: true, delay: time.Hour}},
		retryAfterTestResponse{status: http.StatusAccepted},
	)
	transport.block = release
	client := newLifecycleClient(t, &AutomaticDeliveryConfig{
		Transport:      transport,
		FlushInterval:  time.Hour,
		FlushThreshold: 1,
		RetryBaseDelay: 10 * time.Millisecond,
		RetryMaxDelay:  time.Hour,
	})
	queueLifecycleLog(t, client, "evt_stale_retry_after")
	transport.waitForSend(t)
	if err := client.ResumeDelivery(); err != nil {
		t.Fatal(err)
	}
	close(release)
	transport.waitForSend(t)
	waitForPendingEvents(t, client, 0)

	health := client.DeliveryHealth()
	if health.State != DeliveryStateRunning || health.ServerBackoffs != 0 || health.BackoffSource != DeliveryBackoffSourceNone {
		t.Fatalf("stale response overwrote recovery state: %#v", health)
	}
}

func TestResumeCancelsAlreadyScheduledServerDelay(t *testing.T) {
	transport := newRetryAfterTestTransport(
		retryAfterTestResponse{status: http.StatusServiceUnavailable, directive: retryAfterDirective{present: true, valid: true, delay: time.Hour}},
		retryAfterTestResponse{status: http.StatusAccepted},
	)
	client := newLifecycleClient(t, &AutomaticDeliveryConfig{
		Transport:      transport,
		FlushInterval:  time.Hour,
		FlushThreshold: 1,
		RetryBaseDelay: 10 * time.Millisecond,
		RetryMaxDelay:  time.Hour,
	})
	queueLifecycleLog(t, client, "evt_cancel_retry_timer")
	transport.waitForSend(t)
	waitForBackoffSource(t, client, DeliveryBackoffSourceServer)
	if err := client.ResumeDelivery(); err != nil {
		t.Fatal(err)
	}
	transport.waitForSend(t)
	waitForPendingEvents(t, client, 0)
	select {
	case <-transport.sent:
		t.Fatal("stale server timer sent after explicit recovery succeeded")
	case <-time.After(20 * time.Millisecond):
	}
}

func waitForBackoffSource(t *testing.T, client *Client, expected string) {
	t.Helper()
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		if client.DeliveryHealth().BackoffSource == expected {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("timed out waiting for backoff source %q: %#v", expected, client.DeliveryHealth())
}

func TestRateLimitedResponsesWaitBoundedTimeThenResendSamePrefix(t *testing.T) {
	for _, test := range []struct {
		name      string
		directive retryAfterDirective
		source    string
		outcome   string
	}{
		{name: "retry_after_raised_to_one_second", directive: retryAfterDirective{present: true, valid: true, delay: time.Millisecond}, source: DeliveryBackoffSourceServer, outcome: DeliveryBackoffOutcomeClamped},
		{name: "rate_limited_code_without_retry_after", directive: retryAfterDirective{code: rateLimitCodeLimited}, source: DeliveryBackoffSourceClient, outcome: DeliveryBackoffOutcomeScheduled},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			transport := newRetryAfterTestTransport(
				retryAfterTestResponse{status: http.StatusTooManyRequests, directive: test.directive},
				retryAfterTestResponse{status: http.StatusAccepted},
				retryAfterTestResponse{status: http.StatusAccepted},
			)
			client := newLifecycleClient(t, &AutomaticDeliveryConfig{
				Transport: transport, FlushInterval: time.Hour, FlushThreshold: 1,
				RetryBaseDelay: 5 * time.Millisecond, RetryMaxDelay: 50 * time.Millisecond,
			})
			client.automatic.jitter = func(time.Duration) time.Duration { return 0 }
			queueLifecycleLog(t, client, "evt_rate_limited_prefix")
			transport.waitForSend(t)

			queueLifecycleLog(t, client, "evt_rate_limited_later")
			select {
			case <-transport.sent:
				t.Fatal("rate-limited batch was resent before the wait ended")
			case <-time.After(900 * time.Millisecond):
			}
			health := client.DeliveryHealth()
			if health.State != DeliveryStateRunning || health.BackoffDelayMillis != 1000 || health.BackoffSource != test.source || health.BackoffOutcome != test.outcome {
				t.Fatalf("unexpected rate-limit health: %#v", health)
			}
			transport.waitForSend(t)
			transport.waitForSend(t)
			waitForPendingEvents(t, client, 0)
			bodies := transport.bodiesSnapshot()
			if len(bodies) != 3 || !bytes.Equal(bodies[0], bodies[1]) || !bytes.Contains(bodies[2], []byte("evt_rate_limited_later")) {
				t.Fatalf("rate-limited prefix was not resent unchanged: %d", len(bodies))
			}
		})
	}

	t.Run("jitter_and_hour_ceiling", func(t *testing.T) {
		t.Parallel()
		full := func(delay time.Duration) time.Duration { return delay }
		for _, test := range []struct {
			delay      time.Duration
			wantMillis uint64
		}{
			{delay: 0, wantMillis: 1100},
			{delay: 20 * time.Second, wantMillis: 22000},
			{delay: 2 * time.Hour, wantMillis: 3600000},
		} {
			transport := newRetryAfterTestTransport(
				retryAfterTestResponse{status: http.StatusTooManyRequests, directive: retryAfterDirective{present: true, valid: true, delay: test.delay}},
				retryAfterTestResponse{status: http.StatusAccepted},
			)
			client := newLifecycleClient(t, &AutomaticDeliveryConfig{
				Transport: transport, FlushInterval: time.Hour, FlushThreshold: 1,
				RetryBaseDelay: 5 * time.Millisecond, RetryMaxDelay: 50 * time.Millisecond,
			})
			client.automatic.jitter = full
			queueLifecycleLog(t, client, "evt_rate_limit_bounds")
			transport.waitForSend(t)
			waitForBackoffSource(t, client, DeliveryBackoffSourceServer)
			if got := client.DeliveryHealth().BackoffDelayMillis; got != test.wantMillis {
				t.Fatalf("delay %v scheduled %d ms, want %d ms", test.delay, got, test.wantMillis)
			}
			if err := client.ResumeDelivery(); err != nil {
				t.Fatal(err)
			}
			transport.waitForSend(t)
			waitForPendingEvents(t, client, 0)
		}
	})
}

func TestHTTPTransportReadsRetryAfterAndBoundedCodeFrom429(t *testing.T) {
	now := time.Now()
	for _, test := range []struct {
		name        string
		status      int
		retryAfters []string
		body        string
		wantPresent bool
		wantValid   bool
		wantMin     time.Duration
		wantMax     time.Duration
		wantCode    string
	}{
		{name: "seconds_and_rate_limited", status: http.StatusTooManyRequests, retryAfters: []string{"30"}, body: `{"code":"rate_limited"}`, wantPresent: true, wantValid: true, wantMin: 30 * time.Second, wantMax: 30 * time.Second, wantCode: rateLimitCodeLimited},
		{name: "seconds_capped_at_one_hour", status: http.StatusTooManyRequests, retryAfters: []string{"86400"}, wantPresent: true, wantValid: true, wantMin: time.Hour, wantMax: time.Hour},
		{name: "future_GMT_date", status: http.StatusTooManyRequests, retryAfters: []string{now.Add(2 * time.Minute).UTC().Format(http.TimeFormat)}, wantPresent: true, wantValid: true, wantMin: 100 * time.Second, wantMax: 2 * time.Minute},
		{name: "past_GMT_date_is_zero", status: http.StatusTooManyRequests, retryAfters: []string{"Wed, 21 Oct 2015 07:28:00 GMT"}, wantPresent: true, wantValid: true},
		{name: "usage_limit_exceeded", status: http.StatusTooManyRequests, retryAfters: []string{"soon"}, body: `{"code":"usage_limit_exceeded"}`, wantPresent: true, wantCode: rateLimitCodeExhausted},
		{name: "oversized_body", status: http.StatusTooManyRequests, body: `{"code":"rate_limited","pad":"` + strings.Repeat("x", 5000) + `"}`},
		{name: "unknown_code", status: http.StatusTooManyRequests, body: `{"code":"private detail"}`},
		{name: "duplicate_503_retry_after", status: http.StatusServiceUnavailable, retryAfters: []string{"1", "2"}, wantPresent: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(response http.ResponseWriter, _ *http.Request) {
				for _, value := range test.retryAfters {
					response.Header().Add("Retry-After", value)
				}
				response.WriteHeader(test.status)
				_, _ = response.Write([]byte(test.body))
			}))
			defer server.Close()
			transport, err := NewHTTPTransport(HTTPTransportConfig{Endpoint: server.URL, Client: server.Client()})
			if err != nil {
				t.Fatal(err)
			}
			response, directive, err := transport.sendWithRetryAfter("LOGBREW_API_KEY", []byte(`{"events":[]}`), time.Second)
			if err != nil {
				t.Fatal(err)
			}
			if response.StatusCode != test.status || directive.present != test.wantPresent || directive.valid != test.wantValid || directive.delay < test.wantMin || directive.delay > test.wantMax || directive.code != test.wantCode {
				t.Fatalf("unexpected response=%#v directive=%#v", response, directive)
			}
		})
	}
}
