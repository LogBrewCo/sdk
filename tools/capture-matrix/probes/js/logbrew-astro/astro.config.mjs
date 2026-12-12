import { defineConfig } from "astro/config";
import logbrew from "@logbrew/astro";
import node from "@astrojs/node";

export default defineConfig({
  adapter: node({ mode: "standalone" }),
  integrations: [
    logbrew({
      clientKey: "LOGBREW_BROWSER_KEY",
      endpoint: process.env.LOGBREW_CAPTURE_ENDPOINT,
      service: "storefront",
      release: "web@1.2.3",
      environment: "production",
      anonymousSubject: true,
      consoleLevels: ["info", "warn"],
      fetchSpans: true,
      server: true
    })
  ]
});
