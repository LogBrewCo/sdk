import type { LogBrewFastifyContext } from "./index.js";

declare module "fastify" {
  interface FastifyRequest {
    logbrew?: LogBrewFastifyContext;
  }
}
