import { Redis } from "ioredis";
import pg from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { createBackground } from "./background.js";
import { createLogger } from "./logger.js";
import { TEST_APP_URL, TEST_JWT_SECRET } from "./testing/app.js";
import { createFakeEmailSender } from "./testing/email.js";
import { TEST_DATABASE_URL, TEST_REDIS_URL } from "./testing/config.js";
import { noLiveUpdates } from "./testing/live.js";

const logger = createLogger({ write: () => {} });
const background = createBackground(createLogger({ write: () => {} }));
const db = new pg.Pool({ connectionString: TEST_DATABASE_URL });
const redis = new Redis(TEST_REDIS_URL, { lazyConnect: true });

// Port 1 refuses connections immediately: a database that is down.
const deadDb = new pg.Pool({ connectionString: "postgres://nobody@localhost:1/none" });
// Never connected: a Redis that is unavailable.
const deadRedis = new Redis(TEST_REDIS_URL, { lazyConnect: true });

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
    const app = createApp({ logger, db, redis, live: noLiveUpdates(), emailSender: createFakeEmailSender(), wakeEmailOutbox: () => {}, background, appUrl: TEST_APP_URL, jwtSecret: TEST_JWT_SECRET, instanceId: "api-test" });

    const res = await request(app).get("/v1/health");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ db: "ok", redis: "ok", instance: "api-test" });
  });

  it("still returns 200 but reports redis as degraded when Redis is unavailable", async () => {
    const app = createApp({ logger, db, redis: deadRedis, live: noLiveUpdates(), emailSender: createFakeEmailSender(), wakeEmailOutbox: () => {}, background, appUrl: TEST_APP_URL, jwtSecret: TEST_JWT_SECRET, instanceId: "api-test" });

    const res = await request(app).get("/v1/health");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ db: "ok", redis: "degraded", instance: "api-test" });
  });

  it("returns 503 DATABASE_UNAVAILABLE when the database is down", async () => {
    const lines: string[] = [];
    const app = createApp({
      logger: createLogger({ write: (line) => lines.push(line) }),
      db: deadDb,
      redis,
      live: noLiveUpdates(),
      emailSender: createFakeEmailSender(),
      wakeEmailOutbox: () => {},
      background,
      appUrl: TEST_APP_URL,
      jwtSecret: TEST_JWT_SECRET,
      instanceId: "api-test",
    });

    const res = await request(app).get("/v1/health");

    expect(res.status).toBe(503);
    expect(res.body).toEqual({
      error: { code: "DATABASE_UNAVAILABLE", message: "Database is unavailable" },
    });
    expect(lines.map((line) => JSON.parse(line).msg)).toContain("health check: database unavailable");
  });

  it("says which instance answered, so a load balancer's round robin is visible", async () => {
    const one = createApp({ logger, db, redis, live: noLiveUpdates(), emailSender: createFakeEmailSender(), wakeEmailOutbox: () => {}, background, appUrl: TEST_APP_URL, jwtSecret: TEST_JWT_SECRET, instanceId: "api-1" });
    const two = createApp({ logger, db, redis, live: noLiveUpdates(), emailSender: createFakeEmailSender(), wakeEmailOutbox: () => {}, background, appUrl: TEST_APP_URL, jwtSecret: TEST_JWT_SECRET, instanceId: "api-2" });

    expect((await request(one).get("/v1/health")).body.instance).toBe("api-1");
    expect((await request(two).get("/v1/health")).body.instance).toBe("api-2");
  });

  it("does not send any Redis command", async () => {
    const app = createApp({ logger, db, redis, live: noLiveUpdates(), emailSender: createFakeEmailSender(), wakeEmailOutbox: () => {}, background, appUrl: TEST_APP_URL, jwtSecret: TEST_JWT_SECRET, instanceId: "api-test" });
    const before = await redis.info("stats");

    await request(app).get("/v1/health");
    await request(app).get("/v1/health");

    // INFO itself counts as one command, so only our two INFO calls may appear.
    const commandsBetween = processed(await redis.info("stats")) - processed(before);
    expect(commandsBetween).toBe(1);
  });
});

describe("GET /v1/health/live", () => {
  it("returns 200 even when Postgres and Redis are both down", async () => {
    const app = createApp({ logger, db: deadDb, redis: deadRedis, live: noLiveUpdates(), emailSender: createFakeEmailSender(), wakeEmailOutbox: () => {}, background, appUrl: TEST_APP_URL, jwtSecret: TEST_JWT_SECRET, instanceId: "api-test" });

    const res = await request(app).get("/v1/health/live");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok", instance: "api-test" });
  });

  it("does not touch Postgres or Redis, so calling it often lets the database sleep", async () => {
    // A pool connects on its first query, so no connections means no queries.
    const unusedDb = new pg.Pool({ connectionString: TEST_DATABASE_URL });
    const app = createApp({ logger, db: unusedDb, redis, live: noLiveUpdates(), emailSender: createFakeEmailSender(), wakeEmailOutbox: () => {}, background, appUrl: TEST_APP_URL, jwtSecret: TEST_JWT_SECRET, instanceId: "api-test" });
    const before = await redis.info("stats");

    const res = await request(app).get("/v1/health/live");

    expect(res.status).toBe(200);
    expect(unusedDb.totalCount).toBe(0);
    // INFO itself counts as one command, so only our own may appear.
    expect(processed(await redis.info("stats")) - processed(before)).toBe(1);
    await unusedDb.end();
  });
});

function processed(stats: string): number {
  const match = /total_commands_processed:(\d+)/.exec(stats);
  return Number(match?.[1]);
}
