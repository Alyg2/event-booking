## Parent PRD

`docs/prd.md`

## Type

HITL

## What to build

The hand-written fixed-window rate limiter (PRD "Deep modules" #6) and its first uses: login per IP and per email (failures only), sign-up per IP, refresh per IP. Over the limit returns 429 with `Retry-After`; when Redis is down it fails open with a throttled warning log. Client IP comes from `trust proxy` set to `TRUST_PROXY_HOPS`. See PRD "Rate limits" and design doc "Rate limiting".

## Acceptance criteria

- [x] Middleware factory takes a name, a key function, a limit and a window; uses `INCR` + `EXPIRE`
- [x] Limits: login per IP 20/min, login per email 5 failures/15 min, sign-up per IP 5/hour, refresh per IP 30/min
- [x] Over the limit: 429 `RATE_LIMITED` in the PRD error format with a `Retry-After` header
- [x] A successful login doesn't count toward the per-email limit; accounts are never locked
- [x] With Redis unavailable, requests are allowed and a warning is logged at most once a minute (tested)
- [x] `trust proxy` is set from `TRUST_PROXY_HOPS`, never `true`

## Blocked by

- Blocked by `issues/006-refresh-tokens.md`

## User stories addressed

- User story 20
- User story 44
- User story 45

## Notes

Done. `api/src/rate-limit.ts` is the limiter: `createLimiter(deps, { name,
limit, windowSeconds })` gives `hit(key)` / `reset(key)`, and
`rateLimit(deps, { name, key, limit, windowSeconds })` is the middleware
factory. Fixed window, key `rate:<name>:<key>:<window number>`, `INCR` and
`EXPIRE` sent together in one `MULTI`. Wired into signup, login and refresh
in `api/src/auth/routes.ts`; 24 new tests (`rate-limit.test.ts`,
`auth/rate-limits.test.ts`).

Decisions:
- The per-email limit counts the attempt *before* the password check and
  clears the count when the password is right, instead of "check, then count
  after a failure". Same result for one request at a time, but a burst of
  simultaneous guesses can't all pass the check (tested: 15 at once, exactly
  5 reach bcrypt).
- A successful login resets that email's failure count (see the build log).
- Redis keys for the email limit use the SHA-256 of the normalised email, so
  Redis never stores email addresses.
- The production Redis client now uses `enableOfflineQueue: false` and
  `commandTimeout: 1000`, so a Redis outage fails open at once instead of
  making requests wait. Shutdown falls back to `disconnect()` when `quit()` is
  refused during an outage.
- `trust proxy` was already set from `TRUST_PROXY_HOPS` (issue 005 config);
  now tested end to end through the login limit (1 hop and 0 hops).
- No new environment variables.
