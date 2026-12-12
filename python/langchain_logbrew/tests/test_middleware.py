# Copyright (c) 2026 LogBrew
"""Verify LangChain agent traces, model and tool spans, error issues, and privacy."""

from __future__ import annotations

import asyncio
import itertools
import json
import unittest
from importlib.metadata import version
from typing import TYPE_CHECKING, Any, cast

from langchain.agents import create_agent
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage, BaseMessage
from langchain_core.tools import BaseTool, tool
from langgraph.checkpoint.memory import InMemorySaver
from logbrew_sdk import LogBrewClient, RecordingTransport, create_logbrew_trace_context, use_logbrew_trace
from typing_extensions import override

from langchain_logbrew import LANGCHAIN_LOGBREW_SDK_VERSION, LogBrewMiddleware

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

    from langchain_core.language_models import LanguageModelInput
    from langchain_core.runnables import Runnable, RunnableConfig

CARD_MESSAGE = "customer card 4111 1111 1111 1111"


class ToolCallingFakeModel(GenericFakeChatModel):
    """Fake chat model that accepts tools and reports a provider and model name."""

    @override
    def bind_tools(
        self,
        tools: Sequence[dict[str, Any] | type | Callable[..., Any] | BaseTool],
        *,
        tool_choice: str | None = None,
        **kwargs: Any,
    ) -> Runnable[LanguageModelInput, AIMessage]:
        return self

    @property
    @override
    def _llm_type(self) -> str:
        return "fake-chat"

    @override
    def _get_ls_params(self, stop: list[str] | None = None, **kwargs: Any) -> Any:
        params = super()._get_ls_params(stop=stop, **kwargs)
        params["ls_provider"] = "fake"
        params["ls_model_name"] = "fake-model-1"
        return params


class FailingModel(ToolCallingFakeModel):
    """Fake chat model whose provider call fails."""

    @override
    def _generate(self, messages: list[BaseMessage], *args: Any, **kwargs: Any) -> Any:
        message = "provider rate limit"
        raise RuntimeError(message)


@tool
def lookup_order(order_id: str) -> str:
    """Look up an order.

    Returns:
        The order status.

    """
    return f"order {order_id} shipped"


@tool
def broken_lookup(order_id: str) -> str:
    """Fail to look up an order.

    Raises:
        ConnectionError: Always, to stand for a database outage.

    """
    message = f"database is down for {order_id}"
    raise ConnectionError(message)


def _tool_call_then_answer(tool_name: str) -> list[AIMessage]:
    return [
        AIMessage(
            content="",
            tool_calls=[{"name": tool_name, "args": {"order_id": "ord_1"}, "id": "call_1"}],
            usage_metadata={"input_tokens": 12, "output_tokens": 3, "total_tokens": 15},
            response_metadata={"finish_reason": "tool_calls", "model_name": "fake-model-1-2026"},
        ),
        AIMessage(
            content="Your order shipped.",
            usage_metadata={"input_tokens": 20, "output_tokens": 5, "total_tokens": 25},
            response_metadata={"finish_reason": "stop"},
        ),
    ]


def _span_ids() -> Callable[[], str]:
    counter = itertools.count(1)
    return lambda: f"{next(counter):016x}"


def _new_client() -> LogBrewClient:
    return LogBrewClient.create(
        api_key="lb_test_key",
        transport=RecordingTransport.always_accept(),
        automatic_delivery=False,
        capture_runtime_context=False,
        breadcrumbs=False,
    )


def _events_of(client: LogBrewClient, kind: str) -> list[dict[str, Any]]:
    return [event for event in client.events if event["type"] == kind]


def _span_named(client: LogBrewClient, prefix: str) -> dict[str, Any]:
    matches = [event for event in _events_of(client, "span") if event["attributes"]["name"].startswith(prefix)]
    if len(matches) != 1:
        message = f"expected 1 span named {prefix}, found {len(matches)}"
        raise AssertionError(message)
    return cast("dict[str, Any]", matches[0]["attributes"])


class LangChainMiddlewareTest(unittest.TestCase):
    """Run real LangChain agents with fake models through the middleware."""

    def test_agent_run_sends_one_trace_with_model_and_tool_spans(self) -> None:
        """An agent run is one trace with GenAI metadata and no private content."""
        client = _new_client()
        model = ToolCallingFakeModel(messages=iter(_tool_call_then_answer("lookup_order")))
        agent = create_agent(
            model,
            tools=[lookup_order],
            middleware=[LogBrewMiddleware(client, agent_name="support", span_id_factory=_span_ids())],
        )

        result = agent.invoke({"messages": [{"role": "user", "content": CARD_MESSAGE}]})

        self.assertEqual(result["messages"][-1].content, "Your order shipped.")
        self.assertNotIn("logbrew_run", result)
        root = _span_named(client, "invoke_agent")
        chats = [
            event["attributes"]
            for event in _events_of(client, "span")
            if event["attributes"]["name"] == "chat fake-model-1"
        ]
        tool_span = _span_named(client, "execute_tool")
        self.assertEqual(len(chats), 2)
        self.assertEqual(root["name"], "invoke_agent support")
        self.assertNotIn("parentSpanId", root)
        for child in [*chats, tool_span]:
            self.assertEqual(child["traceId"], root["traceId"])
            self.assertEqual(child["parentSpanId"], root["spanId"])
            self.assertEqual(child["status"], "ok")
            self.assertEqual(child["metadata"]["gen_ai.agent.name"], "support")
        first_chat = chats[0]["metadata"]
        self.assertEqual(first_chat["gen_ai.operation.name"], "chat")
        self.assertEqual(first_chat["gen_ai.provider.name"], "fake")
        self.assertEqual(first_chat["gen_ai.request.model"], "fake-model-1")
        self.assertEqual(first_chat["gen_ai.response.model"], "fake-model-1-2026")
        self.assertEqual(first_chat["gen_ai.usage.input_tokens"], 12)
        self.assertEqual(first_chat["gen_ai.usage.output_tokens"], 3)
        self.assertEqual(first_chat["gen_ai.response.finish_reasons"], "tool_calls")
        self.assertEqual(first_chat["langchain.tool_calls"], 1)
        self.assertEqual(tool_span["name"], "execute_tool lookup_order")
        self.assertEqual(tool_span["metadata"]["gen_ai.tool.call.id"], "call_1")
        self.assertGreaterEqual(root["durationMs"], 0)
        self.assertEqual(_events_of(client, "issue"), [])
        self.assertEqual(_events_of(client, "metric"), [])
        body = json.dumps(client.events)
        self.assertNotIn("4111 1111", body)
        self.assertNotIn("ord_1", body)
        self.assertNotIn("shipped", body)

    def test_tool_exception_becomes_issue_in_the_same_trace_and_is_raised(self) -> None:
        """A tool exception is an issue in the run trace and reaches the caller."""
        client = _new_client()
        model = ToolCallingFakeModel(messages=iter(_tool_call_then_answer("broken_lookup")))
        agent = create_agent(model, tools=[broken_lookup], middleware=[LogBrewMiddleware(client)])

        with self.assertRaises(ConnectionError):
            agent.invoke({"messages": [{"role": "user", "content": "where is my order"}]})

        tool_span = _span_named(client, "execute_tool broken_lookup")
        self.assertEqual(tool_span["status"], "error")
        self.assertEqual(tool_span["metadata"]["error.type"], "ConnectionError")
        issues = _events_of(client, "issue")
        self.assertEqual(len(issues), 1)
        issue = issues[0]["attributes"]
        self.assertEqual(issue["title"], "execute_tool broken_lookup failed")
        self.assertEqual(issue["exception"]["type"], "ConnectionError")
        self.assertEqual(issue["exception"]["mechanism"], {"type": "langchain.tool", "handled": False})
        self.assertEqual(issue["metadata"]["traceId"], tool_span["traceId"])
        self.assertEqual(issue["metadata"]["spanId"], tool_span["spanId"])
        root = _span_named(client, "invoke_agent")
        self.assertEqual(root["status"], "error")
        self.assertEqual(tool_span["parentSpanId"], root["spanId"])

    def test_model_exception_becomes_issue_unless_disabled(self) -> None:
        """A model exception is an issue only while capture_errors is on."""
        for capture_errors, expected_issues in ((True, 1), (False, 0)):
            with self.subTest(capture_errors=capture_errors):
                client = _new_client()
                agent = create_agent(
                    FailingModel(messages=iter([])),
                    middleware=[LogBrewMiddleware(client, capture_errors=capture_errors)],
                )

                with self.assertRaises(RuntimeError):
                    agent.invoke({"messages": [{"role": "user", "content": "hello"}]})

                self.assertEqual(_span_named(client, "chat")["status"], "error")
                self.assertEqual(_span_named(client, "invoke_agent")["status"], "error")
                issues = _events_of(client, "issue")
                self.assertEqual(len(issues), expected_issues)
                if issues:
                    self.assertEqual(issues[0]["attributes"]["exception"]["mechanism"]["type"], "langchain.model")

    def test_resumed_failed_run_sends_one_root_span(self) -> None:
        """A run resumed from its checkpoint after a tool failure keeps one root span."""
        client = _new_client()
        calls = itertools.count()

        @tool
        def flaky_lookup(order_id: str) -> str:
            """Fail on the first call, then look up an order.

            Returns:
                The order status.

            Raises:
                ConnectionError: On the first call.

            """
            if next(calls) == 0:
                message = "database is down"
                raise ConnectionError(message)
            return f"order {order_id} shipped"

        model = ToolCallingFakeModel(messages=iter(_tool_call_then_answer("flaky_lookup")))
        agent = create_agent(
            model, tools=[flaky_lookup], middleware=[LogBrewMiddleware(client)], checkpointer=InMemorySaver()
        )
        config: RunnableConfig = {"configurable": {"thread_id": "thread_1"}}

        with self.assertRaises(ConnectionError):
            agent.invoke({"messages": [{"role": "user", "content": "where is my order"}]}, config)
        result = agent.invoke(None, config)

        self.assertEqual(result["messages"][-1].content, "Your order shipped.")
        roots = [event for event in _events_of(client, "span") if event["attributes"]["name"] == "invoke_agent"]
        self.assertEqual(len(roots), 1)
        self.assertEqual(roots[0]["attributes"]["status"], "error")

    def test_agent_joins_the_active_request_trace(self) -> None:
        """An agent run inside a traced request is a child of that request."""
        client = _new_client()
        request_trace = create_logbrew_trace_context("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")
        model = ToolCallingFakeModel(messages=iter([AIMessage(content="hi")]))
        agent = create_agent(model, middleware=[LogBrewMiddleware(client)])

        with use_logbrew_trace(request_trace):
            agent.invoke({"messages": [{"role": "user", "content": "hello"}]})

        root = _span_named(client, "invoke_agent")
        self.assertEqual(root["traceId"], request_trace.trace_id)
        self.assertEqual(root["parentSpanId"], request_trace.span_id)
        self.assertEqual(_span_named(client, "chat")["parentSpanId"], root["spanId"])

    def test_async_agent_run_sends_the_same_trace(self) -> None:
        """An async run sends the same spans in one trace."""
        client = _new_client()
        model = ToolCallingFakeModel(messages=iter(_tool_call_then_answer("lookup_order")))
        agent = create_agent(model, tools=[lookup_order], middleware=[LogBrewMiddleware(client)])

        result = asyncio.run(agent.ainvoke({"messages": [{"role": "user", "content": "where is my order"}]}))

        self.assertEqual(result["messages"][-1].content, "Your order shipped.")
        root = _span_named(client, "invoke_agent")
        spans = _events_of(client, "span")
        self.assertEqual(len(spans), 4)
        for event in spans:
            self.assertEqual(event["attributes"]["traceId"], root["traceId"])

    def test_tool_error_message_marks_the_span_without_an_issue(self) -> None:
        """A tool error message marks the span and sends no issue."""
        client = _new_client()
        model = ToolCallingFakeModel(messages=iter(_tool_call_then_answer("missing_tool")))
        agent = create_agent(model, tools=[lookup_order], middleware=[LogBrewMiddleware(client)])

        agent.invoke({"messages": [{"role": "user", "content": "where is my order"}]})

        self.assertEqual(_span_named(client, "execute_tool missing_tool")["status"], "error")
        self.assertEqual(_events_of(client, "issue"), [])

    def test_capture_metrics_sends_duration_and_usage_metrics(self) -> None:
        """With capture_metrics on, the run, model calls, and tool call send OpenTelemetry GenAI metrics."""
        client = _new_client()
        model = ToolCallingFakeModel(messages=iter(_tool_call_then_answer("lookup_order")))
        middleware = LogBrewMiddleware(client, agent_name="support", capture_metrics=True)
        agent = create_agent(model, tools=[lookup_order], middleware=[middleware])

        agent.invoke({"messages": [{"role": "user", "content": CARD_MESSAGE}]})

        metrics = [cast("dict[str, Any]", event["attributes"]) for event in _events_of(client, "metric")]

        def values(name: str) -> list[Any]:
            return sorted(metric["value"] for metric in metrics if metric["name"] == name)

        self.assertEqual(len(metrics), 8)
        self.assertEqual(len(values("gen_ai.client.inference.duration")), 2)
        self.assertEqual(len(values("gen_ai.invoke_agent.duration")), 1)
        self.assertEqual(values("gen_ai.client.inference.usage.input_tokens"), [12, 20])
        self.assertEqual(values("gen_ai.client.inference.usage.output_tokens"), [3, 5])
        tool_span = _span_named(client, "execute_tool")
        tool_metric = next(metric for metric in metrics if metric["name"] == "gen_ai.execute_tool.duration")
        self.assertEqual(
            (tool_metric["kind"], tool_metric["unit"], tool_metric["temporality"]), ("histogram", "s", "delta")
        )
        self.assertAlmostEqual(tool_metric["value"], tool_span["durationMs"] / 1000)
        self.assertEqual(
            tool_metric["metadata"],
            {
                "gen_ai.operation.name": "execute_tool",
                "gen_ai.tool.name": "lookup_order",
                "gen_ai.tool.type": "function",
                "gen_ai.agent.name": "support",
            },
        )
        self.assertEqual(tool_metric["context"]["trace"]["spanId"], tool_span["spanId"])
        output_tokens = next(metric for metric in metrics if metric["name"].endswith("usage.output_tokens"))
        self.assertEqual((output_tokens["kind"], output_tokens["unit"]), ("counter", "{token}"))
        self.assertEqual(
            output_tokens["metadata"],
            {
                "gen_ai.operation.name": "chat",
                "gen_ai.provider.name": "fake",
                "gen_ai.request.model": "fake-model-1",
                "gen_ai.response.model": "fake-model-1-2026",
                "gen_ai.agent.name": "support",
                "gen_ai.token.modality": "unknown",
            },
        )
        body = json.dumps(metrics)
        self.assertNotIn("4111 1111", body)
        self.assertNotIn("call_1", body)

    def test_agent_runs_after_the_client_shut_down(self) -> None:
        """A shut-down LogBrew client never breaks an agent run."""
        client = _new_client()
        model = ToolCallingFakeModel(messages=iter(_tool_call_then_answer("lookup_order")))
        middleware = LogBrewMiddleware(client, capture_metrics=True)
        agent = create_agent(model, tools=[lookup_order], middleware=[middleware])
        client.shutdown()

        result = agent.invoke({"messages": [{"role": "user", "content": "where is my order"}]})

        self.assertEqual(result["messages"][-1].content, "Your order shipped.")

    def test_version_matches_the_package(self) -> None:
        """The exported version matches the installed package."""
        self.assertEqual(version("langchain-logbrew"), LANGCHAIN_LOGBREW_SDK_VERSION)


if __name__ == "__main__":
    unittest.main()
