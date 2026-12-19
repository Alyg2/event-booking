## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

Apply the existing rate limiter to booking (per user, 10 per minute) and event creation (per user, 10 per hour). See PRD "Rate limits" and design doc "Public demo without moderation".

## Acceptance criteria

- [ ] `POST /v1/events/:id/bookings` returns 429 `RATE_LIMITED` with `Retry-After` after 10 requests per user per minute
- [ ] `POST /v1/events` returns 429 `RATE_LIMITED` with `Retry-After` after 10 requests per user per hour
- [ ] Limits are keyed by user id, so two users don't share a bucket (tested)
- [ ] The web app shows the rate-limit message instead of a generic error

## Blocked by

- Blocked by `issues/007-rate-limiter-on-auth.md`
- Blocked by `issues/012-book-a-seat.md`

## User stories addressed

- User story 44
