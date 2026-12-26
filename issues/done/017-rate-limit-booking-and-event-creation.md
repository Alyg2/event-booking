## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

Apply the existing rate limiter to booking (per user, 10 per minute) and event creation (per user, 10 per hour). See PRD "Rate limits" and design doc "Public demo without moderation".

## Acceptance criteria

- [x] `POST /v1/events/:id/bookings` returns 429 `RATE_LIMITED` with `Retry-After` after 10 requests per user per minute
- [x] `POST /v1/events` returns 429 `RATE_LIMITED` with `Retry-After` after 10 requests per user per hour
- [x] Limits are keyed by user id, so two users don't share a bucket (tested)
- [x] The web app shows the rate-limit message instead of a generic error

## Blocked by

- Blocked by `issues/007-rate-limiter-on-auth.md`
- Blocked by `issues/012-book-a-seat.md`

## User stories addressed

- User story 44

## Notes

Done. Both limits reuse the `rateLimit` middleware from 007, keyed by the
user id and placed after `requireAuth` (401s are not counted). Every
authenticated request counts, including 400s, 409s and idempotent replays.
Tests in `api/src/user-rate-limits.test.ts` (limit + Retry-After, next window,
separate buckets, unauthenticated not counted, replays counted, fail open).
The web app's `apiRequest` rewrites a `RATE_LIMITED` message using
`Retry-After` ("try again in N seconds"), so the Book button and the
create-event form (and login) show it. One existing test (cancel and rebook,
10 rounds = up to 20 bookings by one user) now moves the app clock a minute
per round so each round has a fresh window; its assertions are unchanged.
