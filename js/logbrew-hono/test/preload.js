import { mock } from "bun:test";

const sdk = await import("../../logbrew-js/index.js");
await mock.module("@logbrew/sdk", () => ({ ...sdk, default: sdk }));

const node = await import("../../logbrew-node/index.js");
await mock.module("@logbrew/node", () => ({ ...node, default: node }));

const hono = await import("../index.js");
await mock.module("@logbrew/hono", () => ({ ...hono }));
