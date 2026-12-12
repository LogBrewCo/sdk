import { logger } from "../logger.js";

export default defineEventHandler(() => {
  logger.info("checkout started");
  return { items: 2 };
});
