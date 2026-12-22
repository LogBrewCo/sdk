/* @ts-self-types="./index.d.ts" */
import { addImports, addPlugin, addServerPlugin, createResolver, defineNuxtModule } from "@nuxt/kit";

export default defineNuxtModule({
  defaults: { clientKey: "", serverApiKey: "" },

  meta: {
    compatibility: { nuxt: ">=4.0.0" },
    configKey: "logbrew",
    name: "@logbrew/nuxt"
  },

  setup({ captureRequestMetrics = false, serverApiKey, ...shared }, nuxt) {
    const { runtimeConfig } = nuxt.options;
    runtimeConfig.public.logbrew = { ...shared, ...runtimeConfig.public.logbrew };
    runtimeConfig.logbrew = { captureRequestMetrics, serverApiKey, ...runtimeConfig.logbrew };

    const { resolve } = createResolver(import.meta.url);
    nuxt.options.build.transpile.push(resolve("./runtime"));
    addPlugin({ mode: "client", src: resolve("./runtime/client.js") });
    addServerPlugin(resolve("./runtime/server.js"));
    addImports({ from: "@logbrew/vue", name: "useLogBrew" });
  }
});
