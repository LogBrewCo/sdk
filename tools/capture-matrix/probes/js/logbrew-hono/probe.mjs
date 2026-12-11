import { Hono } from "hono";
import { defineHandler } from "hono/handler";
import { setLogBrewUser } from "@logbrew/node";
import { logbrewHonoMiddleware } from "@logbrew/hono";

process.env.LOGBREW_RELEASE = "checkout@1.2.3";
process.env.LOGBREW_ENVIRONMENT = "production";
process.env.LOGBREW_SERVICE_NAME = "checkout-api";

const app = new Hono();
app.use(
  "*",
  logbrewHonoMiddleware({
    serverApiKey: "LOGBREW_SERVER_API_KEY",
    endpoint: process.env.LOGBREW_CAPTURE_ENDPOINT,
    captureRequestLogs: true,
    captureRequestMetrics: true
  })
);
app.use("*", async (_c, next) => {
  setLogBrewUser("user_123");
  await next();
});
app.get(
  "/checkout/:cartId",
  defineHandler((c) => {
    c.get("logbrew")?.log("checkout started");
    return { ok: true };
  })
);
app.get("/fail/:cartId", (c) => {
  c.get("logbrew")?.log("payment step failing", { level: "warn" });
  throw new Error("payment declined");
});
app.onError((error, c) => c.json({ error: error.message }, 500));

const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
await app.request("http://127.0.0.1/checkout/cart-1?utm_source=newsletter&utm_medium=email&utm_campaign=spring", {
  headers: { traceparent, referer: "https://news.example.org/issue/12" }
});
await app.request("http://127.0.0.1/fail/cart-2", {
  headers: { traceparent }
});
