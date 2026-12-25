# langchain-logbrew

LangChain agent middleware for [LogBrew](https://logbrew.co) error tracking and tracing.
Add one middleware to `create_agent` and every agent run shows up in LogBrew as a trace:

- one `invoke_agent` span for the run
- one `chat` span per model call, with the provider, model, input and output tokens, and finish reason
- one `execute_tool` span per tool call, with the tool name and call ID
- one issue, with the stack trace, for each model or tool exception, linked to the run's trace
- with `capture_metrics`, duration metrics for the run, model calls, and tool calls, and token metrics for model calls

The middleware never sends prompts, model output, or tool arguments.
Span metadata uses the OpenTelemetry GenAI names (`gen_ai.request.model`,
`gen_ai.usage.input_tokens`, and so on).

LogBrew has a generous free tier, no card needed.

- Documentation: [LangChain guide](https://docs.logbrew.co/guides/langchain), [Docs home](https://docs.logbrew.co/introduction), [setup guide](https://docs.logbrew.co/guides/verify-setup)
- Website: [logbrew.co](https://logbrew.co)
- AI coding agents & MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability)
- Package: [PyPI (langchain-logbrew)](https://pypi.org/project/langchain-logbrew/)
- AI coding agents & MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability) | [Docs home](https://docs.logbrew.co/introduction)

## Install

```bash
python3 -m pip install langchain-logbrew
```

`langchain-logbrew` needs Python 3.10 or newer, `langchain` 1.0 or newer, and
`logbrew-sdk`.

## Use

Create a LogBrew project, then put its server ingest key in
`LOGBREW_SERVER_API_KEY`. Any LangChain chat model works; this example uses
`langchain-anthropic`.

```python
from langchain.agents import create_agent
from langchain_core.tools import tool
from logbrew_sdk import HttpTransport, LogBrewClient

from langchain_logbrew import LogBrewMiddleware

client = LogBrewClient.create(transport=HttpTransport())


@tool
def lookup_order(order_id: str) -> str:
    """Look up an order."""
    return f"order {order_id} shipped"


agent = create_agent(
    "anthropic:claude-sonnet-4-5",
    tools=[lookup_order],
    middleware=[LogBrewMiddleware(client, agent_name="support")],
)

agent.invoke({"messages": [{"role": "user", "content": "Where is order 42?"}]})
client.shutdown()
```

The client sends events in the background. Call `client.shutdown()` before a
short script or job exits, so the last events reach LogBrew.

Put `LogBrewMiddleware` first in the `middleware` list. LangChain runs the first
middleware as the outermost layer, so LogBrew records each call after the retry,
fallback, and other middleware inside it have finished.

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `agent_name` | `None` | Names the agent in span names and in `gen_ai.agent.name`. |
| `capture_errors` | `True` | Sends model and tool exceptions as LogBrew issues. Spans still get the `error` status when it is off. |
| `capture_metrics` | `False` | Sends a duration metric for each agent run, model call, and tool call, and token metrics for each model call. |

## How errors work

When a model or tool raises an exception, the middleware marks that span and the
run's `invoke_agent` span as `error`, sends an issue with the stack trace, and
raises the same exception again. Your agent behaves the same with or without
LogBrew.

A tool that returns an error message (a `ToolMessage` with the `error` status)
marks its span as `error` and sends no issue, because the agent can still
recover from it.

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

## Join a request trace

Inside a request traced by a LogBrew framework package, such as `logbrew-flask`,
`logbrew-fastapi`, or `logbrew-django`, the agent run becomes a child of that
request. Logs and errors that your tools report through LogBrew during a call
carry the call's trace and span IDs.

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

Any AI agent can read them through the LogBrew MCP server at
`https://logbrew.co/mcp`.

## Check delivery with the LogBrew CLI

After your app sends events to LogBrew, check your CLI session and project setup with:

```bash
logbrew doctor --project <project_id>
```

See the [setup guide](https://docs.logbrew.co/guides/verify-setup) for reading events back with a project read key and checking empty results.
