/**
 * @import { TelemetryContext } from "@logbrew/sdk"
 * @import { LogBrewNuxtPublicConfig } from "@logbrew/nuxt"
 */

const SDK = { sdkName: "logbrew-nuxt", sdkVersion: "0.1.5" };

/**
 * @param {Readonly<LogBrewNuxtPublicConfig>} config
 * @returns {{ context?: TelemetryContext }}
 */
function telemetryContext({ environment = "", release = "", serviceName = "" }) {
  if (environment === "" && release === "" && serviceName === "") {
    return {};
  }
  const deployment = {
    ...(environment === "" ? {} : { environment }),
    ...(release === "" ? {} : { release })
  };
  return {
    context: {
      resource: {
        ...(serviceName === "" ? {} : { service: { name: serviceName } }),
        ...(Object.keys(deployment).length === 0 ? {} : { deployment })
      },
      schemaVersion: 1
    }
  };
}

/**
 * @param {() => Promise<unknown>} capture
 * @returns {Promise<boolean>}
 */
async function quietly(capture) {
  try {
    await capture();
    return true;
  } catch {
    return false;
  }
}

export { SDK, quietly, telemetryContext };
