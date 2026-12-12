import { LogBrewClient, RecordingTransport } from "../index.js";
import process from "node:process";

const QUEUED_EVENTS = 6;

const client = LogBrewClient.create({
  apiKey: "LOGBREW_API_KEY",
  sdkName: "logbrew-js",
  sdkVersion: "0.1.0"
});

client.release({
  commit: "abc123def456",
  notes: "Public release marker",
  version: "1.2.3"
});
client.environment({
  name: "production",
  region: "global"
});
client.issue({
  level: "error",
  message: "Request timed out after retry budget",
  title: "Checkout timeout"
});
client.log({
  level: "info",
  logger: "job-runner",
  message: "worker started"
});
client.span({
  durationMs: 12.5,
  name: "GET /health",
  spanId: "span_001",
  status: "ok",
  traceId: "trace_001"
});
client.action({
  name: "deploy",
  status: "success"
});

process.stdout.write(`${client.previewJson()}\n`);

const transport = RecordingTransport.alwaysAccept();
const response = await client.shutdown(transport);
process.stderr.write(`${JSON.stringify({
  ok: true,

  status: response.statusCode,

  attempts: response.attempts,

  events: QUEUED_EVENTS
})}\n`);
