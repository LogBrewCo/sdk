use crate::breadcrumb_scope::{self, RequestHistory};
use crate::http_fields::{duration_millis, normalize_method, sanitize_route_template};
use crate::issue_diagnostics::{error_type_name, require_exception_type};
use crate::request_source::with_request_source;
use crate::telemetry_context::merge_captured_contexts;
use crate::{
    HttpClientSpan, HttpRequestTelemetry, HttpRequestTelemetryEvents, IssueBreadcrumb, IssueEvent,
    IssueException, IssueExceptionMechanism, Metadata, SdkError, SharedLogBrewClient,
    TelemetryContext, TelemetryNamedVersion, TelemetryResource, TelemetryTraceContext, Traceparent,
    activate_telemetry_context, merge_telemetry_contexts, request_source_tags, require_non_empty,
};
use alloc::collections::BTreeMap;
use alloc::sync::Arc;
use core::any::type_name;
use core::fmt;
use core::future::poll_fn;
use core::pin::Pin;
use core::task::{Context, Poll};
use http_types::header::{HOST, REFERER};
use http_types::uri::Authority;
use http_types::{HeaderValue, Request, Response};
use serde_json::Value;
use std::time::Instant;
use tower::{Layer, Service};

/// App-provided trace and span identifiers for one Tower request.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TowerRequestIds {
    /// Fallback trace ID used when there is no valid incoming W3C traceparent.
    pub trace_id: String,
    /// Child span ID used for the LogBrew request span and outgoing traceparent.
    pub span_id: String,
    /// Optional parent span ID used when no valid request traceparent is already present.
    pub parent_span_id: Option<String>,
}

impl TowerRequestIds {
    /// Create request IDs from app-owned trace and span generators.
    #[inline]
    pub fn new<TraceId, SpanId>(trace_id: TraceId, span_id: SpanId) -> Self
    where
        TraceId: Into<String>,
        SpanId: Into<String>,
    {
        Self {
            trace_id: trace_id.into(),
            span_id: span_id.into(),
            parent_span_id: None,
        }
    }

    /// Attach an app-owned parent span ID for outbound client spans.
    #[must_use]
    #[inline]
    pub fn with_parent_span_id<ParentSpanId>(mut self, parent_span_id: ParentSpanId) -> Self
    where
        ParentSpanId: Into<String>,
    {
        self.parent_span_id = Some(parent_span_id.into());
        self
    }
}

/// Tower `Layer` that scopes handler events to a request and queues its span and duration metric.
///
/// Every event of the request carries its visit source (see [`request_source_tags`]): the
/// `utm_source`, `utm_medium`, and `utm_campaign` query values and the host name of an outside
/// `Referer` header. Tags set in [`Self::with_context`], a scoped context, or the event win.
#[derive(Clone)]
pub struct TowerRequestTelemetryLayer<R, I, T> {
    client: SharedLogBrewClient,
    route_template: R,
    request_ids: I,
    timestamp: T,
    metadata: Metadata,
    span_event_id_prefix: String,
    metric_event_id_prefix: String,
    capture_error_issues: bool,
    error_issue_event_id_prefix: String,
    context: Option<TelemetryContext>,
}

impl<R, I, T> fmt::Debug for TowerRequestTelemetryLayer<R, I, T> {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TowerRequestTelemetryLayer")
            .field("metadata", &self.metadata)
            .field("span_event_id_prefix", &self.span_event_id_prefix)
            .field("metric_event_id_prefix", &self.metric_event_id_prefix)
            .field("capture_error_issues", &self.capture_error_issues)
            .field(
                "error_issue_event_id_prefix",
                &self.error_issue_event_id_prefix,
            )
            .field("context", &self.context)
            .finish_non_exhaustive()
    }
}

impl<R, I, T> TowerRequestTelemetryLayer<R, I, T> {
    /// Build a Tower request telemetry layer from app-owned extraction and ID functions.
    #[inline]
    pub fn new(
        client: SharedLogBrewClient,
        route_template: R,
        request_ids: I,
        timestamp: T,
    ) -> Self {
        Self {
            client,
            route_template,
            request_ids,
            timestamp,
            metadata: Metadata::new(),
            span_event_id_prefix: "evt_http_request_span".to_owned(),
            metric_event_id_prefix: "evt_http_request_duration".to_owned(),
            capture_error_issues: false,
            error_issue_event_id_prefix: "evt_tower_request_issue".to_owned(),
            context: None,
        }
    }

    /// Attach shared service, deployment, application, session, subject, or tag context.
    #[must_use]
    #[inline]
    pub fn with_context(mut self, context: TelemetryContext) -> Self {
        self.context = Some(context);
        self
    }

    /// Override the error-issue event ID prefix appended with the request span ID.
    #[must_use]
    #[inline]
    pub fn with_error_issue_event_id_prefix<Prefix>(mut self, prefix: Prefix) -> Self
    where
        Prefix: Into<String>,
    {
        self.error_issue_event_id_prefix = prefix.into();
        self
    }

    /// Opt in to one issue when the wrapped Tower service returns an error or a 5xx response.
    ///
    /// A service error gives a typed issue with the concrete Rust error type, `tower.service`
    /// mechanism, and handled state. A 5xx response, as an Axum handler returns, gives an issue
    /// titled with the method, route template, and status, with `tower.response` mechanism.
    /// Both carry exact request-span correlation, the completion timestamp, and the request's
    /// breadcrumbs, ending with one `http.request` breadcrumb. They also carry the scoped context
    /// that code inside the request activated, such as a user set with
    /// [`with_telemetry_context_async`](crate::with_telemetry_context_async) in an inner
    /// middleware. They do not format the error or capture request values.
    #[must_use]
    #[inline]
    pub const fn with_error_issues(mut self) -> Self {
        self.capture_error_issues = true;
        self
    }

    /// Override event ID prefixes. The child span ID is appended to keep IDs stable per request.
    #[must_use]
    #[inline]
    pub fn with_event_id_prefixes<SpanEventIdPrefixInput, MetricEventIdPrefix>(
        mut self,
        span_event_id_prefix: SpanEventIdPrefixInput,
        metric_event_id_prefix: MetricEventIdPrefix,
    ) -> Self
    where
        SpanEventIdPrefixInput: Into<String>,
        MetricEventIdPrefix: Into<String>,
    {
        self.span_event_id_prefix = span_event_id_prefix.into();
        self.metric_event_id_prefix = metric_event_id_prefix.into();
        self
    }

    /// Attach primitive, low-cardinality metadata copied into every queued request event.
    #[must_use]
    #[inline]
    pub fn with_metadata(mut self, metadata: Metadata) -> Self {
        self.metadata = metadata;
        self
    }
}

impl<S, R, I, T> Layer<S> for TowerRequestTelemetryLayer<R, I, T>
where
    R: Clone,
    I: Clone,
    T: Clone,
{
    type Service = TowerRequestTelemetryService<S, R, I, T>;

    #[inline]
    fn layer(&self, inner: S) -> Self::Service {
        TowerRequestTelemetryService {
            inner,
            client: Arc::clone(&self.client),
            route_template: self.route_template.clone(),
            request_ids: self.request_ids.clone(),
            timestamp: self.timestamp.clone(),
            metadata: self.metadata.clone(),
            span_event_id_prefix: self.span_event_id_prefix.clone(),
            metric_event_id_prefix: self.metric_event_id_prefix.clone(),
            capture_error_issues: self.capture_error_issues,
            error_issue_event_id_prefix: self.error_issue_event_id_prefix.clone(),
            context: self.context.clone(),
        }
    }
}

/// Tower service produced by `TowerRequestTelemetryLayer`.
#[derive(Clone)]
pub struct TowerRequestTelemetryService<S, R, I, T> {
    inner: S,
    client: SharedLogBrewClient,
    route_template: R,
    request_ids: I,
    timestamp: T,
    metadata: Metadata,
    span_event_id_prefix: String,
    metric_event_id_prefix: String,
    capture_error_issues: bool,
    error_issue_event_id_prefix: String,
    context: Option<TelemetryContext>,
}

impl<S, R, I, T> fmt::Debug for TowerRequestTelemetryService<S, R, I, T> {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TowerRequestTelemetryService")
            .field("metadata", &self.metadata)
            .field("span_event_id_prefix", &self.span_event_id_prefix)
            .field("metric_event_id_prefix", &self.metric_event_id_prefix)
            .field("capture_error_issues", &self.capture_error_issues)
            .field(
                "error_issue_event_id_prefix",
                &self.error_issue_event_id_prefix,
            )
            .field("context", &self.context)
            .finish_non_exhaustive()
    }
}

/// Optional Tower `Layer` that injects W3C propagation and queues outbound HTTP spans.
#[derive(Clone)]
pub struct TowerHttpClientSpanLayer<R, I, T> {
    client: SharedLogBrewClient,
    route_template: R,
    request_ids: I,
    timestamp: T,
    metadata: Metadata,
    span_event_id_prefix: String,
    context: Option<TelemetryContext>,
}

impl<R, I, T> fmt::Debug for TowerHttpClientSpanLayer<R, I, T> {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TowerHttpClientSpanLayer")
            .field("metadata", &self.metadata)
            .field("span_event_id_prefix", &self.span_event_id_prefix)
            .field("context", &self.context)
            .finish_non_exhaustive()
    }
}

impl<R, I, T> TowerHttpClientSpanLayer<R, I, T> {
    /// Build a Tower outbound HTTP span layer from app-owned extraction and ID functions.
    #[inline]
    pub fn new(
        client: SharedLogBrewClient,
        route_template: R,
        request_ids: I,
        timestamp: T,
    ) -> Self {
        Self {
            client,
            route_template,
            request_ids,
            timestamp,
            metadata: Metadata::new(),
            span_event_id_prefix: "evt_http_client_span".to_owned(),
            context: None,
        }
    }

    /// Attach shared service, deployment, application, session, subject, or tag context.
    #[must_use]
    #[inline]
    pub fn with_context(mut self, context: TelemetryContext) -> Self {
        self.context = Some(context);
        self
    }

    /// Override the event ID prefix. The child span ID is appended per request.
    #[must_use]
    #[inline]
    pub fn with_event_id_prefix<SpanEventIdPrefix>(
        mut self,
        span_event_id_prefix: SpanEventIdPrefix,
    ) -> Self
    where
        SpanEventIdPrefix: Into<String>,
    {
        self.span_event_id_prefix = span_event_id_prefix.into();
        self
    }

    /// Attach primitive, low-cardinality metadata copied into every queued client span.
    #[must_use]
    #[inline]
    pub fn with_metadata(mut self, metadata: Metadata) -> Self {
        self.metadata = metadata;
        self
    }
}

impl<S, R, I, T> Layer<S> for TowerHttpClientSpanLayer<R, I, T>
where
    R: Clone,
    I: Clone,
    T: Clone,
{
    type Service = TowerHttpClientSpanService<S, R, I, T>;

    #[inline]
    fn layer(&self, inner: S) -> Self::Service {
        TowerHttpClientSpanService {
            inner,
            client: Arc::clone(&self.client),
            route_template: self.route_template.clone(),
            request_ids: self.request_ids.clone(),
            timestamp: self.timestamp.clone(),
            metadata: self.metadata.clone(),
            span_event_id_prefix: self.span_event_id_prefix.clone(),
            context: self.context.clone(),
        }
    }
}

/// Tower service produced by `TowerHttpClientSpanLayer`.
#[derive(Clone)]
pub struct TowerHttpClientSpanService<S, R, I, T> {
    inner: S,
    client: SharedLogBrewClient,
    route_template: R,
    request_ids: I,
    timestamp: T,
    metadata: Metadata,
    span_event_id_prefix: String,
    context: Option<TelemetryContext>,
}

impl<S, R, I, T> fmt::Debug for TowerHttpClientSpanService<S, R, I, T> {
    #[inline]
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TowerHttpClientSpanService")
            .field("metadata", &self.metadata)
            .field("span_event_id_prefix", &self.span_event_id_prefix)
            .field("context", &self.context)
            .finish_non_exhaustive()
    }
}

impl<S, ReqBody, ResBody, R, I, T> Service<Request<ReqBody>>
    for TowerRequestTelemetryService<S, R, I, T>
where
    S: Service<Request<ReqBody>, Response = Response<ResBody>>,
    S::Future: Send + 'static,
    S::Error: Send + 'static,
    ReqBody: Send + 'static,
    ResBody: Send + 'static,
    R: Fn(&Request<ReqBody>) -> String + Clone + Send + Sync + 'static,
    I: Fn() -> TowerRequestIds + Clone + Send + Sync + 'static,
    T: Fn() -> String + Clone + Send + Sync + 'static,
{
    type Error = S::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;
    type Response = Response<ResBody>;

    #[inline]
    fn call(&mut self, req: Request<ReqBody>) -> Self::Future {
        let started = Instant::now();
        let mut telemetry = TowerRequestTelemetryInput {
            route_template: (self.route_template)(&req),
            method: req.method().as_str().to_owned(),
            request_ids: (self.request_ids)(),
            incoming_traceparent: req
                .headers()
                .get("traceparent")
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned),
            status_code: None,
            duration_ms: None,
            error_type: None,
            metadata: self.metadata.clone(),
            context: with_request_source(self.context.clone(), request_source(&req)),
        };
        let timestamp = (self.timestamp)();
        let clock = self.timestamp.clone();
        let client = Arc::clone(&self.client);
        let span_event_id_prefix = self.span_event_id_prefix.clone();
        let metric_event_id_prefix = self.metric_event_id_prefix.clone();
        let capture_error_issues = self.capture_error_issues;
        let error_issue_event_id_prefix = self.error_issue_event_id_prefix.clone();
        let request_context = request_events(&telemetry)
            .ok()
            .and_then(|events| events.span.context);
        let history = RequestHistory::default();
        let guard = request_context
            .clone()
            .and_then(|context| activate_telemetry_context(context).ok());
        let active_history = breadcrumb_scope::activate(&history);
        let mut future = Box::pin(self.inner.call(req));
        drop(active_history);
        drop(guard);

        Box::pin(async move {
            let mut result = poll_fn(|cx| {
                poll_with_context(future.as_mut(), request_context.as_ref(), &history, cx)
            })
            .await;
            telemetry.duration_ms = Some(duration_millis(started.elapsed()));
            telemetry.status_code = result
                .as_ref()
                .ok()
                .map(|response| response.status().as_u16());
            telemetry.error_type = result.as_ref().err().map(|_| error_type_name::<S::Error>());
            let Ok(events) = request_events(&telemetry) else {
                return result;
            };

            if let Ok(response) = result.as_mut()
                && let Ok(value) = HeaderValue::from_str(&events.outgoing_traceparent)
            {
                drop(response.headers_mut().insert("traceparent", value));
            }
            let failure = match (telemetry.error_type.as_deref(), telemetry.status_code) {
                (Some(error_type), _) => Some(RequestFailure::Error(error_type)),
                (None, Some(status)) if status >= 500 => Some(RequestFailure::Status(status)),
                (None, _) => None,
            };
            let issue = failure.filter(|_| capture_error_issues).map(|value| {
                let finished = clock();
                let issue = tower_request_issue(value, &finished, &telemetry, &events, &history);
                (issue, finished)
            });
            if let Ok(mut locked) = client.lock() {
                let span_event_id = event_id(&span_event_id_prefix, &events.span_id);
                let metric_event_id = event_id(&metric_event_id_prefix, &events.span_id);
                let span_id = events.span_id.clone();
                drop(locked.span(span_event_id, timestamp.clone(), events.span));
                if let Some(metric) = events.metric {
                    drop(locked.metric(metric_event_id, timestamp, metric));
                }
                if let Some((Ok(issue_event), finished)) = issue {
                    let issue_event_id = event_id(&error_issue_event_id_prefix, &span_id);
                    drop(locked.issue(issue_event_id, finished, issue_event));
                }
            }
            result
        })
    }

    #[inline]
    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.inner.poll_ready(cx)
    }
}

impl<S, ReqBody, ResBody, R, I, T> Service<Request<ReqBody>>
    for TowerHttpClientSpanService<S, R, I, T>
where
    S: Service<Request<ReqBody>, Response = Response<ResBody>>,
    S::Future: Send + 'static,
    S::Error: Send + 'static,
    ReqBody: Send + 'static,
    ResBody: Send + 'static,
    R: Fn(&Request<ReqBody>) -> String + Clone + Send + Sync + 'static,
    I: Fn() -> TowerRequestIds + Clone + Send + Sync + 'static,
    T: Fn() -> String + Clone + Send + Sync + 'static,
{
    type Error = S::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;
    type Response = Response<ResBody>;

    #[inline]
    fn call(&mut self, mut req: Request<ReqBody>) -> Self::Future {
        let started = Instant::now();
        let method = req.method().as_str().to_owned();
        let existing_traceparent = req
            .headers()
            .get("traceparent")
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned);
        let route_template = (self.route_template)(&req);
        let request_ids = (self.request_ids)();
        let timestamp = (self.timestamp)();
        let metadata = self.metadata.clone();
        let client = Arc::clone(&self.client);
        let span_event_id_prefix = self.span_event_id_prefix.clone();
        let context = self.context.clone();

        let prepared = tower_http_client_span(TowerHttpClientSpanInput {
            route_template: route_template.clone(),
            method: method.clone(),
            request_ids: request_ids.clone(),
            existing_traceparent: existing_traceparent.clone(),
            status_code: None,
            duration_ms: None,
            error_type: None,
            metadata: metadata.clone(),
            context: context.clone(),
        });
        if let Ok(events) = prepared.as_ref()
            && let Ok(value) = HeaderValue::from_str(&events.outgoing_traceparent)
        {
            drop(req.headers_mut().insert("traceparent", value));
        }

        let future = self.inner.call(req);
        Box::pin(async move {
            let result = future.await;
            let duration_ms = duration_millis(started.elapsed());
            let status_code = result
                .as_ref()
                .ok()
                .map(|response| response.status().as_u16());
            let error_type = result
                .as_ref()
                .err()
                .map(|_| type_name::<S::Error>().to_owned());

            if prepared.is_err() {
                return result;
            }
            let Ok(events) = tower_http_client_span(TowerHttpClientSpanInput {
                route_template,
                method,
                request_ids,
                existing_traceparent,
                status_code,
                duration_ms: Some(duration_ms),
                error_type,
                metadata,
                context,
            }) else {
                return result;
            };
            if let Ok(mut locked) = client.lock() {
                let span_event_id = event_id(&span_event_id_prefix, &events.span_id);
                drop(locked.span(span_event_id, timestamp, events.span));
            }
            result
        })
    }

    #[inline]
    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.inner.poll_ready(cx)
    }
}

struct TowerRequestTelemetryInput {
    route_template: String,
    method: String,
    request_ids: TowerRequestIds,
    incoming_traceparent: Option<String>,
    status_code: Option<u16>,
    duration_ms: Option<f64>,
    error_type: Option<String>,
    metadata: Metadata,
    context: Option<TelemetryContext>,
}

#[derive(Clone, Copy)]
enum RequestFailure<'error> {
    Error(&'error str),
    Status(u16),
}

struct TowerHttpClientSpanInput {
    route_template: String,
    method: String,
    request_ids: TowerRequestIds,
    existing_traceparent: Option<String>,
    status_code: Option<u16>,
    duration_ms: Option<f64>,
    error_type: Option<String>,
    metadata: Metadata,
    context: Option<TelemetryContext>,
}

fn request_events(
    input: &TowerRequestTelemetryInput,
) -> Result<HttpRequestTelemetryEvents, SdkError> {
    require_non_empty("tower request trace_id", &input.request_ids.trace_id)?;
    require_non_empty("tower request span_id", &input.request_ids.span_id)?;
    let mut telemetry = HttpRequestTelemetry::new(
        input.route_template.clone(),
        input.method.clone(),
        input.request_ids.trace_id.clone(),
        input.request_ids.span_id.clone(),
    )
    .with_metadata(input.metadata.clone())
    .with_context(tower_base_context(input.context.as_ref())?);
    if let Some(duration_ms) = input.duration_ms {
        telemetry = telemetry.with_duration_ms(duration_ms);
    }
    if let Some(status_code) = input.status_code {
        telemetry = telemetry.with_status_code(status_code);
    }
    if let Some(error_type) = input.error_type.as_ref() {
        telemetry = telemetry.with_error_type(error_type);
    }
    if let Some(traceparent) = input.incoming_traceparent.as_ref() {
        telemetry = telemetry.with_incoming_traceparent(traceparent);
    }
    telemetry.build()
}

fn request_source<ReqBody>(req: &Request<ReqBody>) -> BTreeMap<String, String> {
    let header = |name| {
        req.headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
    };
    let host = header(HOST).or_else(|| req.uri().authority().map(Authority::as_str));
    request_source_tags(req.uri().query(), host, header(REFERER))
}

fn poll_with_context<F>(
    future: Pin<&mut F>,
    context: Option<&TelemetryContext>,
    history: &RequestHistory,
    cx: &mut Context<'_>,
) -> Poll<F::Output>
where
    F: Future,
{
    let guard = context
        .cloned()
        .and_then(|active| activate_telemetry_context(active).ok());
    let active_history = breadcrumb_scope::activate(history);
    let result = future.poll(cx);
    drop(active_history);
    drop(guard);
    result
}

fn tower_request_issue(
    failure: RequestFailure<'_>,
    timestamp: &str,
    input: &TowerRequestTelemetryInput,
    events: &HttpRequestTelemetryEvents,
    history: &RequestHistory,
) -> Result<IssueEvent, SdkError> {
    let route_template =
        sanitize_route_template("tower request route_template", &input.route_template)?;
    let method = normalize_method("tower request method", &input.method)?;
    let route = format!("{method} {route_template}");
    let mut breadcrumb_data = Metadata::from_iter([
        (
            "routeTemplate".to_owned(),
            Value::String(route_template.clone()),
        ),
        ("method".to_owned(), Value::String(method.clone())),
    ]);
    let bounded = |key: String| Value::String(key.chars().take(1024).collect());
    let (bare_issue, fields): (IssueEvent, Vec<(&str, Value)>) = match failure {
        RequestFailure::Error(error_type) => {
            let exception_type = require_exception_type(error_type)?;
            let fields = vec![
                ("exceptionType", Value::String(exception_type.clone())),
                ("errorName", Value::String(exception_type.clone())),
                ("mechanism", "tower.service".into()),
                ("handled", false.into()),
                (
                    "issueGroupingKey",
                    bounded(format!("rust.tower.service:{exception_type}:{route}")),
                ),
                ("issueGroupingSource", "error_type_and_route".into()),
                ("issueMissingEvidence", "stackFrames".into()),
                (
                    "issueRedactedEvidence",
                    "exception.message,stack.text,request.values".into(),
                ),
            ];
            let exception = IssueException::new(exception_type.clone())
                .with_mechanism(IssueExceptionMechanism::new("tower.service", false));
            (
                IssueEvent::new(exception_type, "error").with_exception(exception),
                fields,
            )
        }
        RequestFailure::Status(status) => {
            drop(breadcrumb_data.insert("statusCode".to_owned(), status.into()));
            let fields = vec![
                ("statusCode", status.into()),
                ("mechanism", "tower.response".into()),
                (
                    "issueGroupingKey",
                    bounded(format!("rust.tower.response:{status}:{route}")),
                ),
                ("issueGroupingSource", "status_and_route".into()),
                ("issueMissingEvidence", "exception,stackFrames".into()),
                (
                    "issueRedactedEvidence",
                    "request.values,response.body".into(),
                ),
            ];
            let title = format!("{route} returned {status}");
            (IssueEvent::new(title, "error"), fields)
        }
    };
    let metadata = [
        ("source", Value::from("rust_tower")),
        ("traceId", events.trace_id.clone().into()),
        ("spanId", events.span_id.clone().into()),
        ("routeTemplate", route_template.into()),
        ("method", method.into()),
        ("issueEvidenceCompleteness", "partial".into()),
    ]
    .into_iter()
    .chain(fields)
    .map(|(key, value)| (key.to_owned(), value))
    .collect::<Metadata>();

    let scoped = history
        .lock()
        .ok()
        .and_then(|record| record.context().cloned());
    let context = tower_issue_context(input, events, scoped)?;
    let issue = bare_issue.with_metadata(metadata).with_context(context);

    let request = IssueBreadcrumb::new(timestamp, "http.request")
        .with_type("http")
        .with_level("error")
        .with_data(breadcrumb_data);
    Ok(match history.lock() {
        Ok(mut record) => record.record_and_apply(request, issue),
        Err(_poisoned) => issue.with_breadcrumb(request),
    })
}

/// Merge the layer context, then the scoped context that code inside the request activated, such
/// as the user, then the request span's exact trace, so the issue keeps exact span correlation.
fn tower_issue_context(
    input: &TowerRequestTelemetryInput,
    events: &HttpRequestTelemetryEvents,
    scoped: Option<TelemetryContext>,
) -> Result<TelemetryContext, SdkError> {
    let mut trace = TelemetryTraceContext::new(&events.trace_id)
        .with_span_id(&events.span_id)
        .with_sampled(events.sampled);
    if let Some(parent_span_id) = events.parent_span_id.as_deref() {
        trace = trace.with_parent_span_id(parent_span_id);
    }
    let context = merge_captured_contexts([
        Some(tower_base_context(None)?),
        input.context.clone(),
        scoped,
        Some(TelemetryContext::new().with_trace(trace)),
    ])?;
    Ok(context.unwrap_or_else(TelemetryContext::new))
}

fn tower_http_client_span(
    input: TowerHttpClientSpanInput,
) -> Result<crate::HttpClientSpanEvents, SdkError> {
    require_non_empty("tower client trace_id", &input.request_ids.trace_id)?;
    require_non_empty("tower client span_id", &input.request_ids.span_id)?;
    let parsed_context = input
        .existing_traceparent
        .as_deref()
        .and_then(|traceparent| Traceparent::parse(traceparent).ok());
    let trace_id = parsed_context.as_ref().map_or_else(
        || input.request_ids.trace_id.trim(),
        |context| context.trace_id.as_str(),
    );
    let parent_span_id = parsed_context
        .as_ref()
        .map(|context| context.parent_span_id.as_str())
        .or(input.request_ids.parent_span_id.as_deref());
    let trace_flags = parsed_context
        .as_ref()
        .map_or("01", |context| context.trace_flags.as_str());

    let mut span = HttpClientSpan::new(
        input.route_template,
        input.method,
        input.request_ids.span_id,
    )
    .with_metadata(input.metadata)
    .with_context(tower_base_context(input.context.as_ref())?);
    if let Some(status_code) = input.status_code {
        span = span.with_status_code(status_code);
    }
    if let Some(duration_ms) = input.duration_ms {
        span = span.with_duration_ms(duration_ms);
    }
    if let Some(error_type) = input.error_type {
        span = span.with_error_type(error_type);
    }
    span.build_from_trace_parts(trace_id, parent_span_id, trace_flags)
}

fn tower_base_context(context: Option<&TelemetryContext>) -> Result<TelemetryContext, SdkError> {
    let framework = TelemetryContext::new().with_resource(
        TelemetryResource::new().with_framework(TelemetryNamedVersion::new("tower")),
    );
    Ok(merge_telemetry_contexts(Some(&framework), context)?.unwrap_or(framework))
}

fn event_id(prefix: &str, span_id: &str) -> String {
    format!("{}_{}", prefix.trim(), span_id)
}
