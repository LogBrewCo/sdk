# Copyright (c) 2026 LogBrew
"""Verify LlamaIndex traces, model and tool spans, token counts, error issues, and privacy."""

from __future__ import annotations

import asyncio
import contextvars
import inspect
import itertools
import json
import logging
import unittest
from typing import TYPE_CHECKING, Any, cast

from llama_index.core import Document, VectorStoreIndex
from llama_index.core.agent.workflow import AgentWorkflow, FunctionAgent
from llama_index.core.base.llms.types import (
    ChatMessage,
    ChatResponse,
    ChatResponseAsyncGen,
    ChatResponseGen,
    CompletionResponse,
    CompletionResponseAsyncGen,
    CompletionResponseGen,
    LLMMetadata,
    MessageRole,
)
from llama_index.core.chat_engine import SimpleChatEngine
from llama_index.core.embeddings.mock_embed_model import MockEmbedding
from llama_index.core.llms.callbacks import llm_chat_callback, llm_completion_callback
from llama_index.core.llms.custom import CustomLLM
from llama_index.core.llms.function_calling import FunctionCallingLLM
from llama_index.core.llms.llm import ToolSelection
from llama_index.core.tools import FunctionTool
from llama_index.core.workflow import StartEvent, StopEvent, Workflow, step
from llama_index_instrumentation import get_dispatcher
from logbrew_sdk import (
    LogBrewClient,
    LogBrewLoggingHandler,
    RecordingTransport,
    create_logbrew_trace_context,
    get_active_logbrew_trace,
    set_logbrew_user,
    use_logbrew_trace,
)
from pydantic import PrivateAttr
from typing_extensions import override

from llama_index.observability.logbrew import LogBrewSpanHandler, instrument_llama_index

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator, Awaitable, Callable, Generator, Iterator, Sequence

    from llama_index.core.tools.types import BaseTool

CARD = "4111 1111 1111 1111"
ORDER_ID = "ord_secret_77"
MODEL = "scripted-1"


class ScriptedLLM(FunctionCallingLLM):
    """A function-calling model that answers from a script and reports OpenAI-style usage."""

    _replies: Iterator[ChatMessage] = PrivateAttr()
    _fail: bool = PrivateAttr(default=False)
    _raw: dict[str, Any] | None = PrivateAttr(default=None)

    def __init__(
        self, replies: Sequence[ChatMessage] = (), *, fail: bool = False, raw: dict[str, Any] | None = None
    ) -> None:
        """Answer with each reply in turn, or fail every call; `raw` replaces the provider response."""
        super().__init__()
        self._replies = iter(replies)
        self._fail = fail
        self._raw = raw

    @property
    @override
    def metadata(self) -> LLMMetadata:
        return LLMMetadata(model_name=MODEL, is_chat_model=True, is_function_calling_model=True)

    def _reply(self) -> ChatResponse:
        if self._fail:
            error = "provider rate limit"
            raise RuntimeError(error)
        message = next(self._replies)
        finish_reason = "tool_calls" if message.additional_kwargs.get("tool_calls") else "stop"
        raw = {
            "model": f"{MODEL}-2026",
            "usage": {"prompt_tokens": 12, "completion_tokens": 3, "total_tokens": 15},
            "choices": [{"finish_reason": finish_reason}],
        }
        return ChatResponse(message=message, raw=self._raw or raw, delta=message.content or "")

    @llm_chat_callback()
    @override
    def chat(self, messages: Sequence[ChatMessage], **kwargs: Any) -> ChatResponse:
        return self._reply()

    @llm_chat_callback()
    @override
    async def achat(self, messages: Sequence[ChatMessage], **kwargs: Any) -> ChatResponse:
        return self._reply()

    @llm_chat_callback()
    @override
    def stream_chat(self, messages: Sequence[ChatMessage], **kwargs: Any) -> ChatResponseGen:
        def stream() -> Generator[ChatResponse, None, None]:
            yield self._reply()

        return stream()

    @llm_chat_callback()
    @override
    async def astream_chat(self, messages: Sequence[ChatMessage], **kwargs: Any) -> ChatResponseAsyncGen:
        async def stream() -> AsyncGenerator[ChatResponse, None]:
            await asyncio.sleep(0)  # A provider stream waits on the network.
            yield self._reply()

        return stream()

    def _completion(self) -> CompletionResponse:
        reply = self._reply()
        return CompletionResponse(text=reply.message.content or "", raw=reply.raw)

    @llm_completion_callback()
    @override
    def complete(self, prompt: str, formatted: bool = False, **kwargs: Any) -> CompletionResponse:
        return self._completion()

    @llm_completion_callback()
    @override
    async def acomplete(self, prompt: str, formatted: bool = False, **kwargs: Any) -> CompletionResponse:
        return self._completion()

    @llm_completion_callback()
    @override
    def stream_complete(self, prompt: str, formatted: bool = False, **kwargs: Any) -> CompletionResponseGen:
        def stream() -> Generator[CompletionResponse, None, None]:
            yield self._completion()

        return stream()

    @llm_completion_callback()
    @override
    async def astream_complete(self, prompt: str, formatted: bool = False, **kwargs: Any) -> CompletionResponseAsyncGen:
        async def stream() -> AsyncGenerator[CompletionResponse, None]:
            await asyncio.sleep(0)  # A provider stream waits on the network.
            yield self._completion()

        return stream()

    @override
    def _prepare_chat_with_tools(
        self,
        tools: Sequence[BaseTool],
        user_msg: str | ChatMessage | None = None,
        chat_history: list[ChatMessage] | None = None,
        verbose: bool = False,
        allow_parallel_tool_calls: bool = False,
        tool_required: bool = False,
        **kwargs: Any,
    ) -> dict[str, Any]:
        messages = list(chat_history or [])
        if isinstance(user_msg, str):
            messages.append(ChatMessage(role=MessageRole.USER, content=user_msg))
        elif user_msg is not None:
            messages.append(user_msg)
        return {"messages": messages}

    @override
    def get_tool_calls_from_response(
        self,
        response: ChatResponse,
        error_on_no_tool_call: bool = True,
        **kwargs: Any,
    ) -> list[ToolSelection]:
        calls = response.message.additional_kwargs.get("tool_calls", [])
        return [ToolSelection(tool_id=call["id"], tool_name=call["name"], tool_kwargs=call["args"]) for call in calls]


# Model spans name their provider after the LlamaIndex package that defines the model class.
ScriptedLLM.__module__ = "llama_index.llms.openai.base"


class OneWordLLM(CustomLLM):
    """An unnamed completion model; CustomLLM runs its chat() through complete()."""

    @property
    @override
    def metadata(self) -> LLMMetadata:
        return LLMMetadata()

    @llm_completion_callback()
    @override
    def complete(self, prompt: str, formatted: bool = False, **kwargs: Any) -> CompletionResponse:
        return CompletionResponse(text="ok")

    @llm_completion_callback()
    @override
    def stream_complete(self, prompt: str, formatted: bool = False, **kwargs: Any) -> CompletionResponseGen:
        def stream() -> Generator[CompletionResponse, None, None]:
            yield CompletionResponse(text="ok", delta="ok")

        return stream()


class AskWorkflow(Workflow):
    """A workflow whose only step asks a model."""

    def __init__(self, llm: ScriptedLLM) -> None:
        """Ask this model."""
        super().__init__()
        self.llm = llm

    @step
    async def answer(self, ev: StartEvent) -> StopEvent:
        """Ask the model the start event's question.

        Returns:
            The model's answer.

        """
        question = ChatMessage(role=MessageRole.USER, content=str(ev.get("question")))
        return StopEvent(result=await self.llm.achat([question]))


def _tool_call(tool_name: str) -> ChatMessage:
    call = {"id": "call_1", "name": tool_name, "args": {"order_id": ORDER_ID}}
    return ChatMessage(role=MessageRole.ASSISTANT, content="", additional_kwargs={"tool_calls": [call]})


def _answer(text: str) -> ChatMessage:
    return ChatMessage(role=MessageRole.ASSISTANT, content=text)


def lookup_order(order_id: str) -> str:
    """Look up an order.

    Returns:
        The order status.

    """
    return f"order {order_id} shipped"


def broken_lookup(order_id: str) -> str:
    """Fail to look up an order.

    Raises:
        ConnectionError: Always, to stand for a database outage.

    """
    message = f"database is down for {order_id}"
    raise ConnectionError(message)


def _span_ids() -> Callable[[], str]:
    counter = itertools.count(1)
    return lambda: f"{next(counter):016x}"


def _new_client(*, breadcrumbs: bool = False) -> LogBrewClient:
    return LogBrewClient.create(
        api_key="lb_test_key",
        transport=RecordingTransport.always_accept(),
        automatic_delivery=False,
        capture_runtime_context=False,
        breadcrumbs=breadcrumbs,
    )


def _events_of(client: LogBrewClient, kind: str) -> list[dict[str, Any]]:
    return [event for event in client.events if event["type"] == kind]


def _spans(client: LogBrewClient) -> list[dict[str, Any]]:
    return [cast("dict[str, Any]", event["attributes"]) for event in _events_of(client, "span")]


def _span_named(client: LogBrewClient, name: str) -> dict[str, Any]:
    matches = [span for span in _spans(client) if span["name"] == name]
    if len(matches) != 1:
        message = f"expected 1 span named {name}, found {[span['name'] for span in _spans(client)]}"
        raise AssertionError(message)
    return matches[0]


def _run_agent(llm: ScriptedLLM, tool: Callable[[str], str | Awaitable[str]], text: str) -> str:
    agent = FunctionAgent(
        tools=[FunctionTool.from_defaults(tool)], llm=llm, name="support", description="Answers order questions."
    )

    async def run() -> str:
        return str(await agent.run(user_msg=text))

    return asyncio.run(run())


class LlamaIndexHandlerTest(unittest.TestCase):
    """Run real LlamaIndex agents and query engines with a scripted model through the handler."""

    def test_agent_run_sends_one_trace_with_streamed_model_and_tool_spans(self) -> None:
        """An agent run is one trace with GenAI metadata, token counts, and no private content."""
        client = _new_client()
        instrument_llama_index(client, span_id_factory=_span_ids())
        llm = ScriptedLLM([_tool_call("lookup_order"), _answer("Your order shipped.")])

        result = _run_agent(llm, lookup_order, f"card {CARD}, where is my order?")

        self.assertEqual(result, "Your order shipped.")
        root = _span_named(client, "invoke_agent support")
        chats = [span for span in _spans(client) if span["name"] == f"chat {MODEL}"]
        tool_span = _span_named(client, "execute_tool lookup_order")
        self.assertEqual(len(_spans(client)), 4)
        self.assertEqual(len(chats), 2)
        self.assertNotIn("parentSpanId", root)
        self.assertEqual(root["metadata"]["gen_ai.agent.name"], "support")
        for child in [*chats, tool_span]:
            self.assertEqual(child["traceId"], root["traceId"])
            self.assertEqual(child["parentSpanId"], root["spanId"])
            self.assertEqual(child["status"], "ok")
        first_chat = chats[0]["metadata"]
        self.assertEqual(first_chat["gen_ai.operation.name"], "chat")
        self.assertEqual(first_chat["gen_ai.provider.name"], "openai")
        self.assertEqual(first_chat["gen_ai.request.model"], MODEL)
        self.assertEqual(first_chat["gen_ai.response.model"], f"{MODEL}-2026")
        self.assertEqual(first_chat["gen_ai.usage.input_tokens"], 12)
        self.assertEqual(first_chat["gen_ai.usage.output_tokens"], 3)
        self.assertEqual(first_chat["gen_ai.response.finish_reasons"], "tool_calls")
        self.assertEqual(tool_span["metadata"]["gen_ai.tool.name"], "lookup_order")
        self.assertEqual(_events_of(client, "issue"), [])
        self.assertEqual(_events_of(client, "metric"), [])
        body = json.dumps(client.events)
        for private in (CARD, ORDER_ID, "shipped", "where is my order"):
            self.assertNotIn(private, body)

    def test_query_engine_run_sends_query_retrieve_and_model_spans(self) -> None:
        """A query engine call is one trace: query, retrieval, and the model call under it."""
        client = _new_client()
        instrument_llama_index(client)
        index = VectorStoreIndex.from_documents(
            [Document(text=f"Order {ORDER_ID} paid with card {CARD}.")],
            embed_model=MockEmbedding(embed_dim=8),
        )
        engine = index.as_query_engine(llm=ScriptedLLM([_answer("It is paid.")]))

        self.assertEqual(str(engine.query(f"Was {ORDER_ID} paid?")), "It is paid.")

        root = _span_named(client, "query RetrieverQueryEngine")
        retrieve = _span_named(client, "retrieve VectorIndexRetriever")
        chat = _span_named(client, f"chat {MODEL}")
        self.assertEqual(len(_spans(client)), 3)
        self.assertNotIn("parentSpanId", root)
        self.assertEqual(retrieve["parentSpanId"], root["spanId"])
        self.assertEqual(chat["parentSpanId"], root["spanId"])
        self.assertEqual({span["traceId"] for span in _spans(client)}, {root["traceId"]})
        self.assertEqual(chat["metadata"]["gen_ai.usage.input_tokens"], 12)
        body = json.dumps(client.events)
        for private in (CARD, ORDER_ID, "paid"):
            self.assertNotIn(private, body)

    def test_tool_exception_is_an_issue_in_the_run_trace(self) -> None:
        """A tool exception is one issue; the agent gets the error and still answers."""
        client = _new_client()
        instrument_llama_index(client)
        llm = ScriptedLLM([_tool_call("broken_lookup"), _answer("The order service is down.")])

        self.assertEqual(_run_agent(llm, broken_lookup, "where is my order?"), "The order service is down.")

        root = _span_named(client, "invoke_agent support")
        tool_span = _span_named(client, "execute_tool broken_lookup")
        self.assertEqual(root["status"], "ok")
        self.assertEqual(tool_span["status"], "error")
        self.assertEqual(tool_span["metadata"]["error.type"], "ConnectionError")
        issues = _events_of(client, "issue")
        self.assertEqual(len(issues), 1)
        issue = issues[0]["attributes"]
        self.assertEqual(issue["title"], "execute_tool broken_lookup failed")
        self.assertEqual(issue["exception"]["type"], "ConnectionError")
        self.assertEqual(issue["exception"]["mechanism"], {"type": "llama_index.tool", "handled": False})
        self.assertEqual(issue["context"]["trace"]["traceId"], root["traceId"])
        self.assertEqual(issue["context"]["trace"]["spanId"], tool_span["spanId"])

    def test_model_exception_fails_the_run_with_one_issue(self) -> None:
        """A model exception reaches the caller, marks both spans, and sends one issue."""
        client = _new_client()
        instrument_llama_index(client)

        with self.assertRaisesRegex(RuntimeError, "provider rate limit"):
            _run_agent(ScriptedLLM(fail=True), lookup_order, "where is my order?")

        root = _span_named(client, "invoke_agent support")
        chat = _span_named(client, f"chat {MODEL}")
        self.assertEqual(root["status"], "error")
        self.assertEqual(chat["status"], "error")
        self.assertEqual(chat["parentSpanId"], root["spanId"])
        issues = _events_of(client, "issue")
        self.assertEqual(len(issues), 1)
        issue = issues[0]["attributes"]
        self.assertEqual(issue["title"], f"chat {MODEL} failed")
        self.assertEqual(issue["exception"]["mechanism"], {"type": "llama_index.llm", "handled": False})
        self.assertEqual(issue["context"]["trace"]["traceId"], root["traceId"])

    def test_capture_errors_off_keeps_error_spans_and_sends_no_issue(self) -> None:
        """With capture_errors off, failed spans keep the error status and no issue is sent."""
        client = _new_client()
        instrument_llama_index(client, capture_errors=False)

        with self.assertRaisesRegex(RuntimeError, "provider rate limit"):
            _run_agent(ScriptedLLM(fail=True), lookup_order, "where is my order?")

        self.assertEqual(_span_named(client, "invoke_agent support")["status"], "error")
        self.assertEqual(_events_of(client, "issue"), [])

    def test_run_inside_a_request_trace_becomes_its_child(self) -> None:
        """A run inside a traced request joins that request's trace and carries its user."""
        client = _new_client()
        instrument_llama_index(client)
        request = create_logbrew_trace_context()

        with use_logbrew_trace(request):
            set_logbrew_user("user_123")
            _run_agent(ScriptedLLM([_answer("Hello.")]), lookup_order, "hi")

        root = _span_named(client, "invoke_agent support")
        self.assertEqual(root["traceId"], request.trace_id)
        self.assertEqual(root["parentSpanId"], request.span_id)
        self.assertEqual(root["context"]["subject"]["id"], "user_123")

    def test_instrumenting_again_replaces_the_handlers(self) -> None:
        """Instrumenting twice sends each span once, to the newest client."""
        first = _new_client()
        second = _new_client()
        instrument_llama_index(first)
        handler = instrument_llama_index(second)

        ScriptedLLM([_answer("one")]).chat([])

        self.assertEqual(_events_of(first, "span"), [])
        self.assertEqual([span["name"] for span in _spans(second)], [f"chat {MODEL}"])
        dispatcher = get_dispatcher()
        self.assertEqual([h for h in dispatcher.span_handlers if isinstance(h, LogBrewSpanHandler)], [handler])

    def test_chat_through_complete_on_the_same_model_is_one_span(self) -> None:
        """A chat call that LlamaIndex runs through complete() on the same model sends one span.

        The model reports no name, so the span has none either.
        """
        client = _new_client()
        instrument_llama_index(client)

        OneWordLLM().chat([ChatMessage(role=MessageRole.USER, content=CARD)])

        self.assertEqual([span["name"] for span in _spans(client)], ["chat"])

    def test_token_counts_from_each_provider_shape(self) -> None:
        """Token counts come from OpenAI, Anthropic, and Google response shapes."""
        shapes: dict[str, tuple[dict[str, Any], dict[str, Any]]] = {
            "anthropic": (
                {
                    "model": "claude-1",
                    "stop_reason": "end_turn",
                    "usage": {
                        "input_tokens": 10,
                        "output_tokens": 4,
                        "cache_read_input_tokens": 5,
                        "cache_creation_input_tokens": 1,
                    },
                },
                {
                    "gen_ai.usage.input_tokens": 16,
                    "gen_ai.usage.output_tokens": 4,
                    "gen_ai.response.model": "claude-1",
                    "gen_ai.response.finish_reasons": "end_turn",
                },
            ),
            "google": (
                {"usage_metadata": {"prompt_token_count": 7, "candidates_token_count": 2}},
                {"gen_ai.usage.input_tokens": 7, "gen_ai.usage.output_tokens": 2},
            ),
            "input only": ({"usage": {"prompt_tokens": 5}}, {"gen_ai.usage.input_tokens": 5}),
            "output only": ({"usage": {"output_tokens": 3}}, {"gen_ai.usage.output_tokens": 3}),
        }
        for shape, (raw, expected) in shapes.items():
            with self.subTest(shape):
                client = _new_client()
                instrument_llama_index(client)

                ScriptedLLM([_answer("ok")], raw=raw).chat([])

                metadata = _span_named(client, f"chat {MODEL}")["metadata"]
                sent = {
                    key: value for key, value in metadata.items() if key in expected or key.startswith("gen_ai.usage.")
                }
                self.assertEqual(sent, expected)

    def test_workflow_and_chat_engine_runs(self) -> None:
        """Workflows, agent workflows, and chat engines each get their own root span."""
        client = _new_client()
        instrument_llama_index(client)
        agents = AgentWorkflow(
            agents=[FunctionAgent(llm=ScriptedLLM([_answer("Hi.")]), name="support", description="Answers questions.")]
        )

        async def run() -> None:
            with self.assertRaisesRegex(RuntimeError, "provider rate limit"):
                await AskWorkflow(ScriptedLLM(fail=True)).run(question="hi")
            await agents.run(user_msg="hi")

        asyncio.run(run())
        SimpleChatEngine.from_defaults(llm=ScriptedLLM([_answer("Hello.")])).chat("hi")

        self.assertEqual(_span_named(client, "workflow AskWorkflow")["status"], "error")
        self.assertEqual(_span_named(client, "invoke_agent")["metadata"]["gen_ai.operation.name"], "invoke_agent")
        chat_engine = _span_named(client, "chat_engine SimpleChatEngine")
        self.assertIn(chat_engine["spanId"], {span.get("parentSpanId") for span in _spans(client)})
        self.assertEqual(
            [issue["attributes"]["title"] for issue in _events_of(client, "issue")], [f"chat {MODEL} failed"]
        )

    def test_telemetry_failures_never_reach_the_app(self) -> None:
        """A shut-down client and a handler replaced mid-run never break a LlamaIndex call."""
        client = _new_client()
        instrument_llama_index(client)
        client.shutdown()

        self.assertEqual(str(ScriptedLLM([_answer("still works")]).chat([])), "assistant: still works")

        replacement = _new_client()

        def reinstrument(order_id: str) -> str:
            """Replace the handlers while the tool span is open, then fail.

            Raises:
                ConnectionError: Always.

            """
            instrument_llama_index(replacement)
            message = f"database is down for {order_id}"
            raise ConnectionError(message)

        llm = ScriptedLLM([_tool_call("reinstrument"), _answer("Sorry.")])
        self.assertEqual(_run_agent(llm, reinstrument, "where is my order?"), "Sorry.")
        self.assertEqual(_events_of(replacement, "issue"), [])
        self.assertEqual([span["name"] for span in _spans(replacement)], [f"chat {MODEL}"])

    def test_log_in_a_tool_call_joins_its_trace_and_its_issue(self) -> None:
        """A record logged in a tool call carries the call's trace and span and is a breadcrumb of its issue.

        The tool is async: before 0.14.22, llama-index-core ran a sync tool in a thread without the trace.
        """
        client = _new_client(breadcrumbs=True)
        instrument_llama_index(client)
        logger = logging.getLogger("llama-index-logbrew-test")
        log_handler = LogBrewLoggingHandler(client)
        logger.addHandler(log_handler)
        logger.setLevel(logging.INFO)

        async def logged_lookup(order_id: str) -> str:
            """Log a warning, then fail.

            Raises:
                ConnectionError: Always.

            """
            await asyncio.sleep(0)  # A tool call waits on the network.
            logger.warning("order database unreachable")
            message = f"database is down for {order_id}"
            raise ConnectionError(message)

        _run_agent(ScriptedLLM([_tool_call("logged_lookup"), _answer("Sorry.")]), logged_lookup, "where is my order?")

        tool_span = _span_named(client, "execute_tool logged_lookup")
        trace = _events_of(client, "log")[0]["attributes"]["context"]["trace"]
        self.assertEqual((trace["traceId"], trace["spanId"]), (tool_span["traceId"], tool_span["spanId"]))
        breadcrumbs = _events_of(client, "issue")[0]["attributes"]["breadcrumbs"]
        self.assertIn("order database unreachable", [breadcrumb.get("message") for breadcrumb in breadcrumbs])
        logger.removeHandler(log_handler)

    def test_finished_operations_leave_no_active_trace(self) -> None:
        """A finished call or run leaves no trace active, so the next run starts its own trace."""
        client = _new_client()
        handler = instrument_llama_index(client)
        llm = ScriptedLLM([_answer("one"), _answer("two"), _answer("three")])
        agent = FunctionAgent(llm=llm, name="support", description="Answers order questions.")

        async def run_twice() -> None:
            await agent.run(user_msg="hi")
            self.assertIsNone(get_active_logbrew_trace())
            await agent.run(user_msg="hi again")

        llm.chat([])
        self.assertIsNone(get_active_logbrew_trace())
        asyncio.run(run_twice())

        roots = [span for span in _spans(client) if span["name"] == "invoke_agent support"]
        self.assertEqual(len({root["traceId"] for root in roots}), 2)
        self.assertEqual([root.get("parentSpanId") for root in roots], [None, None])

        # An operation that ends in another context than it started in still sends its span.
        tool = FunctionTool.from_defaults(lookup_order)
        no_arguments = inspect.signature(lambda: None).bind()
        contextvars.copy_context().run(handler.new_span, "FunctionTool.call-1", no_arguments, tool)
        handler.prepare_to_exit_span("FunctionTool.call-1", no_arguments, tool)
        self.assertEqual(_span_named(client, "execute_tool lookup_order")["status"], "ok")

    def test_capture_metrics_sends_duration_and_usage_metrics(self) -> None:
        """With capture_metrics on, runs, model calls, and tool calls send OpenTelemetry GenAI metrics."""
        client = _new_client()
        instrument_llama_index(client, capture_metrics=True)
        llm = ScriptedLLM([_tool_call("broken_lookup"), _answer("The order service is down.")])

        _run_agent(llm, broken_lookup, f"card {CARD}, where is my order?")

        metrics = [cast("dict[str, Any]", event["attributes"]) for event in _events_of(client, "metric")]
        self.assertEqual(
            sorted(metric["name"] for metric in metrics),
            [
                "gen_ai.client.inference.duration",
                "gen_ai.client.inference.duration",
                "gen_ai.client.inference.usage.input_tokens",
                "gen_ai.client.inference.usage.input_tokens",
                "gen_ai.client.inference.usage.output_tokens",
                "gen_ai.client.inference.usage.output_tokens",
                "gen_ai.execute_tool.duration",
                "gen_ai.invoke_agent.duration",
            ],
        )
        tool_span = _span_named(client, "execute_tool broken_lookup")
        tool_metric = next(metric for metric in metrics if metric["name"] == "gen_ai.execute_tool.duration")
        self.assertEqual(
            (tool_metric["kind"], tool_metric["unit"], tool_metric["temporality"]), ("histogram", "s", "delta")
        )
        self.assertAlmostEqual(tool_metric["value"], tool_span["durationMs"] / 1000)
        self.assertEqual(
            tool_metric["metadata"],
            {
                "gen_ai.operation.name": "execute_tool",
                "gen_ai.tool.name": "broken_lookup",
                "gen_ai.tool.type": "function",
                "error.type": "ConnectionError",
            },
        )
        self.assertEqual(tool_metric["context"]["trace"]["spanId"], tool_span["spanId"])
        input_tokens = next(metric for metric in metrics if metric["name"].endswith("usage.input_tokens"))
        self.assertEqual(
            (input_tokens["kind"], input_tokens["value"], input_tokens["unit"]), ("counter", 12, "{token}")
        )
        self.assertEqual(
            input_tokens["metadata"],
            {
                "gen_ai.operation.name": "chat",
                "gen_ai.provider.name": "openai",
                "gen_ai.request.model": MODEL,
                "gen_ai.response.model": f"{MODEL}-2026",
                "gen_ai.token.modality": "unknown",
            },
        )
        body = json.dumps(metrics)
        for private in (CARD, ORDER_ID):
            self.assertNotIn(private, body)

    def test_completion_and_unfinished_stream_spans(self) -> None:
        """Completion calls are text_completion spans; an unfinished stream still gets its span."""
        client = _new_client()
        instrument_llama_index(client)
        llm = ScriptedLLM([_answer("done")] * 1026)

        llm.complete("prompt")
        unfinished = [llm.stream_chat([]) for _ in range(1025)]

        completion = _span_named(client, f"text_completion {MODEL}")
        self.assertEqual(completion["metadata"]["gen_ai.usage.output_tokens"], 3)
        streamed = [span for span in _spans(client) if span["name"] == f"chat {MODEL}"]
        self.assertEqual(len(streamed), 1)
        self.assertNotIn("gen_ai.usage.input_tokens", streamed[0]["metadata"])
        self.assertEqual(len(unfinished), 1025)


if __name__ == "__main__":
    unittest.main()
