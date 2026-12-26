import express from "express";
import type { Redis } from "ioredis";
import type pg from "pg";
import { AppError } from "./errors.js";
import type { Logger } from "./logger.js";

type HealthDeps = {
  logger: Logger;
  db: pg.Pool;
  redis: Redis;
  // Which server this is (e.g. "api-1"), so a load balancer's choice is visible.
  instanceId: string;
};

export function healthRouter({ logger, db, redis, instanceId }: HealthDeps): express.Router {
  const router = express.Router();

  router.get("/health", async (_req, res) => {
    try {
      await db.query("SELECT 1");
    } catch (err) {
      logger.warn("health check: database unavailable", { err });
      // Only the database decides health: without it nothing works.
      throw new AppError(503, "DATABASE_UNAVAILABLE", "Database is unavailable");
    }

    // Redis is optional (cache and rate limits fail open), so a Redis outage
    // is "degraded", not unhealthy. Read the client's connection state instead
    // of sending a command, so frequent health checks cost no Redis quota.
    res.json({ db: "ok", redis: redis.status === "ready" ? "ok" : "degraded", instance: instanceId });
  });

  return router;
}
