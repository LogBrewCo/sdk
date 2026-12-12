import { createLogBrewNodeClient, installLogBrewPinoInstrumentation } from "@logbrew/node";

export default defineNitroPlugin(() => {
  installLogBrewPinoInstrumentation({
    client: createLogBrewNodeClient({ serverApiKey: "LOGBREW_SERVER_API_KEY", endpoint: process.env.LOGBREW_CAPTURE_ENDPOINT })
  });
});
