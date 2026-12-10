import { Hono } from "hono";
import { RecordingTransport } from "@logbrew/sdk";
import { logbrewHonoMiddleware } from "@logbrew/hono";

const transport = RecordingTransport.alwaysAccept();
const app = new Hono();

app.use(
  "*",
  logbrewHonoMiddleware({
    captureRequestLogs: true,
    serverApiKey: "LOGBREW_SERVER_API_KEY",
    transport
  })
);

app.get("/orders/:orderId", (context) => {
  context.get("logbrew")?.log("order lookup started", { metadata: { stage: "read" } });
  return context.json({ ok: true, orderId: context.req.param("orderId") });
});

const response = await app.request("http://localhost/orders/ord-1");
process.stdout.write(`${transport.lastBody() ?? ""}\n`);
process.stderr.write(`${JSON.stringify({ attempts: transport.sentBodies.length, ok: true, status: response.status })}\n`);
