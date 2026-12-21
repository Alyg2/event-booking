import express from "express";
import { Redis } from "ioredis";
import request from "supertest";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { errorHandler } from "./errors.js";
import { createLogger } from "./logger.js";
import { createLimiter, rateLimit } from "./rate-limit.js";
import { TEST_REDIS_URL } from "./testing/config.js";
import { unavailableRedis } from "./testing/redis.js";

const redis = new Redis(TEST_REDIS_URL);
const deadRedis = unavailableRedis();
const logs: string[] = [];
const logger = createLogger({ write: (line) => logs.push(line) });

// A clock the tests move by hand. 12:00:00 UTC is the start of a minute,
// an hour and a 15-minute window, which keeps the arithmetic readable.
const START = Date.parse("2026-01-01T12:00:00.000Z");
let nowMs = START;
const now = () => new Date(nowMs);

beforeEach(async () => {
  logs.length = 0;
  nowMs = START;
  await redis.flushdb();
});

afterAll(() => {
  redis.disconnect();
  deadRedis.disconnect();
});

const warnings = () => logs.map((line) => JSON.parse(line)).filter((entry) => entry.level === "warn");

describe("createLimiter (fixed window)", () => {
  const rule = { name: "test", limit: 3, windowSeconds: 60 };

  it("allows up to the limit, then refuses with the seconds left in the window", async () => {
    const limiter = createLimiter({ redis, logger, now }, rule);

    const results = [];
    for (let i = 0; i < 4; i++) results.push(await limiter.hit("k"));
    nowMs = START + 45_500; // 14.5 s before the window ends

    const late = await limiter.hit("k");

    expect(results.map((r) => r.allowed)).toEqual([true, true, true, false]);
    expect(late).toEqual({ allowed: false, retryAfterSeconds: 15 });
  });

  it("starts counting again in the next window, so nothing is locked for good", async () => {
    const limiter = createLimiter({ redis, logger, now }, rule);
    for (let i = 0; i < 4; i++) await limiter.hit("k");

    nowMs = START + 60_000;

    expect((await limiter.hit("k")).allowed).toBe(true);
  });

  it("counts each key separately, and each limiter name separately", async () => {
    const a = createLimiter({ redis, logger, now }, rule);
    const b = createLimiter({ redis, logger, now }, { ...rule, name: "other" });
    for (let i = 0; i < 3; i++) await a.hit("k");

    expect((await a.hit("k")).allowed).toBe(false);
    expect((await a.hit("other-key")).allowed).toBe(true);
    expect((await b.hit("k")).allowed).toBe(true);
  });

  it("gives the counter a TTL, so Redis forgets old windows", async () => {
    const limiter = createLimiter({ redis, logger, now }, rule);
    await limiter.hit("k");

    const keys = await redis.keys("rate:test:*");
    expect(keys).toHaveLength(1);
    const ttl = await redis.ttl(keys[0] as string);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
  });

  it("counts exactly under concurrency: 10 hits at once, limit 3, exactly 3 allowed", async () => {
    const limiter = createLimiter({ redis, logger, now }, rule);

    const results = await Promise.all(Array.from({ length: 10 }, () => limiter.hit("k")));

    expect(results.filter((r) => r.allowed)).toHaveLength(3);
  });

  it("reset forgets the key's count in the current window", async () => {
    const limiter = createLimiter({ redis, logger, now }, rule);
    for (let i = 0; i < 3; i++) await limiter.hit("k");

    await limiter.reset("k");

    expect((await limiter.hit("k")).allowed).toBe(true);
  });

  it("Retry-After is at least 1 second, even at the very end of a window", async () => {
    const limiter = createLimiter({ redis, logger, now }, rule);
    for (let i = 0; i < 3; i++) await limiter.hit("k");
    nowMs = START + 59_999;

    expect(await limiter.hit("k")).toEqual({ allowed: false, retryAfterSeconds: 1 });
  });
});

describe("when Redis is unavailable (fail open)", () => {
  const rule = { name: "test", limit: 1, windowSeconds: 60 };

  it("allows every request", async () => {
    const limiter = createLimiter({ redis: deadRedis, logger, now }, rule);

    const results = [];
    for (let i = 0; i < 5; i++) results.push(await limiter.hit("k"));

    expect(results.every((r) => r.allowed)).toBe(true);
    await expect(limiter.reset("k")).resolves.toBeUndefined();
  });

  it("logs a warning at most once a minute per limiter", async () => {
    const limiter = createLimiter({ redis: deadRedis, logger, now }, rule);
    const other = createLimiter({ redis: deadRedis, logger, now }, { ...rule, name: "other" });

    await limiter.hit("k");
    nowMs = START + 30_000;
    await limiter.hit("k");
    await other.hit("k"); // a different limiter has its own minute
    nowMs = START + 59_999;
    await limiter.hit("k");
    const beforeAMinute = warnings().length;
    nowMs = START + 60_000;
    await limiter.hit("k");

    expect(beforeAMinute).toBe(2);
    expect(warnings()).toHaveLength(3);
    expect(warnings()[0]).toMatchObject({ msg: "rate limiter failing open: redis unavailable", limiter: "test" });
  });
});

describe("rateLimit middleware", () => {
  function appWith(redisClient: Redis) {
    const app = express();
    app.post(
      "/thing",
      rateLimit({ redis: redisClient, logger, now }, { name: "thing", limit: 2, windowSeconds: 60, key: (req) => req.ip ?? "" }),
      (_req, res) => {
        res.status(204).end();
      },
    );
    app.use(errorHandler(logger));
    return app;
  }

  it("returns 429 RATE_LIMITED with Retry-After once the limit is used up", async () => {
    const app = appWith(redis);
    await request(app).post("/thing");
    await request(app).post("/thing");
    nowMs = START + 20_000;

    const res = await request(app).post("/thing");

    expect(res.status).toBe(429);
    expect(res.headers["retry-after"]).toBe("40");
    expect(res.body).toEqual({ error: { code: "RATE_LIMITED", message: "Too many requests, try again later" } });
  });

  it("lets requests through when Redis is down", async () => {
    const app = appWith(deadRedis);

    for (let i = 0; i < 4; i++) {
      expect((await request(app).post("/thing")).status).toBe(204);
    }
  });
});
