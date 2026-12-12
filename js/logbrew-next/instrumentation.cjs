let nodeHandlerPromise;
let edgeHandlerPromise;
let serverCapturePromise;

function createLogBrewNextRequestErrorHandler(options = {}) {
  let handler;
  let edgeHandler;
  return async function logBrewNextRequestErrorHandler(error, request, context) {
    try {
      if (process.env.NEXT_RUNTIME === "edge") {
        // The Edge runtime has no Node.js modules; this path sends with fetch only.
        edgeHandlerPromise ??= Promise.resolve().then(() => require("./edge.cjs"));
        const edgeModule = await edgeHandlerPromise;
        edgeHandler ??= edgeModule.createLogBrewNextEdgeRequestErrorHandler(options);
        await edgeHandler(error, request, context);
      } else {
        nodeHandlerPromise ??= Promise.resolve().then(() => require("./index.cjs"));
        const nodeModule = await nodeHandlerPromise;
        handler ??= nodeModule.createLogBrewNextRequestErrorHandler(options);
        await handler(error, request, context);
      }
    } catch (captureError) {
      await notifyCaptureError(options, captureError, { error, request, context });
    }
  };
}

function createLogBrewNextRegister(options = {}) {
  return async function register() {
    try {
      // Next.js replaces NEXT_RUNTIME when it builds, so the Edge build drops this branch and its require.
      if (process.env.NEXT_RUNTIME === "nodejs") {
        const serverApiKey = configuredServerApiKey(options);
        if (serverApiKey !== undefined) {
          serverCapturePromise ??= Promise.resolve().then(() => require("./server-capture.cjs"));
          const serverCapture = await serverCapturePromise;
          serverCapture.installLogBrewNextServerCapture({ ...options, serverApiKey });
        }
      }
    } catch (captureError) {
      await notifyCaptureError(options, captureError);
    }
  };
}

// The first key that is not blank, trimmed, so a key file that ends with a line break still works.
function configuredServerApiKey(options) {
  return [options.serverApiKey, options.apiKey, process.env.LOGBREW_SERVER_API_KEY]
    .map((key) => (typeof key === "string" ? key.trim() : ""))
    .find((key) => key !== "");
}

async function notifyCaptureError(options, captureError, ...details) {
  if (typeof options.onCaptureError === "function") {
    try {
      await options.onCaptureError(captureError, ...details);
    } catch {
      // Observability callbacks must not replace the application error or stop the server.
    }
  }
}

module.exports = {
  createLogBrewNextRegister,
  createLogBrewNextRequestErrorHandler
};
