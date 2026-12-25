# llama-index-observability-logbrew

LlamaIndex instrumentation for [LogBrew](https://logbrew.co) error tracking and tracing.
Call one function and every LlamaIndex run in your process shows up in LogBrew as a trace:

- one `invoke_agent` span for each agent run (`FunctionAgent`, `ReActAgent`, `CodeActAgent`, `AgentWorkflow`), and one `workflow` span for each other workflow run
- one span for each query engine call, chat engine call, and retrieval
- one `chat` or `text_completion` span for each model call, with the provider, model, input and output tokens, and finish reason, streamed calls included
- one `execute_tool` span for each tool call
- one issue, with the stack trace, for each exception from these operations, linked to the run's trace
- with `capture_metrics`, duration metrics for agent runs, model calls, and tool calls, and token metrics for model calls

The package never sends prompts, model output, documents, or tool arguments.
Span metadata uses the OpenTelemetry GenAI names (`gen_ai.request.model`,
`gen_ai.usage.input_tokens`, and so on). It uses the LlamaIndex
[instrumentation module](https://developers.llamaindex.ai/python/framework/module_guides/observability/instrumentation/),
not the legacy callback manager.

LogBrew has a generous free tier, no card needed.

- Documentation: [LlamaIndex guide](https://docs.logbrew.co/guides/llamaindex), [Docs home](https://docs.logbrew.co/introduction), [setup guide](https://docs.logbrew.co/guides/verify-setup)
- Website: [logbrew.co](https://logbrew.co)
- AI coding agents & MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability)
- Package: [PyPI (llama-index-observability-logbrew)](https://pypi.org/project/llama-index-observability-logbrew/)
- AI coding agents & MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability) | [Docs home](https://docs.logbrew.co/introduction)

## Install

```bash
python3 -m pip install llama-index-observability-logbrew
```

The package needs Python 3.10 or newer, `llama-index-core` 0.14, `llama-index-workflows` 2.16
or newer, and `logbrew-sdk`.

## Use

Create a LogBrew project, then put its server ingest key in `LOGBREW_SERVER_API_KEY`.
Call `instrument_llama_index` once, before your first query or agent run. Any LlamaIndex
model works; this example uses `llama-index-llms-anthropic`.

```python
import asyncio

from llama_index.core.agent.workflow import FunctionAgent
from llama_index.llms.anthropic import Anthropic
from logbrew_sdk import HttpTransport, LogBrewClient

from llama_index.observability.logbrew import instrument_llama_index

client = LogBrewClient.create(transport=HttpTransport())
instrument_llama_index(client)


def lookup_order(order_id: str) -> str:
    """Look up an order."""
    return f"order {order_id} shipped"


agent = FunctionAgent(
    tools=[lookup_order],
    llm=Anthropic(model="claude-sonnet-4-5"),
    name="support",
    description="Answers order questions.",
)


async def main() -> None:
    print(await agent.run(user_msg="Where is order 42?"))


asyncio.run(main())
client.shutdown()
```

The client sends events in the background. Call `client.shutdown()` before a short script or
job exits, so the last events reach LogBrew.

Calling `instrument_llama_index` again replaces the handlers it added before, so each run is
sent once, through the newest client.

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `capture_errors` | `True` | Sends exceptions as LogBrew issues. Spans still get the `error` status when it is off. |
| `capture_metrics` | `False` | Sends a duration metric for each agent run, model call, and tool call, and token metrics for each model call. |

## How errors work

When a model, tool, retrieval, query, or run raises an exception, the package marks its span
as `error` and sends an issue with the stack trace in the same trace. LlamaIndex then raises
the exception or handles it, as it does without LogBrew. A parent that fails with the same
exception, or with an exception raised from it, gets the `error` status but no second issue.

An agent catches tool exceptions and gives the error to the model. The tool span and the
issue still show the failure, and the run span stays `ok` when the agent recovers.

## Metrics

Set `capture_metrics=True` to also send metrics with the OpenTelemetry GenAI names:

| Metric | Sent for | Unit |
| --- | --- | --- |
| `gen_ai.invoke_agent.duration` | each agent run | `s` |
| `gen_ai.client.inference.duration` | each model call | `s` |
| `gen_ai.execute_tool.duration` | each tool call | `s` |
| `gen_ai.client.inference.usage.input_tokens` | each model call that reports its tokens | `{token}` |
| `gen_ai.client.inference.usage.output_tokens` | each model call that reports its tokens | `{token}` |

Each metric carries the trace and span IDs of its span, and the span's operation, provider,
model, agent name, tool name, and error type. It carries no tool call ID and no content.

## Logs and breadcrumbs

To send your log records to LogBrew, add the `logbrew-sdk` logging handler to your logger:

```python
import logging

from logbrew_sdk import LogBrewLoggingHandler

logger = logging.getLogger("support-agent")
logger.addHandler(LogBrewLoggingHandler(client))
logger.setLevel(logging.INFO)
```

A record written during a run, model call, tool call, retrieval, query engine call, or chat
engine call carries the trace and span IDs of the innermost one. When one of them fails, its
issue lists the log records and outgoing HTTP requests of the trace so far as breadcrumbs.

An agent runs a sync tool function in a worker thread. `llama-index-core` 0.14.22 and newer
carry the trace into that thread. With an older release, write the tool as `async def` to
keep its records in the trace.

## Join a request trace

Inside a request traced by a LogBrew framework package, such as `logbrew-flask`,
`logbrew-fastapi`, or `logbrew-django`, each run becomes a child of that request and carries
the user that the request set with `set_logbrew_user`.

## Read the data

Read the traces and issues in the LogBrew dashboard, or with the CLI:

```bash
logbrew read traces --project '<project_id>' --service '<service_name>' --json
logbrew read issues --project '<project_id>' --service '<service_name>' --json
```

Check your project setup with the CLI:

```bash
logbrew doctor --project <project_id>
```

Any AI agent can read them through the LogBrew MCP server at `https://logbrew.co/mcp`.

## Check delivery with the LogBrew CLI

After your app sends events to LogBrew, check your CLI session and project setup with:

```bash
logbrew doctor --project <project_id>
```

See the [setup guide](https://docs.logbrew.co/guides/verify-setup) for reading events back with a project read key and checking empty results.
