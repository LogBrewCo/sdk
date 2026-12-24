# Copyright (c) 2026 LogBrew
"""Send OpenAI Agents SDK traces, spans, and span errors to LogBrew."""

from __future__ import annotations

import hashlib
import string
import sys
import threading
import uuid
from contextlib import suppress
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import TYPE_CHECKING, Any

from agents import add_trace_processor
from agents.tracing import (
    AgentSpanData,
    FunctionSpanData,
    GenerationSpanData,
    GuardrailSpanData,
    HandoffSpanData,
    MCPListToolsSpanData,
    ResponseSpanData,
    TracingProcessor,
)
from logbrew_sdk import (
    HttpTransport,
    LogBrewClient,
    LogBrewTraceContext,
    Metadata,
    MetricAttributes,
    SdkError,
    create_issue_attributes_from_exception,
    get_active_logbrew_trace,
    span_attributes_from_trace_context,
    use_logbrew_trace,
)
from typing_extensions import override

if TYPE_CHECKING:
    from collections.abc import Callable

    from agents.tracing import Span, SpanData, Trace
    from logbrew_sdk import IssueAttributes, SpanAttributes, Transport

OPENAI_AGENTS_LOGBREW_SDK_VERSION = "0.1.3"

# A trace that never ends must not hold memory forever; the oldest open trace goes first.
_OPEN_TRACE_LIMIT = 1024

# The OpenTelemetry GenAI duration metric of each operation.
_DURATION_METRICS = {
    "chat": "gen_ai.client.inference.duration",
    "execute_tool": "gen_ai.execute_tool.duration",
    "invoke_agent": "gen_ai.invoke_agent.duration",
}
_USAGE_METRICS = {
    "gen_ai.usage.input_tokens": "gen_ai.client.inference.usage.input_tokens",
    "gen_ai.usage.output_tokens": "gen_ai.client.inference.usage.output_tokens",
}
# The span metadata that metrics keep. Each key has few values, so a metric series stays small.
_METRIC_DIMENSIONS = (
    "gen_ai.operation.name",
    "gen_ai.request.model",
    "gen_ai.response.model",
    "gen_ai.agent.name",
    "gen_ai.tool.name",
    "gen_ai.tool.type",
    "error.type",
)


@dataclass(slots=True)
class _OpenTrace:
    root: LogBrewTraceContext
    started: datetime
    # The exception that the caller was already handling when the trace started. It is not an error of the run.
    outer_error: BaseException | None
    # Exceptions already sent as issues, so each span that the same exception leaves sends no second issue.
    reported: list[BaseException] = field(default_factory=list)


def _hash_id(value: str, length: int) -> str:
    return hashlib.sha256(value.encode()).hexdigest()[:length]


# The SDK's IDs read trace_<32 hex> and span_<24 hex>, so they keep their hex digits. Other IDs,
# such as a custom trace ID, are hashed.
def _hex_id(value: str, length: int) -> str:
    digits = value.partition("_")[2][:length]
    if len(digits) == length and set(digits) <= set(string.hexdigits) and digits.strip("0"):
        return digits.lower()
    return _hash_id(value, length)


def _parse_time(value: str | None) -> datetime:
    if value:
        with suppress(ValueError):
            parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
            return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)
    return datetime.now(timezone.utc)


def _timestamp(moment: datetime) -> str:
    return moment.astimezone(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _duration_ms(started: datetime, ended: datetime) -> float:
    return max(0.0, (ended - started).total_seconds() * 1000)


def _event_id(kind: str) -> str:
    return f"evt_openai_agents_{kind}_{uuid.uuid4().hex}"


def _read(source: object, key: str) -> object:
    return source.get(key) if isinstance(source, dict) else getattr(source, key, None)


def _model_metadata(data: GenerationSpanData | ResponseSpanData) -> Metadata:
    metadata: Metadata = {"gen_ai.operation.name": "chat"}
    usage: object
    if isinstance(data, GenerationSpanData):
        usage = data.usage
        if data.model:
            metadata["gen_ai.request.model"] = data.model
    else:
        usage = _read(data.response, "usage")
        model = _read(data.response, "model")
        if isinstance(model, str) and model:
            metadata["gen_ai.response.model"] = model
    for key in ("input_tokens", "output_tokens"):
        count = _read(usage, key)
        if isinstance(count, int) and not isinstance(count, bool):
            metadata[f"gen_ai.usage.{key}"] = count
    return metadata


# A span's name and metadata. Prompts, model output, tool arguments, and custom data stay out.
def _describe(data: SpanData) -> tuple[str, Metadata]:
    metadata: Metadata = {"openai_agents.span.type": data.type}
    if isinstance(data, AgentSpanData):
        name = f"invoke_agent {data.name}"
        metadata.update({"gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": data.name})
    elif isinstance(data, (GenerationSpanData, ResponseSpanData)):
        metadata.update(_model_metadata(data))
        model = metadata.get("gen_ai.request.model") or metadata.get("gen_ai.response.model")
        name = f"chat {model}" if model else "chat"
    elif isinstance(data, FunctionSpanData):
        name = f"execute_tool {data.name}"
        metadata.update({
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.tool.name": data.name,
            "gen_ai.tool.type": "function",
        })
    elif isinstance(data, HandoffSpanData):
        name = f"handoff to {data.to_agent}"
        metadata.update({"openai_agents.handoff.from": data.from_agent, "openai_agents.handoff.to": data.to_agent})
    elif isinstance(data, GuardrailSpanData):
        name = f"guardrail {data.name}"
        metadata.update({
            "openai_agents.guardrail.name": data.name,
            "openai_agents.guardrail.triggered": data.triggered,
        })
    elif isinstance(data, MCPListToolsSpanData):
        name = f"tools/list {data.server}" if data.server else "tools/list"
        metadata.update({"mcp.method.name": "tools/list", "openai_agents.mcp.server": data.server})
    else:
        # Custom, task, turn, and voice spans keep their type, then their name or turn number.
        label = getattr(data, "name", None) or getattr(data, "turn", None)
        name = f"{data.type} {label}" if label else data.type
    return name, metadata


def _metrics(metadata: Metadata, duration_ms: float) -> list[MetricAttributes]:
    """Describe one finished GenAI operation as OpenTelemetry metrics.

    Returns:
        The duration metric of an agent, model, or tool span and, for a model span, its token metrics.

    """
    name = _DURATION_METRICS.get(str(metadata.get("gen_ai.operation.name")))
    if name is None:
        return []
    dimensions: Metadata = {key: metadata[key] for key in _METRIC_DIMENSIONS if key in metadata}
    metrics: list[MetricAttributes] = [
        {
            "name": name,
            "description": "Duration of one GenAI operation.",
            "kind": "histogram",
            "value": duration_ms / 1000,
            "unit": "s",
            "temporality": "delta",
            "metadata": dimensions,
        }
    ]
    for key, usage_metric in _USAGE_METRICS.items():
        count = metadata.get(key)
        if isinstance(count, int):
            metrics.append({
                "name": usage_metric,
                "description": "Input or output tokens used by one model call.",
                "kind": "counter",
                "value": count,
                "unit": "{token}",
                "temporality": "delta",
                # The provider reports one total for all modalities.
                "metadata": {**dimensions, "gen_ai.token.modality": "unknown"},
            })
    return metrics


class LogBrewTracingProcessor(TracingProcessor):
    """Send OpenAI Agents SDK traces to LogBrew as spans of one trace, and span errors as issues.

    Each trace becomes a root span named after its workflow. Agent, model, tool, handoff,
    guardrail, MCP, and custom spans become its child spans with their start time, duration, and
    parent. Model spans carry the model and token counts. A span with an error gets the ``error``
    status and sends an issue, with the stack trace when an exception leaves the span. Prompts,
    model output, tool arguments, and custom span data are never sent.
    """

    def __init__(
        self,
        client: LogBrewClient,
        *,
        capture_errors: bool = True,
        capture_metrics: bool = False,
    ) -> None:
        """Send OpenAI Agents SDK telemetry through an existing LogBrew client.

        Args:
            client: The LogBrew client that queues and delivers the events.
            capture_errors: Send span errors as issues. Spans still get the error status when off.
            capture_metrics: Send a duration metric for each agent, model, and tool span, and
                token metrics for each model span.

        """
        self.client = client
        self.capture_errors = capture_errors
        self.capture_metrics = capture_metrics
        self._traces: dict[str, _OpenTrace] = {}
        self._lock = threading.Lock()

    @override
    def on_trace_start(self, trace: Trace) -> None:
        # The SDK starts a trace in the caller's context, so a run inside a LogBrew request trace joins it.
        request = get_active_logbrew_trace()
        root = LogBrewTraceContext(
            trace_id=request.trace_id if request is not None else _hex_id(trace.trace_id, 32),
            span_id=_hash_id(trace.trace_id, 16),
            parent_span_id=request.span_id if request is not None else None,
            sampled=request.sampled if request is not None else True,
        )
        with self._lock:
            self._traces[trace.trace_id] = _OpenTrace(root, datetime.now(timezone.utc), sys.exc_info()[1])
            if len(self._traces) > _OPEN_TRACE_LIMIT:
                del self._traces[next(iter(self._traces))]

    @override
    def on_trace_end(self, trace: Trace) -> None:
        with self._lock:
            open_trace = self._traces.pop(trace.trace_id, None)
        if open_trace is None:
            return
        attributes = span_attributes_from_trace_context(
            open_trace.root,
            name=trace.name or "trace",
            status="error" if _new_error(open_trace) is not None else "ok",
            duration_ms=_duration_ms(open_trace.started, datetime.now(timezone.utc)),
            metadata={"openai_agents.span.type": "trace"},
        )
        self._send_span(open_trace.root, open_trace.started, attributes)

    @override
    def on_span_start(self, span: Span[Any]) -> None:
        # Each span is sent when it ends, with its final data.
        pass

    @override
    def on_span_end(self, span: Span[Any]) -> None:
        with self._lock:
            open_trace = self._traces.get(span.trace_id)
        if open_trace is not None:
            trace_id, root_id, sampled = open_trace.root.trace_id, open_trace.root.span_id, open_trace.root.sampled
        else:
            trace_id, root_id, sampled = _hex_id(span.trace_id, 32), _hash_id(span.trace_id, 16), True
        context = LogBrewTraceContext(
            trace_id=trace_id,
            span_id=_hex_id(span.span_id, 16),
            parent_span_id=_hex_id(span.parent_id, 16) if span.parent_id else root_id,
            sampled=sampled,
        )
        name, metadata = _describe(span.span_data)
        started = _parse_time(span.started_at)
        duration_ms = _duration_ms(started, _parse_time(span.ended_at))
        error = span.error
        # An exception that leaves the span is still the active exception when the SDK ends the span.
        exception = _new_error(open_trace) if error else None
        if exception is not None:
            metadata["error.type"] = type(exception).__name__
        attributes = span_attributes_from_trace_context(
            context, name=name, status="error" if error else "ok", duration_ms=duration_ms, metadata=metadata
        )
        self._send_span(context, started, attributes)
        if not error or not self.capture_errors:
            return
        issue: IssueAttributes
        if exception is None:
            issue = {"title": f"{name} failed", "level": "error", "metadata": metadata}
            if error.get("message"):
                issue["message"] = error["message"]
        elif open_trace is not None and all(seen is not exception for seen in open_trace.reported):
            # Each span that the exception leaves has the error, and the first one sends the issue.
            open_trace.reported.append(exception)
            issue = create_issue_attributes_from_exception(
                exception,
                title=f"{name} failed",
                mechanism=f"openai_agents.{span.span_data.type}",
                handled=False,
                metadata=metadata,
            )
        else:
            return
        timestamp = _timestamp(datetime.now(timezone.utc))
        self._send(context, lambda: self.client.issue(_event_id("issue"), timestamp, issue))

    @override
    def force_flush(self) -> None:
        with suppress(SdkError):
            self.client.flush()

    @override
    def shutdown(self) -> None:
        with suppress(SdkError):
            self.client.shutdown()

    def _send_span(self, context: LogBrewTraceContext, started: datetime, attributes: SpanAttributes) -> None:
        self._send(context, lambda: self.client.span(_event_id("span"), _timestamp(started), attributes))
        if self.capture_metrics:
            metrics = _metrics(attributes.get("metadata") or {}, attributes.get("durationMs", 0.0))
            self._send(context, lambda: self._send_metrics(metrics))

    def _send_metrics(self, metrics: list[MetricAttributes]) -> None:
        timestamp = _timestamp(datetime.now(timezone.utc))
        for metric in metrics:
            self.client.metric(_event_id("metric"), timestamp, metric)

    @staticmethod
    def _send(context: LogBrewTraceContext, send: Callable[[], None]) -> None:
        # Inside the span's trace, the client links an issue or metric to the span and adds the
        # user that the request set. The SDK calls the processor inside the agent run, so a
        # LogBrew error must not fail the run.
        with suppress(SdkError), use_logbrew_trace(context):
            send()


# The active exception, unless the caller was already handling it when the trace started.
def _new_error(open_trace: _OpenTrace | None) -> BaseException | None:
    error = sys.exc_info()[1]
    return None if open_trace is None or error is open_trace.outer_error else error


def instrument_openai_agents(
    *,
    api_key: str | None = None,
    transport: Transport | None = None,
    capture_errors: bool = True,
    capture_metrics: bool = False,
) -> LogBrewTracingProcessor:
    """Send every OpenAI Agents SDK trace in this process to LogBrew.

    Creates a LogBrew client and adds a ``LogBrewTracingProcessor`` to the SDK's trace processors.
    The SDK keeps its other processors, so traces still reach the OpenAI dashboard.

    Args:
        api_key: The LogBrew server API key. Without it, the client reads ``LOGBREW_SERVER_API_KEY``.
        transport: The transport that delivers the events. The default sends them to LogBrew over HTTPS.
        capture_errors: Send span errors as issues. Spans still get the error status when off.
        capture_metrics: Send a duration metric for each agent, model, and tool span, and
            token metrics for each model span.

    Returns:
        The processor now in the SDK's trace processors.

    """
    client = LogBrewClient.create(
        api_key=api_key,
        sdk_name="openai-agents-logbrew",
        sdk_version=OPENAI_AGENTS_LOGBREW_SDK_VERSION,
        transport=transport if transport is not None else HttpTransport(),
    )
    processor = LogBrewTracingProcessor(client, capture_errors=capture_errors, capture_metrics=capture_metrics)
    add_trace_processor(processor)
    return processor
