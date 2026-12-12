import { logger } from "../logger.js";

export default defineEventHandler(() => {
  logger.warn("payment step failing");
  throw new Error("payment declined");
});
