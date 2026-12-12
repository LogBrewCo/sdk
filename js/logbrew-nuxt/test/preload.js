import { mock } from "bun:test";

const sdk = await import("../../logbrew-js/index.js");
await mock.module("@logbrew/sdk", () => ({ ...sdk, default: sdk }));

const browser = await import("../../logbrew-browser/index.js");
await mock.module("@logbrew/browser", () => ({ ...browser }));

const vue = await import("../../logbrew-vue/index.js");
await mock.module("@logbrew/vue", () => ({ ...vue }));

const node = await import("../../logbrew-node/index.js");
await mock.module("@logbrew/node", () => ({ ...node, default: node }));

const nuxt = await import("./nuxt.js");
await mock.module("@nuxt/kit", () => ({ ...nuxt.kit }));
await mock.module("#imports", () => ({ ...nuxt.imports }));
