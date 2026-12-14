package logbrew

import (
	"encoding/json"
	"fmt"
	"math/rand"
	"net/http"
	"time"
)

const (
	defaultFlushInterval  = time.Second
	defaultFlushThreshold = 100
	defaultRetryBaseDelay = 100 * time.Millisecond
	defaultRetryMaxDelay  = 5 * time.Second
	maxPauseProbeDelay    = 5 * time.Minute
)

const (
	DeliveryStateManual         = "manual"
	DeliveryStateRunning        = "running"
	DeliveryStatePaused         = "paused"
	DeliveryStateShuttingDown   = "shutting_down"
	DeliveryStateShutdownFailed = "shutdown_failed"
	DeliveryStateShutdown       = "shutdown"
)

const (
	DeliveryOutcomeNone                = "none"
	DeliveryOutcomeAccepted            = "accepted"
	DeliveryOutcomeRetryableFailure    = "retryable_failure"
	DeliveryOutcomeAuthenticationPause = "authentication_paused"
	DeliveryOutcomeQuotaPause          = "quota_paused"
	DeliveryOutcomeNonRetryablePause   = "nonretryable_paused"
	DeliveryOutcomePersistencePause    = "persistence_paused"
	DeliveryOutcomeShutdownFailed      = "shutdown_failed"
)

// deliveryState is the client's one lifecycle and delivery state. Each paused
// state carries its reason, so a pause without a reason, or a pause after
// shutdown starts, cannot be represented.
type deliveryState uint8

const (
	stateManual deliveryState = iota
	stateRunning
	statePausedAuthentication
	statePausedQuota
	statePausedNonRetryable
	statePausedPersistence
	stateShuttingDown
	stateShutdownFailed
	stateShutdown
)

func (s deliveryState) name() string {
	switch s {
	case stateManual:
		return DeliveryStateManual
	case stateRunning:
		return DeliveryStateRunning
	case stateShuttingDown:
		return DeliveryStateShuttingDown
	case stateShutdownFailed:
		return DeliveryStateShutdownFailed
	case stateShutdown:
		return DeliveryStateShutdown
	default:
		return DeliveryStatePaused
	}
}

// pauseOutcome is the fixed outcome for a paused state, or "" for any other.
func (s deliveryState) pauseOutcome() string {
	switch s {
	case statePausedAuthentication:
		return DeliveryOutcomeAuthenticationPause
	case statePausedQuota:
		return DeliveryOutcomeQuotaPause
	case statePausedNonRetryable:
		return DeliveryOutcomeNonRetryablePause
	case statePausedPersistence:
		return DeliveryOutcomePersistencePause
	default:
		return ""
	}
}

func (s deliveryState) paused() bool {
	return s.pauseOutcome() != ""
}

// probes reports whether a paused state resends on a probe timer. A
// persistence pause waits for ResumeDelivery, because sending could lose or
// repeat durable data.
func (s deliveryState) probes() bool {
	return s.paused() && s != statePausedPersistence
}

func (s deliveryState) acceptsEvents() bool {
	return s == stateManual || s == stateRunning || s.paused()
}

// acceptsFlush also lets a failed shutdown flush again or retry.
func (s deliveryState) acceptsFlush() bool {
	return s.acceptsEvents() || s == stateShutdownFailed
}

// workerPhase is the automatic delivery goroutine's lifecycle. Stopping an
// idle worker closes done, so done always closes once the worker stops.
type workerPhase uint8

const (
	workerIdle workerPhase = iota
	workerRunning
	workerStopped
)

// AutomaticDeliveryConfig configures client-owned delivery through one
// transport. NewClient remains fully manual; NewAutomaticClient opts in.
type AutomaticDeliveryConfig struct {
	Transport      Transport
	FlushInterval  time.Duration
	FlushThreshold int
	RetryBaseDelay time.Duration
	RetryMaxDelay  time.Duration
}

// DeliveryHealth is a fixed, content-free snapshot of local delivery state.
type DeliveryHealth struct {
	State          string `json:"state"`
	PendingEvents  int    `json:"pendingEvents"`
	DroppedEvents  int    `json:"droppedEvents"`
	InFlight       bool   `json:"inFlight"`
	WakePending    bool   `json:"wakePending"`
	LastOutcome    string `json:"lastOutcome"`
	Flushes        uint64 `json:"flushes"`
	Attempts       uint64 `json:"attempts"`
	AcceptedEvents uint64 `json:"acceptedEvents"`
	FailedFlushes  uint64 `json:"failedFlushes"`
	RetrySchedules uint64 `json:"retrySchedules"`
	// BackoffSource and BackoffOutcome use the fixed DeliveryBackoff vocabulary.
	BackoffSource  string `json:"backoffSource"`
	BackoffOutcome string `json:"backoffOutcome"`
	// BackoffDelayMillis is the bounded delay selected for the latest retry.
	BackoffDelayMillis    uint64 `json:"backoffDelayMillis"`
	ServerBackoffs        uint64 `json:"serverBackoffs"`
	ClientBackoffs        uint64 `json:"clientBackoffs"`
	InvalidServerBackoffs uint64 `json:"invalidServerBackoffs"`
}

type automaticDelivery struct {
	transport      Transport
	flushInterval  time.Duration
	flushThreshold int
	retryBaseDelay time.Duration
	retryMaxDelay  time.Duration
	wake           chan struct{}
	stop           chan struct{}
	done           chan struct{}
	jitter         func(time.Duration) time.Duration
	worker         workerPhase
	generation     uint64
}

type deliveryHealthState struct {
	inFlight              bool
	wakePending           bool
	lastOutcome           string
	flushes               uint64
	attempts              uint64
	acceptedEvents        uint64
	failedFlushes         uint64
	retrySchedules        uint64
	backoffSource         string
	backoffOutcome        string
	backoffDelayMillis    uint64
	serverBackoffs        uint64
	clientBackoffs        uint64
	invalidServerBackoffs uint64
}

type flushResult struct {
	attempts    int
	retryable   bool
	rateLimited bool
	pause       deliveryState
	retryAfter  retryAfterDirective
	generation  uint64
	stale       bool
}

func configureAutomaticDelivery(config *AutomaticDeliveryConfig, maxQueueSize int) (*automaticDelivery, error) {
	if config == nil {
		return nil, nil
	}
	if config.Transport == nil {
		return nil, &SdkError{Code: "configuration_error", Message: "automatic delivery transport must be configured"}
	}
	if config.FlushInterval < 0 || config.FlushThreshold < 0 || config.RetryBaseDelay < 0 || config.RetryMaxDelay < 0 {
		return nil, &SdkError{Code: "configuration_error", Message: "automatic delivery durations and threshold must be non-negative"}
	}
	interval := config.FlushInterval
	if interval == 0 {
		interval = defaultFlushInterval
	}
	threshold := config.FlushThreshold
	if threshold == 0 {
		threshold = min(defaultFlushThreshold, maxQueueSize)
	}
	if threshold > maxQueueSize {
		return nil, &SdkError{Code: "configuration_error", Message: "automatic delivery threshold must not exceed max queue size"}
	}
	baseDelay := config.RetryBaseDelay
	if baseDelay == 0 {
		baseDelay = defaultRetryBaseDelay
	}
	maxDelay := config.RetryMaxDelay
	if maxDelay == 0 {
		maxDelay = defaultRetryMaxDelay
	}
	if maxDelay < baseDelay {
		return nil, &SdkError{Code: "configuration_error", Message: "automatic delivery max retry delay must not be less than base retry delay"}
	}
	return &automaticDelivery{
		transport:      config.Transport,
		flushInterval:  interval,
		flushThreshold: threshold,
		retryBaseDelay: baseDelay,
		retryMaxDelay:  maxDelay,
		wake:           make(chan struct{}, 1),
		stop:           make(chan struct{}),
		done:           make(chan struct{}),
		jitter:         equalJitter,
	}, nil
}

// DeliveryHealth returns a fixed local snapshot with no event content,
// identifiers, keys, endpoint data, headers, or raw transport errors.
func (c *Client) DeliveryHealth() DeliveryHealth {
	c.mu.Lock()
	defer c.mu.Unlock()
	return DeliveryHealth{
		State:                 c.state.name(),
		PendingEvents:         len(c.events),
		DroppedEvents:         c.droppedEvents,
		InFlight:              c.health.inFlight,
		WakePending:           c.health.wakePending,
		LastOutcome:           c.health.lastOutcome,
		Flushes:               c.health.flushes,
		Attempts:              c.health.attempts,
		AcceptedEvents:        c.health.acceptedEvents,
		FailedFlushes:         c.health.failedFlushes,
		RetrySchedules:        c.health.retrySchedules,
		BackoffSource:         c.health.backoffSource,
		BackoffOutcome:        c.health.backoffOutcome,
		BackoffDelayMillis:    c.health.backoffDelayMillis,
		ServerBackoffs:        c.health.serverBackoffs,
		ClientBackoffs:        c.health.clientBackoffs,
		InvalidServerBackoffs: c.health.invalidServerBackoffs,
	}
}

// ResumeDelivery resumes a paused automatically managed client at once,
// without waiting for its next probe.
func (c *Client) ResumeDelivery() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.automatic == nil {
		return &SdkError{Code: "configuration_error", Message: "automatic delivery is not configured"}
	}
	if !c.state.acceptsEvents() {
		return &SdkError{Code: "shutdown_error", Message: "client is already shut down"}
	}
	if c.persistent != nil {
		if err := c.persistent.ensureUsable(); err != nil {
			return err
		}
	}
	c.automatic.generation++
	c.state = stateRunning
	c.health.lastOutcome = DeliveryOutcomeNone
	c.health.backoffSource = DeliveryBackoffSourceNone
	c.health.backoffOutcome = DeliveryBackoffOutcomeNone
	c.health.backoffDelayMillis = 0
	if len(c.events) > 0 {
		c.startAutomaticLocked()
		c.signalAutomaticLocked()
	}
	return nil
}

// Flush sends queued events through a transport while preserving retry
// semantics. It freezes one snapshot, and a nil transport uses an owned
// automatic transport when configured.
func (c *Client) Flush(transport Transport) (*TransportResponse, error) {
	c.mu.Lock()
	if !c.state.acceptsFlush() {
		c.mu.Unlock()
		return nil, &SdkError{Code: "shutdown_error", Message: "client is already shut down"}
	}
	transport = c.resolveTransportLocked(transport)
	c.mu.Unlock()
	response, _, err := c.flushSnapshot(transport)
	return response, err
}

// Shutdown flushes queued events, then marks the client closed so later writes
// fail. It first stops automatic scheduling, and a nil transport uses the owned
// automatic transport when configured.
func (c *Client) Shutdown(transport Transport) (*TransportResponse, error) {
	c.mu.Lock()
	if !c.state.acceptsFlush() {
		c.mu.Unlock()
		return nil, &SdkError{Code: "shutdown_error", Message: "client is already shut down"}
	}
	wasAutomatic := c.automatic != nil
	if c.automatic != nil {
		c.automatic.generation++
	}
	c.state = stateShuttingDown
	transport = c.resolveTransportLocked(transport)
	c.stopAutomaticLocked()
	c.mu.Unlock()

	if wasAutomatic {
		<-c.automatic.done
	}
	response, _, err := c.flushSnapshot(transport)
	err = c.finishShutdown(err, wasAutomatic)
	return response, err
}

func (c *Client) finishShutdown(err error, wasAutomatic bool) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.saveUnreportedLocked(true)
	if err == nil {
		if c.persistent != nil {
			if closeErr := c.persistent.close(); closeErr != nil {
				c.state = stateShutdownFailed
				c.health.lastOutcome = DeliveryOutcomeShutdownFailed
				return closeErr
			}
		}
		c.state = stateShutdown
		return nil
	}
	if wasAutomatic {
		c.state = stateShutdownFailed
		c.health.lastOutcome = DeliveryOutcomeShutdownFailed
		return err
	}
	c.state = stateManual
	return err
}

func (c *Client) resolveTransportLocked(transport Transport) Transport {
	if transport == nil && c.automatic != nil {
		return c.automatic.transport
	}
	return transport
}

func (c *Client) startAutomaticLocked() {
	if c.automatic == nil || c.automatic.worker != workerIdle {
		return
	}
	c.automatic.worker = workerRunning
	go c.deliveryLoop()
}

func (c *Client) signalAutomaticLocked() {
	if c.automatic == nil || c.state != stateRunning || c.health.wakePending {
		return
	}
	c.health.wakePending = true
	select {
	case c.automatic.wake <- struct{}{}:
	default:
	}
}

func (c *Client) stopAutomaticLocked() {
	if c.automatic == nil || c.automatic.worker == workerStopped {
		return
	}
	if c.automatic.worker == workerIdle {
		close(c.automatic.done)
	}
	c.automatic.worker = workerStopped
	c.health.wakePending = false
	close(c.automatic.stop)
}

// pauseLocked records why delivery paused and enters that paused state from
// running or another pause. Shutdown states keep their own state.
func (c *Client) pauseLocked(pause deliveryState) {
	c.health.lastOutcome = pause.pauseOutcome()
	c.health.wakePending = false
	if c.state == stateRunning || c.state.paused() {
		c.state = pause
	}
}

func (c *Client) deliveryLoop() {
	defer close(c.automatic.done)
	timer := time.NewTimer(c.automatic.flushInterval)
	defer timer.Stop()
	retryStreak := uint64(0)
	pauseProbes := 0
	c.mu.Lock()
	generation := c.automatic.generation
	c.mu.Unlock()

	for {
		c.mu.Lock()
		paused := c.state.paused()
		probing := c.state.probes()
		c.mu.Unlock()
		if paused {
			stopTimer(timer)
			if probing {
				pauseProbes++
				timer.Reset(c.automatic.jitter(pauseProbeCeiling(c.automatic.retryMaxDelay, pauseProbes)))
			}
			select {
			case <-c.automatic.stop:
				return
			case <-c.automatic.wake:
				c.mu.Lock()
				c.health.wakePending = false
				generation = c.automatic.generation
				c.mu.Unlock()
				retryStreak = 0
				pauseProbes = 0
				probing = false
			case <-timer.C:
			}
		} else {
			select {
			case <-c.automatic.stop:
				return
			case <-c.automatic.wake:
				c.mu.Lock()
				currentGeneration := c.automatic.generation
				if currentGeneration != generation {
					generation = currentGeneration
					retryStreak = 0
					c.health.wakePending = false
					c.mu.Unlock()
					break
				}
				if retryStreak > 0 {
					c.health.wakePending = true
					c.mu.Unlock()
					continue
				}
				c.health.wakePending = false
				c.mu.Unlock()
			case <-timer.C:
				c.mu.Lock()
				if c.automatic.generation != generation {
					generation = c.automatic.generation
					retryStreak = 0
					c.mu.Unlock()
					continue
				}
				c.health.wakePending = false
				c.mu.Unlock()
			}
		}

		c.mu.Lock()
		stopped := c.automatic.worker == workerStopped
		paused = c.state.paused()
		probing = probing && c.state.probes()
		c.mu.Unlock()
		if stopped {
			return
		}
		if paused && !probing {
			continue
		}
		_, result, err := c.flushSnapshot(c.automatic.transport)
		if result.stale {
			retryStreak = 0
			resetTimer(timer, c.automatic.flushInterval)
			continue
		}
		c.mu.Lock()
		paused = c.state.paused()
		if paused && probing && c.state.probes() && err == nil {
			paused = false
			c.state = stateRunning
			if len(c.events) >= c.automatic.flushThreshold {
				c.signalAutomaticLocked()
			}
		}
		c.mu.Unlock()
		if paused {
			continue
		}
		pauseProbes = 0
		delay := c.automatic.flushInterval
		if result.retryable {
			retryStreak++
			var scheduled bool
			delay, scheduled = c.scheduleRetryDelay(result, retryStreak)
			if !scheduled {
				resetTimer(timer, c.automatic.flushInterval)
				continue
			}
			generation = result.generation
		} else {
			retryStreak = 0
		}
		resetTimer(timer, delay)
	}
}

func (c *Client) scheduleRetryDelay(result flushResult, retryStreak uint64) (time.Duration, bool) {
	delay := c.automatic.retryBaseDelay
	for current := uint64(1); current < retryStreak && delay < c.automatic.retryMaxDelay; current++ {
		if delay > c.automatic.retryMaxDelay/2 {
			delay = c.automatic.retryMaxDelay
			break
		}
		delay *= 2
	}
	if delay > c.automatic.retryMaxDelay {
		delay = c.automatic.retryMaxDelay
	}
	clientDelay := c.automatic.jitter(delay)
	selected, source, outcome := selectBackoff(clientDelay, result.retryAfter)
	if result.rateLimited {
		selected, source, outcome = clientDelay, DeliveryBackoffSourceClient, DeliveryBackoffOutcomeScheduled
		if result.retryAfter.valid {
			selected, source, outcome = result.retryAfter.delay, DeliveryBackoffSourceServer, DeliveryBackoffOutcomeHonored
			if result.retryAfter.clamped || selected < minRateLimitWait {
				outcome = DeliveryBackoffOutcomeClamped
			}
		}
		selected = rateLimitDelay(selected, c.automatic.jitter)
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	if c.automatic == nil || c.state != stateRunning || c.automatic.generation != result.generation {
		return 0, false
	}
	c.health.retrySchedules = incrementCounter(c.health.retrySchedules)
	c.health.backoffSource = source
	c.health.backoffOutcome = outcome
	c.health.backoffDelayMillis = durationMillis(selected)
	if source == DeliveryBackoffSourceServer {
		c.health.serverBackoffs = incrementCounter(c.health.serverBackoffs)
	} else {
		c.health.clientBackoffs = incrementCounter(c.health.clientBackoffs)
	}
	if result.retryAfter.present && !result.retryAfter.valid {
		c.health.invalidServerBackoffs = incrementCounter(c.health.invalidServerBackoffs)
	}
	return selected, true
}

// pauseProbeCeiling doubles from maxDelay with each failed probe up to five minutes, or up to
// maxDelay when it is longer.
func pauseProbeCeiling(maxDelay time.Duration, failures int) time.Duration {
	limit := max(maxDelay, maxPauseProbeDelay)
	delay := maxDelay
	for current := 1; current < failures && delay < limit; current++ {
		delay = min(delay*2, limit)
	}
	return delay
}

func equalJitter(delay time.Duration) time.Duration {
	half := delay / 2
	if half == 0 {
		return delay
	}
	return half + time.Duration(rand.Int63n(int64(half)+1))
}

func stopTimer(timer *time.Timer) {
	if !timer.Stop() {
		select {
		case <-timer.C:
		default:
		}
	}
}

func resetTimer(timer *time.Timer, delay time.Duration) {
	stopTimer(timer)
	timer.Reset(delay)
}

func (c *Client) flushSnapshot(transport Transport) (*TransportResponse, flushResult, error) {
	c.flushMu.Lock()
	defer c.flushMu.Unlock()

	c.mu.Lock()
	generation := uint64(0)
	if c.automatic != nil {
		generation = c.automatic.generation
	}
	if c.persistent != nil {
		if err := c.persistent.ensureUsable(); err != nil {
			c.mu.Unlock()
			return nil, flushResult{generation: generation}, err
		}
	}
	if c.pendingAccepted {
		if err := c.acceptPendingLocked(); err != nil {
			result := flushResult{generation: generation}
			c.persistenceFailedLocked(&result, err)
			c.mu.Unlock()
			return nil, result, err
		}
	}
	if len(c.events) == 0 {
		c.mu.Unlock()
		return &TransportResponse{StatusCode: http.StatusNoContent, Attempts: 0}, flushResult{generation: generation}, nil
	}
	if transport == nil {
		c.mu.Unlock()
		return nil, flushResult{generation: generation}, &SdkError{Code: "configuration_error", Message: "transport must be configured"}
	}
	body := c.pendingBody
	if body == nil {
		prefixLength := len(c.events)
		var err error
		batch := eventBatch{SDK: c.sdk, Events: c.events[:prefixLength], ClientReport: c.freezeClientReportLocked()}
		body, err = json.MarshalIndent(batch, "", "  ")
		if err != nil {
			c.mu.Unlock()
			return nil, flushResult{generation: generation}, &SdkError{Code: "serialization_error", Message: err.Error()}
		}
		if c.persistent != nil {
			if err := c.persistent.retainPending(body, prefixLength, c.unreportedDrops); err != nil {
				result := flushResult{generation: generation}
				c.persistenceFailedLocked(&result, err)
				c.mu.Unlock()
				return nil, result, err
			}
		}
		// The in-flight prefix stays fixed, so a crash report never evicts an event being sent.
		c.pendingBody = body
		c.pendingPrefix = prefixLength
	}
	c.health.inFlight = true
	c.health.flushes++
	c.mu.Unlock()

	response, result, sendErr := c.sendBody(transport, body)

	c.mu.Lock()
	result.generation = generation
	result.stale = c.automatic != nil && c.automatic.generation != generation
	c.health.inFlight = false
	c.health.attempts += uint64(result.attempts)
	if sendErr == nil {
		if err := c.acceptPendingLocked(); err != nil {
			c.persistenceFailedLocked(&result, err)
			c.mu.Unlock()
			return response, result, err
		}
		if !result.stale {
			c.health.lastOutcome = DeliveryOutcomeAccepted
		}
		if c.automatic != nil && len(c.events) >= c.automatic.flushThreshold {
			c.signalAutomaticLocked()
		}
	} else {
		c.health.failedFlushes++
		// A failed probe keeps the pause reason in lastOutcome.
		if !result.stale && !c.state.paused() {
			c.health.lastOutcome = DeliveryOutcomeRetryableFailure
		}
		if !result.stale && result.pause.paused() && c.automatic != nil {
			c.pauseLocked(result.pause)
			select {
			case <-c.automatic.wake:
			default:
			}
		}
	}
	c.mu.Unlock()
	return response, result, sendErr
}

// acceptPendingLocked removes the accepted pending prefix, durably first when
// persistent. If that save fails with a retryable error, the prefix stays
// pending and marked accepted, so the next flush saves it without resending.
func (c *Client) acceptPendingLocked() error {
	prefixLength := c.pendingPrefix
	if c.persistent != nil {
		if err := c.persistent.acknowledge(prefixLength, c.unreportedDrops); err != nil {
			c.pendingAccepted = persistenceRetryable(err)
			return err
		}
	}
	remaining := copy(c.events, c.events[prefixLength:])
	clear(c.events[remaining:])
	c.events = c.events[:remaining]
	c.pendingBody = nil
	c.pendingPrefix = 0
	c.pendingAccepted = false
	// Drops recorded while this body was in flight wait under a new report ID.
	c.pendingReport = nil
	c.health.acceptedEvents += uint64(prefixLength)
	return nil
}

// persistenceFailedLocked records a failed save. A retryable failure leaves
// the store consistent, so delivery retries it; any other failure pauses
// delivery until ResumeDelivery, because sending could lose or repeat data.
func (c *Client) persistenceFailedLocked(result *flushResult, err error) {
	c.health.failedFlushes++
	if persistenceRetryable(err) {
		result.retryable = true
		if !result.stale {
			c.health.lastOutcome = DeliveryOutcomeRetryableFailure
		}
		return
	}
	c.pauseLocked(statePausedPersistence)
	result.retryable = false
	result.pause = statePausedPersistence
}

func (c *Client) sendBody(transport Transport, body []byte) (*TransportResponse, flushResult, error) {
	maxAttempts := c.maxRetries + 1
	result := flushResult{}
	for attempts := 1; attempts <= maxAttempts; attempts++ {
		result.attempts = attempts
		requestBody := append([]byte(nil), body...)
		response, directive, sendErr := c.sendTransport(transport, requestBody)
		if sendErr != nil {
			var transportErr *TransportError
			if !AsTransportError(sendErr, &transportErr) {
				result.pause = statePausedNonRetryable
				return nil, result, sendErr
			}
			result.retryable = transportErr.Retryable
			if transportErr.Retryable && attempts < maxAttempts {
				continue
			}
			if !transportErr.Retryable {
				result.pause = statePausedNonRetryable
			}
			return nil, result, &SdkError{Code: transportErr.Code, Message: transportErr.Message}
		}
		if response == nil {
			result.pause = statePausedNonRetryable
			return nil, result, &SdkError{Code: "transport_error", Message: "transport returned no response"}
		}
		statusCode := response.StatusCode
		switch {
		case statusCode >= 200 && statusCode < 300:
			return &TransportResponse{StatusCode: statusCode, Attempts: attempts}, result, nil
		case statusCode == http.StatusUnauthorized || statusCode == http.StatusForbidden:
			result.pause = statePausedAuthentication
			return nil, result, &SdkError{Code: "unauthenticated", Message: "transport rejected the API key"}
		case statusCode == http.StatusTooManyRequests && directive.code != rateLimitCodeExhausted &&
			(directive.valid || directive.code == rateLimitCodeLimited):
			result.retryable = true
			result.rateLimited = true
			result.retryAfter = directive
			return nil, result, &SdkError{Code: "quota_exceeded", Message: "transport rate limited delivery"}
		case statusCode == http.StatusPaymentRequired || statusCode == http.StatusTooManyRequests:
			result.pause = statePausedQuota
			return nil, result, &SdkError{Code: "quota_exceeded", Message: "transport paused delivery for quota"}
		case statusCode == http.StatusRequestTimeout || statusCode >= 500:
			result.retryable = true
			result.retryAfter = directive
			if directive.present {
				return nil, result, &SdkError{Code: "transport_error", Message: fmt.Sprintf("unexpected transport status %d", statusCode)}
			}
			if attempts < maxAttempts {
				continue
			}
			return nil, result, &SdkError{Code: "transport_error", Message: fmt.Sprintf("unexpected transport status %d", statusCode)}
		default:
			result.pause = statePausedNonRetryable
			return nil, result, &SdkError{Code: "transport_error", Message: fmt.Sprintf("unexpected transport status %d", statusCode)}
		}
	}
	return nil, result, &SdkError{Code: "transport_error", Message: "exhausted retries"}
}

func (c *Client) sendTransport(transport Transport, body []byte) (*TransportResponse, retryAfterDirective, error) {
	if c.automatic != nil {
		if retryTransport, ok := transport.(retryAfterTransport); ok {
			return retryTransport.sendWithRetryAfter(c.apiKey, body, c.automatic.retryMaxDelay)
		}
	}
	response, err := transport.Send(c.apiKey, body)
	return response, retryAfterDirective{}, err
}
