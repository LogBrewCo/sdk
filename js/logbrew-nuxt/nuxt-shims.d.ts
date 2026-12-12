declare module "@nuxt/kit" {
  import type { LogBrewNuxtOptions, LogBrewNuxtPrivateConfig, LogBrewNuxtPublicConfig } from "@logbrew/nuxt";

  type Nuxt = {
    readonly options: {
      readonly build: { readonly transpile: string[] };
      readonly runtimeConfig: { logbrew?: LogBrewNuxtPrivateConfig; readonly public: { logbrew?: LogBrewNuxtPublicConfig } };
    };
  };
  type NuxtPlugin = { readonly src: string; readonly mode: "client" };
  type NuxtModuleDefinition = {
    readonly meta: { readonly name: string; readonly configKey: string; readonly compatibility: { readonly nuxt: string } };
    readonly defaults: Readonly<LogBrewNuxtOptions>;
    readonly setup: (options: Readonly<LogBrewNuxtOptions>, nuxt: Nuxt) => void;
  };

  function addImports(imports: Readonly<{ name: string; from: string }>): void;
  function addPlugin(plugin: NuxtPlugin): void;
  function addServerPlugin(path: string): void;
  function createResolver(base: string): { readonly resolve: (path: string) => string };
  function defineNuxtModule(
    definition: NuxtModuleDefinition
  ): (options: Readonly<LogBrewNuxtOptions>, nuxt: Nuxt) => Promise<void>;
}

declare module "#imports" {
  import type { App, ComponentPublicInstance } from "vue";
  import type { IncomingMessage, ServerResponse } from "node:http";
  import type { LogBrewNuxtEventContext, LogBrewNuxtPrivateConfig, LogBrewNuxtPublicConfig } from "@logbrew/nuxt";

  type RuntimeConfig = {
    readonly app: { readonly buildAssetsDir: string };
    readonly logbrew: Readonly<LogBrewNuxtPrivateConfig>;
    readonly public: { readonly logbrew: Readonly<LogBrewNuxtPublicConfig> };
  };
  type VueErrorHook = (error: unknown, instance: ComponentPublicInstance | null, info: string) => void;
  type NuxtApp = {
    readonly $config: RuntimeConfig;
    readonly vueApp: App;
    readonly hook: (name: "vue:error", handler: VueErrorHook) => void;
  };
  type H3Event = {
    readonly path: string;
    readonly node: { readonly req: IncomingMessage; readonly res: ServerResponse };
    readonly context: { logbrew?: LogBrewNuxtEventContext };
  };
  type NitroApp = { readonly h3App: { handler: (event: H3Event) => Promise<unknown> } };
  type NuxtPluginDefinition = { readonly name: string; readonly setup: (nuxtApp: NuxtApp) => void };

  function defineNitroPlugin(plugin: (nitroApp: NitroApp) => void): (nitroApp: NitroApp) => void;
  function defineNuxtPlugin(plugin: NuxtPluginDefinition): (nuxtApp: NuxtApp) => void;
  function useRuntimeConfig(): RuntimeConfig;
}
