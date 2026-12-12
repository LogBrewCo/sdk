import { logbrew } from "@logbrew/astro";

const config = {
  integrations: [logbrew({ clientKey: "LOGBREW_BROWSER_KEY", environment: "production", release: "web@1.2.3" })]
};

export default config;
