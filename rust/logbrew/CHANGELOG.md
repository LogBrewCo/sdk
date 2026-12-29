# Changelog

User-visible changes to the `logbrew` Rust crate.

## 0.2.9

- Document `LOGBREW_SERVER_API_KEY` environment fallback, precedence, trimming, and `config_error` behavior in the crate README.

## 0.2.8

- Update crate description, `error-tracking` and `tracing` keywords, and `/guides/rust` documentation metadata.

## 0.2.7

- Add documentation and registry links to the crate README.

## 0.2.6

- Track delivery and background-worker lifecycles with explicit state enums so overlapping shutdowns, failed shutdown recovery, and post-shutdown flush calls behave consistently.
- Add `authors` package metadata in `Cargo.toml`.

## 0.2.5

- Queue an issue for each 5xx response in `TowerRequestTelemetryLayer::with_error_issues`, so an Axum handler that returns a 5xx status creates an issue. The issue title names the method, route template, and status, such as `GET /checkout/{cart_id} returned 503`.
- Attach the request's earlier `tracing` breadcrumbs and the scoped context that code inside the request activated, such as the user, to Tower request issues, and give these issues the completion timestamp.
- Turn an `&dyn Error` field on an error-level `tracing` event into the issue's exception and `source()` chain in `LogBrewTracingLayer::with_error_issues`. A `backtrace = %Backtrace::capture()` field becomes up to 32 stack frames. Error and backtrace text are not sent.
- Read `LOGBREW_SERVICE_NAME`, `LOGBREW_ENVIRONMENT`, and `LOGBREW_RELEASE` into the service name, deployment environment, and release. A field set with `ClientBuilder::context` wins over its variable.

## 0.2.4

- Add the opt-in `persistence` feature with `DiskQueueConfig` and `ClientBuilder::disk_queue`. Queued events stay in owner-only files on disk, survive crashes and process restarts, and send in order when delivery recovers.
- Trim spaces and line breaks from the start and end of the API key, from `api_key` or `LOGBREW_SERVER_API_KEY`. A key read from a file that ends with a line break now works.
- Send each OpenTelemetry span's start time as its event timestamp in `LogBrewOpenTelemetrySpanExporter`. Before, every exported span carried the fixed timestamp from `LogBrewOpenTelemetrySpanExporterConfig::new`.

## 0.2.3

- Record visit source tags on `TowerRequestTelemetryLayer` request spans, metrics, error issues, and handler logs. The layer captures `utm_source`, `utm_medium`, `utm_campaign`, and external `Referer` hosts.
- Add `request_source_tags` for servers that do not use the Tower layer.
- Include `CHANGELOG.md` in the published crate.

## 0.2.2

- Add tracing callsite stack frames and per-request breadcrumbs to error issues produced by `LogBrewTracingLayer::with_error_issues`.
- Target `reqwest` 0.13 in the `reqwest` feature. Add the `reqwest-0-12` feature with `capture_reqwest_0_12_send` and `Reqwest012CaptureError` for `reqwest` 0.12.
- Read `LOGBREW_SERVER_API_KEY` when code does not pass an API key.
- Resume paused automatic delivery with backoff probes after authentication, quota, or rejection pauses clear.
- Skip `DEBUG` and `TRACE` events in `LogBrewTracingLayer` by default. Call `with_max_level` to opt in.
- Update optional OpenTelemetry dependencies to `opentelemetry` 0.33, `opentelemetry_sdk` 0.33, and `tracing-opentelemetry` 0.34.
- Point crate documentation metadata to `https://docs.logbrew.co`.

## 0.2.1

- Add runnable documentation examples on public items.
- Enable all features in `docs.rs` metadata and add `rust-version`, `homepage`, and `documentation` fields to `Cargo.toml`.

## 0.2.0

- Wait out short rate-limit responses instead of pausing automatic delivery.
- Move SDK contract documentation into `README.md`.

## 0.1.9

- Add event read-back steps to `README.md`.

## 0.1.8

- Reduce single-event automatic delivery latency to about one second.

## 0.1.7

- Add opt-in error issue capture to `LogBrewTracingLayer`.

## 0.1.6

- Preserve captured tracing event identity across the tracing bridge.

## 0.1.5

- Correlate `TowerRequestTelemetryLayer` handler telemetry with the active request trace.

## 0.1.4

- Add bounded exception-chain fields on typed issue diagnostics.

## 0.1.3

- Add bounded descriptions to `MetricEvent`.
- Add shared `TelemetryContext` scopes and typed issue diagnostics, including `IssueException`, `IssueStackFrame`, `IssueBreadcrumb`, and `IssueBreadcrumbBuffer`.

## 0.1.2

- Update default ingest endpoints and improve delivery reliability.

## 0.1.1

- Add optional `opentelemetry-exporter`, `tracing`, `tracing-opentelemetry`, `tower`, `hyper`, `reqwest`, and `http` features.
- Add outbound HTTP and dependency span helpers.

## 0.1.0

- Publish the initial `logbrew` Rust SDK for LogBrew event batches, local validation, and transport delivery.
