import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  rmdirSync,
  symlinkSync
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const testDirectory = dirname(fileURLToPath(import.meta.url));
const packageDirectory = dirname(testDirectory);
const scopeDirectory = join(packageDirectory, "node_modules", "@logbrew");
const sdkLink = join(scopeDirectory, "sdk");
const createdLink = !existsSync(sdkLink) && !existsSync(join(packageDirectory, "..", "sdk"));
const reportDirectory = mkdtempSync(join(tmpdir(), "logbrew-node-tests-"));
const report = join(reportDirectory, "junit.xml");

try {
  if (createdLink) {
    const sdkSource = realpathSync(join(packageDirectory, "..", "logbrew-js"));
    mkdirSync(scopeDirectory, { recursive: true });
    symlinkSync(sdkSource, sdkLink, "dir");
  }
  const build = await Bun.build({
    entrypoints: sourceEntries(),
    naming: "[dir]/[name]-[hash].[ext]",
    packages: "external",
    target: "node",
    write: false
  });
  if (!build.success) {
    throw new AggregateError(build.logs, "Node package source build failed");
  }
  const result = spawnSync(
    process.execPath,
    [
      "test",
      ...process.argv.slice(2),
      "--reporter=junit",
      `--reporter-outfile=${report}`,
      "persistent-delivery.test.js",
      "persistent-event-store.test.cjs",
      "pino-instrumentation.test.js",
      "breadcrumbs.test.js",
      "exit-flush.test.js",
      "fetch-transport.test.js",
      "http-client-errors.test.js",
      "http-server-delivery.test.js",
      "http-route-names.test.js",
      "http-express-routes.test.js",
      "http-error-privacy.test.js",
      "http-shared-client.test.js",
      "operation-capture.test.js",
      "process-errors.test.js",
      "request-tracing.test.js",
      "runtime-context.test.js",
      "slow-input.test.js",
      "span-start-time.test.js",
      "user-context.test.js"
    ],
    {
    cwd: testDirectory,
    stdio: "inherit"
    }
  );
  const ranFiles = new Set(Array.from(
    readFileSync(report, "utf8").matchAll(/<testsuite [^>]*?file="([^"]*)"/gu),
    ([, file]) => basename(file)
  ));
  const skippedFiles = readdirSync(testDirectory).filter((name) => /\.test\.[cm]?js$/u.test(name) && !ranFiles.has(name));
  if (skippedFiles.length > 0) {
    throw new Error(`bun test did not run ${skippedFiles.join(", ")}`);
  }
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(reportDirectory, { force: true, recursive: true });
  if (createdLink) {
    rmSync(sdkLink, { force: true });
    try {
      rmdirSync(scopeDirectory);
      rmdirSync(dirname(scopeDirectory));
    } catch {
      // Another package link can still use the scope directory.
    }
  }
}

function sourceEntries() {
  return [packageDirectory, join(packageDirectory, "examples")].flatMap((directory) => (
    readdirSync(directory)
      .filter((name) => /\.(?:c?js|mjs)$/u.test(name))
      .map((name) => join(directory, name))
  ));
}
