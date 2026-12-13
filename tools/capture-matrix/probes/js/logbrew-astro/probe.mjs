import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { Browser } from "happy-dom";

process.env.ASTRO_TELEMETRY_DISABLED = "1";
const astro = join(dirname(createRequire(import.meta.url).resolve("astro/package.json")), "bin", "astro.mjs");
const build = spawnSync(process.execPath, [astro, "build"], { stdio: "inherit" });
if (build.status !== 0) {
  process.exit(build.status ?? 1);
}
const port = await new Promise((resolve) => {
  const probe = createServer().listen(0, "127.0.0.1", () => {
    const { port: free } = probe.address();
    probe.close(() => resolve(free));
  });
});
const server = spawn(process.execPath, ["dist/server/entry.mjs"], {
  env: {
    ...process.env,
    HOST: "127.0.0.1",
    PORT: String(port),
    LOGBREW_SERVER_API_KEY: "LOGBREW_SERVER_API_KEY",
    LOGBREW_SERVICE_NAME: "storefront",
    LOGBREW_RELEASE: "web@1.2.3",
    LOGBREW_ENVIRONMENT: "production"
  },
  stdio: ["ignore", "pipe", "inherit"]
});
await new Promise((resolve, reject) => {
  server.stdout.on("data", (chunk) => {
    process.stdout.write(chunk);
    if (chunk.toString().includes("listening")) {
      resolve();
    }
  });
  server.once("exit", reject);
});
const base = `http://127.0.0.1:${port}`;
const campaign = "utm_source=newsletter&utm_medium=email&utm_campaign=spring";
const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
for (const path of [`/checkout/cart-1?${campaign}`, "/fail"]) {
  const response = await fetch(`${base}${path}`, { headers: { traceparent, referer: "https://news.example.org/issue/12" } });
  console.log(path, response.status);
  await response.text();
}

const browser = new Browser({
  settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true, fetch: { disableSameOriginPolicy: true } }
});
const page = browser.newPage();
// happy-dom reports an automated browser; a visitor's browser does not.
Object.defineProperty(page.mainFrame.window.Navigator.prototype, "webdriver", { configurable: true, get: () => false });
await page.goto(`${base}/?${campaign}`);
await page.waitUntilComplete();
await new Promise((resolve) => setTimeout(resolve, 1500));
await browser.close();
server.kill("SIGTERM");
await new Promise((resolve) => server.once("exit", resolve));
