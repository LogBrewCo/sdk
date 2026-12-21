import type { LogBrewVueContext } from "./index.js";

export * from "./index.js";
export { default } from "./index.js";

declare module "@vue/runtime-core" {
  interface ComponentCustomProperties {
    $logbrew: LogBrewVueContext;
  }
}
