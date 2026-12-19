## Parent PRD

`docs/prd.md`

## Type

HITL

## What to build

The hand-written fixed-window rate limiter (PRD "Deep modules" #6) and its first uses: login per IP and per email (failures only), sign-up per IP, refresh per IP. Over the limit returns 429 with `Retry-After`; when Redis is down it fails open with a throttled warning log. Client IP comes from `trust proxy` set to `TRUST_PROXY_HOPS`. See PRD "Rate limits" and design doc "Rate limiting".

## Acceptance criteria

- [ ] Middleware factory takes a name, a key function, a limit and a window; uses `INCR` + `EXPIRE`
- [ ] Limits: login per IP 20/min, login per email 5 failures/15 min, sign-up per IP 5/hour, refresh per IP 30/min
- [ ] Over the limit: 429 `RATE_LIMITED` in the PRD error format with a `Retry-After` header
- [ ] A successful login doesn't count toward the per-email limit; accounts are never locked
- [ ] With Redis unavailable, requests are allowed and a warning is logged at most once a minute (tested)
- [ ] `trust proxy` is set from `TRUST_PROXY_HOPS`, never `true`

## Blocked by

- Blocked by `issues/006-refresh-tokens.md`

## User stories addressed

- User story 20
- User story 44
- User story 45
