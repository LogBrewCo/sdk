# openai-agents-logbrew

OpenAI Agents SDK tracing processor for [LogBrew](https://logbrew.co) error tracking and tracing.
Add it once and every agent run shows up in LogBrew as a trace:

- one root span per trace, named after the workflow
- one `invoke_agent` span per agent, with the agent name
- one `chat` span per model call, with the model and the input and output tokens
- one `execute_tool` span per function tool call, with the tool name
- spans for handoffs, guardrails, MCP tool lists, and your custom spans
- one issue for each failed span, linked to its trace, with the stack trace when an exception leaves the span
- with `capture_metrics`, duration metrics for agents, model calls, and tool calls, and token metrics for model calls

The processor never sends prompts, model output, tool arguments, tool output, or custom span data.
Span metadata uses the OpenTelemetry GenAI names (`gen_ai.request.model`,
`gen_ai.usage.input_tokens`, and so on).

LogBrew has a generous free tier, no card needed.

- Documentation: [OpenAI Agents guide](https://docs.logbrew.co/guides/openai-agents), [Docs home](https://docs.logbrew.co/introduction), [setup guide](https://docs.logbrew.co/guides/verify-setup)
- Website: [logbrew.co](https://logbrew.co)
- AI coding agents & MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability)
- Package: [PyPI (openai-agents-logbrew)](https://pypi.org/project/openai-agents-logbrew/)
- AI coding agents & MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability) | [Docs home](https://docs.logbrew.co/introduction)

## Install

```bash
python3 -m pip install openai-agents-logbrew
```

`openai-agents-logbrew` needs Python 3.10 or newer, `openai-agents` 0.2.0 or newer, and
`logbrew-sdk`.

## Use

Create a LogBrew project, then put its server ingest key in `LOGBREW_SERVER_API_KEY`.
Call `instrument_openai_agents()` once when your app starts.

```python
from agents import Agent, Runner, function_tool

from openai_agents_logbrew import instrument_openai_agents

instrument_openai_agents()


@function_tool
def lookup_order(order_id: str) -> str:
    """Look up an order."""
    return f"order {order_id} shipped"


agent = Agent(name="support", instructions="Answer order questions.", tools=[lookup_order])
result = Runner.run_sync(agent, "Where is order 42?")
print(result.final_output)
```

The processor sends events in the background. When Python exits, the SDK shuts the processor
down and the last events go to LogBrew. Call `processor.force_flush()` on the processor that
`instrument_openai_agents()` returns to send queued events at once, for example at the end of a
job.

The SDK keeps its own trace processors, so your traces still go to the OpenAI Traces dashboard
too. To send traces only to LogBrew, replace the SDK's processors:

```python
from agents import set_trace_processors

set_trace_processors([instrument_openai_agents()])
```

### Use your own LogBrew client

If your app already has a `LogBrewClient`, add a processor for it:

```python
from agents import add_trace_processor
from logbrew_sdk import HttpTransport, LogBrewClient

from openai_agents_logbrew import LogBrewTracingProcessor

client = LogBrewClient.create(transport=HttpTransport())
add_trace_processor(LogBrewTracingProcessor(client))
```

## Options

| Option | Default | What it does |
| --- | --- | --- |
| `api_key` | `None` | The LogBrew server API key. Without it, `instrument_openai_agents` reads `LOGBREW_SERVER_API_KEY`. |
| `transport` | HTTPS to LogBrew | The transport that `instrument_openai_agents` gives its client. |
| `capture_errors` | `True` | Sends span errors as LogBrew issues. Spans still get the `error` status when it is off. |
| `capture_metrics` | `False` | Sends a duration metric for each agent, model call, and tool call, and token metrics for each model call. |

`LogBrewTracingProcessor` takes `capture_errors` and `capture_metrics` too.

## How errors work

The OpenAI Agents SDK marks a span with an error when a tool, model call, guardrail, or agent run
fails. The processor gives that span the `error` status and sends an issue with the error message.
A tool error that the SDK hands back to the model also sends an issue, because the tool failed.

When an exception leaves the span, for example from a tool with `failure_error_function=None`,
the issue carries the exception and its stack trace, and the span carries the exception type in
`error.type`. Each exception sends 1 issue, even when it leaves several spans.

## Metrics

Set `capture_metrics=True` to also send metrics with the OpenTelemetry GenAI names:

| Metric | Sent for | Unit |
| --- | --- | --- |
| `gen_ai.invoke_agent.duration` | each agent span | `s` |
| `gen_ai.client.inference.duration` | each model call | `s` |
| `gen_ai.execute_tool.duration` | each tool call | `s` |
| `gen_ai.client.inference.usage.input_tokens` | each model call that reports its tokens | `{token}` |
| `gen_ai.client.inference.usage.output_tokens` | each model call that reports its tokens | `{token}` |

Each metric carries the trace and span IDs of its span, and the span's operation, model, agent
name, tool name, and error type. It carries no content.

## Trace IDs

A trace outside a LogBrew request keeps the hex digits of its OpenAI trace ID, so the OpenAI
trace `trace_4bf92f3577b34da6a3ce929d0e0e4736` is the LogBrew trace
`4bf92f3577b34da6a3ce929d0e0e4736`.

Inside a request traced by a LogBrew framework package, such as `logbrew-flask`,
`logbrew-fastapi`, or `logbrew-django`, the agent trace becomes a child of that request instead.
Logs and errors that your tools report through LogBrew during the request carry the request's
trace.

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
