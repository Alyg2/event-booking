import { Redis } from "ioredis";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createListCache } from "./list-cache.js";
import { createLogger } from "./logger.js";
import { TEST_REDIS_URL } from "./testing/config.js";
import { unavailableRedis } from "./testing/redis.js";

const redis = new Redis(TEST_REDIS_URL);
const deadRedis = unavailableRedis();
const logs: string[] = [];
const logger = createLogger({ write: (line) => logs.push(line) });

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

describe("createListCache (cache-aside, versioned keys)", () => {
  it("loads on a miss, then serves the same filter and cursor from Redis without calling the loader", async () => {
    const cache = createListCache({ redis, logger, now });
    const loader = vi.fn(async () => ({ data: [1, 2], nextCursor: null }));

    const first = await cache.getOrLoad("f", undefined, loader);
    const second = await cache.getOrLoad("f", undefined, loader);

    expect(first).toEqual({ data: [1, 2], nextCursor: null });
    expect(second).toEqual(first);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("keeps each filter and each cursor apart", async () => {
    const cache = createListCache({ redis, logger, now });
    await cache.getOrLoad("a", undefined, async () => "a-first");
    await cache.getOrLoad("a", "c1", async () => "a-c1");
    await cache.getOrLoad("b", undefined, async () => "b-first");

    expect(await cache.getOrLoad("a", undefined, async () => "x")).toBe("a-first");
    expect(await cache.getOrLoad("a", "c1", async () => "x")).toBe("a-c1");
    expect(await cache.getOrLoad("b", undefined, async () => "x")).toBe("b-first");
  });

  it("writes keys as events:list:v{ver}:{filter}:{cursor or -}, with a 30 s TTL; a missing ver is 0", async () => {
    const cache = createListCache({ redis, logger, now });
    await cache.getOrLoad("f", undefined, async () => 1);
    await cache.getOrLoad("f", "c1", async () => 2);

    expect((await redis.keys("events:list:*")).sort()).toEqual(["events:list:v0:f:-", "events:list:v0:f:c1"]);
    const ttl = await redis.ttl("events:list:v0:f:-");
    expect(ttl).toBeGreaterThan(25);
    expect(ttl).toBeLessThanOrEqual(30);
  });

  it("invalidate is one INCR of the version: every filter and page misses afterwards", async () => {
    const cache = createListCache({ redis, logger, now });
    await cache.getOrLoad("a", undefined, async () => "old-a");
    await cache.getOrLoad("b", "c1", async () => "old-b");

    await cache.invalidate();

    expect(await redis.get("events:list:ver")).toBe("1");
    expect(await cache.getOrLoad("a", undefined, async () => "new-a")).toBe("new-a");
    expect(await cache.getOrLoad("b", "c1", async () => "new-b")).toBe("new-b");
    expect(await redis.exists("events:list:v1:a:-")).toBe(1);
  });

  it("reads ver before loading: an invalidate during the load files the result under the old ver, so the next reader misses", async () => {
    const cache = createListCache({ redis, logger, now });

    // Reader 1 read ver 0, then (while it queries Postgres) a writer
    // commits and bumps ver to 1. Reader 1's result is from before the
    // write, so it must not be what the next reader sees.
    const stale = await cache.getOrLoad("f", undefined, async () => {
      await cache.invalidate();
      return "computed-before-the-write";
    });

    expect(stale).toBe("computed-before-the-write");
    expect(await redis.exists("events:list:v0:f:-")).toBe(1);
    expect(await redis.exists("events:list:v1:f:-")).toBe(0);
    expect(await cache.getOrLoad("f", undefined, async () => "fresh")).toBe("fresh");
  });

  it("treats an unreadable cached value as a miss", async () => {
    const cache = createListCache({ redis, logger, now });
    await redis.set("events:list:v0:f:-", "{not json");

    expect(await cache.getOrLoad("f", undefined, async () => "loaded")).toBe("loaded");
  });

  it("never fails because of Redis: loads from the loader every time and warns at most once a minute", async () => {
    const cache = createListCache({ redis: deadRedis, logger, now });
    const loader = vi.fn(async () => "from-postgres");

    expect(await cache.getOrLoad("f", undefined, loader)).toBe("from-postgres");
    expect(await cache.getOrLoad("f", undefined, loader)).toBe("from-postgres");
    await expect(cache.invalidate()).resolves.toBeUndefined();

    expect(loader).toHaveBeenCalledTimes(2);
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0].msg).toBe("list cache bypassed: redis unavailable");

    nowMs = START + 60_000;
    await cache.getOrLoad("f", undefined, loader);
    expect(warnings()).toHaveLength(2);
  });

  it("still returns the loaded page when only the write fails", async () => {
    const cache = createListCache({ redis, logger, now });
    const set = vi.spyOn(redis, "set").mockRejectedValueOnce(new Error("OOM command not allowed"));

    expect(await cache.getOrLoad("f", undefined, async () => "loaded")).toBe("loaded");
    expect(warnings()).toHaveLength(1);
    set.mockRestore();
  });

  it("does not cache a loader that throws (e.g. INVALID_CURSOR)", async () => {
    const cache = createListCache({ redis, logger, now });

    await expect(
      cache.getOrLoad("f", "bad", async () => {
        throw new Error("invalid cursor");
      }),
    ).rejects.toThrow("invalid cursor");
    expect(await redis.keys("events:list:v*")).toEqual([]);
  });
});
