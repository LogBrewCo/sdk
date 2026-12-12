import { SDK, quietly, telemetryContext } from "./context.js";
import { captureVueError, createLogBrewVuePlugin } from "@logbrew/vue";
import { defineNuxtPlugin } from "#imports";
import { installLogBrewBrowserNavigationInstrumentation } from "@logbrew/browser";

/** @import { LogBrewBrowserContext } from "@logbrew/browser" */

/**
 * @param {unknown} context
 * @returns {context is LogBrewBrowserContext}
 */
function isBrowserContext(context) {
  return typeof context === "object" && context !== null && "uninstall" in context;
}

/**
 * @param {string} url
 * @returns {boolean}
 */
function isSameOrigin(url) {
  const { location } = globalThis;
  return new URL(url, location.href).origin === location.origin;
}

export default defineNuxtPlugin({
  name: "logbrew",
  setup(nuxtApp) {
    const config = nuxtApp.$config.public.logbrew;
    const { clientKey = "", endpoint = "" } = config;
    if (clientKey === "") {
      return;
    }
    const delivery = endpoint === "" ? {} : { endpoint };
    nuxtApp.vueApp.use(createLogBrewVuePlugin({
      ...SDK,
      ...telemetryContext(config),
      ...delivery,
      captureErrors: false,
      clientKey,
      tracePropagationTargets: [isSameOrigin]
    }));
    const context = nuxtApp.vueApp.config.globalProperties.$logbrew;
    if (isBrowserContext(context)) {
      installLogBrewBrowserNavigationInstrumentation(context, delivery);
    }
    nuxtApp.hook("vue:error", (failure, instance, info) => {
      void quietly(async () => captureVueError(failure, instance, info, context, { handled: false }));
    });
  }
});
