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

  // Liveness: "is this process up and answering?" It must never touch Postgres
  // or Redis. Render polls it every few seconds and the keep-alive job every
  // 10 minutes; a query here would keep Neon awake all month and use up its
  // free compute hours (docs/design.md "Keeping the free tier awake").
  router.get("/health/live", (_req, res) => {
    res.json({ status: "ok", instance: instanceId });
  });

  // Readiness: "can this server do useful work?", so it asks the database.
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
