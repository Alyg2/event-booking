import express from "express";
import helmet from "helmet";
import type { Redis } from "ioredis";
import type pg from "pg";
import { AppError, errorHandler } from "./errors.js";
import { healthRouter } from "./health.js";
import type { Logger } from "./logger.js";

type AppDeps = {
  logger: Logger;
  db: pg.Pool;
  redis: Redis;
};

// Builds the app without starting a server, so tests can call it with Supertest
// and pass in their own dependencies.
export function createApp({ logger, db, redis }: AppDeps): express.Express {
  const app = express();

  app.use(helmet());
  app.use(express.json());

  const v1 = express.Router();
  v1.use(healthRouter({ logger, db, redis }));
  // Anything under /v1 that no route matched is a JSON 404, never an HTML page.
  v1.use(() => {
    throw new AppError(404, "NOT_FOUND", "Route not found");
  });
  app.use("/v1", v1);

  app.use(errorHandler(logger));
  return app;
}
