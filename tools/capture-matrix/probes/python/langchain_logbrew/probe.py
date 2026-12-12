import logging
import os
from typing import Any

from langchain.agents import create_agent
from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
from langchain_core.messages import AIMessage
from langchain_core.tools import tool
from langchain_logbrew import LogBrewMiddleware
from logbrew_sdk import (
    HttpTransport,
    LogBrewClient,
    LogBrewLoggingHandler,
    create_logbrew_trace_context,
    set_logbrew_user,
    use_logbrew_trace,
)

os.environ["LOGBREW_SERVER_API_KEY"] = "LOGBREW_SERVER_API_KEY"
os.environ["LOGBREW_RELEASE"] = "support@1.2.3"
os.environ["LOGBREW_ENVIRONMENT"] = "production"
os.environ["LOGBREW_SERVICE_NAME"] = "support-agent"


class ToolCallingFakeModel(GenericFakeChatModel):
    """A local chat model that returns scripted tool calls, so the probe needs no provider."""

    def bind_tools(self, tools: Any, **kwargs: Any) -> "ToolCallingFakeModel":
        return self

    def _get_ls_params(self, stop: list[str] | None = None, **kwargs: Any) -> Any:
        params = super()._get_ls_params(stop=stop, **kwargs)
        params["ls_provider"] = "fake"
        params["ls_model_name"] = "fake-model-1"
        return params


def tool_call(name: str) -> AIMessage:
    return AIMessage(
        content="",
        tool_calls=[{"name": name, "args": {"order_id": "ord_42"}, "id": f"call_{name}"}],
        usage_metadata={"input_tokens": 12, "output_tokens": 3, "total_tokens": 15},
        response_metadata={"finish_reason": "tool_calls", "model_name": "fake-model-1"},
    )


client = LogBrewClient.create(transport=HttpTransport(endpoint=os.environ["LOGBREW_CAPTURE_ENDPOINT"]))
logger = logging.getLogger("support-agent")
logger.addHandler(LogBrewLoggingHandler(client))
logger.setLevel(logging.INFO)


@tool
def lookup_order(order_id: str) -> str:
    """Look up an order."""
    logger.info("order lookup started")
    return f"order {order_id} shipped"


@tool
def refund_order(order_id: str) -> str:
    """Refund an order."""
    logger.warning("refund step failing")
    raise ConnectionError(f"payments database is down for {order_id}")


answer = AIMessage(
    content="Your order shipped.",
    usage_metadata={"input_tokens": 20, "output_tokens": 5, "total_tokens": 25},
    response_metadata={"finish_reason": "stop"},
)
model = ToolCallingFakeModel(messages=iter([tool_call("lookup_order"), answer, tool_call("refund_order")]))
agent = create_agent(
    model,
    tools=[lookup_order, refund_order],
    middleware=[LogBrewMiddleware(client, agent_name="support", capture_metrics=True)],
)

traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
with use_logbrew_trace(create_logbrew_trace_context(traceparent)):
    set_logbrew_user("user_123")
    result = agent.invoke({"messages": [{"role": "user", "content": "Where is order 42?"}]})
    assert result["messages"][-1].content == "Your order shipped."
with use_logbrew_trace(create_logbrew_trace_context(traceparent)):
    set_logbrew_user("user_123")
    try:
        agent.invoke({"messages": [{"role": "user", "content": "Refund order 42."}]})
    except ConnectionError:
        pass
    else:
        raise AssertionError("the failing tool did not raise")
client.shutdown()
