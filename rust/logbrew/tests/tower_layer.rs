//! Integration tests for the Tower layers.
#![cfg(test)]
#![cfg(feature = "tower")]

extern crate alloc;

use alloc::sync::Arc;
use axum::{
    body::Body,
    http::{Request, Response, StatusCode},
};
use core::convert::Infallible;
use core::error::Error;
use core::fmt;
use logbrew::{
    LogBrewClient, LogEvent, TelemetryContext, TelemetryNamedVersion, TelemetryResource,
    TowerHttpClientSpanLayer, TowerRequestIds, TowerRequestTelemetryLayer,
    current_telemetry_context, request_source_tags,
};
use serde_json::Value;
use std::sync::Mutex;
use tokio::task::yield_now;
use tower::{Layer as _, ServiceExt as _, service_fn};

#[derive(Debug, PartialEq, Eq)]
struct CheckoutFailure;

impl fmt::Display for CheckoutFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("private tower service error text")
    }
}

impl Error for CheckoutFailure {}

fn sample_client() -> LogBrewClient {
    LogBrewClient::builder("logbrew-rust", "0.1.0")
        .api_key("LOGBREW_API_KEY")
        .max_retries(2)
        .build()
        .expect("client should build")
}

fn request_layer(
    client: Arc<Mutex<LogBrewClient>>,
) -> TowerRequestTelemetryLayer<
    impl Fn(&Request<Body>) -> String + Clone,
    impl Fn() -> TowerRequestIds + Clone,
    impl Fn() -> String + Clone,
> {
    TowerRequestTelemetryLayer::new(
        client,
        |request: &Request<Body>| {
            request
                .extensions()
                .get::<String>()
                .cloned()
                .unwrap_or_else(|| request.uri().path().to_owned())
        },
        || TowerRequestIds::new("11111111111111111111111111111111", "b7ad6b7169203331"),
        || "2026-06-02T10:00:00Z".to_owned(),
    )
    .with_context(TelemetryContext::new().with_resource(
        TelemetryResource::new().with_service(TelemetryNamedVersion::new("checkout-service")),
    ))
}

fn checkout_request(query: &str) -> Request<Body> {
    let mut request = Request::builder()
        .method("post")
        .uri(query)
        .header(
            "traceparent",
            "00-4BF92F3577B34DA6A3CE929D0E0E4736-00F067AA0BA902B7-01",
        )
        .body(Body::empty())
        .unwrap();
    drop(
        request
            .extensions_mut()
            .insert("/checkout/{cart_id}".to_owned()),
    );
    request
}

fn preview(client: &Arc<Mutex<LogBrewClient>>) -> Value {
    serde_json::from_str(&client.lock().unwrap().preview_json().unwrap()).unwrap()
}

fn assert_omits(payload: &Value, values: &[&str]) {
    let text = payload.to_string().to_ascii_lowercase();
    for value in values {
        assert!(!text.contains(value), "payload contained {value}");
    }
}

#[tokio::test]
async fn tower_http_client_span_layer_injects_traceparent_and_queues_span() {
    let client = Arc::new(Mutex::new(sample_client()));
    let mut metadata = serde_json::Map::new();
    drop(metadata.insert("framework".to_owned(), Value::String("tower".to_owned())));
    drop(metadata.insert(
        "service".to_owned(),
        Value::String("payments-client".to_owned()),
    ));

    let layer = TowerHttpClientSpanLayer::new(
        Arc::clone(&client),
        |request: &Request<Body>| request.uri().path().replace("/123", "/:payment_id"),
        || {
            TowerRequestIds::new("4bf92f3577b34da6a3ce929d0e0e4736", "2222222222222222")
                .with_parent_span_id("00f067aa0ba902b7")
        },
        || "2026-06-02T10:00:11Z".to_owned(),
    )
    .with_metadata(metadata)
    .with_context(TelemetryContext::new().with_resource(
        TelemetryResource::new().with_service(TelemetryNamedVersion::new("payments-client")),
    ))
    .with_event_id_prefix("evt_tower_http_client_span");

    let service = service_fn(async move |request: Request<Body>| {
        assert_eq!(
            request
                .headers()
                .get("traceparent")
                .and_then(|value| value.to_str().ok()),
            Some("00-4bf92f3577b34da6a3ce929d0e0e4736-2222222222222222-01")
        );
        Ok::<_, Infallible>(
            Response::builder()
                .status(StatusCode::BAD_GATEWAY)
                .body(Body::empty())
                .unwrap(),
        )
    });

    let request = Request::builder()
        .method("post")
        .uri("/payments/123?coupon=sample#debug")
        .body(Body::empty())
        .unwrap();
    let response = layer.layer(service).oneshot(request).await.unwrap();

    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    let payload = preview(&client);
    let events = payload["events"].as_array().unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["type"], "span");
    let span = &events[0]["attributes"];
    assert_eq!(span["name"], "http.client:POST /payments/:payment_id");
    assert_eq!(span["traceId"], "4bf92f3577b34da6a3ce929d0e0e4736");
    assert_eq!(span["parentSpanId"], "00f067aa0ba902b7");
    assert_eq!(span["spanId"], "2222222222222222");
    assert_eq!(span["status"], "error");
    assert_eq!(span["metadata"]["source"], "rust_http_client");
    assert_eq!(span["metadata"]["routeTemplate"], "/payments/:payment_id");
    assert_eq!(span["metadata"]["method"], "POST");
    assert_eq!(span["metadata"]["statusCode"], 502_i32);
    assert_eq!(span["metadata"]["statusCodeClass"], "5xx");
    assert_eq!(span["metadata"]["framework"], "tower");
    assert_eq!(span["context"]["resource"]["framework"]["name"], "tower");
    assert_eq!(
        span["context"]["resource"]["service"]["name"],
        "payments-client"
    );
    assert_eq!(span["context"]["trace"]["traceId"], span["traceId"]);
    assert_eq!(span["context"]["trace"]["spanId"], span["spanId"]);
    assert_eq!(span["context"]["trace"]["sampled"], true);
    assert_omits(
        &payload,
        &["coupon=sample", "payments/123", "headers", "payload"],
    );
}

#[tokio::test]
async fn tower_request_layer_scopes_handler_logs_and_queues_span_and_metric() {
    let client = Arc::new(Mutex::new(sample_client()));
    let mut metadata = serde_json::Map::new();
    drop(metadata.insert("framework".to_owned(), Value::String("tower".to_owned())));
    drop(metadata.insert(
        "service".to_owned(),
        Value::String("checkout-service".to_owned()),
    ));

    let layer = request_layer(Arc::clone(&client)).with_metadata(metadata);

    let handler_client = Arc::clone(&client);
    let service = service_fn(move |_request: Request<Body>| {
        let call_client = Arc::clone(&handler_client);
        async move {
            yield_now().await;
            call_client
                .lock()
                .unwrap()
                .log(
                    "evt_tower_handler_log",
                    "2026-06-02T10:00:01Z",
                    LogEvent::new("request completed", "info"),
                )
                .unwrap();
            Ok::<_, Infallible>(
                Response::builder()
                    .status(StatusCode::ACCEPTED)
                    .body(Body::empty())
                    .unwrap(),
            )
        }
    });
    let response = layer
        .layer(service)
        .oneshot(checkout_request("/checkout/cart_123?coupon=sample"))
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::ACCEPTED);
    assert!(current_telemetry_context().is_none());
    assert_eq!(
        response
            .headers()
            .get("traceparent")
            .and_then(|value| value.to_str().ok()),
        Some("00-4bf92f3577b34da6a3ce929d0e0e4736-b7ad6b7169203331-01")
    );

    let payload = preview(&client);
    let events = payload["events"].as_array().unwrap();
    assert_eq!(events.len(), 3);
    assert_eq!(events[0]["type"], "log");
    assert_eq!(events[1]["type"], "span");
    assert_eq!(events[2]["type"], "metric");
    let log = &events[0]["attributes"];
    assert_eq!(
        log["context"]["trace"]["traceId"],
        "4bf92f3577b34da6a3ce929d0e0e4736"
    );
    assert_eq!(log["context"]["trace"]["spanId"], "b7ad6b7169203331");
    let span = &events[1]["attributes"];
    let metric = &events[2]["attributes"];
    assert_eq!(span["name"], "POST /checkout/{cart_id}");
    assert_eq!(span["traceId"], "4bf92f3577b34da6a3ce929d0e0e4736");
    assert_eq!(span["parentSpanId"], "00f067aa0ba902b7");
    assert_eq!(span["spanId"], "b7ad6b7169203331");
    assert_eq!(span["metadata"]["routeTemplate"], "/checkout/{cart_id}");
    assert_eq!(span["metadata"]["method"], "POST");
    assert_eq!(span["metadata"]["statusCode"], 202_i32);
    assert_eq!(span["metadata"]["statusCodeClass"], "2xx");
    assert_eq!(span["metadata"]["framework"], "tower");
    assert_eq!(metric["name"], "http.server.duration");
    assert_eq!(
        metric["description"],
        "Duration of one completed server request."
    );
    assert_eq!(metric["metadata"], span["metadata"]);
    assert_eq!(span["context"], metric["context"]);
    assert_eq!(span["context"]["resource"]["framework"]["name"], "tower");
    assert_eq!(
        span["context"]["resource"]["service"]["name"],
        "checkout-service"
    );
    assert_eq!(span["context"]["trace"]["traceId"], span["traceId"]);
    assert_eq!(span["context"]["trace"]["spanId"], span["spanId"]);
    assert_eq!(
        span["context"]["trace"]["parentSpanId"],
        span["parentSpanId"]
    );
    assert_omits(
        &payload,
        &["coupon=sample", "cart_123", "headers", "payload"],
    );
}

#[tokio::test]
async fn tower_request_error_capture_queues_correlated_issue_and_preserves_error() {
    let client = Arc::new(Mutex::new(sample_client()));
    let layer = request_layer(Arc::clone(&client))
        .with_error_issues()
        .with_error_issue_event_id_prefix("evt_tower_request_issue");

    let service = service_fn(async |_request: Request<Body>| {
        Err::<Response<Body>, CheckoutFailure>(CheckoutFailure)
    });
    let error = layer
        .layer(service)
        .oneshot(checkout_request(
            "/checkout/cart_123?coupon=not-for-telemetry",
        ))
        .await
        .unwrap_err();
    assert_eq!(error, CheckoutFailure);

    let payload = preview(&client);
    let events = payload["events"].as_array().unwrap();
    assert_eq!(events.len(), 3);
    assert_eq!(events[0]["type"], "span");
    assert_eq!(events[1]["type"], "metric");
    assert_eq!(events[2]["type"], "issue");
    assert_eq!(events[2]["id"], "evt_tower_request_issue_b7ad6b7169203331");

    let span = &events[0]["attributes"];
    assert_eq!(span["status"], "error");
    assert_eq!(span["traceId"], "4bf92f3577b34da6a3ce929d0e0e4736");
    assert_eq!(span["parentSpanId"], "00f067aa0ba902b7");
    assert_eq!(span["spanId"], "b7ad6b7169203331");
    assert!(
        span["metadata"]["exception.type"]
            .as_str()
            .unwrap()
            .ends_with("CheckoutFailure")
    );

    let issue = &events[2]["attributes"];
    let exception_type = issue["exception"]["type"].as_str().unwrap();
    assert!(exception_type.ends_with("CheckoutFailure"));
    assert_eq!(issue["title"], exception_type);
    assert_eq!(issue["exception"]["mechanism"]["type"], "tower.service");
    assert_eq!(issue["exception"]["mechanism"]["handled"], false);
    assert_eq!(issue["metadata"]["traceId"], span["traceId"]);
    assert_eq!(issue["metadata"]["spanId"], span["spanId"]);
    assert_eq!(issue["context"]["trace"]["traceId"], span["traceId"]);
    assert_eq!(issue["context"]["trace"]["spanId"], span["spanId"]);
    assert_eq!(
        issue["context"]["trace"]["parentSpanId"],
        span["parentSpanId"]
    );
    assert_eq!(issue["context"]["trace"]["sampled"], true);
    assert_eq!(issue["context"]["resource"]["framework"]["name"], "tower");
    assert_eq!(
        issue["context"]["resource"]["service"]["name"],
        "checkout-service"
    );
    assert_eq!(issue["metadata"]["routeTemplate"], "/checkout/{cart_id}");
    assert_eq!(issue["metadata"]["method"], "POST");
    assert_eq!(
        issue["metadata"]["issueGroupingSource"],
        "error_type_and_route"
    );
    assert_eq!(issue["metadata"]["issueEvidenceCompleteness"], "partial");
    assert_eq!(issue["metadata"]["issueMissingEvidence"], "stackFrames");
    assert_eq!(
        issue["metadata"]["issueRedactedEvidence"],
        "exception.message,stack.text,request.values"
    );
    assert_eq!(issue["breadcrumbs"].as_array().unwrap().len(), 1);
    assert_eq!(issue["breadcrumbs"][0]["category"], "http.request");
    assert_eq!(
        issue["breadcrumbs"][0]["data"]["routeTemplate"],
        "/checkout/{cart_id}"
    );

    assert_omits(
        &payload,
        &[
            "private tower service error text",
            "cart_123",
            "coupon=not-for-telemetry",
            "traceparent",
        ],
    );
}

#[cfg(feature = "tracing")]
#[tokio::test]
async fn tracing_error_issues_carry_only_their_own_request_breadcrumbs() {
    use tracing::subscriber::set_default;
    use tracing_subscriber::prelude::*;

    let client = Arc::new(Mutex::new(sample_client()));
    let tracing_layer = logbrew::LogBrewTracingLayer::new(Arc::clone(&client), || {
        "2026-06-02T10:00:01Z".to_owned()
    })
    .with_error_issues();
    let _subscriber = set_default(tracing_subscriber::registry().with(tracing_layer));
    let service =
        request_layer(Arc::clone(&client)).layer(service_fn(async |request: Request<Body>| {
            let cart = request
                .uri()
                .path()
                .trim_start_matches("/checkout/")
                .to_owned();
            tracing::info!(target: "checkout", "{cart} opened\nline two");
            yield_now().await;
            tracing::warn!(target: "checkout::payment", "{cart} payment retried");
            yield_now().await;
            tracing::error!(target: "checkout", "{cart} payment declined");
            Ok::<_, Infallible>(Response::new(Body::empty()))
        }));

    tracing::warn!(target: "startup", "outside every request");
    let (first, second) = tokio::join!(
        service
            .clone()
            .oneshot(checkout_request("/checkout/cart_a")),
        service.oneshot(checkout_request("/checkout/cart_b")),
    );
    assert_eq!(first.unwrap().status(), StatusCode::OK);
    assert_eq!(second.unwrap().status(), StatusCode::OK);
    tracing::error!(target: "startup", "failed outside every request");

    let payload = preview(&client);
    let issues = payload["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|event| event["type"] == "issue")
        .map(|event| &event["attributes"])
        .collect::<Vec<_>>();
    assert_eq!(issues.len(), 3);
    for (issue, cart) in issues.iter().take(2).zip(["cart_a", "cart_b"]) {
        assert_eq!(issue["title"], format!("{cart} payment declined"));
        assert_eq!(
            issue["breadcrumbs"],
            serde_json::json!([
                {
                    "timestamp": "2026-06-02T10:00:01Z",
                    "category": "checkout",
                    "type": "log",
                    "level": "info",
                    "message": format!("{cart} opened line two"),
                },
                {
                    "timestamp": "2026-06-02T10:00:01Z",
                    "category": "checkout::payment",
                    "type": "log",
                    "level": "warning",
                    "message": format!("{cart} payment retried"),
                },
            ])
        );
    }
    assert_eq!(issues[2]["title"], "failed outside every request");
    assert!(issues[2].get("breadcrumbs").is_none());
}

/// An Axum router whose telemetry layer, with error issues on, wraps a middleware that scopes a
/// user. The middleware and the handler each log 1 breadcrumb, and the handler answers with the
/// status in its path. The layer clock returns 10:00:00, then 10:00:01, one second per call.
#[cfg(feature = "tracing")]
fn checkout_router(client: &Arc<Mutex<LogBrewClient>>) -> axum::Router {
    use axum::extract::{MatchedPath, Path};
    use axum::middleware::{self, Next};
    use axum::routing::get;
    use core::sync::atomic::{AtomicUsize, Ordering};
    use logbrew::{TelemetrySubjectContext, with_telemetry_context_async};

    async fn identify(request: Request<Body>, next: Next) -> Response<Body> {
        tracing::info!(target: "auth", "user identified");
        let user = TelemetryContext::new().with_subject(TelemetrySubjectContext::user("user_123"));
        with_telemetry_context_async(user, next.run(request))
            .unwrap()
            .await
            .unwrap()
    }

    async fn checkout(Path(status): Path<u16>) -> StatusCode {
        tracing::warn!(target: "checkout::payment", "payment retried");
        StatusCode::from_u16(status).unwrap()
    }

    let ticks = Arc::new(AtomicUsize::new(0));
    let layer = TowerRequestTelemetryLayer::new(
        Arc::clone(client),
        |request: &Request<Body>| {
            request
                .extensions()
                .get::<MatchedPath>()
                .map_or_else(|| "/unmatched".to_owned(), |path| path.as_str().to_owned())
        },
        || TowerRequestIds::new("11111111111111111111111111111111", "b7ad6b7169203331"),
        move || {
            format!(
                "2026-06-02T10:00:0{}Z",
                ticks.fetch_add(1, Ordering::Relaxed)
            )
        },
    )
    .with_error_issues();
    axum::Router::new()
        .route("/checkout/{cart_id}", get(checkout))
        .route_layer(middleware::from_fn(identify))
        .route_layer(layer)
}

#[cfg(feature = "tracing")]
#[tokio::test]
async fn axum_5xx_response_queues_one_issue_with_the_request_breadcrumbs_and_user() {
    use tracing::subscriber::set_default;
    use tracing_subscriber::prelude::*;

    let client = Arc::new(Mutex::new(sample_client()));
    let _subscriber = set_default(tracing_subscriber::registry().with(
        logbrew::LogBrewTracingLayer::new(Arc::clone(&client), || {
            "2026-06-02T10:00:01Z".to_owned()
        }),
    ));
    let app = checkout_router(&client);
    for status in [200_u16, 404, 503] {
        let request = Request::builder()
            .uri(format!("/checkout/{status}?coupon=private-value"))
            .body(Body::empty())
            .unwrap();
        drop(app.clone().oneshot(request).await.unwrap());
    }

    let payload = preview(&client);
    let events = payload["events"].as_array().unwrap();
    let issues = events
        .iter()
        .filter(|event| event["type"] == "issue")
        .collect::<Vec<_>>();
    assert_eq!(issues.len(), 1, "only the 503 response queues an issue");
    let span_event = events
        .iter()
        .find(|event| {
            event["type"] == "span" && event["attributes"]["metadata"]["statusCode"] == 503_i32
        })
        .unwrap();
    let span = &span_event["attributes"];
    assert_eq!(span_event["timestamp"], "2026-06-02T10:00:02Z");
    assert_eq!(
        issues[0]["timestamp"], "2026-06-02T10:00:03Z",
        "the issue takes the completion time"
    );
    let issue = &issues[0]["attributes"];
    assert_eq!(issue["title"], "GET /checkout/{cart_id} returned 503");
    assert_eq!(issue["level"], "error");
    assert!(issue.get("exception").is_none());
    let metadata = &issue["metadata"];
    assert_eq!(metadata["mechanism"], "tower.response");
    assert_eq!(metadata["statusCode"], 503_i32);
    assert_eq!(
        metadata["issueGroupingKey"],
        "rust.tower.response:503:GET /checkout/{cart_id}"
    );
    assert_eq!(metadata["issueMissingEvidence"], "exception,stackFrames");
    assert_eq!(metadata["spanId"], span["spanId"]);
    assert_eq!(issue["context"]["trace"]["traceId"], span["traceId"]);
    assert_eq!(issue["context"]["trace"]["spanId"], span["spanId"]);
    assert_eq!(
        issue["context"]["subject"],
        serde_json::json!({"id": "user_123", "kind": "user"}),
        "the issue keeps the user that the inner middleware scoped"
    );
    assert_eq!(
        issue["breadcrumbs"],
        serde_json::json!([
            {
                "timestamp": "2026-06-02T10:00:01Z",
                "category": "auth",
                "type": "log",
                "level": "info",
                "message": "user identified",
            },
            {
                "timestamp": "2026-06-02T10:00:01Z",
                "category": "checkout::payment",
                "type": "log",
                "level": "warning",
                "message": "payment retried",
            },
            {
                "timestamp": "2026-06-02T10:00:03Z",
                "category": "http.request",
                "type": "http",
                "level": "error",
                "data": {"routeTemplate": "/checkout/{cart_id}", "method": "GET", "statusCode": 503_i32},
            },
        ])
    );
    assert_omits(&payload, &["private-value", "/checkout/503"]);
}

#[tokio::test]
async fn tower_request_events_carry_the_visit_source_only() {
    let client = Arc::new(Mutex::new(sample_client()));
    let long = "a".repeat(101);
    let visits = [
        (
            "/signup?utm_source=newsletter&utm_medium=email&utm_campaign=spring%20sale&coupon=private-value".to_owned(),
            "https://Forum.example.org/thread/42?ref=private-ref".to_owned(),
        ),
        (
            format!("/signup?utm_source={long}"),
            "http://shop.example.com:8080/pricing".to_owned(),
        ),
        ("/signup".to_owned(), format!("https://{long}.example.org/")),
    ];
    for (uri, referer) in visits {
        let handler_client = Arc::clone(&client);
        let service = service_fn(move |_request: Request<Body>| {
            let call_client = Arc::clone(&handler_client);
            async move {
                call_client
                    .lock()
                    .unwrap()
                    .log(
                        "evt_tower_source_log",
                        "2026-06-02T10:00:01Z",
                        LogEvent::new("signup started", "info").with_context(
                            TelemetryContext::new().with_tag("utm_medium", "app-owned"),
                        ),
                    )
                    .unwrap();
                Ok::<_, Infallible>(Response::new(Body::empty()))
            }
        });
        let request = Request::builder()
            .uri(uri)
            .header("host", "shop.example.com")
            .header("referer", referer)
            .body(Body::empty())
            .unwrap();
        drop(
            request_layer(Arc::clone(&client))
                .layer(service)
                .oneshot(request)
                .await
                .unwrap(),
        );
    }

    let payload = preview(&client);
    let events = payload["events"].as_array().unwrap();
    assert_eq!(
        events.len(),
        9,
        "each request queues a log, span, and metric"
    );
    let tags: Vec<Value> = events
        .iter()
        .map(|event| event["attributes"]["context"]["tags"].clone())
        .collect();
    let source = serde_json::json!({
        "utm_source": "newsletter",
        "utm_medium": "email",
        "utm_campaign": "spring sale",
        "referrer_domain": "forum.example.org",
    });
    let mut first_log = source.clone();
    first_log["utm_medium"] = Value::from("app-owned");
    let own_tag = serde_json::json!({"utm_medium": "app-owned"});
    assert_eq!(
        tags,
        [
            first_log,
            source.clone(),
            source,
            own_tag.clone(),
            Value::Null,
            Value::Null,
            own_tag,
            Value::Null,
            Value::Null,
        ],
        "only the campaign request's log, span, and metric carry its source, and its log keeps its own tag"
    );
    assert_omits(
        &payload,
        &["private-value", "private-ref", "thread", "coupon"],
    );
}

#[test]
fn request_source_tags_read_only_the_campaign_and_an_outside_referrer() {
    let tags = request_source_tags(
        Some(
            "utm_source=a+b&utm_source=second&utm_medium=%ZZ&utm_medium=email&utm_campaign=%20&x=1",
        ),
        Some("Shop.example.com:443"),
        Some("HTTPS://user@[::1]:8443/path"),
    );
    assert_eq!(
        tags.into_iter().collect::<Vec<_>>(),
        [
            ("referrer_domain".to_owned(), "::1".to_owned()),
            ("utm_medium".to_owned(), "email".to_owned()),
            ("utm_source".to_owned(), "a b".to_owned()),
        ],
    );
    assert!(
        request_source_tags(
            None,
            Some("shop.example.com"),
            Some("https://SHOP.example.com/x")
        )
        .is_empty(),
        "an own-site referrer is not a source"
    );
    assert!(
        request_source_tags(None, None, Some("android-app://com.example/")).is_empty(),
        "only web referrers count"
    );
}
