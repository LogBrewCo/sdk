import { fileURLToPath } from "node:url";

/**
 * @import { RuntimeConfig } from "#imports"
 * @typedef {typeof import("@nuxt/kit")} Kit
 * @typedef {typeof import("#imports")} Imports
 */

/** @type {{ plugins: Parameters<Kit["addPlugin"]>[0][], serverPlugins: string[] }} */
const registered = { plugins: [], serverPlugins: [] };

/** @type {{ runtimeConfig: RuntimeConfig | undefined }} */
const state = { runtimeConfig: undefined };

/** @type {Kit} */
const kit = {
  addImports: () => undefined,
  addPlugin: (plugin) => {
    registered.plugins.push(plugin);
  },
  addServerPlugin: (path) => {
    registered.serverPlugins.push(path);
  },
  createResolver: (base) => ({ resolve: (path) => fileURLToPath(new URL(path, base)) }),
  defineNuxtModule: (definition) => async (options, nuxt) => {
    await Promise.resolve();
    definition.setup({ ...definition.defaults, ...options }, nuxt);
  }
};

/** @type {Imports} */
const imports = {
  defineNitroPlugin: (plugin) => plugin,
  defineNuxtPlugin: (plugin) => plugin.setup,
  useRuntimeConfig: () => {
    if (state.runtimeConfig === undefined) {
      throw new Error("the test set no runtime config");
    }
    return state.runtimeConfig;
  }
};

export { imports, kit, registered, state };
