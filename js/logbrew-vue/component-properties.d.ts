import type { LogBrewVueContext } from "./index.js";

declare module "@vue/runtime-core" {
  interface ComponentCustomProperties {
    $logbrew: LogBrewVueContext;
  }
}
