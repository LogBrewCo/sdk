import {
  amqplibPublishWithLogBrewSpan,
  amqplibSendToQueueWithLogBrewSpan,
  withLogBrewAmqplibConsumer
} from "@logbrew/amqplib";
import amqp from "amqplib";
import { createLogBrewNodeClient } from "@logbrew/node";

/** @import { ConsumeMessage } from "amqplib" */

const client = createLogBrewNodeClient({
  context: { resource: { deployment: { environment: "production", release: "checkout-worker@1.0.0" } }, schemaVersion: 1 },
  sdkName: "checkout-worker",
  sdkVersion: "1.0.0",
  serverApiKey: process.env["LOGBREW_SERVER_API_KEY"] ?? "LOGBREW_SERVER_API_KEY"
});

const connection = await amqp.connect(process.env["AMQP_URL"] ?? "amqp://localhost");
const channel = await connection.createChannel();

await amqplibSendToQueueWithLogBrewSpan(
  channel,
  "checkout.created",
  Buffer.from(JSON.stringify({ event: "checkout.created" })),
  { contentType: "application/json" },
  { client }
);

await amqplibPublishWithLogBrewSpan(
  channel,
  "checkout.exchange",
  "created",
  Buffer.from(JSON.stringify({ event: "checkout.created" })),
  { contentType: "application/json" },
  { client }
);

/**
 * @param {ConsumeMessage | null} message
 * @returns {void}
 */
function acknowledgeCheckout(message) {
  if (message !== null) {
    channel.ack(message);
  }
}

const consumeCheckout = withLogBrewAmqplibConsumer(acknowledgeCheckout, { client, queueName: "checkout.created" });

await channel.consume("checkout.created", (message) => {
  consumeCheckout(message).catch(() => {
    if (message !== null) {
      channel.nack(message);
    }
  });
});
