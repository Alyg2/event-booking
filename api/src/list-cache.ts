import type { Redis } from "ioredis";
import type { Logger } from "./logger.js";

// The public event list cache: cache-aside in Redis (PRD "Deep modules" #7,
// docs/design.md "Event list cache").
//
// Cache-aside: the app, not Redis, does the work. On a read it asks Redis
// first; on a miss it runs the loader (the Postgres query), stores the
// result and returns it. Redis never talks to Postgres.
//
// Keys are namespaced by a version counter:
//   events:list:ver                    -> 7   (missing = 0)
//   events:list:v7:{filter}:{cursor}   -> the JSON page   (30 s TTL)
// Invalidating every filter and every page at once is one INCR of the
// counter: readers then build v8 keys, which don't exist yet, so they miss.
// The old v7 keys are never deleted by hand; their TTL removes them.
//
// The reader reads ver BEFORE running the loader and writes under that ver.
// If a write commits and bumps ver while the loader is running, the loader's
// (possibly stale) result is stored under the old ver, which nobody reads
// any more. The next reader sees the new ver and misses.
//
// Optional by design: on any Redis error (read, write or invalidate) the
// cache steps aside, the loader's result is returned, and a warning is
// logged at most once a minute. A failed invalidate means pages can be
// stale until their TTL runs out (at most 30 s), never longer.
//
// Only cache data that is the same for everyone: the key has no user in it.

export type ListCacheDeps = {
  redis: Redis;
  logger: Logger;
  // How long a page may live in Redis. The backstop if an invalidate fails.
  ttlSeconds?: number;
  // The clock that throttles the warning. Tests pass their own.
  now?: () => Date;
};

export type ListCache = {
  // The cached page for this canonical filter and cursor, or the loader's
  // result (stored for next time). A loader that throws is not cached.
  getOrLoad<T>(filter: string, cursor: string | undefined, loader: () => Promise<T>): Promise<T>;
  // Make every cached page miss. Call after commit. Never throws.
  invalidate(): Promise<void>;
};

const VERSION_KEY = "events:list:ver";
const WARN_EVERY_MS = 60_000;

export function createListCache({ redis, logger, ttlSeconds = 30, now = () => new Date() }: ListCacheDeps): ListCache {
  let lastWarnedAt = -Infinity;

  function bypass(err: unknown): void {
    const nowMs = now().getTime();
    if (nowMs - lastWarnedAt < WARN_EVERY_MS) return;
    lastWarnedAt = nowMs;
    logger.warn("list cache bypassed: redis unavailable", { err });
  }

  return {
    async getOrLoad<T>(filter: string, cursor: string | undefined, loader: () => Promise<T>): Promise<T> {
      let key: string;
      try {
        // Version first, before the loader touches Postgres (see above).
        const ver = (await redis.get(VERSION_KEY)) ?? "0";
        key = `events:list:v${ver}:${filter}:${cursor ?? "-"}`;
        const cached = await redis.get(key);
        if (cached !== null) {
          try {
            // JSON.parse returns `any`. The cast is safe because only this
            // function writes these keys, with the loader's own T.
            return JSON.parse(cached) as T;
          } catch {
            // Not valid JSON (never written by us): treat as a miss.
          }
        }
      } catch (err) {
        bypass(err);
        return loader();
      }

      const page = await loader();
      try {
        // EX: Redis deletes the key by itself after ttlSeconds.
        await redis.set(key, JSON.stringify(page), "EX", ttlSeconds);
      } catch (err) {
        bypass(err);
      }
      return page;
    },

    async invalidate() {
      try {
        await redis.incr(VERSION_KEY);
      } catch (err) {
        bypass(err);
      }
    },
  };
}
