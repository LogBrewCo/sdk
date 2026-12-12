export default defineNuxtConfig({
  compatibilityDate: "2026-12-01",
  telemetry: false,
  modules: ["@logbrew/nuxt"],
  logbrew: {
    clientKey: "LOGBREW_CLIENT_KEY",
    serverApiKey: "LOGBREW_SERVER_API_KEY",
    endpoint: process.env.LOGBREW_CAPTURE_ENDPOINT,
    captureRequestMetrics: true
  }
});
