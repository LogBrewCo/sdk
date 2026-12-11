"""FastAPI integration helpers for capturing LogBrew request spans and exceptions."""

from __future__ import annotations

import os
import re
import time
import uuid
from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass
from datetime import datetime, timezone
from importlib.metadata import PackageNotFoundError
from importlib.metadata import version as distribution_version
from typing import Any

from fastapi import FastAPI, Request, Response
from logbrew_sdk import (
    DeliveryHealthSnapshot,
    HttpTransport,
    IssueAttributes,
    IssueExceptionChainEntry,
    IssueExceptionMechanism,
    IssueExceptionMessageState,
    IssueExceptionStackFramesState,
    IssueStackFrame,
    LogBrewClient,
    LogBrewLoggingHandler,
    LogBrewTraceContext,
    MetricAttributes,
    SdkError,
    SpanAttributes,
    TelemetryContext,
    TelemetryTraceContext,
    Transport,
    TransportResponse,
    create_issue_attributes_from_exception,
    create_logbrew_trace_context,
    get_active_logbrew_trace,
    parse_traceparent,
    set_logbrew_request_source,
    span_attributes_from_trace_context,
    trace_metadata,
    use_logbrew_trace,
)
from logbrew_sdk import (
    TransportError as TransportError,
)
from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint
from starlette.types import ASGIApp, Message, Receive, Scope, Send


@dataclass(slots=True)
class LogBrewFastAPIConfig:
    """Runtime options used by the LogBrew FastAPI middleware."""

    client: LogBrewClient
    transport: Transport | None = None
    capture_successful_requests: bool = True
    capture_request_metrics: bool = False
    capture_exceptions: bool = True
    flush_on_response: bool = True
    raise_flush_errors: bool = False
    service_name: str = "fastapi"
    request_metric_name: str = "http.server.duration"
    span_id_factory: Callable[[], str] | None = None


class LogBrewFastAPIRuntime:
    """Owned production client, transport, logging handler, and shutdown state."""

    __slots__ = (
        "_raise_shutdown_errors",
        "_shutdown_error_code",
        "_shutdown_response",
        "client",
        "logging_handler",
        "service_name",
        "transport",
    )

    def __init__(
        self,
        *,
        client: LogBrewClient,
        transport: Transport,
        service_name: str,
        raise_shutdown_errors: bool,
    ) -> None:
        self.client = client
        self.transport = transport
        self.service_name = service_name
        self.logging_handler = LogBrewLoggingHandler(
            client,
            metadata={"service": service_name},
        )
        self._raise_shutdown_errors = raise_shutdown_errors
        self._shutdown_response: TransportResponse | None = None
        self._shutdown_error_code: str | None = None

    def __repr__(self) -> str:
        """Return content-free runtime state without API keys or transport configuration."""

        return (
            "LogBrewFastAPIRuntime("
            f"service_name={self.service_name!r}, "
            f"closed={self.client.closed}, "
            f"shutdown_error_code={self._shutdown_error_code!r}"
            ")"
        )

    @property
    def shutdown_response(self) -> TransportResponse:
        """Return the successful final delivery response."""

        if self._shutdown_response is None:
            raise SdkError("shutdown_error", "LogBrew FastAPI runtime has not shut down successfully")
        return self._shutdown_response

    @property
    def shutdown_error_code(self) -> str | None:
        """Return a content-free final delivery error code, when shutdown failed."""

        return self._shutdown_error_code

    def delivery_health(self) -> DeliveryHealthSnapshot:
        """Return the core SDK's content-free delivery health snapshot."""

        return self.client.delivery_health()

    def shutdown(self) -> TransportResponse:
        """Flush all retained telemetry once and close the owned client."""

        if self._shutdown_response is not None:
            return self._shutdown_response
        try:
            response = self.client.shutdown()
        except Exception as error:
            code = getattr(error, "code", None)
            self._shutdown_error_code = code if isinstance(code, str) and code else "delivery_error"
            raise
        self._shutdown_error_code = None
        self._shutdown_response = response
        return response

    def _on_app_shutdown(self) -> None:
        try:
            self.shutdown()
        except Exception:
            if self._raise_shutdown_errors:
                raise


_TRACEBACK_FRAME_PATTERN = re.compile(r'^\s*File "([^"]+)", line (\d+), in (.+)$')
_MAX_LIFESPAN_STACK_FRAMES = 32
_MAX_STACK_COORDINATE = 2_147_483_647


def _safe_lifespan_filename(raw_path: str) -> str:
    cleaned = raw_path.strip().split("?", 1)[0].split("#", 1)[0]
    if cleaned.startswith("file://"):
        cleaned = cleaned[len("file://") :]
    basename = cleaned.replace("\\", "/").rsplit("/", 1)[-1].strip()
    if not basename or len(basename) > 2048 or any(ord(ch) <= 31 or 127 <= ord(ch) <= 159 for ch in basename):
        return "unknown.py"
    return basename


def _safe_lifespan_function(raw_name: str) -> str | None:
    name = raw_name.strip()
    if (
        not name
        or len(name) > 256
        or any(marker in name for marker in ("/", "\\", "?", "#"))
        or any(ord(ch) <= 31 or 127 <= ord(ch) <= 159 for ch in name)
    ):
        return None
    return name


def _parse_lifespan_failure_message(
    raw_message: object,
    *,
    fallback_type: str,
) -> tuple[str, str | None, list[IssueStackFrame], bool, bool]:
    if not isinstance(raw_message, str) or not raw_message.strip():
        return fallback_type, None, [], False, False

    frames: list[IssueStackFrame] = []
    last_non_empty = ""
    for line in raw_message.splitlines():
        stripped = line.strip()
        if stripped:
            last_non_empty = stripped
        match = _TRACEBACK_FRAME_PATTERN.match(line)
        if match is None:
            continue
        line_number = int(match.group(2))
        frame: IssueStackFrame = {
            "filename": _safe_lifespan_filename(match.group(1)),
            "line": line_number if 1 <= line_number <= _MAX_STACK_COORDINATE else 1,
            "column": 1,
        }
        function_name = _safe_lifespan_function(match.group(3))
        if function_name is not None:
            frame["function"] = function_name
        frames.append(frame)

    exception_type = fallback_type
    exception_module: str | None = None
    candidate = last_non_empty.split(":", 1)[0].strip()
    parts = candidate.split(".") if candidate else []
    if parts and all(part.isidentifier() for part in parts) and len(parts[-1]) <= 256:
        exception_type = parts[-1]
        if len(parts) > 1:
            module_name = ".".join(parts[:-1])
            if module_name not in {"builtins", "__builtins__"} and len(module_name) <= 512:
                exception_module = module_name

    truncated = len(frames) > _MAX_LIFESPAN_STACK_FRAMES
    most_recent_first = list(reversed(frames))[:_MAX_LIFESPAN_STACK_FRAMES]
    return exception_type, exception_module, most_recent_first, truncated, True


class _LogBrewFastAPILifecycleMiddleware:
    """Capture lifespan failures and finalize owned delivery after FastAPI lifespan teardown."""

    def __init__(
        self,
        app: ASGIApp,
        *,
        runtime: LogBrewFastAPIRuntime,
        capture_exceptions: bool = True,
    ) -> None:
        self.app = app
        self.runtime = runtime
        self.capture_exceptions = capture_exceptions

    def _lifespan_metadata(self, phase: str) -> dict[str, str | int | float | bool | None]:
        return {
            "framework": "fastapi",
            "lifespan_phase": phase,
            "service": self.runtime.service_name,
        }

    def _capture_lifespan_exception(self, exc: BaseException, *, phase: str) -> None:
        with suppress(Exception):
            self.runtime.client.issue(
                f"evt_fastapi_lifespan_{uuid.uuid4().hex}",
                utc_timestamp(),
                create_issue_attributes_from_exception(
                    exc,
                    title=f"FastAPI lifespan {phase} failed",
                    message="Unhandled exception",
                    mechanism="fastapi.lifespan",
                    handled=False,
                    metadata=self._lifespan_metadata(phase),
                ),
            )

    def _capture_lifespan_failure_message(self, failed_message: Message) -> None:
        phase = "shutdown" if failed_message["type"] == "lifespan.shutdown.failed" else "startup"
        fallback_type = "LifespanShutdownError" if phase == "shutdown" else "LifespanStartupError"
        exception_type, exception_module, frames, truncated, has_message = _parse_lifespan_failure_message(
            failed_message.get("message"),
            fallback_type=fallback_type,
        )
        mechanism: IssueExceptionMechanism = {"type": "fastapi.lifespan", "handled": False}
        message_state: IssueExceptionMessageState = "redacted" if has_message else "not_captured"
        stack_state: IssueExceptionStackFramesState = (
            "not_captured" if not frames else ("truncated" if truncated else "captured")
        )
        entry: IssueExceptionChainEntry = {
            "id": 0,
            "relationship": "reported",
            "type": exception_type,
            "messageState": message_state,
            "mechanism": mechanism,
            "stackFramesState": stack_state,
        }
        if exception_module is not None:
            entry["module"] = exception_module
        if frames:
            entry["stackFrames"] = frames
        attributes: IssueAttributes = {
            "title": f"FastAPI lifespan {phase} failed",
            "level": "error",
            "message": "Unhandled exception",
            "exception": {"type": exception_type, "mechanism": mechanism},
            "exceptionChain": {"entries": [entry], "truncated": False},
            "metadata": self._lifespan_metadata(phase),
        }
        if frames:
            attributes["stackFrames"] = frames
        with suppress(Exception):
            self.runtime.client.issue(
                f"evt_fastapi_lifespan_{uuid.uuid4().hex}",
                utc_timestamp(),
                attributes,
            )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "lifespan":
            await self.app(scope, receive, send)
            return

        started = False
        finalized = False
        app_failed = False
        failed_message: Message | None = None

        async def send_with_final_delivery(message: Message) -> None:
            nonlocal started, finalized, failed_message
            message_type = message["type"]
            if message_type == "lifespan.startup.complete":
                started = True
                await send(message)
                return
            if message_type in {"lifespan.startup.failed", "lifespan.shutdown.failed"}:
                failed_message = message
                return
            if not finalized and message_type == "lifespan.shutdown.complete":
                finalized = True
                self.runtime._on_app_shutdown()
            await send(message)

        try:
            await self.app(scope, receive, send_with_final_delivery)
        except BaseException as exc:
            app_failed = True
            if not finalized and self.capture_exceptions and not isinstance(exc, (KeyboardInterrupt, SystemExit)):
                phase = (
                    "shutdown"
                    if (
                        (failed_message is not None and failed_message["type"] == "lifespan.shutdown.failed")
                        or (failed_message is None and started)
                    )
                    else "startup"
                )
                self._capture_lifespan_exception(exc, phase=phase)
            raise
        finally:
            if not finalized:
                finalized = True
                if not app_failed and failed_message is not None and self.capture_exceptions:
                    self._capture_lifespan_failure_message(failed_message)
                if app_failed:
                    with suppress(Exception):
                        self.runtime._on_app_shutdown()
                else:
                    self.runtime._on_app_shutdown()
            if failed_message is not None:
                if app_failed:
                    with suppress(Exception):
                        await send(failed_message)
                else:
                    await send(failed_message)


_RUNTIME_STATE_ATTRIBUTE = "_logbrew_fastapi_runtime"


def _deployment_context(environment: str | None) -> TelemetryContext | None:
    # An explicit argument wins; then LOGBREW_ENVIRONMENT, which the core client reads; then production.
    if environment is None and os.environ.get("LOGBREW_ENVIRONMENT", "").strip():
        return None
    resolved = "production" if environment is None else environment
    return {"schemaVersion": 1, "resource": {"deployment": {"environment": resolved}}}


def init_logbrew(
    app: FastAPI,
    *,
    api_key: str | None = None,
    service_name: str = "fastapi",
    environment: str | None = None,
    transport: Transport | None = None,
    automatic_delivery: bool = True,
    delivery_interval_seconds: float = 1.0,
    delivery_queue_threshold: int | None = None,
    max_retries: int = 2,
    capture_successful_requests: bool = True,
    capture_request_metrics: bool = False,
    capture_exceptions: bool = True,
    request_metric_name: str = "http.server.duration",
    span_id_factory: Callable[[], str] | None = None,
    raise_shutdown_errors: bool = True,
) -> LogBrewFastAPIRuntime:
    """Initialize production-safe LogBrew capture and delivery for one FastAPI app."""

    if getattr(app.state, _RUNTIME_STATE_ATTRIBUTE, None) is not None:
        raise SdkError("configuration_error", "LogBrew is already initialized for this FastAPI app")
    if not isinstance(service_name, str) or not service_name.strip():
        raise SdkError("configuration_error", "service_name must be a non-empty string")
    if not isinstance(raise_shutdown_errors, bool):
        raise SdkError("configuration_error", "raise_shutdown_errors must be a boolean")

    selected_transport = transport if transport is not None else HttpTransport()
    try:
        sdk_version = distribution_version("logbrew-fastapi")
    except PackageNotFoundError:
        sdk_version = "0+unknown"
    client = LogBrewClient.create(
        api_key=api_key,
        sdk_name="logbrew-fastapi",
        sdk_version=sdk_version,
        context=_deployment_context(environment),
        transport=selected_transport,
        automatic_delivery=automatic_delivery,
        delivery_interval_seconds=delivery_interval_seconds,
        delivery_queue_threshold=delivery_queue_threshold,
        max_retries=max_retries,
    )
    runtime = LogBrewFastAPIRuntime(
        client=client,
        transport=selected_transport,
        service_name=service_name.strip(),
        raise_shutdown_errors=raise_shutdown_errors,
    )
    try:
        add_logbrew_middleware(
            app,
            client=client,
            capture_successful_requests=capture_successful_requests,
            capture_request_metrics=capture_request_metrics,
            capture_exceptions=capture_exceptions,
            flush_on_response=False,
            service_name=runtime.service_name,
            request_metric_name=request_metric_name,
            span_id_factory=span_id_factory,
        )
        app.add_middleware(
            _LogBrewFastAPILifecycleMiddleware,
            runtime=runtime,
            capture_exceptions=capture_exceptions,
        )
    except Exception:
        client.shutdown()
        raise
    setattr(app.state, _RUNTIME_STATE_ATTRIBUTE, runtime)
    return runtime


def utc_timestamp() -> str:
    """Return a LogBrew-compatible UTC timestamp."""

    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def request_name(request: Request) -> str:
    """Return the stable request name used for span and issue titles."""

    return f"{request.method} {request_route_template(request)}"


def request_metadata(
    request: Request,
    *,
    status_code: int | None = None,
    duration_ms: float | None = None,
    service_name: str | None = None,
) -> dict[str, Any]:
    """Return metadata that is useful for request-level troubleshooting without including query strings."""

    route_template = request_route_template(request)
    metadata: dict[str, Any] = {
        "framework": "fastapi",
        "method": request.method,
        "routeTemplate": route_template,
    }
    if service_name:
        metadata["service"] = service_name
    if route_template == request.url.path:
        metadata["path"] = request.url.path
    route = request.scope.get("route")
    route_path = getattr(route, "path", None)
    if isinstance(route_path, str):
        metadata["route"] = route_path
    if status_code is not None:
        metadata["status_code"] = status_code
    if duration_ms is not None:
        metadata["duration_ms"] = round(duration_ms, 3)
    return metadata


def request_route_template(request: Request) -> str:
    """Return a low-cardinality FastAPI route template without query strings."""

    route = request.scope.get("route")
    route_path = getattr(route, "path", None)
    template = route_path if isinstance(route_path, str) and route_path else request.url.path
    return route_template_only(template)


def route_template_only(value: str) -> str:
    """Strip query/hash text from a route template and normalize empty values."""

    route_template = value.split("?", 1)[0].split("#", 1)[0].strip()
    return route_template or "/"


def status_code_class(status_code: int) -> str:
    """Return the coarse HTTP status code class used by request metrics."""

    return f"{status_code // 100}xx" if 100 <= status_code <= 599 else "unknown"


def create_request_metric_attributes(
    request: Request,
    *,
    status_code: int,
    duration_ms: float,
    metric_name: str = "http.server.duration",
    service_name: str | None = None,
) -> MetricAttributes:
    """Create privacy-safe request duration metric attributes for a completed FastAPI request."""

    duration_value = float(duration_ms)
    if duration_value < 0:
        duration_value = 0.0
    attributes: MetricAttributes = {
        "name": metric_name,
        "description": "Duration of one completed server request.",
        "kind": "histogram",
        "value": duration_value,
        "unit": "ms",
        "temporality": "delta",
        "metadata": {
            "framework": "fastapi",
            "method": request.method,
            "routeTemplate": request_route_template(request),
            "statusCode": status_code,
            "statusCodeClass": status_code_class(status_code),
            **({"service": service_name} if service_name else {}),
        },
    }
    trace = request_logbrew_trace(request) or get_active_logbrew_trace()
    if trace is not None:
        metric_trace: TelemetryTraceContext = {
            "traceId": trace.trace_id,
            "spanId": trace.span_id,
            "sampled": trace.sampled,
        }
        if trace.parent_span_id is not None:
            metric_trace["parentSpanId"] = trace.parent_span_id
        attributes["context"] = {"schemaVersion": 1, "trace": metric_trace}
    return attributes


def capture_request_metric(
    client: LogBrewClient,
    request: Request,
    *,
    status_code: int,
    duration_ms: float,
    event_id: str | None = None,
    timestamp: str | None = None,
    metric_name: str = "http.server.duration",
    service_name: str | None = None,
) -> str:
    """Capture a FastAPI request duration metric and return its event id."""

    metric_event_id = event_id or f"evt_fastapi_metric_{uuid.uuid4().hex}"
    client.metric(
        metric_event_id,
        timestamp or utc_timestamp(),
        create_request_metric_attributes(
            request,
            status_code=status_code,
            duration_ms=duration_ms,
            metric_name=metric_name,
            service_name=service_name,
        ),
    )
    return metric_event_id


def capture_request_span(
    client: LogBrewClient,
    request: Request,
    *,
    status_code: int,
    duration_ms: float,
    event_id: str | None = None,
    timestamp: str | None = None,
    span_id_factory: Callable[[], str] | None = None,
    trace: LogBrewTraceContext | None = None,
    service_name: str | None = None,
    failed: bool = False,
) -> str:
    """Capture a FastAPI request as a LogBrew span event and return its event id."""

    span_event_id = event_id or f"evt_fastapi_span_{uuid.uuid4().hex}"
    trace_context = trace or request_logbrew_trace(request) or create_request_trace_context(
        request,
        span_id_factory=span_id_factory,
    )
    attributes: SpanAttributes = span_attributes_from_trace_context(
        trace_context,
        name=request_name(request),
        status="error" if failed or status_code >= 500 else "ok",
        duration_ms=duration_ms,
        metadata=request_metadata(
            request,
            status_code=status_code,
            duration_ms=duration_ms,
            service_name=service_name,
        ),
    )
    client.span(
        span_event_id,
        timestamp or utc_timestamp(),
        attributes,
    )
    return span_event_id


def capture_exception(
    client: LogBrewClient,
    request: Request,
    exc: BaseException,
    *,
    event_id: str | None = None,
    timestamp: str | None = None,
    trace: LogBrewTraceContext | None = None,
    service_name: str | None = None,
    status_code: int = 500,
) -> str:
    """Capture an exception raised while handling a FastAPI request and return its event id."""

    issue_event_id = event_id or f"evt_fastapi_issue_{uuid.uuid4().hex}"
    trace_context = trace or request_logbrew_trace(request) or get_active_logbrew_trace()
    client.issue(
        issue_event_id,
        timestamp or utc_timestamp(),
        create_issue_attributes_from_exception(
            exc,
            title=f"{request_name(request)} failed",
            message="Unhandled exception",
            mechanism="fastapi.middleware",
            handled=False,
            metadata={
                **request_metadata(request, status_code=status_code, service_name=service_name),
                **trace_metadata(trace_context),
            },
        ),
    )
    return issue_event_id


class LogBrewFastAPIMiddleware(BaseHTTPMiddleware):
    """FastAPI middleware that records request spans and exception issues with LogBrew."""

    def __init__(
        self,
        app: ASGIApp,
        *,
        client: LogBrewClient,
        transport: Transport | None = None,
        capture_successful_requests: bool = True,
        capture_request_metrics: bool = False,
        capture_exceptions: bool = True,
        flush_on_response: bool = True,
        raise_flush_errors: bool = False,
        service_name: str = "fastapi",
        request_metric_name: str = "http.server.duration",
        span_id_factory: Callable[[], str] | None = None,
    ) -> None:
        super().__init__(app)
        self.config = LogBrewFastAPIConfig(
            client=client,
            transport=transport,
            capture_successful_requests=capture_successful_requests,
            capture_request_metrics=capture_request_metrics,
            capture_exceptions=capture_exceptions,
            flush_on_response=flush_on_response,
            raise_flush_errors=raise_flush_errors,
            service_name=service_name,
            request_metric_name=request_metric_name,
            span_id_factory=span_id_factory,
        )

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        request = Request(scope, receive=receive)
        start = time.perf_counter()
        trace_context = create_request_trace_context(request, span_id_factory=self.config.span_id_factory)
        request.state.logbrew_trace = trace_context
        request.state._logbrew_dispatch_owner = self
        with use_logbrew_trace(trace_context):
            set_logbrew_request_source(str(request.url), request.headers.get("referer"))
            await self._handle_request(request, receive, send, trace_context, start)

    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        """Preserve the BaseHTTPMiddleware hook for existing dispatch subclasses."""

        if getattr(request.state, "_logbrew_dispatch_owner", None) is self:
            return await call_next(request)
        start = time.perf_counter()
        trace_context = create_request_trace_context(request, span_id_factory=self.config.span_id_factory)
        request.state.logbrew_trace = trace_context
        with use_logbrew_trace(trace_context):
            set_logbrew_request_source(str(request.url), request.headers.get("referer"))
            try:
                response = await call_next(request)
            except Exception as exc:
                self._complete_failed_request(request, trace_context, start, status_code=500, error=exc)
                raise
            self._complete_request(request, trace_context, start, status_code=response.status_code)
        return response

    async def _handle_request(
        self,
        request: Request,
        receive: Receive,
        send: Send,
        trace_context: LogBrewTraceContext,
        start: float,
    ) -> None:
        status_code = 500

        async def send_with_status(message: Message) -> None:
            nonlocal status_code
            if message["type"] == "http.response.start":
                status_code = message["status"]
            await send(message)

        try:
            if type(self).dispatch is LogBrewFastAPIMiddleware.dispatch:
                await self.app(request.scope, receive, send_with_status)
            else:
                downstream_error: Exception | None = None

                async def observe_app(scope: Scope, receive: Receive, send: Send) -> None:
                    nonlocal downstream_error
                    try:
                        await self.app(scope, receive, send)
                    except Exception as exc:
                        downstream_error = exc
                        raise

                await BaseHTTPMiddleware(observe_app, dispatch=self.dispatch)(request.scope, receive, send_with_status)
                # Older Starlette can finish the response without propagating a background failure.
                if downstream_error is not None:
                    raise downstream_error
        except Exception as exc:
            self._complete_failed_request(request, trace_context, start, status_code=status_code, error=exc)
            raise
        self._complete_request(request, trace_context, start, status_code=status_code)

    def _complete_failed_request(
        self,
        request: Request,
        trace_context: LogBrewTraceContext,
        start: float,
        *,
        status_code: int,
        error: Exception,
    ) -> None:
        # Delivery diagnostics must not replace the application's original exception.
        with suppress(Exception):
            self._complete_request(request, trace_context, start, status_code=status_code, error=error)

    def _complete_request(
        self,
        request: Request,
        trace_context: LogBrewTraceContext,
        start: float,
        *,
        status_code: int,
        error: Exception | None = None,
    ) -> None:
        duration_ms = (time.perf_counter() - start) * 1000
        if error is not None and self.config.capture_exceptions:
            with suppress(Exception):
                capture_exception(
                    self.config.client, request, error, trace=trace_context,
                    service_name=self.config.service_name, status_code=status_code,
                )
        should_capture_request_span = (
            self.config.capture_exceptions if error is not None
            else self.config.capture_successful_requests or status_code >= 500
        )
        if should_capture_request_span:
            with suppress(Exception):
                capture_request_span(
                    self.config.client,
                    request,
                    status_code=status_code,
                    duration_ms=duration_ms,
                    span_id_factory=self.config.span_id_factory,
                    trace=trace_context,
                    service_name=self.config.service_name,
                    failed=error is not None,
                )
        if self.config.capture_request_metrics:
            with suppress(Exception):
                capture_request_metric(
                    self.config.client,
                    request,
                    status_code=status_code,
                    duration_ms=duration_ms,
                    metric_name=self.config.request_metric_name,
                    service_name=self.config.service_name,
                )
        if should_capture_request_span or self.config.capture_request_metrics:
            self._flush_if_configured()

    def _flush_if_configured(self) -> None:
        if not self.config.flush_on_response or self.config.transport is None:
            return
        try:
            self.config.client.flush(self.config.transport)
        except Exception:
            if self.config.raise_flush_errors:
                raise


def add_logbrew_middleware(
    app: FastAPI,
    *,
    client: LogBrewClient,
    transport: Transport | None = None,
    capture_successful_requests: bool = True,
    capture_request_metrics: bool = False,
    capture_exceptions: bool = True,
    flush_on_response: bool = True,
    raise_flush_errors: bool = False,
    service_name: str = "fastapi",
    request_metric_name: str = "http.server.duration",
    span_id_factory: Callable[[], str] | None = None,
) -> None:
    """Install LogBrew request/exception capture middleware on a FastAPI app."""

    app.add_middleware(
        LogBrewFastAPIMiddleware,
        client=client,
        transport=transport,
        capture_successful_requests=capture_successful_requests,
        capture_request_metrics=capture_request_metrics,
        capture_exceptions=capture_exceptions,
        flush_on_response=flush_on_response,
        raise_flush_errors=raise_flush_errors,
        service_name=service_name,
        request_metric_name=request_metric_name,
        span_id_factory=span_id_factory,
    )


def default_span_id_factory() -> str:
    """Return a fresh W3C-compatible child span id."""

    span_id = uuid.uuid4().hex[:16]
    return "0000000000000001" if span_id == "0000000000000000" else span_id


def create_request_trace_context(
    request: Request,
    *,
    span_id_factory: Callable[[], str] | None = None,
) -> LogBrewTraceContext:
    """Return a privacy-safe request-local trace context for FastAPI telemetry."""

    traceparent = request.headers.get("traceparent")
    if traceparent:
        try:
            parse_traceparent(traceparent)
        except SdkError:
            pass
        else:
            return create_logbrew_trace_context(traceparent, span_id_factory=span_id_factory)
    return create_logbrew_trace_context(span_id_factory=span_id_factory)


def request_logbrew_trace(request: Request) -> LogBrewTraceContext | None:
    """Return the trace context attached to a FastAPI request, when present."""

    trace = getattr(request.state, "logbrew_trace", None)
    return trace if isinstance(trace, LogBrewTraceContext) else None


__all__ = [
    "LogBrewFastAPIConfig",
    "LogBrewFastAPIMiddleware",
    "LogBrewFastAPIRuntime",
    "add_logbrew_middleware",
    "capture_exception",
    "capture_request_metric",
    "capture_request_span",
    "create_request_metric_attributes",
    "create_request_trace_context",
    "get_active_logbrew_trace",
    "init_logbrew",
    "request_logbrew_trace",
    "request_metadata",
    "request_name",
    "request_route_template",
    "utc_timestamp",
]
