import assert from "node:assert/strict";
import test from "node:test";
import { withInstalledIndex } from "./global-errors-test-support.js";

function axiosError(message, config, response) {
  const error = new Error(message);
  error.name = "AxiosError";
  error.isAxiosError = true;
  error.config = {
    auth: Object.fromEntries([["username", "hidden-user"], ["pass" + "word", "hidden-pass"]]),
    data: "{\"card\":\"hidden-card\"}",
    headers: { Authorization: "Bearer hidden-header" },
    params: { cursor: "hidden-param" },
    ...config
  };
  if (response !== undefined) {
    error.response = { data: { detail: "hidden-body" }, headers: { "set-cookie": "hidden-cookie" }, ...response };
  }
  return error;
}

function capturedIssue(sdk, error, options) {
  const client = sdk.createLogBrewReactNativeClient({
    automaticDelivery: false,
    clientKey: "LOGBREW_REACT_NATIVE_KEY",
    transport: { send: async () => ({ statusCode: 202 }) }
  });
  sdk.captureReactNativeError(client, error, options);
  const [issue] = JSON.parse(client.previewJson()).events.filter((event) => event.type === "issue");
  return issue;
}

function requestFields(issue) {
  const { method, routeTemplate, statusCode } = issue.attributes.metadata;
  return { method, routeTemplate, statusCode };
}

async function withoutUrlConstructor(callback) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "URL");
  delete globalThis.URL;
  try {
    await callback();
  } finally {
    Object.defineProperty(globalThis, "URL", descriptor);
  }
}

test("an Axios error issue carries the request method, path, and response status, and no other request data", async () => {
  await withInstalledIndex(async (sdk) => {
    const unauthorized = () => axiosError(
      "Request failed with status code 401",
      { method: "get", url: "/api/alerts?cursor=hidden-query#hidden-hash" },
      { status: 401 }
    );
    const issue = capturedIssue(sdk, unauthorized());
    assert.deepEqual(requestFields(issue), { method: "GET", routeTemplate: "/api/alerts", statusCode: 401 });
    assert.doesNotMatch(JSON.stringify(issue), /hidden|\?/u);

    const cases = [
      [
        { baseURL: "https://hidden-user:hidden-pass@api.example.test/v1/", method: "post", url: "/orders/12345/refunds?cursor=hidden-query" },
        { status: 503 },
        { method: "POST", routeTemplate: "/v1/orders/:id/refunds", statusCode: 503 }
      ],
      [
        { baseURL: "https://api.example.test/v1", method: "delete", url: "https://hidden-user:hidden-pass@files.example.test/uploads/7?sig=hidden-query" },
        { status: 404 },
        { method: "DELETE", routeTemplate: "/uploads/:id", statusCode: 404 }
      ],
      [
        { method: "get", url: "//hidden-user:hidden-pass@cdn.example.test/assets/logo.png?sig=hidden-query" },
        { status: 403 },
        { method: "GET", routeTemplate: "/assets/logo.png", statusCode: 403 }
      ],
      [
        { method: "hidden method", url: "/api/alerts" },
        { status: 0 },
        { method: undefined, routeTemplate: "/api/alerts", statusCode: undefined }
      ]
    ];
    const check = () => {
      for (const [config, response, expected] of cases) {
        const sent = capturedIssue(sdk, axiosError("Request failed", config, response));
        assert.deepEqual(requestFields(sent), expected);
        assert.doesNotMatch(JSON.stringify(sent), /hidden|example\.test|\?/u);
      }
    };
    check();
    await withoutUrlConstructor(check);

    const overridden = capturedIssue(sdk, unauthorized(), { metadata: { routeTemplate: "/alerts" } });
    assert.deepEqual(requestFields(overridden), { method: "GET", routeTemplate: "/alerts", statusCode: 401 });
  });
});

test("an Axios error without a response carries the request method and path, and no status", async () => {
  await withInstalledIndex(async (sdk) => {
    const timeout = axiosError("timeout of 5000ms exceeded", { method: "put", url: "/api/alerts/42?cursor=hidden-query" });
    timeout.code = "ECONNABORTED";
    assert.deepEqual(requestFields(capturedIssue(sdk, timeout)), {
      method: "PUT",
      routeTemplate: "/api/alerts/:id",
      statusCode: undefined
    });
  });
});

test("an error that is not an Axios error carries no request fields", async () => {
  await withInstalledIndex(async (sdk) => {
    const error = new Error("Request failed with status code 401");
    error.config = { method: "get", url: "/api/alerts?cursor=hidden-query" };
    error.response = { status: 401 };
    assert.deepEqual(requestFields(capturedIssue(sdk, error)), {
      method: undefined,
      routeTemplate: undefined,
      statusCode: undefined
    });
  });
});
