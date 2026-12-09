use super::{AutomaticDelivery, AutomaticDeliveryConfig};
use crate::{
    DeliveryCodeCategory, DeliveryOutcome, DeliveryPauseReason, LogBrewClient, SdkError, Transport,
    TransportError, TransportResponse,
};
use alloc::sync::Arc;
use core::time::Duration;
use std::thread;
use std::time::Instant;

struct NoopTransport;

impl Transport for NoopTransport {
    fn send(&mut self, _api_key: &str, _body: &[u8]) -> Result<TransportResponse, TransportError> {
        Ok(TransportResponse::new(202))
    }
}

fn wait_until(timeout: Duration, condition: impl Fn() -> bool) {
    let deadline = Instant::now().checked_add(timeout).unwrap();
    while !condition() {
        assert!(Instant::now() < deadline, "condition timed out");
        thread::sleep(Duration::from_millis(2));
    }
}

fn manual_client() -> LogBrewClient {
    LogBrewClient::builder("rust", "0.1.1")
        .api_key("key")
        .build()
        .unwrap()
}

fn assert_failed_closed(automatic: &AutomaticDelivery, client: &LogBrewClient) {
    let health = automatic.health();
    assert!(!health.enabled);
    assert!(!health.running);
    assert_eq!(health.pause_reason, DeliveryPauseReason::State);
    assert_eq!(health.next_retry_delay, Duration::ZERO);
    assert_eq!(
        client.delivery_health().last_outcome,
        DeliveryOutcome::Failed
    );
    assert_eq!(
        client.delivery_health().last_code,
        DeliveryCodeCategory::State
    );
}

#[test]
fn deadline_overflow_and_local_state_failure_pause_or_fail_closed() {
    let interval_client = manual_client();
    let interval_overflow = Arc::new(AutomaticDelivery::new(
        Box::new(NoopTransport),
        AutomaticDeliveryConfig {
            interval: Duration::MAX,
            threshold: usize::MAX,
            ..AutomaticDeliveryConfig::default()
        },
    ));
    interval_overflow
        .notify_retained(&interval_client.inner, 1)
        .unwrap();
    wait_until(Duration::from_secs(1), || {
        !interval_overflow.health().running
    });
    assert_failed_closed(&interval_overflow, &interval_client);
    interval_overflow.stop_and_join().unwrap();

    let retry_client = manual_client();
    let retry_overflow = AutomaticDelivery::new(
        Box::new(NoopTransport),
        AutomaticDeliveryConfig {
            retry_base_delay: Duration::MAX,
            retry_max_delay: Duration::MAX,
            ..AutomaticDeliveryConfig::default()
        },
    );
    let network_err = Err(SdkError::new("network_failure", "fixed"));
    retry_overflow.record_automatic_result(&retry_client.inner, &network_err);
    assert_failed_closed(&retry_overflow, &retry_client);

    let state_pause =
        AutomaticDelivery::new(Box::new(NoopTransport), AutomaticDeliveryConfig::default());
    let state_err = Err(SdkError::new("queue_state_error", "fixed"));
    state_pause.record_automatic_result(&retry_client.inner, &state_err);
    let paused = state_pause.health();
    assert_eq!(paused.pause_reason, DeliveryPauseReason::State);
    assert_eq!(paused.next_retry_delay, Duration::ZERO);
    assert_eq!(
        retry_client.delivery_health().last_outcome,
        DeliveryOutcome::Paused
    );
}
