# @logbrew/amqplib

Explicit RabbitMQ `amqplib` tracing helpers for the public LogBrew JavaScript SDK.

- Documentation: [RabbitMQ guide](https://docs.logbrew.co/guides/rabbitmq), [Docs home](https://docs.logbrew.co/introduction)
- Website: [logbrew.co](https://logbrew.co) (generous free tier, no card needed)
- AI coding agents and MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability)
- Package: [npm (@logbrew/amqplib)](https://www.npmjs.com/package/@logbrew/amqplib)

```bash
npm install @logbrew/sdk @logbrew/node @logbrew/amqplib amqplib
pnpm add @logbrew/sdk @logbrew/node @logbrew/amqplib amqplib
```

Use a project-scoped server ingest key from your LogBrew project settings:

```js
import { amqplibSendToQueueWithLogBrewSpan, withLogBrewAmqplibConsumer } from "@logbrew/amqplib";
import { createLogBrewNodeClient } from "@logbrew/node";
import amqp from "amqplib";

const serverApiKey = process.env.LOGBREW_SERVER_API_KEY?.trim();
const client = serverApiKey
  ? createLogBrewNodeClient({
      serverApiKey,
      context: {
        schemaVersion: 1,
        resource: {
          service: { name: "checkout-worker" },
          deployment: { environment: "production", release: "checkout-worker@1.0.0" }
        }
      }
    })
  : null;

const connection = await amqp.connect(process.env["AMQP_URL"] ?? "amqp://localhost");
const channel = await connection.createChannel();

const queue = "checkout.created";
const body = Buffer.from(JSON.stringify({ event: queue }));
const options = { contentType: "application/json" };
if (client) {
  await amqplibSendToQueueWithLogBrewSpan(channel, queue, body, options, { client });
} else {
  channel.sendToQueue(queue, body, options);
}

function acknowledgeCheckout(message) {
  if (message !== null) {
    channel.ack(message);
  }
}

const consumeCheckout = client
  ? withLogBrewAmqplibConsumer(acknowledgeCheckout, { client, queueName: queue })
  : acknowledgeCheckout;

await channel.consume(queue, async (message) => {
  try {
    await consumeCheckout(message);
  } catch {
    if (message !== null) {
      channel.nack(message);
    }
  }
});
```

For exchange publishing, wrap `publish`:

```js
import { amqplibPublishWithLogBrewSpan } from "@logbrew/amqplib";

if (client) {
  await amqplibPublishWithLogBrewSpan(channel, "checkout.exchange", "created", body, options, { client });
} else {
  channel.publish("checkout.exchange", "created", body, options);
}
```

## Behavior

- Producer helpers clone the `amqplib` publish options and headers, write exactly one normalized W3C `traceparent`, and then call your channel.
- Consumer helpers continue from a valid `traceparent` in `message.properties.headers`; malformed propagation is ignored without failing the message.
- `null` consumer-cancel notifications are passed through without creating telemetry.
- Spans use safe metadata such as `messaging.system=rabbitmq`, `messaging.destination.name`, `messaging.operation.name`, `messaging.operation.type`, `amqpExchange`, and `amqpRoutingKey`.
- A failed publish or a failed consumer handler sends one issue with the error type, stack frames, breadcrumbs, and the user that the handler set with `setLogBrewUser()`. The issue is on the span's trace. A failed handler is marked unhandled.
- Each operation sends one `messaging.process.duration` or `messaging.client.operation.duration` histogram in milliseconds.
- The package keeps connections, channels, acknowledgement, nack/reject, retry, confirms, and shutdown behavior app-owned.

## Privacy Boundary

The helpers do not patch `amqplib` globally, do not capture message bodies, arbitrary headers, broker URLs, host names, ports, consumer tags, message IDs, correlation IDs, payload sizes, baggage, tracestate, exception messages, or support tickets. Issues from failed operations carry the exception type and stack frames.

Use `@logbrew/amqplib` when you want explicit trace correlation for selected RabbitMQ calls. Use lower-level `@logbrew/node` queue helpers when your app needs a custom queue abstraction.

## Check delivery with the LogBrew CLI

Confirm delivery and read events back with the LogBrew CLI ([setup guide](https://docs.logbrew.co/guides/verify-setup)):

```bash
logbrew doctor --project <project_id>
```
