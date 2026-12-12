# Copyright (c) 2026 LogBrew
"""Send LangChain agent runs, model calls, tool calls, and their errors to LogBrew."""

from __future__ import annotations

import time
import uuid
from collections import deque
from contextlib import suppress
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import TYPE_CHECKING, Annotated, Any, TypedDict, cast

from langchain.agents.middleware import AgentMiddleware, AgentState, ModelResponse
from langchain.agents.middleware.types import PrivateStateAttr
from langchain_core.messages import AIMessage, ToolMessage
from logbrew_sdk import (
    LogBrewClient,
    LogBrewTraceContext,
    Metadata,
    MetricAttributes,
    SdkError,
    create_issue_attributes_from_exception,
    create_logbrew_trace_context,
    default_span_id_factory,
    get_active_logbrew_trace,
    span_attributes_from_trace_context,
    use_logbrew_trace,
)
from typing_extensions import NotRequired, override

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from langchain.agents.middleware import ExtendedModelResponse, ModelRequest, ToolCallRequest
    from langgraph.runtime import Runtime
    from langgraph.types import Command

LANGCHAIN_LOGBREW_SDK_VERSION = "0.1.1"

_RUN_STATE_KEY = "logbrew_run"
_FAILED_RUN_LIMIT = 1024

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
    "gen_ai.provider.name",
    "gen_ai.request.model",
    "gen_ai.response.model",
    "gen_ai.agent.name",
    "gen_ai.tool.name",
    "gen_ai.tool.type",
    "error.type",
)


class _RunState(TypedDict):
    traceId: str
    spanId: str
    parentSpanId: NotRequired[str]
    sampled: bool
    timestamp: str
    startedAt: float


class LogBrewAgentState(AgentState[Any]):
    """Agent state with the private LogBrew run context."""

    logbrew_run: NotRequired[Annotated[_RunState | None, PrivateStateAttr]]


@dataclass(slots=True)
class _OpenSpan:
    run: _RunState | None
    trace: LogBrewTraceContext
    name: str
    mechanism: str
    metadata: Metadata
    timestamp: str
    started: float


def _utc_timestamp() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _model_metadata(model: object) -> Metadata:
    metadata: Metadata = {"gen_ai.operation.name": "chat"}
    read_params = getattr(model, "_get_ls_params", None)
    params: object = {}
    if callable(read_params):
        try:
            params = read_params()
        except (TypeError, ValueError, AttributeError):
            params = {}
    if isinstance(params, dict):
        provider = params.get("ls_provider")
        model_name = params.get("ls_model_name")
        if isinstance(provider, str) and provider:
            metadata["gen_ai.provider.name"] = provider
        if isinstance(model_name, str) and model_name:
            metadata["gen_ai.request.model"] = model_name
    return metadata


def _response_message(result: object) -> AIMessage | None:
    # langchain 1.2 added ExtendedModelResponse, which wraps the ModelResponse.
    result = getattr(result, "model_response", result)
    if isinstance(result, AIMessage):
        return result
    if isinstance(result, ModelResponse):
        for message in reversed(result.result):
            if isinstance(message, AIMessage):
                return message
    return None


def _response_metadata(result: object) -> Metadata:
    message = _response_message(result)
    if message is None:
        return {}
    metadata: Metadata = {"langchain.tool_calls": len(message.tool_calls)}
    usage = message.usage_metadata
    if usage is not None:
        metadata["gen_ai.usage.input_tokens"] = usage["input_tokens"]
        metadata["gen_ai.usage.output_tokens"] = usage["output_tokens"]
    response = message.response_metadata
    model_name = response.get("model_name") or response.get("model")
    if isinstance(model_name, str) and model_name:
        metadata["gen_ai.response.model"] = model_name
    finish_reason = response.get("finish_reason") or response.get("stop_reason")
    if isinstance(finish_reason, str) and finish_reason:
        metadata["gen_ai.response.finish_reasons"] = finish_reason
    return metadata


def _metrics(metadata: Metadata, duration_ms: float) -> list[MetricAttributes]:
    """Describe one finished GenAI operation as OpenTelemetry metrics.

    Returns:
        The duration metric of the operation and, for a model call, its token metrics.

    """
    dimensions: Metadata = {key: metadata[key] for key in _METRIC_DIMENSIONS if key in metadata}
    metrics: list[MetricAttributes] = [
        {
            "name": _DURATION_METRICS[str(metadata["gen_ai.operation.name"])],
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


class LogBrewMiddleware(AgentMiddleware[LogBrewAgentState, Any]):
    """Capture LangChain agent runs as LogBrew traces and failed calls as LogBrew issues.

    Each agent run becomes one trace with an ``invoke_agent`` span. Each model call
    adds a ``chat`` span with the provider, model, token counts, and finish reason.
    Each tool call adds an ``execute_tool`` span. An exception from a model or tool
    becomes an issue in the same trace and is raised again unchanged. Prompts,
    model output, and tool arguments are never sent.
    """

    state_schema = LogBrewAgentState

    def __init__(
        self,
        client: LogBrewClient,
        *,
        agent_name: str | None = None,
        capture_errors: bool = True,
        capture_metrics: bool = False,
        span_id_factory: Callable[[], str] | None = None,
    ) -> None:
        """Send agent telemetry through an existing LogBrew client.

        Args:
            client: The LogBrew client that queues and delivers the events.
            agent_name: Optional name sent as ``gen_ai.agent.name``.
            capture_errors: Send model and tool exceptions as issues.
            capture_metrics: Send a duration metric for each agent run, model call, and tool call,
                and token metrics for each model call.
            span_id_factory: Optional span ID source, for deterministic tests.

        """
        super().__init__()
        self.client = client
        self.agent_name = agent_name
        self.capture_errors = capture_errors
        self.capture_metrics = capture_metrics
        self._span_id_factory = span_id_factory or default_span_id_factory
        self._failed_runs: deque[str] = deque(maxlen=_FAILED_RUN_LIMIT)

    @override
    def before_agent(self, state: LogBrewAgentState, runtime: Runtime[Any]) -> dict[str, Any] | None:
        trace = self._trace_under_active_request()
        run: _RunState = {
            "traceId": trace.trace_id,
            "spanId": trace.span_id,
            "sampled": trace.sampled,
            "timestamp": _utc_timestamp(),
            "startedAt": time.time(),
        }
        if trace.parent_span_id is not None:
            run["parentSpanId"] = trace.parent_span_id
        return {_RUN_STATE_KEY: run}

    @override
    async def abefore_agent(self, state: LogBrewAgentState, runtime: Runtime[Any]) -> dict[str, Any] | None:
        return self.before_agent(state, runtime)

    @override
    def after_agent(self, state: LogBrewAgentState, runtime: Runtime[Any]) -> dict[str, Any] | None:
        run = _run_state(state)
        if run is None:
            return None
        # A run resumed after a failure already sent its root span with the error status.
        if run["spanId"] not in self._failed_runs:
            self._close_run(run, "ok")
        return {_RUN_STATE_KEY: None}

    @override
    async def aafter_agent(self, state: LogBrewAgentState, runtime: Runtime[Any]) -> dict[str, Any] | None:
        return self.after_agent(state, runtime)

    @override
    def wrap_model_call(
        self,
        request: ModelRequest[Any],
        handler: Callable[[ModelRequest[Any]], ModelResponse[Any]],
    ) -> ModelResponse[Any] | AIMessage | ExtendedModelResponse[Any]:
        span = self._open_model_span(request)
        with use_logbrew_trace(span.trace):
            try:
                result = handler(request)
            except Exception as error:
                self._close_failed(span, error)
                raise
        self._close(span, "ok", _response_metadata(result))
        return result

    @override
    async def awrap_model_call(
        self,
        request: ModelRequest[Any],
        handler: Callable[[ModelRequest[Any]], Awaitable[ModelResponse[Any]]],
    ) -> ModelResponse[Any] | AIMessage | ExtendedModelResponse[Any]:
        span = self._open_model_span(request)
        with use_logbrew_trace(span.trace):
            try:
                result = await handler(request)
            except Exception as error:
                self._close_failed(span, error)
                raise
        self._close(span, "ok", _response_metadata(result))
        return result

    @override
    def wrap_tool_call(
        self,
        request: ToolCallRequest,
        handler: Callable[[ToolCallRequest], ToolMessage | Command[Any]],
    ) -> ToolMessage | Command[Any]:
        span = self._open_tool_span(request)
        with use_logbrew_trace(span.trace):
            try:
                result = handler(request)
            except Exception as error:
                self._close_failed(span, error)
                raise
        self._close(span, _tool_status(result), {})
        return result

    @override
    async def awrap_tool_call(
        self,
        request: ToolCallRequest,
        handler: Callable[[ToolCallRequest], Awaitable[ToolMessage | Command[Any]]],
    ) -> ToolMessage | Command[Any]:
        span = self._open_tool_span(request)
        with use_logbrew_trace(span.trace):
            try:
                result = await handler(request)
            except Exception as error:
                self._close_failed(span, error)
                raise
        self._close(span, _tool_status(result), {})
        return result

    def _child_trace(self, run: _RunState | None) -> LogBrewTraceContext:
        if run is not None:
            return LogBrewTraceContext(
                trace_id=run["traceId"],
                span_id=self._span_id_factory(),
                parent_span_id=run["spanId"],
                sampled=run["sampled"],
            )
        return self._trace_under_active_request()

    def _trace_under_active_request(self) -> LogBrewTraceContext:
        parent = get_active_logbrew_trace()
        if parent is None:
            return create_logbrew_trace_context(span_id_factory=self._span_id_factory)
        return LogBrewTraceContext(
            trace_id=parent.trace_id,
            span_id=self._span_id_factory(),
            parent_span_id=parent.span_id,
            sampled=parent.sampled,
        )

    def _close_run(self, run: _RunState, status: str) -> None:
        metadata: Metadata = {"gen_ai.operation.name": "invoke_agent"}
        if self.agent_name:
            metadata["gen_ai.agent.name"] = self.agent_name
        trace = LogBrewTraceContext(
            trace_id=run["traceId"],
            span_id=run["spanId"],
            parent_span_id=run.get("parentSpanId"),
            sampled=run["sampled"],
        )
        self._send_span(
            trace,
            event_id=f"evt_langchain_span_{uuid.uuid4().hex}",
            name=f"invoke_agent {self.agent_name}" if self.agent_name else "invoke_agent",
            status=status,
            duration_ms=max(0.0, (time.time() - run["startedAt"]) * 1000),
            metadata=metadata,
            timestamp=run["timestamp"],
        )

    def _open_model_span(self, request: ModelRequest[Any]) -> _OpenSpan:
        metadata = _model_metadata(request.model)
        model_name = metadata.get("gen_ai.request.model")
        name = f"chat {model_name}" if isinstance(model_name, str) else "chat"
        return self._open(request.state, name, "langchain.model", metadata)

    def _open_tool_span(self, request: ToolCallRequest) -> _OpenSpan:
        tool_name = request.tool_call["name"]
        metadata: Metadata = {
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.tool.name": tool_name,
            "gen_ai.tool.type": "function",
        }
        call_id = request.tool_call.get("id")
        if call_id:
            metadata["gen_ai.tool.call.id"] = call_id
        return self._open(request.state, f"execute_tool {tool_name}", "langchain.tool", metadata)

    def _open(self, state: object, name: str, mechanism: str, metadata: Metadata) -> _OpenSpan:
        if self.agent_name:
            metadata["gen_ai.agent.name"] = self.agent_name
        run = _run_state(state)
        return _OpenSpan(
            run=run,
            trace=self._child_trace(run),
            name=name,
            mechanism=mechanism,
            metadata=metadata,
            timestamp=_utc_timestamp(),
            started=time.perf_counter(),
        )

    def _close(self, span: _OpenSpan, status: str, metadata: Metadata) -> None:
        duration_ms = (time.perf_counter() - span.started) * 1000
        self._send_span(
            span.trace,
            event_id=f"evt_langchain_span_{uuid.uuid4().hex}",
            name=span.name,
            status=status,
            duration_ms=duration_ms,
            metadata={**span.metadata, **metadata},
            timestamp=span.timestamp,
        )

    def _close_failed(self, span: _OpenSpan, error: Exception) -> None:
        # The caller raises the model or tool error next, so a LogBrew error must not replace it.
        try:
            self._report_failure(span, error)
        except SdkError:
            return

    def _report_failure(self, span: _OpenSpan, error: Exception) -> None:
        self._close(span, "error", {"error.type": type(error).__name__})
        if self.capture_errors:
            self.client.issue(
                f"evt_langchain_issue_{uuid.uuid4().hex}",
                _utc_timestamp(),
                create_issue_attributes_from_exception(
                    error,
                    title=f"{span.name} failed",
                    mechanism=span.mechanism,
                    handled=False,
                    metadata={**span.metadata, **span.trace.metadata()},
                ),
            )
        # An exception that leaves the outermost wrapper ends the agent run, so after_agent does not run.
        if span.run is not None and span.run["spanId"] not in self._failed_runs:
            self._failed_runs.append(span.run["spanId"])
            self._close_run(span.run, "error")

    def _send_span(
        self,
        trace: LogBrewTraceContext,
        *,
        event_id: str,
        name: str,
        status: str,
        duration_ms: float,
        metadata: Metadata,
        timestamp: str,
    ) -> None:
        # A LogBrew error must not fail the agent's call. Inside the span's trace, the client
        # links each metric to the span.
        with suppress(SdkError), use_logbrew_trace(trace):
            self.client.span(
                event_id,
                timestamp,
                span_attributes_from_trace_context(
                    trace,
                    name=name,
                    status=status,
                    duration_ms=duration_ms,
                    metadata=metadata,
                ),
            )
            if self.capture_metrics:
                metric_timestamp = _utc_timestamp()
                for metric in _metrics(metadata, duration_ms):
                    self.client.metric(f"evt_langchain_metric_{uuid.uuid4().hex}", metric_timestamp, metric)


def _run_state(state: object) -> _RunState | None:
    # LangGraph passes agent state as a dict; this middleware alone writes the key.
    run = state.get(_RUN_STATE_KEY) if isinstance(state, dict) else None
    return cast("_RunState", run) if isinstance(run, dict) else None


def _tool_status(result: object) -> str:
    if isinstance(result, ToolMessage) and result.status == "error":
        return "error"
    return "ok"
