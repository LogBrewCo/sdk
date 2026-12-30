import { access, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { text } from "node:stream/consumers";
import { tmpdir } from "node:os";
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

const EXIT_OK = 0;
const JS_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));

/**
 * @param {string} targetPath
 * @returns {Promise<boolean>}
 */
async function exists(targetPath) {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} command
 * @param {readonly string[]} args
 * @param {string} cwd
 * @returns {Promise<{ readonly status: number | null, readonly stderr: string, readonly stdout: string }>}
 */
async function runCheck(command, args, cwd) {
  const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(child, "close");
  const [stdout, stderr] = await Promise.all([text(child.stdout), text(child.stderr), closed]);
  return { status: child.exitCode, stderr, stdout };
}

/**
 * @param {boolean} hasThirdPartyTypes
 * @returns {string}
 */
function buildTsconfig(hasThirdPartyTypes) {
  return JSON.stringify({
    compilerOptions: {
      exactOptionalPropertyTypes: true,
      lib: ["es2022", "dom"],
      module: "nodenext",
      moduleResolution: "nodenext",
      noEmit: true,
      paths: {
        "@logbrew/amqplib": [path.join(JS_ROOT, "logbrew-amqplib/index.d.ts")],
        "@logbrew/browser": [path.join(JS_ROOT, "logbrew-browser/index.d.ts")],
        "@logbrew/express": [path.join(JS_ROOT, "logbrew-express/index.d.ts")],
        "@logbrew/fastify": [path.join(JS_ROOT, "logbrew-fastify/index.d.ts")],
        "@logbrew/hono": [path.join(JS_ROOT, "logbrew-hono/index.d.ts")],
        "@logbrew/kafkajs": [path.join(JS_ROOT, "logbrew-kafkajs/index.d.ts")],
        "@logbrew/nestjs": [path.join(JS_ROOT, "logbrew-nestjs/index.d.ts")],
        "@logbrew/next": [path.join(JS_ROOT, "logbrew-next/index.d.ts")],
        "@logbrew/next/client": [path.join(JS_ROOT, "logbrew-next/client.d.ts")],
        "@logbrew/next/instrumentation": [path.join(JS_ROOT, "logbrew-next/instrumentation.d.ts")],
        "@logbrew/node": [path.join(JS_ROOT, "logbrew-node/index.d.ts")],
        "@logbrew/react": [path.join(JS_ROOT, "logbrew-react/index.d.ts")],
        "@logbrew/react-native": [path.join(JS_ROOT, "logbrew-react-native/index.d.ts")],
        "@logbrew/react-native/native-entry": [path.join(JS_ROOT, "logbrew-react-native/index.native.d.ts")],
        "@logbrew/sdk": [path.join(JS_ROOT, "logbrew-js/index.d.ts")],
        "@logbrew/sdk/browser-entry": [path.join(JS_ROOT, "logbrew-js/react-native.d.ts")]
      },
      skipLibCheck: true,
      strict: true,
      target: "es2022",
      types: hasThirdPartyTypes ? ["node"] : []
    },
    include: ["check.ts"]
  });
}

/**
 * @param {boolean} hasThirdPartyTypes
 * @returns {string}
 */
function buildCheckSource(hasThirdPartyTypes) {
  const lines = [
    'import type { LogBrewClient, TelemetryContext, Transport } from "@logbrew/sdk";',
    'import type { IssueBreadcrumb, IssueException, LogBrewSessionOptions, TelemetryContext as BrowserTelemetryContext, TelemetryResource } from "@logbrew/sdk/browser-entry";',
    'import browserDefault, { RecordingTransport as BrowserRecordingTransport } from "@logbrew/browser";',
    'import { createLogBrewNextClient, createLogBrewNextRequestErrorHandler } from "@logbrew/next";',
    'import { captureNextClientError, createLogBrewNextBrowserClient } from "@logbrew/next/client";',
    'import { createLogBrewNextRegister } from "@logbrew/next/instrumentation";',
    'import { createLogBrewReactNativeClient, purgeLogBrewReactNativePersistentQueue } from "@logbrew/react-native";',
    'import { createDefaultLogBrewReactNativeClient, getDefaultReactNativeContext } from "@logbrew/react-native/native-entry";',
    'import { amqplibSendToQueueWithLogBrewSpan, withLogBrewAmqplibConsumer } from "@logbrew/amqplib";'
  ];

  if (hasThirdPartyTypes) {
    lines.push(
      'import type { ConsumeMessage } from "amqplib";',
      'import type { Producer } from "kafkajs";',
      'import { createLogBrewReactClient } from "@logbrew/react";',
      'import { createLogBrewHonoClient, logbrewHonoMiddleware } from "@logbrew/hono";',
      'import { createLogBrewFastifyClient, logbrewFastifyPlugin } from "@logbrew/fastify";',
      'import { createLogBrewNestClient, createLogBrewNestLogger, LogBrewInterceptor } from "@logbrew/nestjs";',
      'import { createLogBrewExpressClient, logbrewMiddleware } from "@logbrew/express";',
      'import { instrumentLogBrewKafkaJsProducer } from "@logbrew/kafkajs";'
    );
  }

  lines.push(
    "declare const envValue: string | undefined;",
    "declare const client: LogBrewClient;",
    "declare const transport: Transport;",
    "const context: TelemetryContext = {",
    "  schemaVersion: 1,",
    "  resource: {",
    '    service: { name: "checkout-api", version: envValue },',
    "    deployment: { environment: envValue, release: envValue }",
    "  }",
    "};",
    "const browserContext: BrowserTelemetryContext = context;",
    "const browserResource: TelemetryResource | undefined = browserContext.resource;",
    "declare const browserBreadcrumb: IssueBreadcrumb;",
    "declare const browserException: IssueException;",
    "declare const browserSessionOptions: LogBrewSessionOptions;",
    "void [browserResource, browserBreadcrumb, browserException, browserSessionOptions, BrowserRecordingTransport, browserDefault.createAutomaticBrowserEventId, browserDefault.createBeaconTransport];",
    "void createDefaultLogBrewReactNativeClient({ apiKey: envValue, clientKey: envValue, context });",
    "void getDefaultReactNativeContext();",
    "void createLogBrewNextClient({ apiKey: envValue, serverApiKey: envValue, context });",
    "void createLogBrewNextRequestErrorHandler({ serverApiKey: envValue, endpoint: envValue });",
    "void createLogBrewNextRegister({ serverApiKey: envValue, endpoint: envValue });",
    "void createLogBrewNextBrowserClient({ apiKey: envValue, clientKey: envValue, endpoint: envValue, context });",
    "void captureNextClientError(client, new Error(), { digest: envValue, routeTemplate: envValue });",
    "void createLogBrewReactNativeClient({ apiKey: envValue, clientKey: envValue, context });",
    "void purgeLogBrewReactNativePersistentQueue({ apiKey: envValue, clientKey: envValue });",
    "void amqplibSendToQueueWithLogBrewSpan;"
  );

  if (hasThirdPartyTypes) {
    lines.push(
      "declare const ack: (message: ConsumeMessage) => void;",
      "declare const incomingMessage: ConsumeMessage | null;",
      "declare const producer: Producer;",
      "const consumeTyped = withLogBrewAmqplibConsumer(async (message: ConsumeMessage | null) => {",
      "  if (message) ack(message);",
      '}, { client, queueName: "checkout-jobs" });',
      "void consumeTyped(incomingMessage);",
      "const consumeUnannotated = withLogBrewAmqplibConsumer(async (_message) => undefined, { client });",
      "void consumeUnannotated(incomingMessage);",
      "void instrumentLogBrewKafkaJsProducer(producer, { client });",
      "void createLogBrewReactClient({ apiKey: envValue, automaticDelivery: false, clientKey: envValue, context, transport });",
      "void createLogBrewHonoClient({ apiKey: envValue, serverApiKey: envValue, context });",
      "void logbrewHonoMiddleware({ serverApiKey: envValue, context });",
      "void createLogBrewFastifyClient({ apiKey: envValue, serverApiKey: envValue, context });",
      "void logbrewFastifyPlugin;",
      "void createLogBrewNestClient({ apiKey: envValue, serverApiKey: envValue, context });",
      "void createLogBrewNestLogger({ serverApiKey: envValue, context });",
      "void new LogBrewInterceptor({ serverApiKey: envValue, context });",
      "void createLogBrewExpressClient({ apiKey: envValue, serverApiKey: envValue, context });",
      "void logbrewMiddleware({ serverApiKey: envValue, context });"
    );
  } else {
    lines.push(
      "interface AmqpMessageLike { readonly content: Uint8Array; readonly fields: { readonly exchange: string; readonly routingKey: string }; readonly properties: { readonly headers?: Record<string, unknown> | undefined } }",
      "declare const incomingMessage: AmqpMessageLike | null;",
      "const consumeUnannotated = withLogBrewAmqplibConsumer(async (_message) => undefined, { client });",
      "void consumeUnannotated(incomingMessage);"
    );
  }

  return `${lines.join("\n")}\n`;
}

await test("published declarations accept undefined env values under exactOptionalPropertyTypes and amqplib ConsumeMessage", async () => {
  const workDir = await mkdtemp(path.join(tmpdir(), "logbrew-dts-check-"));
  const jsNodeModules = path.join(JS_ROOT, "node_modules");
  const hasThirdPartyTypes = await exists(jsNodeModules);
  try {
    if (hasThirdPartyTypes) {
      await symlink(jsNodeModules, path.join(workDir, "node_modules"));
    }
    await Promise.all([
      writeFile(path.join(workDir, "tsconfig.json"), buildTsconfig(hasThirdPartyTypes)),
      writeFile(path.join(workDir, "check.ts"), buildCheckSource(hasThirdPartyTypes))
    ]);
    const result = await runCheck("bun", ["check", "--project", path.join(workDir, "tsconfig.json"), "--no-pretty"], workDir);
    assert.equal(result.status, EXIT_OK, `${result.stdout}\n${result.stderr}`);
  } finally {
    await rm(workDir, { force: true, recursive: true });
  }
});
