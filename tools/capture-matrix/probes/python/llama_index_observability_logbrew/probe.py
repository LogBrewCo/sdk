import asyncio
import logging
import os

from llama_index.core import Document, VectorStoreIndex
from llama_index.core.agent.workflow import FunctionAgent
from llama_index.core.embeddings.mock_embed_model import MockEmbedding
from llama_index.core.llms.mock import MockFunctionCallingLLM, MockLLM
from llama_index.core.tools import FunctionTool
from logbrew_sdk import (
    HttpTransport,
    LogBrewClient,
    LogBrewLoggingHandler,
    create_logbrew_trace_context,
    set_logbrew_user,
    use_logbrew_trace,
)

from llama_index.observability.logbrew import instrument_llama_index

os.environ["LOGBREW_RELEASE"] = "checkout@1.2.3"
os.environ["LOGBREW_ENVIRONMENT"] = "production"
os.environ["LOGBREW_SERVICE_NAME"] = "checkout-agent"

client = LogBrewClient.create(
    api_key="LOGBREW_SERVER_API_KEY",
    transport=HttpTransport(endpoint=os.environ["LOGBREW_CAPTURE_ENDPOINT"]),
)
instrument_llama_index(client, capture_metrics=True)
logger = logging.getLogger("checkout-agent")
logger.addHandler(LogBrewLoggingHandler(client))
logger.setLevel(logging.INFO)

index = VectorStoreIndex.from_documents([Document(text="Orders ship in 2 days.")], embed_model=MockEmbedding(embed_dim=8))
engine = index.as_query_engine(llm=MockLLM(max_tokens=4))


def lookup_order() -> str:
    """Look up the order."""
    logger.warning("order lookup failing")
    raise ConnectionError("order service is down")


agent = FunctionAgent(
    tools=[FunctionTool.from_defaults(lookup_order)],
    llm=MockFunctionCallingLLM(),
    name="support",
    description="Answers order questions.",
)


async def ask() -> str:
    return str(await agent.run(user_msg="Where is my order?"))


# The app's request handler runs both calls inside its request trace, which carries the user.
with use_logbrew_trace(create_logbrew_trace_context("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01")):
    set_logbrew_user("user_123")
    assert str(engine.query("When do orders ship?"))
    assert asyncio.run(ask())
client.shutdown()
