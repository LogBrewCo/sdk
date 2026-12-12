"use strict";

// Node.js runtime capture behind the instrumentation register hook. The Edge runtime never loads this file.
const { installLogBrewConsoleCapture } = require("@logbrew/sdk");
const {
  addLogBrewPackageService,
  createLogBrewNodeClient,
  installLogBrewProcessErrorCapture
} = require("@logbrew/node");
const { nextDeploymentContext } = require("./request-error-event.cjs");

// Next.js can call register more than once, and the instrumentation file can load its own copy of this module.
const INSTALLED = Symbol.for("@logbrew/next.serverCapture");

function installLogBrewNextServerCapture(options) {
  if (globalThis[INSTALLED]) {
    return;
  }
  const { includeErrorStack, onCaptureError } = options;
  const client = createLogBrewNodeClient({
    serverApiKey: options.serverApiKey,
    context: addLogBrewPackageService(nextDeploymentContext(options.context)),
    endpoint: options.endpoint,
    fetchImpl: options.fetchImpl,
    headers: options.headers,
    transport: options.transport,
    sdkName: options.sdkName ?? "logbrew-next",
    sdkVersion: options.sdkVersion ?? "0.1.27",
    maxRetries: options.maxRetries
  });
  installLogBrewProcessErrorCapture({ client, includeErrorStack, onCaptureError });
  installLogBrewConsoleCapture({ client, levels: ["warn", "error"], includeErrorStack, onError: onCaptureError });
  globalThis[INSTALLED] = true;
}

module.exports = { installLogBrewNextServerCapture };
