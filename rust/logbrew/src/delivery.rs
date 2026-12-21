mod automatic;
#[cfg(feature = "persistence")]
mod disk_queue;
mod queue;

#[cfg(test)]
mod tests;

use crate::telemetry_context::{
    context_from_value, context_to_value, environment_variable_context, merge_captured_contexts,
};
use crate::{
    ActionEvent, EnvironmentEvent, Event, EventBatch, IssueEvent, LogEvent, MetricEvent,
    ReleaseEvent, SdkError, SdkInfo, SpanEvent, TelemetryContext, TelemetryTraceContext, Transport,
    TransportError, TransportResponse, current_telemetry_context, require_non_empty,
    require_timestamp, validate_telemetry_context,
};
use alloc::sync::Arc;
use automatic::{AutomaticDelivery, AutomaticHealth};
use core::fmt;
use core::sync::atomic::{AtomicUsize, Ordering};
use core::time::Duration;
#[cfg(feature = "persistence")]
pub use disk_queue::DiskQueueConfig;
#[cfg(feature = "persistence")]
use disk_queue::{DiskQueue, DiskQueueLimits};
use queue::{DeliveryQueue, FrozenPrefix, QueueAdmissionError, REQUEST_SUFFIX, serialize_bounded};
use serde_json::{Map, Value};
use std::env;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Instant;

/// Default maximum number of events retained in the shared queue.
pub const DEFAULT_MAX_QUEUE_EVENTS: usize = 1_000;

/// Default maximum compact UTF-8 bytes retained for queued events.
pub const DEFAULT_MAX_QUEUE_BYTES: usize = 4 * 1024 * 1024;

/// Default maximum number of events included in one delivery batch.
pub const DEFAULT_MAX_BATCH_EVENTS: usize = 100;

/// Default maximum exact UTF-8 request-body bytes for one delivery batch.
pub const DEFAULT_MAX_REQUEST_BODY_BYTES: usize = 256 * 1024;

/// Delay after the first queued event before automatic delivery sends; later events share that request.
pub const DEFAULT_AUTOMATIC_DELIVERY_INTERVAL: Duration = Duration::from_secs(1);

/// Pending event count that starts an automatic delivery before the interval ends.
pub const DEFAULT_AUTOMATIC_DELIVERY_THRESHOLD: usize = 100;

/// First retry delay after a failed automatic delivery.
pub const DEFAULT_AUTOMATIC_RETRY_BASE_DELAY: Duration = Duration::from_secs(5);

/// Longest retry delay between failed automatic deliveries.
pub const DEFAULT_AUTOMATIC_RETRY_MAX_DELAY: Duration = Duration::from_secs(30);

/// Environment variable a client reads when its builder has no non-empty API key.
pub const SERVER_API_KEY_VARIABLE: &str = "LOGBREW_SERVER_API_KEY";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
/// Configuration for an explicit client-owned automatic delivery worker.
///
/// # Examples
///
/// ```
/// use logbrew::AutomaticDeliveryConfig;
/// use std::time::Duration;
///
/// let config = AutomaticDeliveryConfig {
///     interval: Duration::from_secs(3),
///     threshold: 50,
///     ..AutomaticDeliveryConfig::default()
/// };
/// assert!(config.enabled);
/// ```
pub struct AutomaticDeliveryConfig {
    /// Whether the background worker delivers queued events.
    pub enabled: bool,
    /// Longest time the first pending event waits before delivery starts.
    pub interval: Duration,
    /// Pending event count that starts delivery before the interval ends.
    pub threshold: usize,
    /// First retry delay after a failed delivery; later retries double it.
    pub retry_base_delay: Duration,
    /// Upper bound for the retry delay.
    pub retry_max_delay: Duration,
}

impl Default for AutomaticDeliveryConfig {
    #[inline]
    fn default() -> Self {
        Self {
            enabled: true,
            interval: DEFAULT_AUTOMATIC_DELIVERY_INTERVAL,
            threshold: DEFAULT_AUTOMATIC_DELIVERY_THRESHOLD,
            retry_base_delay: DEFAULT_AUTOMATIC_RETRY_BASE_DELAY,
            retry_max_delay: DEFAULT_AUTOMATIC_RETRY_MAX_DELAY,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
/// Fixed delivery lifecycle outcome exposed by [`DeliveryHealthSnapshot`].
pub enum DeliveryOutcome {
    /// The client closed after acknowledging its shutdown snapshot.
    Closed,
    /// One or more queued events were accepted by the transport.
    Delivered,
    /// An event was rejected by a configured queue bound.
    Dropped,
    /// Delivery failed and unaccepted work remains queued.
    Failed,
    /// No delivery or admission result has been recorded.
    Idle,
    /// Automatic delivery paused until a probe or a manual flush is accepted.
    Paused,
    /// An event was retained in the bounded queue.
    Queued,
    /// A failed delivery scheduled a retry.
    RetryScheduled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
/// Fixed reason why client-owned automatic delivery is paused.
pub enum DeliveryPauseReason {
    /// LogBrew rejected the API key.
    Authentication,
    /// Automatic delivery is not paused.
    None,
    /// The project quota is exhausted.
    Quota,
    /// LogBrew rejected the batch.
    Rejected,
    /// Local queue, serialization, or acknowledgement state failed.
    State,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
/// Content-free delivery result category exposed by [`DeliveryHealthSnapshot`].
pub enum DeliveryCodeCategory {
    /// The accepted prefix could not be acknowledged safely.
    Acknowledgement,
    /// Delivery was rejected for authentication.
    Authentication,
    /// One event exceeded the configured event or request-body bound.
    EventTooLarge,
    /// The transport reported a network failure.
    Network,
    /// No delivery result category has been recorded.
    None,
    /// Queue event or byte capacity rejected an event.
    QueueFull,
    /// Delivery was rejected without a retryable server response.
    Rejected,
    /// An event or delivery batch could not be serialized within its bound.
    Serialization,
    /// Delivery failed with a retryable server response.
    Server,
    /// Local delivery state could not be accessed safely.
    State,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
/// Immutable content-free snapshot of local queue and delivery state.
pub struct DeliveryHealthSnapshot {
    /// Number of events currently retained in the bounded queue.
    pub pending_events: usize,
    /// Exact compact UTF-8 event bytes currently retained in the queue.
    pub pending_event_bytes: usize,
    /// Saturating count of events rejected by queue bounds.
    pub dropped_events: u64,
    /// Whether successful shutdown has closed the client to later captures.
    pub closed: bool,
    /// Saturating count of transport attempts.
    pub attempts: u64,
    /// Saturating count of accepted delivery batches.
    pub batches: u64,
    /// Saturating count of accepted events.
    pub accepted_events: u64,
    /// Most recent fixed delivery lifecycle outcome.
    pub last_outcome: DeliveryOutcome,
    /// Most recent content-free delivery result category.
    pub last_code: DeliveryCodeCategory,
    /// Whether automatic delivery is enabled.
    pub automatic_enabled: bool,
    /// Whether the automatic delivery worker is running.
    pub automatic_running: bool,
    /// Whether a delivery is in progress.
    pub delivery_in_flight: bool,
    /// Whether a threshold wake joined a delivery that was already pending or running.
    pub wake_coalesced: bool,
    /// Failed automatic deliveries since the last success.
    pub consecutive_failures: u32,
    /// Why automatic delivery is paused.
    pub pause_reason: DeliveryPauseReason,
    /// Delay before the next scheduled retry or paused-delivery probe, or zero when none is scheduled.
    pub next_retry_delay: Duration,
}

#[derive(Clone)]
/// Builder for constructing a bounded LogBrew client from SDK identity and delivery settings.
///
/// # Examples
///
/// ```
/// use logbrew::LogBrewClient;
///
/// let client = LogBrewClient::builder("checkout-service", "1.2.3")
///     .api_key("LOGBREW_API_KEY")
///     .max_queue_events(500)
///     .max_queue_bytes(2 * 1024 * 1024)
///     .max_batch_events(50)
///     .max_request_body_bytes(128 * 1024)
///     .max_retries(3)
///     .build()?;
/// assert_eq!(client.pending_events(), 0);
/// # Ok::<(), logbrew::SdkError>(())
/// ```
pub struct ClientBuilder {
    sdk_name: String,
    sdk_version: String,
    api_key: Option<String>,
    max_retries: u32,
    max_queue_events: usize,
    max_queue_bytes: usize,
    max_batch_events: usize,
    max_request_body_bytes: usize,
    context: Option<TelemetryContext>,
    capture_runtime_context: bool,
    #[cfg(feature = "persistence")]
    disk_queue: Option<DiskQueueConfig>,
}

impl fmt::Debug for ClientBuilder {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut builder = f.debug_struct("ClientBuilder");
        let _fields = builder
            .field("sdk_name", &self.sdk_name)
            .field("sdk_version", &self.sdk_version)
            .field("max_retries", &self.max_retries)
            .field("max_queue_events", &self.max_queue_events)
            .field("max_queue_bytes", &self.max_queue_bytes)
            .field("max_batch_events", &self.max_batch_events)
            .field("max_request_body_bytes", &self.max_request_body_bytes)
            .field("has_context", &self.context.is_some())
            .field("capture_runtime_context", &self.capture_runtime_context);
        #[cfg(feature = "persistence")]
        let _disk_field = builder.field("has_disk_queue", &self.disk_queue.is_some());
        builder.finish_non_exhaustive()
    }
}

impl ClientBuilder {
    /// Set the API key used by flush and shutdown transport calls.
    ///
    /// Without a non-empty key, [`ClientBuilder::build`] reads
    /// [`SERVER_API_KEY_VARIABLE`]. The client trims the key it sends.
    #[must_use]
    #[inline]
    pub fn api_key<ApiKey>(mut self, api_key: ApiKey) -> Self
    where
        ApiKey: Into<String>,
    {
        self.api_key = Some(api_key.into());
        self
    }

    /// Build a bounded LogBrew client from the configured public settings.
    ///
    /// The client reads `LOGBREW_SERVICE_NAME`, `LOGBREW_ENVIRONMENT`, and `LOGBREW_RELEASE` into
    /// the service name, deployment environment, and release of every event. A field set with
    /// [`ClientBuilder::context`] wins over its variable. Blank values, values over 256
    /// characters, and values with control characters are ignored.
    ///
    /// # Errors
    ///
    /// Returns an [`SdkError`] when a configured setting is invalid.
    ///
    /// # Examples
    ///
    /// ```
    /// use logbrew::LogBrewClient;
    ///
    /// let missing_key = LogBrewClient::builder("checkout-service", "1.2.3").build();
    /// assert_eq!(missing_key.unwrap_err().code, "config_error");
    ///
    /// let client = LogBrewClient::builder("checkout-service", "1.2.3")
    ///     .api_key("LOGBREW_API_KEY")
    ///     .build()?;
    /// assert!(!client.delivery_health().closed);
    /// # Ok::<(), logbrew::SdkError>(())
    /// ```
    #[inline]
    pub fn build(self) -> Result<LogBrewClient, SdkError> {
        self.build_client(None)
    }

    fn build_client(
        self,
        automatic: Option<Arc<AutomaticDelivery>>,
    ) -> Result<LogBrewClient, SdkError> {
        let api_key = resolve_server_api_key(self.api_key)?;
        require_non_empty("sdk name", &self.sdk_name)?;
        require_non_empty("sdk version", &self.sdk_version)?;
        let (max_queue_events, max_queue_bytes) = effective_queue_limits(
            self.max_queue_events,
            self.max_queue_bytes,
            #[cfg(feature = "persistence")]
            self.disk_queue.as_ref(),
        )?;
        validate_limit("max_batch_events", self.max_batch_events)?;
        validate_limit("max_request_body_bytes", self.max_request_body_bytes)?;
        let sdk = SdkInfo {
            name: self.sdk_name,
            language: "rust".to_owned(),
            version: self.sdk_version,
        };
        let sdk_json = serialize_bounded(&sdk, self.max_request_body_bytes).map_err(|_error| {
            SdkError::new(
                "config_error",
                "SDK identity exceeds the request body limit",
            )
        })?;
        let request_prefix = request_prefix(&sdk_json)?;
        let envelope_bytes = request_prefix
            .len()
            .checked_add(REQUEST_SUFFIX.len())
            .ok_or_else(|| SdkError::new("config_error", "delivery limits are too large"))?;
        if envelope_bytes >= self.max_request_body_bytes {
            return Err(SdkError::new(
                "config_error",
                "max_request_body_bytes is too small for the SDK batch envelope",
            ));
        }
        let max_event_bytes =
            max_queue_bytes.min(self.max_request_body_bytes.saturating_sub(envelope_bytes));
        let runtime_context = self
            .capture_runtime_context
            .then(TelemetryContext::runtime_defaults);
        let context = merge_captured_contexts([
            runtime_context,
            environment_variable_context(),
            self.context,
        ])?;
        #[cfg(feature = "persistence")]
        let state = build_client_state(
            max_queue_events,
            max_queue_bytes,
            self.disk_queue.as_ref(),
            DiskQueueLimits {
                events: max_queue_events,
                bytes: max_queue_bytes,
                event_bytes: max_event_bytes,
                batch_events: self.max_batch_events,
                request_body_bytes: self.max_request_body_bytes,
            },
            &request_prefix,
        )?;
        #[cfg(not(feature = "persistence"))]
        let state = ClientState::new(max_queue_events, max_queue_bytes);
        #[cfg(feature = "persistence")]
        let recovered_pending = state.queue.len();

        let client = LogBrewClient {
            inner: Arc::new(ClientInner {
                sdk,
                api_key,
                max_retries: self.max_retries,
                max_batch_events: self.max_batch_events,
                max_request_body_bytes: self.max_request_body_bytes,
                max_event_bytes,
                request_prefix,
                context,
                automatic,
                client_owners: AtomicUsize::new(1),
                state: Mutex::new(state),
            }),
        };
        #[cfg(feature = "persistence")]
        if recovered_pending > 0
            && let Some(automatic_delivery) = client.inner.automatic.as_ref()
            && let Err(error) = automatic_delivery.notify_retained(&client.inner, recovered_pending)
        {
            drop(error);
            client.inner.record_automatic_state_failure();
        }
        Ok(client)
    }

    /// Build a client with an explicit owned transport and optional automatic worker.
    ///
    /// # Errors
    ///
    /// Returns an [`SdkError`] when a configured setting or the automatic delivery configuration is invalid.
    ///
    /// # Examples
    ///
    /// ```
    /// use logbrew::{AutomaticDeliveryConfig, LogBrewClient, LogEvent, RecordingTransport};
    ///
    /// let mut client = LogBrewClient::builder("checkout-service", "1.2.3")
    ///     .api_key("LOGBREW_API_KEY")
    ///     .build_with_owned_transport(
    ///         RecordingTransport::always_accept(),
    ///         AutomaticDeliveryConfig::default(),
    ///     )?;
    /// client.log(
    ///     "evt_log_001",
    ///     "2026-06-02T10:00:00Z",
    ///     LogEvent::new("worker started", "info"),
    /// )?;
    /// client.shutdown_owned()?;
    /// assert!(client.delivery_health().closed);
    /// # Ok::<(), logbrew::SdkError>(())
    /// ```
    #[inline]
    pub fn build_with_owned_transport<T>(
        self,
        transport: T,
        config: AutomaticDeliveryConfig,
    ) -> Result<LogBrewClient, SdkError>
    where
        T: Transport + Send + 'static,
    {
        validate_automatic_config(config)?;
        self.build_client(Some(Arc::new(AutomaticDelivery::new(
            Box::new(transport),
            config,
        ))))
    }

    /// Enable or disable conservative Rust runtime/OS/architecture defaults.
    #[must_use]
    #[inline]
    pub const fn capture_runtime_context(mut self, enabled: bool) -> Self {
        self.capture_runtime_context = enabled;
        self
    }

    /// Attach privacy-bounded base context merged into every captured signal.
    ///
    /// Each field set here wins over the matching `LOGBREW_*` variable that
    /// [`ClientBuilder::build`] reads.
    #[must_use]
    #[inline]
    pub fn context(mut self, context: TelemetryContext) -> Self {
        self.context = Some(context);
        self
    }

    #[cfg(feature = "persistence")]
    /// Enable durable disk-backed queueing in a dedicated owner-only directory.
    ///
    /// # Examples
    ///
    /// ```no_run
    /// use logbrew::{DiskQueueConfig, LogBrewClient};
    ///
    /// let client = LogBrewClient::builder("checkout-service", "1.2.3")
    ///     .api_key("LOGBREW_API_KEY")
    ///     .disk_queue(DiskQueueConfig::new("/var/lib/checkout/logbrew-queue"))
    ///     .build()?;
    /// # Ok::<(), logbrew::SdkError>(())
    /// ```
    #[must_use]
    #[inline]
    pub fn disk_queue(mut self, config: DiskQueueConfig) -> Self {
        self.disk_queue = Some(config);
        self
    }

    /// Set the maximum number of events included in one delivery batch.
    #[must_use]
    #[inline]
    pub const fn max_batch_events(mut self, max_batch_events: usize) -> Self {
        self.max_batch_events = max_batch_events;
        self
    }

    /// Set the maximum compact UTF-8 bytes retained for queued events.
    #[must_use]
    #[inline]
    pub const fn max_queue_bytes(mut self, max_queue_bytes: usize) -> Self {
        self.max_queue_bytes = max_queue_bytes;
        self
    }

    /// Set the maximum number of events retained in the shared queue.
    #[must_use]
    #[inline]
    pub const fn max_queue_events(mut self, max_queue_events: usize) -> Self {
        self.max_queue_events = max_queue_events;
        self
    }

    /// Set the maximum exact UTF-8 request-body bytes for one delivery batch.
    #[must_use]
    #[inline]
    pub const fn max_request_body_bytes(mut self, max_request_body_bytes: usize) -> Self {
        self.max_request_body_bytes = max_request_body_bytes;
        self
    }

    /// Override the retry budget used for retryable transport failures.
    #[must_use]
    #[inline]
    pub const fn max_retries(mut self, max_retries: u32) -> Self {
        self.max_retries = max_retries;
        self
    }
}

/// Synchronous client with one shared bounded delivery queue across clones.
///
/// Capture methods validate each event and queue it. Nothing leaves the
/// process until [`flush`](Self::flush) or [`shutdown`](Self::shutdown) sends
/// the queued batch through a [`Transport`].
///
/// # Examples
///
/// ```
/// use logbrew::{IssueEvent, LogBrewClient, LogEvent, RecordingTransport};
///
/// let mut client = LogBrewClient::builder("checkout-service", "1.2.3")
///     .api_key("LOGBREW_API_KEY")
///     .build()?;
/// client.log(
///     "evt_log_001",
///     "2026-06-02T10:00:00Z",
///     LogEvent::new("worker started", "info"),
/// )?;
/// client.issue(
///     "evt_issue_001",
///     "2026-06-02T10:00:01Z",
///     IssueEvent::new("Checkout timeout", "error"),
/// )?;
///
/// let mut transport = RecordingTransport::always_accept();
/// let response = client.shutdown(&mut transport)?;
/// assert_eq!(response.accepted_events, 2);
/// # Ok::<(), logbrew::SdkError>(())
/// ```
pub struct LogBrewClient {
    inner: Arc<ClientInner>,
}

impl Clone for LogBrewClient {
    #[inline]
    fn clone(&self) -> Self {
        let _previous_owners = self.inner.client_owners.fetch_add(1, Ordering::Relaxed);
        Self {
            inner: Arc::clone(&self.inner),
        }
    }
}

impl Drop for LogBrewClient {
    #[inline]
    fn drop(&mut self) {
        if self.inner.client_owners.fetch_sub(1, Ordering::AcqRel) == 1
            && let Some(automatic) = self.inner.automatic.as_ref()
        {
            automatic.request_stop();
        }
    }
}

impl fmt::Debug for LogBrewClient {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LogBrewClient")
            .field("sdk", &self.inner.sdk)
            .field("delivery_health", &self.delivery_health())
            .finish_non_exhaustive()
    }
}

impl LogBrewClient {
    /// Queue an explicit app-owned action event after validation.
    ///
    /// # Errors
    ///
    /// Returns an [`SdkError`] when the client is closed, the queue is full, or an event field fails validation.
    ///
    /// # Examples
    ///
    /// ```
    /// use logbrew::{ActionEvent, LogBrewClient};
    ///
    /// let mut client = LogBrewClient::builder("checkout-service", "1.2.3")
    ///     .api_key("LOGBREW_API_KEY")
    ///     .build()?;
    /// client.action(
    ///     "evt_action_001",
    ///     "2026-06-02T10:00:05Z",
    ///     ActionEvent::new("deploy", "success"),
    /// )?;
    /// assert_eq!(client.pending_events(), 1);
    /// # Ok::<(), logbrew::SdkError>(())
    /// ```
    #[inline]
    pub fn action<IdInput, TimestampInput>(
        &mut self,
        id: IdInput,
        timestamp: TimestampInput,
        action: ActionEvent,
    ) -> Result<(), SdkError>
    where
        IdInput: Into<String>,
        TimestampInput: Into<String>,
    {
        self.push_event("action", id.into(), timestamp.into(), action.attributes()?)
    }

    /// Create a builder from public SDK identity values like name and version.
    ///
    /// # Examples
    ///
    /// ```
    /// use logbrew::LogBrewClient;
    ///
    /// let builder = LogBrewClient::builder("checkout-service", "1.2.3");
    /// let client = builder.api_key("LOGBREW_API_KEY").build()?;
    /// assert_eq!(client.pending_events(), 0);
    /// # Ok::<(), logbrew::SdkError>(())
    /// ```
    #[inline]
    pub fn builder<SdkName, SdkVersion>(sdk_name: SdkName, sdk_version: SdkVersion) -> ClientBuilder
    where
        SdkName: Into<String>,
        SdkVersion: Into<String>,
    {
        ClientBuilder {
            sdk_name: sdk_name.into(),
            sdk_version: sdk_version.into(),
            api_key: None,
            max_retries: 2,
            max_queue_events: DEFAULT_MAX_QUEUE_EVENTS,
            max_queue_bytes: DEFAULT_MAX_QUEUE_BYTES,
            max_batch_events: DEFAULT_MAX_BATCH_EVENTS,
            max_request_body_bytes: DEFAULT_MAX_REQUEST_BODY_BYTES,
            context: None,
            capture_runtime_context: true,
            #[cfg(feature = "persistence")]
            disk_queue: None,
        }
    }

    /// Return an immutable content-free snapshot of bounded delivery state and counters.
    ///
    /// # Examples
    ///
    /// ```
    /// use logbrew::{LogBrewClient, LogEvent};
    ///
    /// let mut client = LogBrewClient::builder("checkout-service", "1.2.3")
    ///     .api_key("LOGBREW_API_KEY")
    ///     .build()?;
    /// client.log(
    ///     "evt_log_001",
    ///     "2026-06-02T10:00:00Z",
    ///     LogEvent::new("worker started", "info"),
    /// )?;
    /// let health = client.delivery_health();
    /// assert_eq!(health.pending_events, 1);
    /// assert_eq!(health.dropped_events, 0);
    /// # Ok::<(), logbrew::SdkError>(())
    /// ```
    #[inline]
    pub fn delivery_health(&self) -> DeliveryHealthSnapshot {
        let automatic = self
            .inner
            .automatic
            .as_ref()
            .map_or_else(AutomaticHealth::disabled, |automatic| automatic.health());
        self.state_even_if_poisoned().health_snapshot(automatic)
    }

    /// Queue an explicit app-owned environment event after validation.
    ///
    /// # Errors
    ///
    /// Returns an [`SdkError`] when the client is closed, the queue is full, or an event field fails validation.
    ///
    /// # Examples
    ///
    /// ```
    /// use logbrew::{EnvironmentEvent, LogBrewClient};
    ///
    /// let mut client = LogBrewClient::builder("checkout-service", "1.2.3")
    ///     .api_key("LOGBREW_API_KEY")
    ///     .build()?;
    /// client.environment(
    ///     "evt_environment_001",
    ///     "2026-06-02T10:00:01Z",
    ///     EnvironmentEvent::new("production").with_region("global"),
    /// )?;
    /// assert_eq!(client.pending_events(), 1);
    /// # Ok::<(), logbrew::SdkError>(())
    /// ```
    #[inline]
    pub fn environment<IdInput, TimestampInput>(
        &mut self,
        id: IdInput,
        timestamp: TimestampInput,
        environment: EnvironmentEvent,
    ) -> Result<(), SdkError>
    where
        IdInput: Into<String>,
        TimestampInput: Into<String>,
    {
        self.push_event(
            "environment",
            id.into(),
            timestamp.into(),
            environment.attributes()?,
        )
    }

    /// Flush queued events through a transport while preserving retry semantics.
    ///
    /// # Errors
    ///
    /// Returns an [`SdkError`] when the client is closed, the queue is busy, or delivery fails; undelivered events stay queued.
    ///
    /// # Examples
    ///
    /// ```
    /// use logbrew::{LogBrewClient, LogEvent, RecordingTransport};
    ///
    /// let mut client = LogBrewClient::builder("checkout-service", "1.2.3")
    ///     .api_key("LOGBREW_API_KEY")
    ///     .build()?;
    /// client.log(
    ///     "evt_log_001",
    ///     "2026-06-02T10:00:00Z",
    ///     LogEvent::new("worker started", "info"),
    /// )?;
    ///
    /// let mut transport = RecordingTransport::always_accept();
    /// let response = client.flush(&mut transport)?;
    /// assert_eq!(response.status_code, 202);
    /// assert_eq!(response.accepted_events, 1);
    /// assert_eq!(client.pending_events(), 0);
    /// # Ok::<(), logbrew::SdkError>(())
    /// ```
    #[inline]
    pub fn flush<T>(&mut self, transport: &mut T) -> Result<TransportResponse, SdkError>
    where
        T: Transport,
    {
        if let Some(automatic) = self.inner.automatic.as_ref() {
            automatic.with_manual_delivery(&self.inner, || self.inner.deliver(transport, false))
        } else {
            self.inner.deliver(transport, false)
        }
    }

    /// Flush queued work through the configured owned transport and clear any pause/backoff.
    ///
    /// # Errors
    ///
    /// Returns an [`SdkError`] when no owned transport is configured or delivery fails; undelivered events stay queued.
    ///
    /// # Examples
    ///
    /// ```
    /// use logbrew::{AutomaticDeliveryConfig, LogBrewClient, LogEvent, RecordingTransport};
    ///
    /// let mut client = LogBrewClient::builder("checkout-service", "1.2.3")
    ///     .api_key("LOGBREW_API_KEY")
    ///     .build_with_owned_transport(
    ///         RecordingTransport::always_accept(),
    ///         AutomaticDeliveryConfig::default(),
    ///     )?;
    /// client.log(
    ///     "evt_log_001",
    ///     "2026-06-02T10:00:00Z",
    ///     LogEvent::new("worker started", "info"),
    /// )?;
    /// let response = client.flush_owned()?;
    /// assert_eq!(response.accepted_events, 1);
    /// client.shutdown_owned()?;
    /// # Ok::<(), logbrew::SdkError>(())
    /// ```
    #[inline]
    pub fn flush_owned(&mut self) -> Result<TransportResponse, SdkError> {
        let automatic =
            self.inner.automatic.as_ref().ok_or_else(|| {
                SdkError::new("transport_error", "owned transport is not configured")
            })?;
        automatic.flush_owned(&self.inner)
    }

    /// Queue an explicit app-owned issue event after validation.
    ///
    /// # Errors
    ///
    /// Returns an [`SdkError`] when the client is closed, the queue is full, or an event field fails validation.
    ///
    /// # Examples
    ///
    /// ```
    /// use logbrew::{IssueEvent, LogBrewClient};
    ///
    /// let mut client = LogBrewClient::builder("checkout-service", "1.2.3")
    ///     .api_key("LOGBREW_API_KEY")
    ///     .build()?;
    /// client.issue(
    ///     "evt_issue_001",
    ///     "2026-06-02T10:00:02Z",
    ///     IssueEvent::new("Checkout timeout", "error")
    ///         .with_message("Request timed out after retry budget"),
    /// )?;
    /// assert_eq!(client.pending_events(), 1);
    /// # Ok::<(), logbrew::SdkError>(())
    /// ```
    #[inline]
    pub fn issue<IdInput, TimestampInput>(
        &mut self,
        id: IdInput,
        timestamp: TimestampInput,
        issue: IssueEvent,
    ) -> Result<(), SdkError>
    where
        IdInput: Into<String>,
        TimestampInput: Into<String>,
    {
        self.push_event("issue", id.into(), timestamp.into(), issue.attributes()?)
    }

    fn lock_state(&self) -> Result<MutexGuard<'_, ClientState>, SdkError> {
        self.inner
            .state
            .lock()
            .map_err(|_error| SdkError::new("queue_state_error", "delivery state is unavailable"))
    }

    /// Queue an explicit app-owned log event after validation.
    ///
    /// # Errors
    ///
    /// Returns an [`SdkError`] when the client is closed, the queue is full, or an event field fails validation.
    ///
    /// # Examples
    ///
    /// ```
    /// use logbrew::{LogBrewClient, LogEvent};
    ///
    /// let mut client = LogBrewClient::builder("checkout-service", "1.2.3")
    ///     .api_key("LOGBREW_API_KEY")
    ///     .build()?;
    /// client.log(
    ///     "evt_log_001",
    ///     "2026-06-02T10:00:03Z",
    ///     LogEvent::new("worker started", "info").with_logger("job-runner"),
    /// )?;
    /// assert_eq!(client.pending_events(), 1);
    /// # Ok::<(), logbrew::SdkError>(())
    /// ```
    #[inline]
    pub fn log<IdInput, TimestampInput>(
        &mut self,
        id: IdInput,
        timestamp: TimestampInput,
        log: LogEvent,
    ) -> Result<(), SdkError>
    where
        IdInput: Into<String>,
        TimestampInput: Into<String>,
    {
        self.push_event("log", id.into(), timestamp.into(), log.attributes()?)
    }

    /// Queue an explicit app-owned metric event with validated low-cardinality fields.
    ///
    /// # Errors
    ///
    /// Returns an [`SdkError`] when the client is closed, the queue is full, or an event field fails validation.
    ///
    /// # Examples
    ///
    /// ```
    /// use logbrew::{LogBrewClient, MetricEvent};
    ///
    /// let mut client = LogBrewClient::builder("checkout-service", "1.2.3")
    ///     .api_key("LOGBREW_API_KEY")
    ///     .build()?;
    /// client.metric(
    ///     "evt_metric_001",
    ///     "2026-06-02T10:00:06Z",
    ///     MetricEvent::new("checkout.request.duration", "histogram", 42.5, "ms", "delta")
    ///         .with_description("Duration of one completed checkout request."),
    /// )?;
    /// assert_eq!(client.pending_events(), 1);
    /// # Ok::<(), logbrew::SdkError>(())
    /// ```
    #[inline]
    pub fn metric<Id, Timestamp>(
        &mut self,
        id: Id,
        timestamp: Timestamp,
        metric: MetricEvent,
    ) -> Result<(), SdkError>
    where
        Id: Into<String>,
        Timestamp: Into<String>,
    {
        self.push_event("metric", id.into(), timestamp.into(), metric.attributes()?)
    }

    /// Return the queued event count currently buffered in memory.
    #[must_use]
    #[inline]
    pub fn pending_events(&self) -> usize {
        self.state_even_if_poisoned().queue.len()
    }

    /// Return the queued event batch as stable, pretty-printed JSON.
    ///
    /// # Errors
    ///
    /// Returns an [`SdkError`] when the queue state is unavailable or the events cannot be serialized.
    ///
    /// # Examples
    ///
    /// ```
    /// use logbrew::{LogBrewClient, LogEvent};
    ///
    /// let mut client = LogBrewClient::builder("checkout-service", "1.2.3")
    ///     .api_key("LOGBREW_API_KEY")
    ///     .build()?;
    /// client.log(
    ///     "evt_log_001",
    ///     "2026-06-02T10:00:03Z",
    ///     LogEvent::new("worker started", "info"),
    /// )?;
    /// let preview = client.preview_json()?;
    /// assert!(preview.contains("\"type\": \"log\""));
    /// # Ok::<(), logbrew::SdkError>(())
    /// ```
    #[inline]
    pub fn preview_json(&self) -> Result<String, SdkError> {
        let state = self.lock_state()?;
        let events = state.queue.events()?;
        drop(state);
        serde_json::to_string_pretty(&EventBatch {
            sdk: self.inner.sdk.clone(),
            events,
        })
        .map_err(|_error| {
            SdkError::new(
                "serialization_error",
                "queued events could not be previewed",
            )
        })
    }

    fn push_event(
        &self,
        event_type: &str,
        id: String,
        timestamp: String,
        mut attributes: Map<String, Value>,
    ) -> Result<(), SdkError> {
        self.require_open_for_capture()?;
        require_non_empty("event id", &id)?;
        require_timestamp(&timestamp)?;
        let event_context = attributes
            .remove("context")
            .map(context_from_value)
            .transpose()?;
        let signal_context = span_signal_context(event_type, &attributes);
        let context = merge_captured_contexts([
            self.inner.context.clone(),
            current_telemetry_context(),
            signal_context,
            event_context,
        ])?;
        if let Some(merged) = context {
            drop(attributes.insert("context".to_owned(), context_to_value(&merged)?));
        }
        let event = Event {
            event_type: event_type.to_owned(),
            timestamp,
            id,
            attributes,
        };
        let event_bytes = match serialize_bounded(&event, self.inner.max_event_bytes) {
            Ok(event_bytes) => event_bytes,
            Err(error) => {
                self.lock_state()?
                    .record_drop(if error.code == "event_too_large" {
                        DeliveryCodeCategory::EventTooLarge
                    } else {
                        DeliveryCodeCategory::Serialization
                    });

                return Err(error);
            }
        };

        let pending_events = self.lock_state()?.admit_event(event_bytes)?;
        if let Some(automatic) = self.inner.automatic.as_ref()
            && let Err(error) = automatic.notify_retained(&self.inner, pending_events)
        {
            drop(error);
            let mut state = self.lock_state()?;
            state.last_outcome = DeliveryOutcome::Failed;
            state.last_code = DeliveryCodeCategory::State;
            drop(state);
        }
        Ok(())
    }

    /// Queue an explicit app-owned release event after validation.
    ///
    /// # Errors
    ///
    /// Returns an [`SdkError`] when the client is closed, the queue is full, or an event field fails validation.
    ///
    /// # Examples
    ///
    /// ```
    /// use logbrew::{LogBrewClient, ReleaseEvent};
    ///
    /// let mut client = LogBrewClient::builder("checkout-service", "1.2.3")
    ///     .api_key("LOGBREW_API_KEY")
    ///     .build()?;
    /// client.release(
    ///     "evt_release_001",
    ///     "2026-06-02T10:00:00Z",
    ///     ReleaseEvent::new("1.2.3").with_commit("abc123def456"),
    /// )?;
    /// assert_eq!(client.pending_events(), 1);
    /// # Ok::<(), logbrew::SdkError>(())
    /// ```
    #[inline]
    pub fn release<IdInput, TimestampInput>(
        &mut self,
        id: IdInput,
        timestamp: TimestampInput,
        release: ReleaseEvent,
    ) -> Result<(), SdkError>
    where
        IdInput: Into<String>,
        TimestampInput: Into<String>,
    {
        self.push_event(
            "release",
            id.into(),
            timestamp.into(),
            release.attributes()?,
        )
    }

    fn require_open_for_capture(&self) -> Result<(), SdkError> {
        self.lock_state()?.lifecycle.require_open_for_capture()
    }

    /// Flush queued events, then mark the client closed so later writes fail.
    ///
    /// # Errors
    ///
    /// Returns an [`SdkError`] when the client is closed, the queue is busy, or delivery fails; undelivered events stay queued.
    ///
    /// # Examples
    ///
    /// ```
    /// use logbrew::{LogBrewClient, LogEvent, RecordingTransport};
    ///
    /// let mut client = LogBrewClient::builder("checkout-service", "1.2.3")
    ///     .api_key("LOGBREW_API_KEY")
    ///     .build()?;
    /// client.log(
    ///     "evt_log_001",
    ///     "2026-06-02T10:00:03Z",
    ///     LogEvent::new("worker stopping", "info"),
    /// )?;
    ///
    /// let mut transport = RecordingTransport::always_accept();
    /// client.shutdown(&mut transport)?;
    /// assert!(client.delivery_health().closed);
    ///
    /// let late = client.log(
    ///     "evt_log_002",
    ///     "2026-06-02T10:00:04Z",
    ///     LogEvent::new("too late", "info"),
    /// );
    /// assert!(late.is_err());
    /// # Ok::<(), logbrew::SdkError>(())
    /// ```
    #[inline]
    pub fn shutdown<T>(&mut self, transport: &mut T) -> Result<TransportResponse, SdkError>
    where
        T: Transport,
    {
        if let Some(automatic) = self.inner.automatic.as_ref() {
            automatic.stop_and_join()?;
        }
        self.inner.deliver(transport, true)
    }

    /// Stop automatic scheduling, drain its start snapshot once, and close on success.
    ///
    /// # Errors
    ///
    /// Returns an [`SdkError`] when no owned transport is configured or delivery fails; undelivered events stay queued.
    #[inline]
    pub fn shutdown_owned(&mut self) -> Result<TransportResponse, SdkError> {
        let automatic =
            self.inner.automatic.as_ref().ok_or_else(|| {
                SdkError::new("transport_error", "owned transport is not configured")
            })?;
        automatic.shutdown_owned(&self.inner)
    }

    /// Queue an explicit app-owned span event after validation.
    ///
    /// # Errors
    ///
    /// Returns an [`SdkError`] when the client is closed, the queue is full, or an event field fails validation.
    ///
    /// # Examples
    ///
    /// ```
    /// use logbrew::{LogBrewClient, SpanEvent};
    ///
    /// let mut client = LogBrewClient::builder("checkout-service", "1.2.3")
    ///     .api_key("LOGBREW_API_KEY")
    ///     .build()?;
    /// client.span(
    ///     "evt_span_001",
    ///     "2026-06-02T10:00:04Z",
    ///     SpanEvent::new("GET /health", "4bf92f3577b34da6a3ce929d0e0e4736", "00f067aa0ba902b7", "ok")
    ///         .with_duration_ms(12.5),
    /// )?;
    /// assert_eq!(client.pending_events(), 1);
    /// # Ok::<(), logbrew::SdkError>(())
    /// ```
    #[inline]
    pub fn span<IdInput, TimestampInput>(
        &mut self,
        id: IdInput,
        timestamp: TimestampInput,
        span: SpanEvent,
    ) -> Result<(), SdkError>
    where
        IdInput: Into<String>,
        TimestampInput: Into<String>,
    {
        self.push_event("span", id.into(), timestamp.into(), span.attributes()?)
    }

    fn state_even_if_poisoned(&self) -> MutexGuard<'_, ClientState> {
        self.inner
            .state
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }
}

struct ClientInner {
    sdk: SdkInfo,
    api_key: String,
    max_retries: u32,
    max_batch_events: usize,
    max_request_body_bytes: usize,
    max_event_bytes: usize,
    request_prefix: Vec<u8>,
    context: Option<TelemetryContext>,
    automatic: Option<Arc<AutomaticDelivery>>,
    client_owners: AtomicUsize,
    state: Mutex<ClientState>,
}

impl ClientInner {
    fn acknowledge(&self, prefix: &Arc<FrozenPrefix>) -> Result<(), SdkError> {
        let mut state = self.lock_state()?;
        let Some(current) = state.frozen_prefix.as_ref() else {
            return Err(SdkError::new(
                "queue_state_error",
                "delivery prefix acknowledgement is unavailable",
            ));
        };
        if !Arc::ptr_eq(current, prefix) {
            return Err(SdkError::new(
                "queue_state_error",
                "delivery prefix acknowledgement did not match",
            ));
        }
        let _acknowledged_bytes = state.queue.validate_acknowledge(prefix)?;
        #[cfg(feature = "persistence")]
        if let Some(disk) = state.disk_queue.as_mut() {
            disk.acknowledge(prefix.disk_sequences())?;
        }
        state.queue.acknowledge(prefix)?;
        state.frozen_prefix = None;
        drop(state);
        Ok(())
    }

    fn classify_attempt(
        &self,
        attempt: Result<TransportResponse, TransportError>,
        can_retry: bool,
    ) -> AttemptOutcome {
        match attempt {
            Ok(response) if (200..300).contains(&response.status_code) => {
                AttemptOutcome::Accepted(response.status_code)
            }
            Ok(response) if response.status_code == 401 => AttemptOutcome::Failed(
                SdkError::new("unauthenticated", "transport rejected the API key"),
                DeliveryCodeCategory::Authentication,
            ),
            Ok(response) if response.status_code == 429 => {
                let code = response.error_code.as_deref();
                let timed = code != Some("usage_limit_exceeded")
                    && (response.retry_after.is_some() || code == Some("rate_limited"));
                self.state_even_if_poisoned().rate_limit_wait = match (timed, response.retry_after)
                {
                    (false, _) => RateLimitWait::NotLimited,
                    (true, None) => RateLimitWait::Backoff,
                    (true, Some(retry_after)) => RateLimitWait::RetryAfter(retry_after),
                };
                AttemptOutcome::Failed(
                    SdkError::new("quota_exhausted", "transport temporarily rejected delivery"),
                    if timed {
                        DeliveryCodeCategory::Server
                    } else {
                        DeliveryCodeCategory::Rejected
                    },
                )
            }
            Ok(response) => {
                let server_error = response.status_code == 408 || response.status_code >= 500;
                if server_error && can_retry {
                    AttemptOutcome::Retry
                } else {
                    AttemptOutcome::Failed(
                        SdkError::new("transport_error", "transport did not accept delivery"),
                        if server_error {
                            DeliveryCodeCategory::Server
                        } else {
                            DeliveryCodeCategory::Rejected
                        },
                    )
                }
            }
            Err(error) if error.retryable && can_retry => AttemptOutcome::Retry,
            Err(error) => {
                let category = if error.code == "network_failure" {
                    DeliveryCodeCategory::Network
                } else {
                    DeliveryCodeCategory::Rejected
                };
                AttemptOutcome::Failed(SdkError::new(error.code, error.message), category)
            }
        }
    }

    fn deliver<T>(
        &self,
        transport: &mut T,
        close_on_success: bool,
    ) -> Result<TransportResponse, SdkError>
    where
        T: Transport + ?Sized,
    {
        let snapshot_end = {
            let mut state = self.lock_state()?;
            state.begin_delivery(close_on_success)?;
            state.queue.last_sequence()
        };

        let result = self.deliver_snapshot(transport, snapshot_end);
        let mut state = self.lock_state()?;
        state.add_totals(result.totals());
        match result {
            DeliveryResult::Accepted(response) => {
                state.lifecycle.finish_delivery(true);
                let outcome = if state.lifecycle == ClientLifecycle::Closed {
                    #[cfg(feature = "persistence")]
                    if let Some(mut disk) = state.disk_queue.take() {
                        disk.close();
                    }
                    Some(DeliveryOutcome::Closed)
                } else {
                    (response.accepted_events > 0).then_some(DeliveryOutcome::Delivered)
                };
                if let Some(last_outcome) = outcome {
                    state.last_outcome = last_outcome;
                    state.last_code = DeliveryCodeCategory::None;
                }
                Ok(response)
            }
            DeliveryResult::Failed(failure) => {
                state.lifecycle.finish_delivery(false);
                state.last_outcome = DeliveryOutcome::Failed;
                state.last_code = failure.category;
                drop(state);
                Err(failure.error)
            }
        }
    }

    fn deliver_prefix<T>(
        &self,
        transport: &mut T,
        prefix: &Arc<FrozenPrefix>,
        totals: &mut DeliveryTotals,
    ) -> Result<u16, (SdkError, DeliveryCodeCategory)>
    where
        T: Transport + ?Sized,
    {
        let max_attempts = self.max_retries.saturating_add(1);
        let mut batch_attempts = 0_u32;
        loop {
            batch_attempts = batch_attempts.saturating_add(1);
            totals.attempts = totals.attempts.saturating_add(1);
            let can_retry = batch_attempts < max_attempts;
            match self.classify_attempt(transport.send(&self.api_key, prefix.body()), can_retry) {
                AttemptOutcome::Accepted(status_code) => {
                    self.acknowledge(prefix)
                        .map_err(|error| (error, DeliveryCodeCategory::Acknowledgement))?;
                    return Ok(status_code);
                }
                AttemptOutcome::Retry => {}
                AttemptOutcome::Failed(error, category) => return Err((error, category)),
            }
        }
    }

    fn deliver_snapshot<T>(&self, transport: &mut T, snapshot_end: Option<u64>) -> DeliveryResult
    where
        T: Transport + ?Sized,
    {
        let Some(end) = snapshot_end else {
            return DeliveryResult::Accepted(TransportResponse {
                attempts: 0,
                ..TransportResponse::new(204)
            });
        };
        let mut totals = DeliveryTotals::default();
        let mut final_status = 204;

        loop {
            let prefix = match self.next_prefix(end) {
                Ok(Some(prefix)) => prefix,
                Ok(None) => {
                    return DeliveryResult::Accepted(TransportResponse {
                        attempts: totals.attempts,
                        batches: totals.batches,
                        accepted_events: totals.accepted_events,
                        ..TransportResponse::new(final_status)
                    });
                }
                Err(error) => {
                    let category = if error.code == "serialization_error" {
                        DeliveryCodeCategory::Serialization
                    } else {
                        DeliveryCodeCategory::State
                    };
                    return DeliveryResult::Failed(DeliveryFailure {
                        error,
                        category,
                        totals,
                    });
                }
            };
            match self.deliver_prefix(transport, &prefix, &mut totals) {
                Ok(status_code) => {
                    final_status = status_code;
                    totals.batches = totals.batches.saturating_add(1);
                    totals.accepted_events =
                        totals.accepted_events.saturating_add(prefix.event_count());
                }
                Err((error, category)) => {
                    return DeliveryResult::Failed(DeliveryFailure {
                        error,
                        category,
                        totals,
                    });
                }
            }
        }
    }

    fn delivery_in_flight(&self) -> bool {
        self.state_even_if_poisoned().lifecycle.delivery_in_flight()
    }

    fn last_code(&self) -> DeliveryCodeCategory {
        self.state_even_if_poisoned().last_code
    }

    fn lock_state(&self) -> Result<MutexGuard<'_, ClientState>, SdkError> {
        self.state
            .lock()
            .map_err(|_error| SdkError::new("queue_state_error", "delivery state is unavailable"))
    }

    fn next_prefix(&self, snapshot_end: u64) -> Result<Option<Arc<FrozenPrefix>>, SdkError> {
        let mut state = self.lock_state()?;
        if let Some(prefix) = state.frozen_prefix.as_ref() {
            return Ok(Some(Arc::clone(prefix)));
        }
        let prefix = state.queue.freeze(
            snapshot_end,
            &self.request_prefix,
            self.max_batch_events,
            self.max_request_body_bytes,
        )?;
        #[cfg(feature = "persistence")]
        if let Some(ref frozen) = prefix
            && let Some(disk) = state.disk_queue.as_ref()
        {
            disk.persist_prefix(frozen)?;
        }
        state.frozen_prefix.clone_from(&prefix);
        drop(state);
        Ok(prefix)
    }

    fn pending_events(&self) -> usize {
        self.state_even_if_poisoned().queue.len()
    }

    fn rate_limit_wait(&self) -> RateLimitWait {
        self.state_even_if_poisoned().rate_limit_wait
    }

    fn record_automatic_outcome(&self, outcome: DeliveryOutcome) {
        self.state_even_if_poisoned().last_outcome = outcome;
    }

    fn record_automatic_state_failure(&self) {
        let mut state = self.state_even_if_poisoned();
        state.last_outcome = DeliveryOutcome::Failed;
        state.last_code = DeliveryCodeCategory::State;
    }

    fn state_even_if_poisoned(&self) -> MutexGuard<'_, ClientState> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[derive(Debug)]
struct ClientState {
    queue: DeliveryQueue,
    #[cfg(feature = "persistence")]
    disk_queue: Option<DiskQueue>,
    frozen_prefix: Option<Arc<FrozenPrefix>>,
    lifecycle: ClientLifecycle,
    dropped_events: u64,
    attempts: u64,
    batches: u64,
    accepted_events: u64,
    last_outcome: DeliveryOutcome,
    last_code: DeliveryCodeCategory,
    rate_limit_wait: RateLimitWait,
}

impl ClientState {
    fn add_totals(&mut self, totals: DeliveryTotals) {
        self.attempts = self.attempts.saturating_add(u64::from(totals.attempts));
        self.batches = self.batches.saturating_add(u64::from(totals.batches));
        self.accepted_events = self
            .accepted_events
            .saturating_add(u64::try_from(totals.accepted_events).unwrap_or(u64::MAX));
    }

    fn admit_event(&mut self, event_bytes: Vec<u8>) -> Result<usize, SdkError> {
        self.lifecycle.require_open_for_capture()?;
        match self.queue.check_admission(event_bytes.len()) {
            Ok(()) => {}
            Err(QueueAdmissionError::Full) => {
                self.record_drop(DeliveryCodeCategory::QueueFull);
                return Err(SdkError::new("queue_full", "delivery queue is full"));
            }
            Err(QueueAdmissionError::Unavailable) => {
                self.record_drop(DeliveryCodeCategory::State);
                return Err(SdkError::new(
                    "queue_unavailable",
                    "delivery queue could not retain the event",
                ));
            }
        }
        #[cfg(feature = "persistence")]
        let push_result = if let Some(disk) = self.disk_queue.as_mut() {
            let disk_sequence = match disk.append(&event_bytes) {
                Ok(sequence) => sequence,
                Err(error) => {
                    self.record_drop(DeliveryCodeCategory::State);
                    return Err(error);
                }
            };
            self.queue
                .push_with_disk_sequence(disk_sequence, event_bytes)
        } else {
            self.queue.push(event_bytes)
        };
        #[cfg(not(feature = "persistence"))]
        let push_result = self.queue.push(event_bytes);

        match push_result {
            Ok(()) => {
                self.last_outcome = DeliveryOutcome::Queued;
                self.last_code = DeliveryCodeCategory::None;
                Ok(self.queue.len())
            }
            Err(QueueAdmissionError::Full) => {
                self.record_drop(DeliveryCodeCategory::QueueFull);
                Err(SdkError::new("queue_full", "delivery queue is full"))
            }
            Err(QueueAdmissionError::Unavailable) => {
                self.record_drop(DeliveryCodeCategory::State);
                Err(SdkError::new(
                    "queue_unavailable",
                    "delivery queue could not retain the event",
                ))
            }
        }
    }

    fn begin_delivery(&mut self, close_on_success: bool) -> Result<(), SdkError> {
        self.lifecycle.begin_delivery(close_on_success)?;
        self.rate_limit_wait = RateLimitWait::NotLimited;
        Ok(())
    }

    #[cfg(feature = "persistence")]
    fn from_disk(
        queue: DeliveryQueue,
        disk_queue: DiskQueue,
        frozen_prefix: Option<FrozenPrefix>,
        discarded_events: u64,
    ) -> Self {
        let (last_outcome, last_code) = if discarded_events > 0 {
            (DeliveryOutcome::Dropped, DeliveryCodeCategory::State)
        } else {
            (DeliveryOutcome::Idle, DeliveryCodeCategory::None)
        };
        Self {
            queue,
            disk_queue: Some(disk_queue),
            frozen_prefix: frozen_prefix.map(Arc::new),
            lifecycle: ClientLifecycle::Open,
            dropped_events: discarded_events,
            attempts: 0,
            batches: 0,
            accepted_events: 0,
            last_outcome,
            last_code,
            rate_limit_wait: RateLimitWait::NotLimited,
        }
    }

    fn health_snapshot(&self, automatic: AutomaticHealth) -> DeliveryHealthSnapshot {
        DeliveryHealthSnapshot {
            pending_events: self.queue.len(),
            pending_event_bytes: self.queue.event_bytes(),
            dropped_events: self.dropped_events,
            closed: self.lifecycle == ClientLifecycle::Closed,
            attempts: self.attempts,
            batches: self.batches,
            accepted_events: self.accepted_events,
            last_outcome: self.last_outcome,
            last_code: self.last_code,
            automatic_enabled: automatic.enabled,
            automatic_running: automatic.running,
            delivery_in_flight: self.lifecycle.delivery_in_flight(),
            wake_coalesced: automatic.wake_coalesced,
            consecutive_failures: automatic.consecutive_failures,
            pause_reason: automatic.pause_reason,
            next_retry_delay: automatic.next_retry_delay,
        }
    }

    const fn new(max_queue_events: usize, max_queue_bytes: usize) -> Self {
        Self {
            queue: DeliveryQueue::new(max_queue_events, max_queue_bytes),
            #[cfg(feature = "persistence")]
            disk_queue: None,
            frozen_prefix: None,
            lifecycle: ClientLifecycle::Open,
            dropped_events: 0,
            attempts: 0,
            batches: 0,
            accepted_events: 0,
            last_outcome: DeliveryOutcome::Idle,
            last_code: DeliveryCodeCategory::None,
            rate_limit_wait: RateLimitWait::NotLimited,
        }
    }

    const fn record_drop(&mut self, category: DeliveryCodeCategory) {
        self.dropped_events = self.dropped_events.saturating_add(1);
        self.last_outcome = DeliveryOutcome::Dropped;
        self.last_code = category;
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ClientLifecycle {
    Closed,
    Delivering,
    Open,
    ShuttingDown,
}

impl ClientLifecycle {
    fn begin_delivery(&mut self, close_on_success: bool) -> Result<(), SdkError> {
        self.require_open_for_capture()?;
        if *self == Self::Delivering {
            return Err(SdkError::new(
                "queue_busy_error",
                "delivery is already in progress",
            ));
        }
        *self = if close_on_success {
            Self::ShuttingDown
        } else {
            Self::Delivering
        };
        Ok(())
    }

    const fn delivery_in_flight(self) -> bool {
        matches!(self, Self::Delivering | Self::ShuttingDown)
    }

    const fn finish_delivery(&mut self, accepted: bool) {
        *self = match *self {
            Self::ShuttingDown if accepted => Self::Closed,
            Self::Delivering | Self::ShuttingDown | Self::Open => Self::Open,
            Self::Closed => Self::Closed,
        };
    }

    fn require_open_for_capture(self) -> Result<(), SdkError> {
        match self {
            Self::Delivering | Self::Open => Ok(()),
            Self::Closed | Self::ShuttingDown => Err(SdkError::new(
                "shutdown_error",
                "client is already shut down",
            )),
        }
    }
}

#[derive(Clone, Copy, Debug, Default)]
struct DeliveryTotals {
    attempts: u32,
    batches: u32,
    accepted_events: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RateLimitWait {
    Backoff,
    NotLimited,
    RetryAfter(Duration),
}

enum AttemptOutcome {
    Accepted(u16),
    Failed(SdkError, DeliveryCodeCategory),
    Retry,
}

enum DeliveryResult {
    Accepted(TransportResponse),
    Failed(DeliveryFailure),
}

impl DeliveryResult {
    const fn totals(&self) -> DeliveryTotals {
        match *self {
            Self::Accepted(ref response) => DeliveryTotals {
                attempts: response.attempts,
                batches: response.batches,
                accepted_events: response.accepted_events,
            },
            Self::Failed(ref failure) => failure.totals,
        }
    }
}

struct DeliveryFailure {
    error: SdkError,
    category: DeliveryCodeCategory,
    totals: DeliveryTotals,
}

#[cfg(feature = "persistence")]
fn build_client_state(
    max_queue_events: usize,
    max_queue_bytes: usize,
    disk_config: Option<&DiskQueueConfig>,
    disk_limits: DiskQueueLimits,
    request_prefix: &[u8],
) -> Result<ClientState, SdkError> {
    if let Some(config) = disk_config {
        let (disk_queue, recovered) =
            DiskQueue::open(&config.directory, disk_limits, request_prefix)?;
        let queue =
            DeliveryQueue::from_recovered(max_queue_events, max_queue_bytes, recovered.events);
        return Ok(ClientState::from_disk(
            queue,
            disk_queue,
            recovered.frozen_prefix,
            recovered.discarded_events,
        ));
    }
    Ok(ClientState::new(max_queue_events, max_queue_bytes))
}

fn effective_queue_limits(
    max_queue_events: usize,
    max_queue_bytes: usize,
    #[cfg(feature = "persistence")] disk_config: Option<&DiskQueueConfig>,
) -> Result<(usize, usize), SdkError> {
    validate_limit("max_queue_events", max_queue_events)?;
    validate_limit("max_queue_bytes", max_queue_bytes)?;
    #[cfg(feature = "persistence")]
    if let Some(config) = disk_config {
        let events = config.max_events.unwrap_or(max_queue_events);
        let bytes = config.max_bytes.unwrap_or(max_queue_bytes);
        validate_limit("disk_queue.max_events", events)?;
        validate_limit("disk_queue.max_bytes", bytes)?;
        return Ok((events, bytes));
    }
    Ok((max_queue_events, max_queue_bytes))
}

fn validate_automatic_config(config: AutomaticDeliveryConfig) -> Result<(), SdkError> {
    if config.interval.is_zero() {
        return Err(SdkError::new(
            "config_error",
            "automatic delivery interval must be positive",
        ));
    }
    validate_deadline("automatic delivery interval", config.interval)?;
    validate_limit("automatic delivery threshold", config.threshold)?;
    if config.retry_base_delay.is_zero() {
        return Err(SdkError::new(
            "config_error",
            "automatic retry base delay must be positive",
        ));
    }
    validate_deadline("automatic retry base delay", config.retry_base_delay)?;
    validate_deadline("automatic retry maximum delay", config.retry_max_delay)?;
    if config.retry_max_delay < config.retry_base_delay {
        return Err(SdkError::new(
            "config_error",
            "automatic retry maximum delay must not be shorter than its base delay",
        ));
    }
    Ok(())
}

fn validate_limit(name: &str, value: usize) -> Result<(), SdkError> {
    if value == 0 {
        return Err(SdkError::new(
            "config_error",
            format!("{name} must be positive"),
        ));
    }
    Ok(())
}

fn validate_deadline(name: &str, value: Duration) -> Result<(), SdkError> {
    if Instant::now().checked_add(value).is_none() {
        return Err(SdkError::new(
            "config_error",
            format!("{name} exceeds the supported scheduling range"),
        ));
    }
    Ok(())
}

fn resolve_server_api_key(explicit: Option<String>) -> Result<String, SdkError> {
    explicit
        .into_iter()
        .chain(env::var(SERVER_API_KEY_VARIABLE).ok())
        .map(|key| key.trim().to_owned())
        .find(|key| !key.is_empty())
        .ok_or_else(|| {
            SdkError::new(
                "config_error",
                format!("set {SERVER_API_KEY_VARIABLE} or pass api_key"),
            )
        })
}

fn request_prefix(sdk_json: &[u8]) -> Result<Vec<u8>, SdkError> {
    let mut prefix = Vec::new();
    let capacity = b"{\"sdk\":"
        .len()
        .checked_add(sdk_json.len())
        .and_then(|size| size.checked_add(b",\"events\":[".len()))
        .ok_or_else(|| SdkError::new("serialization_error", "SDK batch envelope is too large"))?;
    prefix.try_reserve_exact(capacity).map_err(|_error| {
        SdkError::new(
            "serialization_error",
            "SDK batch envelope could not be allocated",
        )
    })?;
    prefix.extend_from_slice(b"{\"sdk\":");
    prefix.extend_from_slice(sdk_json);
    prefix.extend_from_slice(b",\"events\":[");
    Ok(prefix)
}

fn span_signal_context(
    event_type: &str,
    attributes: &Map<String, Value>,
) -> Option<TelemetryContext> {
    if event_type != "span" {
        return None;
    }
    let trace_id = attributes.get("traceId")?.as_str()?;
    let span_id = attributes.get("spanId")?.as_str()?;
    let mut trace = TelemetryTraceContext::new(trace_id).with_span_id(span_id);
    if let Some(parent_span_id) = attributes.get("parentSpanId").and_then(Value::as_str) {
        trace = trace.with_parent_span_id(parent_span_id);
    }
    validate_telemetry_context(&TelemetryContext::new().with_trace(trace)).ok()
}
