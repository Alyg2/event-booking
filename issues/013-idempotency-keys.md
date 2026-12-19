## Parent PRD

`docs/prd.md`

## Type

HITL

## What to build

Make booking safe to retry. `POST /v1/events/:id/bookings` requires an `Idempotency-Key` header; the key row is inserted first, in the same transaction as the booking, so a booking never exists without its key. A repeat returns the stored result. The web app generates one key per click and reuses it on retry. See PRD "Booking correctness".

## Acceptance criteria

- [ ] Migration creates `idempotency_keys` with primary key `(user_id, key)`
- [ ] Missing header returns 400 `IDEMPOTENCY_KEY_REQUIRED`
- [ ] Replaying the same key and body returns the original 201 response and creates no new booking, even after the booking was cancelled in between
- [ ] Two concurrent requests with the same key create exactly one booking and both get the same response
- [ ] Same key with a different body returns 422 `IDEMPOTENCY_KEY_REUSED`
- [ ] A failed attempt (e.g. 409 `EVENT_FULL`) stores nothing, so a retry runs again
- [ ] Keys are scoped per user: another user's identical key is independent
- [ ] Web: the Book button generates one key per click and reuses it on retry

## Blocked by

- Blocked by `issues/012-book-a-seat.md`

## User stories addressed

- User story 23
