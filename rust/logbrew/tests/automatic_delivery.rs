//! Integration tests for automatic delivery.
#![cfg(test)]
extern crate alloc;
use alloc::collections::VecDeque;
use alloc::sync::Arc;
use core::time::Duration;
use logbrew::{
    AutomaticDeliveryConfig, DeliveryOutcome, DeliveryPauseReason, LogBrewClient, LogEvent,
    Transport, TransportError, TransportResponse,
};
use std::collections::HashSet;
use std::sync::{Condvar, Mutex, PoisonError, mpsc};
use std::thread;
use std::time::Instant;

const TIMESTAMP: &str = "2026-06-02T10:00:00Z";

#[derive(Clone)]
struct SharedTransport {
    state: Arc<(Mutex<TransportState>, Condvar)>,
}

struct TransportState {
    scripted: VecDeque<Result<TransportResponse, TransportError>>,
    bodies: Vec<Vec<u8>>,
    worker_threads: HashSet<thread::ThreadId>,
    block_next: bool,
    released: bool,
}

impl SharedTransport {
    fn always_accept() -> Self {
        Self::scripted(Vec::new())
    }

    fn block_next(&self) {
        self.state.0.lock().unwrap().block_next = true;
    }

    fn bodies(&self) -> Vec<Vec<u8>> {
        self.state.0.lock().unwrap().bodies.clone()
    }

    fn release(&self) {
        let mut state = self.state.0.lock().unwrap();
        state.released = true;
        drop(state);
        self.state.1.notify_all();
    }

    fn responses(results: Vec<Result<TransportResponse, TransportError>>) -> Self {
        Self {
            state: Arc::new((
                Mutex::new(TransportState {
                    scripted: results.into(),
                    bodies: Vec::new(),
                    worker_threads: HashSet::new(),
                    block_next: false,
                    released: false,
                }),
                Condvar::new(),
            )),
        }
    }

    fn scripted(results: Vec<Result<u16, TransportError>>) -> Self {
        Self::responses(
            results
                .into_iter()
                .map(|result| result.map(TransportResponse::new))
                .collect(),
        )
    }

    fn worker_count(&self) -> usize {
        self.state.0.lock().unwrap().worker_threads.len()
    }
}

impl Transport for SharedTransport {
    fn send(&mut self, _api_key: &str, body: &[u8]) -> Result<TransportResponse, TransportError> {
        let mut state = self.state.0.lock().unwrap_or_else(PoisonError::into_inner);
        state.bodies.push(body.to_vec());
        let _first_send_on_thread = state.worker_threads.insert(thread::current().id());
        self.state.1.notify_all();
        if state.block_next {
            state.block_next = false;
            while !state.released {
                state = self
                    .state
                    .1
                    .wait(state)
                    .unwrap_or_else(PoisonError::into_inner);
            }
        }
        state
            .scripted
            .pop_front()
            .unwrap_or(Ok(TransportResponse::new(202)))
    }
}

struct OwnedDropTransport {
    inner: SharedTransport,
    dropped: mpsc::Sender<()>,
}

impl Drop for OwnedDropTransport {
    fn drop(&mut self) {
        let _sent = self.dropped.send(());
    }
}

impl Transport for OwnedDropTransport {
    fn send(&mut self, api_key: &str, body: &[u8]) -> Result<TransportResponse, TransportError> {
        self.inner.send(api_key, body)
    }
}

const fn config(interval: Duration, threshold: usize) -> AutomaticDeliveryConfig {
    AutomaticDeliveryConfig {
        enabled: true,
        interval,
        threshold,
        retry_base_delay: Duration::from_millis(10),
        retry_max_delay: Duration::from_millis(40),
    }
}

fn automatic_client(transport: SharedTransport, config: AutomaticDeliveryConfig) -> LogBrewClient {
    LogBrewClient::builder("logbrew-rust", "0.1.1")
        .api_key("LOGBREW_API_KEY")
        .max_retries(0)
        .build_with_owned_transport(transport, config)
        .unwrap()
}

fn queue_log(client: &mut LogBrewClient, id: &str) {
    client
        .log(id, TIMESTAMP, LogEvent::new("automatic", "info"))
        .unwrap();
}

fn wait_until(timeout: Duration, condition: impl Fn() -> bool) {
    let deadline = Instant::now().checked_add(timeout).unwrap();
    while !condition() {
        assert!(Instant::now() < deadline, "condition timed out");
        thread::sleep(Duration::from_millis(2));
    }
}

fn event_count(body: &[u8]) -> usize {
    let batch: serde_json::Value = serde_json::from_slice(body).unwrap();
    batch["events"].as_array().unwrap().len()
}

fn rate_limited(retry_after: Option<Duration>, code: Option<&str>) -> TransportResponse {
    TransportResponse {
        retry_after,
        error_code: code.map(str::to_owned),
        ..TransportResponse::new(429)
    }
}

fn wait_for_retry(client: &LogBrewClient) -> Duration {
    wait_until(Duration::from_secs(1), || {
        client.delivery_health().last_outcome == DeliveryOutcome::RetryScheduled
    });
    let health = client.delivery_health();
    assert_eq!(health.pause_reason, DeliveryPauseReason::None);
    assert_eq!(health.pending_events, 1);
    health.next_retry_delay
}

fn assert_pause_probe_backoff(retry_max_secs: u64, ceilings_secs: &[u64]) {
    let transport = SharedTransport::scripted(vec![Ok(403); ceilings_secs.len()]);
    let mut probe_config = config(Duration::from_secs(60), 100);
    probe_config.retry_max_delay = Duration::from_secs(retry_max_secs);
    let mut client = automatic_client(transport, probe_config);
    queue_log(&mut client, "evt_probe_backoff");
    for &ceiling_secs in ceilings_secs {
        assert_eq!(client.flush_owned().unwrap_err().code, "transport_error");
        let delay = client.delivery_health().next_retry_delay;
        let ceiling = Duration::from_secs(ceiling_secs);
        assert!(delay >= ceiling.checked_div(2).unwrap() && delay <= ceiling);
    }
}

#[test]
fn worker_starts_lazily_and_threshold_wakes_once() {
    let transport = SharedTransport::always_accept();
    let mut client = automatic_client(transport.clone(), config(Duration::from_secs(10), 2));
    assert!(!client.delivery_health().automatic_running);

    queue_log(&mut client, "evt_1");
    wait_until(Duration::from_secs(1), || {
        client.delivery_health().automatic_running
    });
    assert!(transport.bodies().is_empty(), "transport must stay idle");

    queue_log(&mut client, "evt_2");
    wait_until(Duration::from_secs(1), || client.pending_events() == 0);
    assert_eq!(transport.bodies().len(), 1);
    assert_eq!(transport.worker_count(), 1);
}

#[test]
fn interval_delivers_below_threshold_and_rearms_after_drain() {
    let transport = SharedTransport::always_accept();
    let mut client = automatic_client(transport.clone(), config(Duration::from_millis(20), 10));

    queue_log(&mut client, "evt_interval");
    wait_until(Duration::from_secs(1), || {
        let health = client.delivery_health();
        health.pending_events == 0 && !health.delivery_in_flight
    });
    assert_eq!(transport.bodies().len(), 1);

    queue_log(&mut client, "evt_manual_drain");
    assert_eq!(client.flush_owned().unwrap().accepted_events, 1);
    assert_eq!(transport.bodies().len(), 2);

    queue_log(&mut client, "evt_rearmed_interval");
    wait_until(Duration::from_secs(1), || client.pending_events() == 0);
    assert_eq!(transport.bodies().len(), 3);
}

#[test]
fn explicit_owned_flush_resumes_a_terminal_pause_before_its_next_probe() {
    let transport = SharedTransport::scripted(vec![Ok(401), Ok(202)]);
    let mut paused_config = config(Duration::from_millis(20), 1);
    paused_config.retry_max_delay = Duration::from_secs(10);
    let mut client = automatic_client(transport.clone(), paused_config);
    queue_log(&mut client, "evt_paused");
    wait_until(Duration::from_secs(1), || {
        client.delivery_health().pause_reason == DeliveryPauseReason::Authentication
    });
    queue_log(&mut client, "evt_later");
    thread::sleep(Duration::from_millis(50));
    assert_eq!(transport.bodies().len(), 1);

    let response = client.flush_owned().unwrap();
    assert_eq!(response.accepted_events, 2);
    assert_eq!(client.pending_events(), 0);
    assert_eq!(
        client.delivery_health().pause_reason,
        DeliveryPauseReason::None
    );
}

#[test]
fn terminal_pause_probes_the_same_batch_and_resumes_without_an_app_call() {
    for (status, reason) in [
        (401, DeliveryPauseReason::Authentication),
        (403, DeliveryPauseReason::Rejected),
    ] {
        let transport = SharedTransport::scripted(vec![Ok(status), Ok(202)]);
        let mut probe_config = config(Duration::from_secs(10), 1);
        probe_config.retry_max_delay = Duration::from_millis(200);
        let mut client = automatic_client(transport.clone(), probe_config);
        queue_log(&mut client, "evt_probe");

        wait_until(Duration::from_secs(1), || {
            client.delivery_health().pause_reason == reason
        });
        let paused = client.delivery_health();
        assert_eq!(paused.last_outcome, DeliveryOutcome::Paused);
        assert_eq!(paused.pending_events, 1);
        assert!(paused.next_retry_delay > Duration::ZERO);
        assert!(paused.next_retry_delay <= Duration::from_millis(200));

        wait_until(Duration::from_secs(2), || {
            let health = client.delivery_health();
            health.pending_events == 0
                && health.pause_reason == DeliveryPauseReason::None
                && health.last_outcome == DeliveryOutcome::Delivered
        });
        let bodies = transport.bodies();
        assert_eq!(bodies.len(), 2);
        assert_eq!(bodies[0], bodies[1]);
        let health = client.delivery_health();
        assert_eq!(health.pause_reason, DeliveryPauseReason::None);
        assert_eq!(health.last_outcome, DeliveryOutcome::Delivered);
        assert!(health.automatic_running);
    }

    assert_pause_probe_backoff(30, &[30, 60, 120, 240, 300, 300]);
    assert_pause_probe_backoff(600, &[600, 600]);
}

#[test]
fn outage_that_exhausts_retries_probes_again_and_drains() {
    let transport = SharedTransport::scripted(vec![Ok(503), Ok(503), Ok(503), Ok(202)]);
    let mut probe_config = config(Duration::from_secs(10), 1);
    probe_config.retry_max_delay = Duration::from_millis(200);
    let mut client = LogBrewClient::builder("logbrew-rust", "0.1.1")
        .api_key("LOGBREW_API_KEY")
        .max_retries(2)
        .build_with_owned_transport(transport.clone(), probe_config)
        .unwrap();
    queue_log(&mut client, "evt_outage");

    wait_until(Duration::from_secs(3), || {
        let health = client.delivery_health();
        health.pending_events == 0 && health.consecutive_failures == 0
    });
    let bodies = transport.bodies();
    assert_eq!(bodies.len(), 4);
    assert!(bodies.iter().all(|body| body == &bodies[0]));
    let health = client.delivery_health();
    assert_eq!(health.pause_reason, DeliveryPauseReason::None);
    assert_eq!(health.consecutive_failures, 0);
}

#[test]
fn retryable_network_and_timeout_exhaustion_schedule_bounded_retry() {
    for failure in [Err(TransportError::network("offline")), Ok(408), Ok(503)] {
        let transport = SharedTransport::scripted(vec![failure]);
        let mut retry_config = config(Duration::from_secs(10), 1);
        retry_config.retry_base_delay = Duration::from_millis(500);
        retry_config.retry_max_delay = Duration::from_millis(500);
        let mut client = automatic_client(transport, retry_config);
        queue_log(&mut client, "evt_retryable");

        wait_until(Duration::from_secs(1), || {
            client.delivery_health().last_outcome == DeliveryOutcome::RetryScheduled
        });
        let health = client.delivery_health();
        assert_eq!(health.pause_reason, DeliveryPauseReason::None);
        assert_eq!(health.consecutive_failures, 1);
        assert!(health.next_retry_delay >= Duration::from_millis(250));
        assert!(health.next_retry_delay <= Duration::from_millis(500));
        assert_eq!(health.pending_events, 1);
    }

    let backoff_transport = SharedTransport::scripted(vec![Ok(503); 33]);
    let mut backoff_config = config(Duration::from_secs(60), 100);
    backoff_config.retry_base_delay = Duration::from_secs(1);
    backoff_config.retry_max_delay = Duration::from_secs(8);
    let mut backoff_client = automatic_client(backoff_transport, backoff_config);
    queue_log(&mut backoff_client, "evt_backoff_cap");
    for failure in 1_u32..=33_u32 {
        assert_eq!(
            backoff_client.flush_owned().unwrap_err().code,
            "transport_error"
        );
        let exponent = failure.saturating_sub(1).min(3);
        let ceiling =
            Duration::from_secs(1_u64.checked_shl(exponent).unwrap()).min(Duration::from_secs(8));
        let delay = backoff_client.delivery_health().next_retry_delay;
        assert!(delay >= ceiling.checked_div(2).unwrap() && delay <= ceiling);
    }
}

#[test]
fn capture_during_io_is_coalesced_and_delivered_after_snapshot() {
    let transport = SharedTransport::always_accept();
    transport.block_next();
    let mut client = automatic_client(transport.clone(), config(Duration::from_secs(10), 1));
    queue_log(&mut client, "evt_first");
    wait_until(Duration::from_secs(1), || {
        client.delivery_health().delivery_in_flight
    });

    queue_log(&mut client, "evt_later");
    assert!(client.delivery_health().wake_coalesced);
    transport.release();

    wait_until(Duration::from_secs(1), || client.pending_events() == 0);
    assert_eq!(transport.bodies().len(), 2);
}

#[test]
fn disabled_automatic_mode_only_delivers_on_explicit_flush_without_scheduling_retry() {
    let transport = SharedTransport::scripted(vec![Ok(503), Ok(202)]);
    let mut disabled = config(Duration::from_millis(10), 1);
    disabled.enabled = false;
    let mut client = automatic_client(transport.clone(), disabled);
    queue_log(&mut client, "evt_manual");
    thread::sleep(Duration::from_millis(30));
    assert!(!client.delivery_health().automatic_running);
    assert!(transport.bodies().is_empty(), "transport must stay idle");

    assert_eq!(client.flush_owned().unwrap_err().code, "transport_error");
    let health = client.delivery_health();
    assert_eq!(health.last_outcome, DeliveryOutcome::Failed);
    assert_eq!(health.pause_reason, DeliveryPauseReason::None);
    assert_eq!(health.next_retry_delay, Duration::ZERO);
    assert_eq!(health.consecutive_failures, 0);
    assert_eq!(health.pending_events, 1);

    assert_eq!(client.flush_owned().unwrap().accepted_events, 1);
    assert_eq!(client.pending_events(), 0);
}

#[test]
fn owned_shutdown_stops_a_paused_worker_reopens_on_failure_and_closes_once() {
    let transport = SharedTransport::scripted(vec![Ok(401), Ok(401), Ok(202), Ok(202)]);
    let mut paused_config = config(Duration::from_secs(10), 1);
    paused_config.retry_max_delay = Duration::from_secs(10);
    let mut client = automatic_client(transport.clone(), paused_config);
    let idle = client.delivery_health();
    assert!(idle.automatic_enabled && !idle.automatic_running);

    queue_log(&mut client, "evt_before_shutdown");
    wait_until(Duration::from_secs(1), || {
        client.delivery_health().pause_reason == DeliveryPauseReason::Authentication
    });
    let paused = client.delivery_health();
    assert!(paused.automatic_enabled && paused.automatic_running);
    assert!(paused.next_retry_delay > Duration::ZERO);

    assert_eq!(client.shutdown_owned().unwrap_err().code, "unauthenticated");
    let stopped = client.delivery_health();
    assert!(!stopped.closed && !stopped.automatic_enabled && !stopped.automatic_running);
    assert_eq!(stopped.pause_reason, DeliveryPauseReason::Authentication);
    assert_eq!(stopped.next_retry_delay, Duration::ZERO);
    queue_log(&mut client, "evt_after_failure");

    assert_eq!(client.shutdown_owned().unwrap().accepted_events, 2);
    assert!(client.delivery_health().closed);
    assert_eq!(client.shutdown_owned().unwrap_err().code, "shutdown_error");
    assert_eq!(
        client
            .log("evt_closed", TIMESTAMP, LogEvent::new("closed", "info"))
            .unwrap_err()
            .code,
        "shutdown_error"
    );
    assert_eq!(transport.bodies().len(), 4);
}

#[test]
fn clones_share_one_worker_and_final_owner_stops_it_without_delivery() {
    let transport = SharedTransport::always_accept();
    let (sender, receiver) = mpsc::channel();
    let mut first = LogBrewClient::builder("logbrew-rust", "0.1.1")
        .api_key("LOGBREW_API_KEY")
        .max_retries(0)
        .build_with_owned_transport(
            OwnedDropTransport {
                inner: transport.clone(),
                dropped: sender,
            },
            config(Duration::from_secs(10), 100),
        )
        .unwrap();
    let second = first.clone();
    queue_log(&mut first, "evt_retained");
    wait_until(Duration::from_secs(1), || {
        first.delivery_health().automatic_running
    });

    drop(first);
    assert!(second.delivery_health().automatic_running);
    drop(second);
    receiver.recv_timeout(Duration::from_secs(1)).unwrap();
    assert!(transport.bodies().is_empty(), "transport must stay idle");
}

#[test]
fn automatic_health_is_fixed_and_content_free() {
    let fixture = "DO_NOT_EXPOSE_AUTOMATIC_MATERIAL";
    let transport = SharedTransport::scripted(vec![Ok(429)]);
    let mut client = LogBrewClient::builder("logbrew-rust", "0.1.1")
        .api_key(fixture)
        .max_retries(0)
        .build_with_owned_transport(
            transport,
            AutomaticDeliveryConfig {
                retry_max_delay: Duration::from_secs(10),
                ..config(Duration::from_secs(10), 1)
            },
        )
        .unwrap();
    client
        .log(
            "evt_private_identifier",
            TIMESTAMP,
            LogEvent::new("private payload", "info"),
        )
        .unwrap();
    wait_until(Duration::from_secs(1), || {
        client.delivery_health().pause_reason == DeliveryPauseReason::Quota
    });

    let health = client.delivery_health();
    assert!(health.automatic_enabled);
    assert!(health.automatic_running);
    assert_eq!(health.pause_reason, DeliveryPauseReason::Quota);
    assert_eq!(health.last_outcome, DeliveryOutcome::Paused);
    for forbidden in [fixture, "evt_private_identifier", "private payload", "429"] {
        assert!(!format!("{health:?}").contains(forbidden));
    }
}

#[test]
fn automatic_configuration_rejects_zero_and_inverted_bounds() {
    for invalid in [
        AutomaticDeliveryConfig {
            interval: Duration::ZERO,
            ..AutomaticDeliveryConfig::default()
        },
        AutomaticDeliveryConfig {
            threshold: 0,
            ..AutomaticDeliveryConfig::default()
        },
        AutomaticDeliveryConfig {
            retry_base_delay: Duration::ZERO,
            ..AutomaticDeliveryConfig::default()
        },
        AutomaticDeliveryConfig {
            retry_base_delay: Duration::from_secs(2),
            retry_max_delay: Duration::from_secs(1),
            ..AutomaticDeliveryConfig::default()
        },
        AutomaticDeliveryConfig {
            interval: Duration::MAX,
            ..AutomaticDeliveryConfig::default()
        },
        AutomaticDeliveryConfig {
            retry_base_delay: Duration::MAX,
            retry_max_delay: Duration::MAX,
            ..AutomaticDeliveryConfig::default()
        },
    ] {
        let error = LogBrewClient::builder("rust", "0.1.1")
            .api_key("key")
            .build_with_owned_transport(SharedTransport::always_accept(), invalid)
            .unwrap_err();
        assert_eq!(error.code, "config_error");
    }
}

#[test]
fn owned_transport_is_required_for_owned_operations() {
    let mut client = LogBrewClient::builder("rust", "0.1.1")
        .api_key("key")
        .build()
        .unwrap();
    queue_log(&mut client, "evt_manual");
    assert_eq!(client.flush_owned().unwrap_err().code, "transport_error");
    assert_eq!(client.shutdown_owned().unwrap_err().code, "transport_error");
    assert_eq!(client.pending_events(), 1);
}

#[test]
fn shutdown_waits_for_active_worker_then_drains_the_start_snapshot_once() {
    let transport = SharedTransport::always_accept();
    transport.block_next();
    let mut client = automatic_client(transport.clone(), config(Duration::from_secs(10), 1));
    queue_log(&mut client, "evt_active");
    wait_until(Duration::from_secs(1), || {
        client.delivery_health().delivery_in_flight
    });
    queue_log(&mut client, "evt_shutdown_snapshot");

    let mut shutting_down = client.clone();
    let handle = thread::spawn(move || shutting_down.shutdown_owned());
    thread::sleep(Duration::from_millis(20));
    transport.release();
    let response = handle.join().unwrap().unwrap();

    assert_eq!(response.accepted_events, 1);
    assert!(client.delivery_health().closed);
    assert_eq!(transport.bodies().len(), 2);
}

#[test]
fn default_interval_sends_a_burst_as_one_request() {
    let transport = SharedTransport::always_accept();
    let mut client = automatic_client(transport.clone(), AutomaticDeliveryConfig::default());
    let captured_at = Instant::now();
    for index in 0_i32..20_i32 {
        queue_log(&mut client, &format!("evt_burst_{index:03}"));
    }

    wait_until(Duration::from_millis(1500), || {
        !transport.bodies().is_empty()
    });

    assert!(captured_at.elapsed() >= Duration::from_millis(900));
    assert_eq!(transport.bodies().len(), 1);
    assert_eq!(event_count(&transport.bodies()[0]), 20);
    drop(client.shutdown_owned().unwrap());
}

#[test]
fn retry_after_seconds_waits_then_resends_the_same_batch_without_an_app_call() {
    let transport =
        SharedTransport::responses(vec![Ok(rate_limited(Some(Duration::from_secs(1)), None))]);
    let mut client = automatic_client(transport.clone(), config(Duration::from_millis(20), 1));
    queue_log(&mut client, "evt_rate_limited");

    let delay = wait_for_retry(&client);
    assert!(delay >= Duration::from_secs(1) && delay <= Duration::from_millis(1_100));
    thread::sleep(Duration::from_millis(500));
    assert_eq!(transport.bodies().len(), 1);

    wait_until(Duration::from_secs(3), || {
        let health = client.delivery_health();
        health.pending_events == 0 && health.consecutive_failures == 0
    });
    let bodies = transport.bodies();
    assert_eq!(bodies.len(), 2);
    assert_eq!(bodies[0], bodies[1]);
    assert_eq!(client.delivery_health().consecutive_failures, 0);
}

#[test]
fn rate_limit_responses_schedule_bounded_waits_or_quota_pause() {
    let code_transport = SharedTransport::responses(vec![
        Ok(rate_limited(None, Some("rate_limited"))),
        Ok(rate_limited(None, Some("rate_limited"))),
    ]);
    let mut code_client = automatic_client(code_transport, config(Duration::from_millis(20), 1));
    queue_log(&mut code_client, "evt_rate_limited_code");
    let code_delay = wait_for_retry(&code_client);
    assert!(code_delay >= Duration::from_secs(1) && code_delay <= Duration::from_millis(1_100));
    assert_eq!(
        code_client.flush_owned().unwrap_err().code,
        "quota_exhausted"
    );
    assert_eq!(
        code_client.delivery_health().last_outcome,
        DeliveryOutcome::RetryScheduled
    );

    let quota_transport = SharedTransport::responses(vec![Ok(rate_limited(
        Some(Duration::from_secs(3_600)),
        Some("usage_limit_exceeded"),
    ))]);
    let mut probe_config = config(Duration::from_millis(20), 1);
    probe_config.retry_max_delay = Duration::from_secs(2);
    let mut quota_client = automatic_client(quota_transport.clone(), probe_config);
    queue_log(&mut quota_client, "evt_usage_limit");
    wait_until(Duration::from_secs(1), || {
        quota_client.delivery_health().pause_reason == DeliveryPauseReason::Quota
    });
    let quota_health = quota_client.delivery_health();
    assert_eq!(quota_health.last_outcome, DeliveryOutcome::Paused);
    assert!(quota_health.next_retry_delay > Duration::ZERO);
    assert!(quota_health.next_retry_delay <= Duration::from_secs(2));
    assert_eq!(quota_transport.bodies().len(), 1);

    let bounds = [
        (Duration::ZERO, 1_000_u64, 1_100_u64),
        (Duration::from_secs(120), 120_000_u64, 132_000_u64),
        (Duration::from_secs(3_599), 3_599_000_u64, 3_600_000_u64),
        (Duration::from_secs(7_200), 3_600_000_u64, 3_600_000_u64),
    ];
    let bounds_transport = SharedTransport::responses(
        bounds
            .iter()
            .map(|&(retry_after, _, _)| Ok(rate_limited(Some(retry_after), None)))
            .collect(),
    );
    let mut bounds_client =
        automatic_client(bounds_transport, config(Duration::from_secs(60), 100));
    queue_log(&mut bounds_client, "evt_rate_limit_bounds");
    for (_, minimum, maximum) in bounds {
        assert_eq!(
            bounds_client.flush_owned().unwrap_err().code,
            "quota_exhausted"
        );
        let delay = bounds_client.delivery_health().next_retry_delay;
        assert!(delay >= Duration::from_millis(minimum));
        assert!(delay <= Duration::from_millis(maximum));
    }
}
