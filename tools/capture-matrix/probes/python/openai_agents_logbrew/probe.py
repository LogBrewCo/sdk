import json
import logging
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from agents import Agent, OpenAIChatCompletionsModel, Runner, function_tool, set_trace_processors
from agents.exceptions import AgentsException
from logbrew_sdk import (
    HttpTransport,
    LogBrewClient,
    LogBrewLoggingHandler,
    create_logbrew_trace_context,
    set_logbrew_user,
    use_logbrew_trace,
)
from openai import AsyncOpenAI
from openai_agents_logbrew import LogBrewTracingProcessor

os.environ["LOGBREW_SERVER_API_KEY"] = "LOGBREW_SERVER_API_KEY"
os.environ["LOGBREW_RELEASE"] = "support@1.2.3"
os.environ["LOGBREW_ENVIRONMENT"] = "production"
os.environ["LOGBREW_SERVICE_NAME"] = "support-agent"


def tool_call(name: str) -> dict:
    call = {"id": f"call_{name}", "type": "function", "function": {"name": name, "arguments": '{"order_id": "ord_42"}'}}
    return {"role": "assistant", "content": None, "tool_calls": [call]}


replies = [tool_call("lookup_order"), {"role": "assistant", "content": "Your order shipped."}, tool_call("refund_order")]


class ChatCompletions(BaseHTTPRequestHandler):
    """A local Chat Completions endpoint that returns scripted replies, so the probe needs no provider."""

    def do_POST(self) -> None:
        self.rfile.read(int(self.headers["content-length"]))
        choice = {"index": 0, "message": replies.pop(0), "finish_reason": "stop"}
        usage = {"prompt_tokens": 12, "completion_tokens": 3, "total_tokens": 15}
        body = json.dumps({"id": "chatcmpl_1", "object": "chat.completion", "created": 0, "model": "gpt-test",
                           "choices": [choice], "usage": usage}).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args: object) -> None:
        return


model_server = ThreadingHTTPServer(("127.0.0.1", 0), ChatCompletions)
threading.Thread(target=model_server.serve_forever, daemon=True).start()

client = LogBrewClient.create(transport=HttpTransport(endpoint=os.environ["LOGBREW_CAPTURE_ENDPOINT"]))
logger = logging.getLogger("support-agent")
logger.addHandler(LogBrewLoggingHandler(client))
logger.setLevel(logging.INFO)
# Replace the SDK's OpenAI exporter, so traces go only to LogBrew.
set_trace_processors([LogBrewTracingProcessor(client, capture_metrics=True)])


@function_tool
def lookup_order(order_id: str) -> str:
    """Look up an order."""
    logger.info("order lookup started")
    return f"order {order_id} shipped"


@function_tool(failure_error_function=None)
def refund_order(order_id: str) -> str:
    """Refund an order."""
    logger.warning("refund step failing")
    raise ConnectionError(f"payments database is down for {order_id}")


openai_client = AsyncOpenAI(base_url=f"http://127.0.0.1:{model_server.server_port}/v1", api_key="sk-probe")
agent = Agent(
    name="support",
    model=OpenAIChatCompletionsModel(model="gpt-test", openai_client=openai_client),
    tools=[lookup_order, refund_order],
)

traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
with use_logbrew_trace(create_logbrew_trace_context(traceparent)):
    set_logbrew_user("user_123")
    assert Runner.run_sync(agent, "Where is order 42?").final_output == "Your order shipped."
with use_logbrew_trace(create_logbrew_trace_context(traceparent)):
    set_logbrew_user("user_123")
    try:
        Runner.run_sync(agent, "Refund order 42.")
    except AgentsException:
        pass
    else:
        raise AssertionError("the failing tool did not raise")
client.shutdown()
model_server.shutdown()
