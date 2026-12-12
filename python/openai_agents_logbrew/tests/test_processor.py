# Copyright (c) 2026 LogBrew
"""Verify OpenAI Agents SDK traces, spans, span errors, privacy, and delivery to LogBrew."""

from __future__ import annotations

import asyncio
import json
import os
import threading
import unittest
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, cast
from unittest import mock

from agents import Agent, OpenAIChatCompletionsModel, Runner, function_tool, set_trace_processors
from agents.exceptions import AgentsException
from agents.tracing import (
    SpanError,
    agent_span,
    custom_span,
    function_span,
    generation_span,
    guardrail_span,
    handoff_span,
    mcp_tools_span,
    response_span,
    trace,
)
from logbrew_sdk import (
    HttpTransport,
    LogBrewClient,
    LogBrewTraceContext,
    RecordingTransport,
    SdkError,
    create_logbrew_trace_context,
    use_logbrew_trace,
)
from openai import AsyncOpenAI
from openai.types.responses import Response, ResponseUsage

from openai_agents_logbrew import OPENAI_AGENTS_LOGBREW_SDK_VERSION, LogBrewTracingProcessor, instrument_openai_agents

CARD = "card 4111 1111 1111 1111"
TRACEPARENT = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"


class _Server(ThreadingHTTPServer):
    """Loopback server for a scripted Chat Completions model and the LogBrew events endpoint."""

    def __init__(self, replies: list[dict[str, Any]]) -> None:
        super().__init__(("127.0.0.1", 0), _Handler)
        self.replies = replies
        self.batches: list[tuple[str, dict[str, Any]]] = []

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server_port}"


class _Handler(BaseHTTPRequestHandler):
    def do_POST(self) -> None:
        server = cast("_Server", self.server)
        body = self.rfile.read(int(self.headers["content-length"]))
        if self.path == "/v1/events":
            server.batches.append((self.headers["authorization"], json.loads(body)))
            self._reply(202, {})
            return
        message = server.replies.pop(0)
        self._reply(
            200,
            {
                "id": "chatcmpl_1",
                "object": "chat.completion",
                "created": 0,
                "model": "gpt-test",
                "choices": [{"index": 0, "message": message, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 12, "completion_tokens": 3, "total_tokens": 15},
            },
        )

    def _reply(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args: object) -> None:
        # Keep the test output to test results.
        pass


def _tool_call(name: str) -> dict[str, Any]:
    arguments = json.dumps({"order_id": "ord_42"})
    call = {"id": f"call_{name}", "type": "function", "function": {"name": name, "arguments": arguments}}
    return {"role": "assistant", "content": None, "tool_calls": [call]}


@function_tool
def lookup_order(order_id: str) -> str:
    """Look up an order.

    Returns:
        The order status.

    """
    return f"order {order_id} paid with {CARD}"


@function_tool(failure_error_function=None)
def refund_order(order_id: str) -> str:
    """Refund an order.

    Raises:
        ConnectionError: Always.

    """
    message = f"payments database is down for {order_id.removeprefix('ord_')}"
    raise ConnectionError(message)


def _recording_client() -> LogBrewClient:
    return LogBrewClient.create(
        api_key="lb_test_key",
        transport=RecordingTransport.always_accept(),
        automatic_delivery=False,
        capture_runtime_context=False,
        breadcrumbs=False,
    )


def _events(client: LogBrewClient, kind: str) -> list[dict[str, Any]]:
    return [event for event in client.events if event["type"] == kind]


def _without_type(metadata: dict[str, Any]) -> dict[str, Any]:
    return {key: value for key, value in metadata.items() if key != "openai_agents.span.type"}


def _time(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


class OpenAIAgentsTracingTest(unittest.TestCase):
    """Run real OpenAI Agents SDK traces through the LogBrew processor."""

    def setUp(self) -> None:
        """Drop the SDK's OpenAI exporter, so the tests send nothing to OpenAI."""
        set_trace_processors([])
        self.addCleanup(set_trace_processors, [])

    def _server(self, replies: list[dict[str, Any]]) -> _Server:
        server = _Server(replies)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server

    async def _run_twice(self, server: _Server, request: LogBrewTraceContext) -> None:
        async with AsyncOpenAI(base_url=f"{server.url}/v1", api_key="sk-test") as openai_client:
            model = OpenAIChatCompletionsModel(model="gpt-test", openai_client=openai_client)
            agent = Agent(name="support", model=model, tools=[lookup_order, refund_order])
            with use_logbrew_trace(request):
                await Runner.run(agent, f"Where is order 42? I paid with {CARD}.")
            with self.assertRaises(AgentsException):
                await Runner.run(agent, "Refund order 42.")

    def _assert_one_tree_per_run(self, spans: list[dict[str, Any]], request: LogBrewTraceContext) -> None:
        first, second = (span for span in spans if span["name"] == "Agent workflow")
        # The run inside the request joins the request's trace; the other run starts its own.
        self.assertEqual((first["traceId"], first["parentSpanId"]), (request.trace_id, request.span_id))
        self.assertNotIn("parentSpanId", second)
        self.assertEqual(second["status"], "error")
        for span in spans:
            if span is not first and span is not second:
                same_trace = {other["spanId"] for other in spans if other["traceId"] == span["traceId"]}
                self.assertIn(span["parentSpanId"], same_trace)

    def test_runner_sends_spans_metrics_and_issue_to_logbrew(self) -> None:
        """Two Runner runs reach LogBrew over HTTP as span trees, metrics, and 1 issue, with no content."""
        answer = {"role": "assistant", "content": f"Order 42 shipped to {CARD}."}
        server = self._server([_tool_call("lookup_order"), answer, _tool_call("refund_order")])
        with mock.patch.dict(os.environ, {"LOGBREW_SERVER_API_KEY": " lb_test_key\n"}):
            processor = instrument_openai_agents(
                transport=HttpTransport(endpoint=f"{server.url}/v1/events"), capture_metrics=True
            )
        request = create_logbrew_trace_context(TRACEPARENT)
        asyncio.run(self._run_twice(server, request))
        processor.shutdown()
        processor.force_flush()
        processor.shutdown()

        self.assertEqual({authorization for authorization, _ in server.batches}, {"Bearer lb_test_key"})
        self.assertEqual(
            server.batches[0][1]["sdk"],
            {"name": "openai-agents-logbrew", "language": "python", "version": OPENAI_AGENTS_LOGBREW_SDK_VERSION},
        )
        self.assertNotIn(CARD, json.dumps(server.batches))
        self.assertNotIn("ord_42", json.dumps(server.batches))
        events = [event for _, batch in server.batches for event in batch["events"]]
        spans = [event["attributes"] for event in events if event["type"] == "span"]
        self._assert_one_tree_per_run(spans, request)
        by_name = {span["name"]: span for span in spans}
        self.assertLessEqual({"invoke_agent support", "chat gpt-test", "execute_tool lookup_order"}, set(by_name))
        chat = by_name["chat gpt-test"]["metadata"]
        self.assertEqual((chat["gen_ai.request.model"], chat["gen_ai.usage.input_tokens"]), ("gpt-test", 12))
        refund = by_name["execute_tool refund_order"]
        self.assertEqual((refund["status"], refund["metadata"]["error.type"]), ("error", "UserError"))

        (issue,) = (event["attributes"] for event in events if event["type"] == "issue")
        self.assertEqual(issue["title"], "execute_tool refund_order failed")
        self.assertEqual(issue["context"]["trace"]["spanId"], refund["spanId"])
        cause = issue["exceptionChain"]["entries"][1]
        self.assertEqual((cause["type"], cause["stackFrames"][0]["function"]), ("ConnectionError", "refund_order"))
        self.assertLessEqual(
            {
                "gen_ai.invoke_agent.duration",
                "gen_ai.client.inference.duration",
                "gen_ai.client.inference.usage.output_tokens",
                "gen_ai.execute_tool.duration",
            },
            {event["attributes"]["name"] for event in events if event["type"] == "metric"},
        )

    def test_span_types_become_named_spans_without_content(self) -> None:
        """Each SDK span type becomes a named span with its metadata and without its content."""
        client = _recording_client()
        set_trace_processors([LogBrewTracingProcessor(client)])
        usage = ResponseUsage.model_construct(input_tokens=7, output_tokens=2)
        with trace("Refund workflow"), agent_span(name="triage", tools=["lookup_order"]):
            with guardrail_span(name="no_card_numbers", triggered=True):
                pass
            with handoff_span(from_agent="triage", to_agent="refunds"):
                pass
            with mcp_tools_span(server="orders", result=["lookup_order"]):
                pass
            with custom_span(name="rerank", data={"query": CARD}):
                pass
            with response_span(response=Response.model_construct(model="gpt-test-2026", usage=usage)):
                pass
            with generation_span(input=[{"role": "user", "content": CARD}], model="gpt-test"):
                pass

        spans = {event["attributes"]["name"]: event["attributes"] for event in _events(client, "span")}
        self.assertNotIn(CARD, json.dumps(client.events))
        self.assertEqual(
            {name: _without_type(span["metadata"]) for name, span in spans.items()},
            {
                "Refund workflow": {},
                "invoke_agent triage": {"gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "triage"},
                "guardrail no_card_numbers": {
                    "openai_agents.guardrail.name": "no_card_numbers",
                    "openai_agents.guardrail.triggered": True,
                },
                "handoff to refunds": {"openai_agents.handoff.from": "triage", "openai_agents.handoff.to": "refunds"},
                "tools/list orders": {"mcp.method.name": "tools/list", "openai_agents.mcp.server": "orders"},
                "custom rerank": {},
                "chat gpt-test-2026": {
                    "gen_ai.operation.name": "chat",
                    "gen_ai.response.model": "gpt-test-2026",
                    "gen_ai.usage.input_tokens": 7,
                    "gen_ai.usage.output_tokens": 2,
                },
                "chat gpt-test": {"gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-test"},
            },
        )

    def test_span_error_without_exception_sends_its_message(self) -> None:
        """A span error with no exception of its own sends its message, not the caller's exception."""
        client = _recording_client()
        set_trace_processors([LogBrewTracingProcessor(client)])
        try:
            int("not a number")
        except ValueError:
            # The caller already handles this exception, so the span error must not take its stack.
            with trace("Support workflow"), function_span(name="lookup_order") as span:
                span.set_error(SpanError(message="Error running tool", data={"error": CARD}))

        (issue,) = (event["attributes"] for event in _events(client, "issue"))
        self.assertEqual(
            {key: issue.get(key) for key in ("title", "message", "exception")},
            {"title": "execute_tool lookup_order failed", "message": "Error running tool", "exception": None},
        )
        tool, root = (event for event in _events(client, "span"))
        self.assertEqual((tool["attributes"]["status"], root["attributes"]["status"]), ("error", "ok"))
        self.assertNotIn("error.type", tool["attributes"]["metadata"])
        # The span starts when the SDK span started, to the millisecond, and lasts as long.
        started, ended = _time(cast("str", span.started_at)), _time(cast("str", span.ended_at))
        self.assertEqual(_time(tool["timestamp"]), started.replace(microsecond=started.microsecond // 1000 * 1000))
        self.assertAlmostEqual(tool["attributes"]["durationMs"], (ended - started).total_seconds() * 1000)
        self.assertNotIn(CARD, json.dumps(client.events))

    def test_api_key_comes_from_the_argument_then_the_environment(self) -> None:
        """The trimmed api_key wins, and without a key the error names LOGBREW_SERVER_API_KEY."""
        transport = RecordingTransport.always_accept()
        processor = instrument_openai_agents(api_key=" lb_arg_key ", transport=transport)
        self.assertEqual(processor.client.api_key, "lb_arg_key")
        with mock.patch.dict(os.environ, {"LOGBREW_SERVER_API_KEY": " "}), self.assertRaises(SdkError) as raised:
            instrument_openai_agents(transport=transport)
        self.assertIn("LOGBREW_SERVER_API_KEY", str(raised.exception))


if __name__ == "__main__":
    unittest.main()
