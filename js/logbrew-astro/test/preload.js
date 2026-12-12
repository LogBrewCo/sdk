import { mock } from "bun:test";

const sdk = await import("../../logbrew-js/index.js");
await mock.module("@logbrew/sdk", () => ({ ...sdk, default: sdk }));

const browser = await import("../../logbrew-browser/index.js");
await mock.module("@logbrew/browser", () => ({ ...browser, default: browser }));

const node = await import("../../logbrew-node/index.js");
await mock.module("@logbrew/node", () => ({ ...node, default: node }));

const client = await import("../client.js");
await mock.module("@logbrew/astro/client", () => ({ ...client }));

const middleware = await import("../middleware.js");
await mock.module("@logbrew/astro/middleware", () => ({ ...middleware }));

const integration = await import("../index.js");
await mock.module("@logbrew/astro", () => ({ ...integration }));
