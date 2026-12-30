# @logbrew/kafkajs

Explicit KafkaJS tracing helpers for the public LogBrew JavaScript SDK.

- Documentation: [Kafka guide](https://docs.logbrew.co/guides/kafka), [Docs home](https://docs.logbrew.co/introduction)
- Website: [logbrew.co](https://logbrew.co) (generous free tier, no card needed)
- AI coding agents and MCP: [logbrew.co/en/mcp-server](https://logbrew.co/en/mcp-server) | [Agent skills](https://www.skills.sh/logbrewco/observability)
- Package: [npm (@logbrew/kafkajs)](https://www.npmjs.com/package/@logbrew/kafkajs)

```bash
npm install @logbrew/sdk @logbrew/node @logbrew/kafkajs kafkajs
pnpm add @logbrew/sdk @logbrew/node @logbrew/kafkajs kafkajs
```

Use a project-scoped server ingest key from your LogBrew project settings:

```js
import {
  createLogBrewKafkaJsLogCreator,
  instrumentLogBrewKafkaJsConsumer,
  instrumentLogBrewKafkaJsProducer
} from "@logbrew/kafkajs";
import { createLogBrewNodeClient } from "@logbrew/node";
import { Kafka } from "kafkajs";

const logbrewServerApiKey = process.env.LOGBREW_SERVER_API_KEY;
const client = logbrewServerApiKey
  ? createLogBrewNodeClient({
      serverApiKey: logbrewServerApiKey,
      sdkName: "logbrew-node",
      sdkVersion: "0.1.40",
      context: {
        schemaVersion: 1,
        resource: {
          service: { name: "checkout-worker" }
        }
      }
    })
  : null;

const kafka = new Kafka({
  brokers: [process.env["KAFKA_BROKER"] ?? "localhost:9092"],
  clientId: "checkout-worker",
  ...(client ? { logCreator: createLogBrewKafkaJsLogCreator({ client }) } : {})
});
const producer = kafka.producer();
const consumer = kafka.consumer({ groupId: "checkout-worker" });

const producerInstrumentation = client ? instrumentLogBrewKafkaJsProducer(producer, { client }) : null;
const consumerInstrumentation = client ? instrumentLogBrewKafkaJsConsumer(consumer, { client }) : null;

await producer.connect();
await consumer.connect();
await consumer.subscribe({ topic: "checkout.events" });

await producer.send({
  messages: [{ value: JSON.stringify({ event: "checkout.started" }) }],
  topic: "checkout.events"
});

async function forwardCheckout({ message }) {
  await producer.send({ messages: [{ key: message.key, value: message.value }], topic: "checkout.processed" });
}

await consumer.run({ eachMessage: forwardCheckout });

process.once("SIGTERM", async () => {
  await consumer.disconnect();
  await producer.disconnect();
  producerInstrumentation?.uninstall();
  consumerInstrumentation?.uninstall();
  await client?.shutdown();
});
```

For one-off producer calls or callback-level adoption, use the lower-level
helpers directly:

```js
import {
  kafkaJsProducerSendWithLogBrewSpan,
  withLogBrewKafkaJsEachBatch,
  withLogBrewKafkaJsEachMessage
} from "@logbrew/kafkajs";

await kafkaJsProducerSendWithLogBrewSpan(producer, {
  topic: "checkout.events",
  messages: [{ value: JSON.stringify({ event: "checkout.started" }) }]
}, { client });

await consumer.run({
  eachMessage: withLogBrewKafkaJsEachMessage(async ({ message }) => {
    await handleCheckoutMessage(message);
  }, { client })
});

// Or, for batch consumers:
await consumer.run({
  eachBatch: withLogBrewKafkaJsEachBatch(async ({ batch }) => {
    for (const message of batch.messages) {
      await handleCheckoutMessage(message);
    }
  }, { client })
});
```

## Behavior

- `instrumentLogBrewKafkaJsProducer(...)` wraps only the producer instance you pass, traces `send` and `sendBatch`, preserves `this` plus KafkaJS call arguments, rejects duplicate installs, and returns `uninstall()`.
- `instrumentLogBrewKafkaJsConsumer(...)` wraps only the consumer instance you pass, clones the `run(...)` config before wrapping `eachMessage` or `eachBatch`, preserves app-owned options, rejects duplicate installs, and returns `uninstall()`.
- Producer helpers clone the KafkaJS record or batch, write exactly one normalized W3C `traceparent` header into each app-owned message, and then call your producer.
- Consumer helpers continue a single-message trace from a valid `traceparent`; malformed propagation is ignored without failing the message.
- Batch consumers use bounded span links from message headers and derive `messaging.batch.message_count`.
- Spans use safe metadata such as `messaging.system=kafka`, `messaging.destination.name`, `messaging.operation.name`, and `messaging.operation.type`.
- A failed send or a failed `eachMessage` or `eachBatch` handler sends one issue with the error type and stack frames, on the operation's trace. A failed handler is marked unhandled.
- Each operation sends one `messaging.process.duration` or `messaging.client.operation.duration` histogram in milliseconds.
- `createLogBrewKafkaJsLogCreator({ client })` is a KafkaJS `logCreator`. It sends KafkaJS `ERROR`, `WARN`, `INFO`, and `DEBUG` lines as LogBrew logs on the active trace, with the KafkaJS namespace, and adds them as breadcrumbs. Other log fields, such as broker addresses and error text, are not sent.
- The package keeps KafkaJS connections, producer/consumer lifecycle, retries, commits, and shutdown behavior app-owned.

## Privacy Boundary

The helpers do not patch KafkaJS globally, do not capture message keys or values, do not capture arbitrary headers, do not store broker URLs, partitions, offsets, auth material, baggage, tracestate, payloads, or exception messages, and do not open support tickets. Issues from failed operations carry the exception type and stack frames.

Use `@logbrew/kafkajs` when you want explicit trace correlation for the KafkaJS calls you choose. Use lower-level `@logbrew/node` queue helpers when your app needs a custom queue abstraction.

## Check delivery with the LogBrew CLI

Confirm delivery and read events back with the LogBrew CLI ([setup guide](https://docs.logbrew.co/guides/verify-setup)):

```bash
logbrew doctor --project <project_id>
```
