import assert from "node:assert/strict";
import test from "node:test";
import { createHttpErrorEvent, createHttpRequestEvent } from "@logbrew/node";

const OK = 200;
const UUID = "0b0d8c3e-1f5a-4c7e-9a3b-2d4e6f8a0b1c";

test("request spans replace record IDs, preserve static segments, and honor routeTemplateFactory", () => {
  const normalized = createHttpRequestEvent(
    { method: "GET", url: `/orders/8412/items/${UUID}/files/a1b2c3d4e5f60718?view=full` },
    { statusCode: OK }
  );
  assert.equal(normalized.attributes.name, "GET /orders/:id/items/:id/files/:id");
  assert.equal(normalized.attributes.metadata["http.route"], undefined);
  assert.equal(normalized.attributes.metadata["url.path"], "/orders/:id/items/:id/files/:id");
  assert.equal(JSON.stringify(normalized).includes("8412"), false);

  const staticSegments = createHttpRequestEvent({ method: "GET", url: "/v2/accounts/me/cafe" }, { statusCode: OK });
  assert.equal(staticSegments.attributes.name, "GET /v2/accounts/me/cafe");

  const custom = createHttpRequestEvent({ method: "POST", url: "/checkout/8412" }, { statusCode: OK }, {
    routeTemplateFactory: (req) => `/checkout/:cartId${req.method === "POST" ? "" : "/view"}`
  });
  assert.equal(custom.attributes.name, "POST /checkout/:cartId");
  assert.equal(custom.attributes.metadata["http.route"], "/checkout/:cartId");
});

test("Express route templates apply only when they fit the full request path", () => {
  const cases = [
    {
      req: { method: "GET", originalUrl: "/orders/8412?expand=1", route: { path: "/orders/:orderId" }, url: "/orders/8412?expand=1" },
      name: "GET /orders/:orderId",
      route: "/orders/:orderId",
      path: "/orders/:id"
    },
    {
      req: { baseUrl: "/orders", method: "GET", originalUrl: "/orders/8412?expand=1", route: { path: "/:orderId" }, url: "/8412?expand=1" },
      name: "GET /orders/:id",
      route: undefined,
      path: "/orders/:id"
    },
    {
      req: { method: "GET", originalUrl: "/orders/8412", route: { path: "/invoices/:invoiceId" }, url: "/8412" },
      name: "GET /orders/:id",
      route: undefined,
      path: "/orders/:id"
    }
  ];

  for (const scenario of cases) {
    const event = createHttpRequestEvent(scenario.req, { statusCode: OK });
    assert.equal(event.attributes.name, scenario.name);
    assert.equal(event.attributes.metadata["http.route"], scenario.route);
    assert.equal(event.attributes.metadata["url.path"], scenario.path);
  }

  const issue = createHttpErrorEvent(
    new Error("lookup failed"),
    { baseUrl: "/orders", method: "GET", originalUrl: "/orders/8412", route: { path: "/:orderId" }, url: "/8412" }
  );
  assert.equal(issue.attributes.title, "GET /orders/:id failed");
});
