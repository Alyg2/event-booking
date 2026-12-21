import { Redis } from "ioredis";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createLogger } from "./logger.js";

// Local docker-compose services. Issue 002 moves these into one test config
// with a separate test database.
const DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? "postgres://event_booking:event_booking@localhost:5432/event_booking";
const REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://localhost:6379/1";

const logger = createLogger({ write: () => {} });
const db = new pg.Pool({ connectionString: DATABASE_URL });
const redis = new Redis(REDIS_URL, { lazyConnect: true });

// Port 1 refuses connections immediately: a database that is down.
const deadDb = new pg.Pool({ connectionString: "postgres://nobody@localhost:1/none" });
// Never connected: a Redis that is unavailable.
const deadRedis = new Redis(REDIS_URL, { lazyConnect: true });

beforeAll(async () => {
  await redis.connect();
});

afterAll(async () => {
  await Promise.all([db.end(), deadDb.end()]);
  redis.disconnect();
  deadRedis.disconnect();
});

describe("GET /v1/health", () => {
  it("returns 200 with db and redis ok when both are up", async () => {
    const app = createApp({ logger, db, redis });

    const res = await request(app).get("/v1/health");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ db: "ok", redis: "ok" });
  });

  it("still returns 200 but reports redis as degraded when Redis is unavailable", async () => {
    const app = createApp({ logger, db, redis: deadRedis });

    const res = await request(app).get("/v1/health");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ db: "ok", redis: "degraded" });
  });

  it("returns 503 DATABASE_UNAVAILABLE when the database is down", async () => {
    const lines: string[] = [];
    const app = createApp({
      logger: createLogger({ write: (line) => lines.push(line) }),
      db: deadDb,
      redis,
    });

    const res = await request(app).get("/v1/health");

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      error: { code: "DATABASE_UNAVAILABLE", message: "Database is unavailable" },
    });
    expect(lines.map((line) => JSON.parse(line).msg)).toContain("health check: database unavailable");
  });

  it("does not send any Redis command", async () => {
    const app = createApp({ logger, db, redis });
    const before = await redis.info("stats");

    await request(app).get("/v1/health");
    await request(app).get("/v1/health");

    // INFO itself counts as one command, so only our two INFO calls may appear.
    const commandsBetween = processed(await redis.info("stats")) - processed(before);
    expect(commandsBetween).toBe(1);
  });
});

function processed(stats: string): number {
  const match = /total_commands_processed:(\d+)/.exec(stats);
  return Number(match?.[1]);
}
