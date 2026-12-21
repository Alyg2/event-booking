import type { Request, RequestHandler } from "express";
import type { Redis } from "ioredis";
import { AppError } from "./errors.js";
import type { Logger } from "./logger.js";

// A fixed-window rate limiter in Redis, shared by every API instance.
//
// Time is cut into windows of `windowSeconds` (e.g. 12:00:00–12:00:59,
// 12:01:00–12:01:59). Each (limiter, key, window) has one Redis counter:
//   rate:login-ip:203.0.113.9:29440080
// The last part is the window number, floor(now / window). A hit increments
// the counter; above `limit` the hit is refused until the next window starts,
// which is a new key starting from 0. So nobody is ever locked out for longer
// than one window.
//
// If Redis can't be reached, every hit is allowed (fail open) and a warning
// is logged at most once a minute per limiter. See docs/design.md.

export type RateLimitRule = {
  // Part of the Redis key, e.g. "login-ip". Unique per limiter.
  name: string;
  // Hits allowed per window.
  limit: number;
  windowSeconds: number;
};

export type RateLimitDeps = {
  redis: Redis;
  logger: Logger;
  // The clock that decides which window we are in. Tests pass their own.
  now?: () => Date;
};

export type Decision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export type Limiter = {
  // Count one hit for this key and say whether it is within the limit.
  hit(key: string): Promise<Decision>;
  // Forget this key's count in the current window.
  reset(key: string): Promise<void>;
};

const WARN_EVERY_MS = 60_000;

export function createLimiter({ redis, logger, now = () => new Date() }: RateLimitDeps, rule: RateLimitRule): Limiter {
  const windowMs = rule.windowSeconds * 1000;
  // Throttles the outage warning: one line a minute, not one per request.
  let lastWarnedAt = -Infinity;

  function window(): { redisKey: (key: string) => string; endsAt: number; nowMs: number } {
    const nowMs = now().getTime();
    const number = Math.floor(nowMs / windowMs);
    return {
      redisKey: (key) => `rate:${rule.name}:${key}:${number}`,
      endsAt: (number + 1) * windowMs,
      nowMs,
    };
  }

  function failOpen(err: unknown): void {
    const nowMs = now().getTime();
    if (nowMs - lastWarnedAt < WARN_EVERY_MS) return;
    lastWarnedAt = nowMs;
    logger.warn("rate limiter failing open: redis unavailable", { limiter: rule.name, err });
  }

  return {
    async hit(key) {
      const { redisKey, endsAt, nowMs } = window();
      const counter = redisKey(key);
      let count: number;
      try {
        // MULTI/EXEC runs INCR and EXPIRE as one unit: Redis never runs one
        // without the other, so there is never a counter without a TTL.
        // The TTL of one full window is always at least the time left in the
        // current window, so the key outlives its window, then Redis deletes it.
        const results = await redis.multi().incr(counter).expire(counter, rule.windowSeconds).exec();
        const [incr] = results ?? [];
        if (!incr || incr[0]) throw incr?.[0] ?? new Error("MULTI was aborted");
        count = Number(incr[1]);
      } catch (err) {
        failOpen(err);
        return { allowed: true };
      }

      if (count <= rule.limit) return { allowed: true };
      // Round up and never say 0: "Retry-After: 0" invites an instant retry
      // that would still land in this window.
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((endsAt - nowMs) / 1000)) };
    },

    async reset(key) {
      try {
        await redis.del(window().redisKey(key));
      } catch (err) {
        failOpen(err);
      }
    },
  };
}

// 429 in the standard error format, with Retry-After telling the client how
// many seconds to wait. Sets the header on the response, then returns the
// error to throw.
export function rateLimited(res: { set(field: string, value: string): unknown }, retryAfterSeconds: number): AppError {
  res.set("Retry-After", String(retryAfterSeconds));
  return new AppError(429, "RATE_LIMITED", "Too many requests, try again later");
}

// Middleware: one hit per request, keyed by `key(req)` (e.g. the client IP).
export function rateLimit(
  deps: RateLimitDeps,
  { key, ...rule }: RateLimitRule & { key: (req: Request) => string },
): RequestHandler {
  const limiter = createLimiter(deps, rule);
  return async (req, res, next) => {
    const decision = await limiter.hit(key(req));
    if (!decision.allowed) throw rateLimited(res, decision.retryAfterSeconds);
    next();
  };
}
