# Copyright (c) 2026 LogBrew
"""Send LlamaIndex agent, workflow, query, retrieval, model, and tool spans and their errors to LogBrew."""

from __future__ import annotations

import time
import uuid
from collections import OrderedDict
from collections.abc import Mapping
from contextlib import ExitStack, suppress
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import TYPE_CHECKING

from llama_index_instrumentation import get_dispatcher
from logbrew_sdk import (
    LogBrewClient,
    LogBrewTraceContext,
    Metadata,
    MetricAttributes,
    SdkError,
    create_issue_attributes_from_exception,
    default_span_id_factory,
    default_trace_id,
    get_active_logbrew_trace,
    span_attributes_from_trace_context,
    use_logbrew_trace,
)
from pydantic import PrivateAttr
from typing_extensions import override

from llama_index.core.agent.workflow import AgentWorkflow, BaseWorkflowAgent
from llama_index.core.base.base_query_engine import BaseQueryEngine
from llama_index.core.base.base_retriever import BaseRetriever
from llama_index.core.base.llms.base import BaseLLM
from llama_index.core.base.llms.types import ChatResponse, CompletionResponse
from llama_index.core.chat_engine.types import BaseChatEngine
from llama_index.core.instrumentation.event_handlers import BaseEventHandler
from llama_index.core.instrumentation.events.exception import ExceptionEvent
from llama_index.core.instrumentation.events.llm import LLMChatEndEvent, LLMCompletionEndEvent
from llama_index.core.instrumentation.span import BaseSpan
from llama_index.core.instrumentation.span_handlers import BaseSpanHandler
from llama_index.core.tools import BaseTool
from llama_index.core.workflow import Workflow

if TYPE_CHECKING:
    import inspect
    from collections.abc import Callable

    from llama_index.core.instrumentation.events import BaseEvent

LLAMA_INDEX_LOGBREW_SDK_VERSION = "0.1.1"

# A streamed model call ends when its stream does, so its span waits for the end event.
_STREAMING_LIMIT = 1024

_LLM_OPERATIONS = {
    "chat": "chat",
    "achat": "chat",
    "stream_chat": "chat",
    "astream_chat": "chat",
    "complete": "text_completion",
    "acomplete": "text_completion",
    "stream_complete": "text_completion",
    "astream_complete": "text_completion",
}
_CHAT_METHODS = frozenset({"chat", "achat", "stream_chat", "astream_chat"})

# Package segment of a LlamaIndex LLM module (llama_index.llms.<segment>) to the OpenTelemetry
# gen_ai.provider.name value. Other segments are sent as they are.
_PROVIDERS = {
    "anthropic": "anthropic",
    "azure_inference": "azure.ai.inference",
    "azure_openai": "azure.ai.openai",
    "bedrock": "aws.bedrock",
    "bedrock_converse": "aws.bedrock",
    "cohere": "cohere",
    "deepseek": "deepseek",
    "gemini": "gcp.gemini",
    "google_genai": "gcp.gen_ai",
    "groq": "groq",
    "ibm": "ibm.watsonx.ai",
    "mistralai": "mistral_ai",
    "openai": "openai",
    "perplexity": "perplexity",
    "vertex": "gcp.vertex_ai",
    "xai": "x_ai",
}

_INPUT_TOKEN_KEYS = ("prompt_tokens", "input_tokens", "prompt_token_count", "inputTokens")
_OUTPUT_TOKEN_KEYS = ("completion_tokens", "output_tokens", "candidates_token_count", "outputTokens")
_CACHED_INPUT_TOKEN_KEYS = ("cache_read_input_tokens", "cache_creation_input_tokens")

# The active trace of each open operation, by LlamaIndex span ID. It is module state, so the
# handler that replaces another one mid-operation still ends that trace in the operation's context.
_active_traces: dict[str, ExitStack] = {}

# The OpenTelemetry GenAI duration metric of each operation.
_DURATION_METRICS = {
    "chat": "gen_ai.client.inference.duration",
    "text_completion": "gen_ai.client.inference.duration",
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


@dataclass(frozen=True, slots=True)
class _Operation:
    """One LlamaIndex operation that becomes a LogBrew span."""

    kind: str
    name: str
    metadata: Metadata
    owner: int


@dataclass(slots=True)
class _Anchor:
    """The nearest sent span, which LlamaIndex child spans attach to."""

    trace_id: str
    span_id: str | None
    sampled: bool
    operation: _Operation | None
    # Exceptions already sent as issues in this trace, so a parent span that sees the same
    # exception again does not send a second issue.
    reported: list[BaseException] = field(default_factory=list)


@dataclass(slots=True)
class _Sent:
    """A LlamaIndex span that becomes a LogBrew span when it ends."""

    trace: LogBrewTraceContext
    operation: _Operation
    timestamp: str
    started: float
    ended: float | None = None


@dataclass(slots=True)
class _Node:
    anchor: _Anchor
    sent: _Sent | None


def _utc_timestamp() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _read(source: object, key: str) -> object:
    if isinstance(source, Mapping):
        return source.get(key)
    return getattr(source, key, None)


def _read_int(source: object, keys: tuple[str, ...]) -> int | None:
    for key in keys:
        value = _read(source, key)
        if isinstance(value, int) and not isinstance(value, bool):
            return value
    return None


def _read_text(source: object, key: str) -> str | None:
    value = _read(source, key)
    return value if isinstance(value, str) and value else None


def _model_name(llm: BaseLLM) -> str | None:
    # LlamaIndex reads llm.metadata for every call too, so reading it here adds no failure.
    name = llm.metadata.model_name
    return name if isinstance(name, str) and name and name != "unknown" else None


def _provider(llm: BaseLLM) -> str | None:
    module = type(llm).__module__
    if not module.startswith("llama_index.llms."):
        return None
    segment = module.removeprefix("llama_index.llms.").partition(".")[0]
    return _PROVIDERS.get(segment, segment)


def _operation(instance: object, method: str) -> _Operation | None:
    owner = id(instance)
    if isinstance(instance, BaseLLM) and method in _LLM_OPERATIONS:
        operation_name = _LLM_OPERATIONS[method]
        metadata: Metadata = {"gen_ai.operation.name": operation_name}
        provider = _provider(instance)
        model = _model_name(instance)
        if provider:
            metadata["gen_ai.provider.name"] = provider
        if model:
            metadata["gen_ai.request.model"] = model
        name = f"{operation_name} {model}" if model else operation_name
        return _Operation("llm", name, metadata, owner)
    if isinstance(instance, BaseTool) and method in {"call", "acall"}:
        tool_name = instance.metadata.name or type(instance).__name__
        metadata = {
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.tool.name": tool_name,
            "gen_ai.tool.type": "function",
        }
        return _Operation("tool", f"execute_tool {tool_name}", metadata, owner)
    if isinstance(instance, Workflow) and method == "run":
        return _workflow_operation(instance, owner)
    kind = _component_kind(instance, method)
    if kind is None:
        return None
    return _Operation(
        kind, f"{kind} {type(instance).__name__}", {"llama_index.component": type(instance).__name__}, owner
    )


def _workflow_operation(workflow: Workflow, owner: int) -> _Operation:
    if isinstance(workflow, BaseWorkflowAgent):
        metadata: Metadata = {"gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": workflow.name}
        return _Operation("agent", f"invoke_agent {workflow.name}", metadata, owner)
    if isinstance(workflow, AgentWorkflow):
        return _Operation("agent", "invoke_agent", {"gen_ai.operation.name": "invoke_agent"}, owner)
    name = type(workflow).__name__
    return _Operation("workflow", f"workflow {name}", {"llama_index.component": name}, owner)


def _component_kind(instance: object, method: str) -> str | None:
    if isinstance(instance, BaseQueryEngine) and method in {"query", "aquery"}:
        return "query"
    if isinstance(instance, BaseChatEngine) and method in _CHAT_METHODS:
        return "chat_engine"
    if isinstance(instance, BaseRetriever) and method in {"retrieve", "aretrieve"}:
        return "retrieve"
    return None


def _usage_metadata(response: ChatResponse | CompletionResponse) -> Metadata:
    raw = response.raw
    metadata: Metadata = {}
    for usage in (response.additional_kwargs, _read(raw, "usage"), _read(raw, "usage_metadata")):
        input_tokens = _read_int(usage, _INPUT_TOKEN_KEYS)
        output_tokens = _read_int(usage, _OUTPUT_TOKEN_KEYS)
        if input_tokens is None and output_tokens is None:
            continue
        if input_tokens is not None:
            # OpenTelemetry counts cached input tokens as input tokens; Anthropic reports them apart.
            cached = sum(_read_int(usage, (key,)) or 0 for key in _CACHED_INPUT_TOKEN_KEYS)
            metadata["gen_ai.usage.input_tokens"] = input_tokens + cached
        if output_tokens is not None:
            metadata["gen_ai.usage.output_tokens"] = output_tokens
        break
    response_model = _read_text(raw, "model")
    if response_model:
        metadata["gen_ai.response.model"] = response_model
    choices = _read(raw, "choices")
    first_choice = choices[0] if isinstance(choices, list) and choices else None
    finish_reason = _read_text(raw, "stop_reason") or _read_text(first_choice, "finish_reason")
    if finish_reason:
        metadata["gen_ai.response.finish_reasons"] = finish_reason
    return metadata


def _metrics(metadata: Metadata, duration_ms: float) -> list[MetricAttributes]:
    """Describe one finished GenAI operation as OpenTelemetry metrics.

    Returns:
        The duration metric of the operation and, for a model call, its token metrics.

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


def _root_anchor() -> _Anchor:
    request = get_active_logbrew_trace()
    if request is None:
        return _Anchor(default_trace_id(), None, sampled=True, operation=None)
    return _Anchor(request.trace_id, request.span_id, request.sampled, operation=None)


def _method(span_id: str) -> str:
    # LlamaIndex span IDs read "<Class>.<method>-<uuid>".
    return span_id.partition("-")[0].rpartition(".")[2]


class LogBrewSpanHandler(BaseSpanHandler[BaseSpan]):
    """Send LlamaIndex operations to LogBrew as spans of one trace, and their exceptions as issues.

    Agent and workflow runs, query and chat engine calls, retrievals, model calls, and tool
    calls each become a span. Model spans carry the provider, model, token counts, and finish
    reason. An exception from one of them becomes an issue in the same trace. The trace of an
    operation is active while it runs, so LogBrew logs and breadcrumbs from it join that trace.
    Prompts, model output, documents, and tool arguments are never sent.
    """

    _client: LogBrewClient = PrivateAttr()
    _capture_errors: bool = PrivateAttr()
    _capture_metrics: bool = PrivateAttr()
    _span_id_factory: Callable[[], str] = PrivateAttr()
    _nodes: dict[str, _Node] = PrivateAttr(default_factory=dict)
    _streaming: OrderedDict[str, _Node] = PrivateAttr(default_factory=OrderedDict)
    _event_handler: _ModelEndEventHandler = PrivateAttr()

    def __init__(
        self,
        client: LogBrewClient,
        *,
        capture_errors: bool = True,
        capture_metrics: bool = False,
        span_id_factory: Callable[[], str] | None = None,
    ) -> None:
        """Send LlamaIndex telemetry through an existing LogBrew client.

        Args:
            client: The LogBrew client that queues and delivers the events.
            capture_errors: Send exceptions as issues. Spans still get the error status when off.
            capture_metrics: Send a duration metric for each agent run, model call, and tool call,
                and token metrics for each model call.
            span_id_factory: Optional span ID source, for deterministic tests.

        """
        super().__init__(open_spans={}, completed_spans=[], dropped_spans=[], current_span_ids={})
        self._client = client
        self._capture_errors = capture_errors
        self._capture_metrics = capture_metrics
        self._span_id_factory = span_id_factory or default_span_id_factory
        self._event_handler = _ModelEndEventHandler(self._on_event)

    @property
    def event_handler(self) -> BaseEventHandler:
        """The event handler that completes streamed model spans with their token counts."""
        return self._event_handler

    @override
    def new_span(
        self,
        id_: str,
        bound_args: inspect.BoundArguments,
        instance: object = None,
        parent_span_id: str | None = None,
        tags: dict[str, object] | None = None,
        **kwargs: object,
    ) -> BaseSpan | None:
        parent = self._nodes.get(parent_span_id) if parent_span_id else None
        anchor = parent.anchor if parent is not None else _root_anchor()
        operation = _operation(instance, _method(id_))
        # One span per operation: a chat call that LlamaIndex runs through complete() on the
        # same model stays inside the outer chat span.
        if operation is not None and (
            anchor.operation is None
            or anchor.operation.kind != operation.kind
            or anchor.operation.owner != operation.owner
        ):
            trace = LogBrewTraceContext(
                trace_id=anchor.trace_id,
                span_id=self._span_id_factory(),
                parent_span_id=anchor.span_id,
                sampled=anchor.sampled,
            )
            sent = _Sent(trace, operation, _utc_timestamp(), time.perf_counter())
            _active_traces[id_] = ExitStack()
            _active_traces[id_].enter_context(use_logbrew_trace(trace))
            anchor = _Anchor(trace.trace_id, trace.span_id, trace.sampled, operation, anchor.reported)
            self._nodes[id_] = _Node(anchor, sent)
        else:
            self._nodes[id_] = _Node(anchor, None)
        return None

    @override
    def prepare_to_exit_span(
        self,
        id_: str,
        bound_args: inspect.BoundArguments,
        instance: object = None,
        result: object = None,
        **kwargs: object,
    ) -> BaseSpan | None:
        _end_active_trace(id_)
        node = self._nodes.pop(id_, None)
        if node is None or node.sent is None:
            return None
        sent = node.sent
        if isinstance(result, (ChatResponse, CompletionResponse)):
            self._send_span(sent, "ok", _usage_metadata(result))
        elif sent.operation.kind == "llm":
            sent.ended = time.perf_counter()
            self._wait_for_stream(id_, node)
        else:
            self._send_span(sent, "ok", {})
        return None

    @override
    def prepare_to_drop_span(
        self,
        id_: str,
        bound_args: inspect.BoundArguments,
        instance: object = None,
        err: BaseException | None = None,
        **kwargs: object,
    ) -> BaseSpan | None:
        _end_active_trace(id_)
        node = self._nodes.pop(id_, None)
        if node is not None:
            self._fail(node, err)
        return None

    def _wait_for_stream(self, id_: str, node: _Node) -> None:
        with self.lock:
            self._streaming[id_] = node
            evicted = self._streaming.popitem(last=False)[1] if len(self._streaming) > _STREAMING_LIMIT else None
        # A stream nobody finished still gets its span, without token counts.
        if evicted is not None and evicted.sent is not None:
            self._send_span(evicted.sent, "ok", {})

    def _on_event(self, event: BaseEvent) -> None:
        if event.span_id is None or not isinstance(event, (LLMChatEndEvent, LLMCompletionEndEvent, ExceptionEvent)):
            return
        with self.lock:
            node = self._streaming.pop(event.span_id, None)
        if node is None or node.sent is None:
            return
        node.sent.ended = None
        if isinstance(event, ExceptionEvent):
            # A stream that fails while it is read ends here, not in prepare_to_drop_span.
            self._fail(node, event.exception)
        else:
            self._send_span(node.sent, "ok", _usage_metadata(event.response) if event.response is not None else {})

    def _fail(self, node: _Node, err: BaseException | None) -> None:
        if node.sent is None:
            return
        self._send_span(node.sent, "error", {"error.type": type(err).__name__} if err is not None else {})
        if err is None or not self._capture_errors or any(seen is err for seen in node.anchor.reported):
            return
        node.anchor.reported.append(err)
        self._send_issue(node.sent, err)

    def _send_span(self, sent: _Sent, status: str, metadata: Metadata) -> None:
        ended = sent.ended if sent.ended is not None else time.perf_counter()
        duration_ms = max(0.0, (ended - sent.started) * 1000)
        merged = {**sent.operation.metadata, **metadata}
        attributes = span_attributes_from_trace_context(
            sent.trace,
            name=sent.operation.name,
            status=status,
            duration_ms=duration_ms,
            metadata=merged,
        )
        self._send(
            sent, lambda: self._client.span(f"evt_llama_index_span_{uuid.uuid4().hex}", sent.timestamp, attributes)
        )
        if self._capture_metrics:
            self._send(sent, lambda: self._send_metrics(_metrics(merged, duration_ms)))

    def _send_metrics(self, metrics: list[MetricAttributes]) -> None:
        timestamp = _utc_timestamp()
        for metric in metrics:
            self._client.metric(f"evt_llama_index_metric_{uuid.uuid4().hex}", timestamp, metric)

    def _send_issue(self, sent: _Sent, error: BaseException) -> None:
        attributes = create_issue_attributes_from_exception(
            error,
            title=f"{sent.operation.name} failed",
            mechanism=f"llama_index.{sent.operation.kind}",
            handled=False,
            metadata=sent.operation.metadata,
        )
        self._send(
            sent, lambda: self._client.issue(f"evt_llama_index_issue_{uuid.uuid4().hex}", _utc_timestamp(), attributes)
        )

    @staticmethod
    def _send(sent: _Sent, send: Callable[[], None]) -> None:
        # Inside the span's trace, the client links an issue or metric to the trace and adds the
        # user that the request set for it.
        try:
            with use_logbrew_trace(sent.trace):
                send()
        except SdkError:
            # LlamaIndex calls this handler inside the user's call; telemetry must not fail it.
            return


def _end_active_trace(id_: str) -> None:
    active = _active_traces.pop(id_, None)
    if active is not None:
        # An operation that ends in another context cannot reset the trace there. Its span is
        # still sent.
        with suppress(ValueError):
            active.close()


class _ModelEndEventHandler(BaseEventHandler):
    """Hand the end or failure of a streamed model call to the span handler."""

    _on_event: Callable[[BaseEvent], None] = PrivateAttr()

    def __init__(self, on_event: Callable[[BaseEvent], None]) -> None:
        super().__init__()
        self._on_event = on_event

    @override
    def handle(self, event: BaseEvent, **kwargs: object) -> None:
        self._on_event(event)


def instrument_llama_index(
    client: LogBrewClient,
    *,
    capture_errors: bool = True,
    capture_metrics: bool = False,
    span_id_factory: Callable[[], str] | None = None,
) -> LogBrewSpanHandler:
    """Send every LlamaIndex run in this process to LogBrew.

    Adds a LogBrew span handler and event handler to the LlamaIndex root dispatcher. Calling it
    again replaces the handlers it added before, so each run is sent once.

    Args:
        client: The LogBrew client that queues and delivers the events.
        capture_errors: Send exceptions as issues. Spans still get the error status when off.
        capture_metrics: Send a duration metric for each agent run, model call, and tool call, and
            token metrics for each model call.
        span_id_factory: Optional span ID source, for deterministic tests.

    Returns:
        The span handler now on the root dispatcher.

    """
    dispatcher = get_dispatcher()
    dispatcher.span_handlers[:] = [h for h in dispatcher.span_handlers if not isinstance(h, LogBrewSpanHandler)]
    dispatcher.event_handlers[:] = [h for h in dispatcher.event_handlers if not isinstance(h, _ModelEndEventHandler)]
    handler = LogBrewSpanHandler(
        client, capture_errors=capture_errors, capture_metrics=capture_metrics, span_id_factory=span_id_factory
    )
    dispatcher.add_span_handler(handler)
    dispatcher.add_event_handler(handler.event_handler)
    return handler
