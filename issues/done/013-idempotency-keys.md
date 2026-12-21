## Parent PRD

`docs/prd.md`

## Type

HITL

## What to build

Make booking safe to retry. `POST /v1/events/:id/bookings` requires an `Idempotency-Key` header; the key row is inserted first, in the same transaction as the booking, so a booking never exists without its key. A repeat returns the stored result. The web app generates one key per click and reuses it on retry. See PRD "Booking correctness".

## Acceptance criteria

- [x] Migration creates `idempotency_keys` with primary key `(user_id, key)`
- [x] Missing header returns 400 `IDEMPOTENCY_KEY_REQUIRED`
- [x] Replaying the same key and body returns the original 201 response and creates no new booking, even after the booking was cancelled in between
- [x] Two concurrent requests with the same key create exactly one booking and both get the same response
- [x] Same key with a different body returns 422 `IDEMPOTENCY_KEY_REUSED`
- [x] A failed attempt (e.g. 409 `EVENT_FULL`) stores nothing, so a retry runs again
- [x] Keys are scoped per user: another user's identical key is independent
- [x] Web: the Book button generates one key per click and reuses it on retry

## Blocked by

- Blocked by `issues/012-book-a-seat.md`

## User stories addressed

- User story 23

## Notes

Done: all acceptance criteria, with tests in
`api/src/bookings/idempotency-keys.test.ts` (integration, incl. concurrency
and 24 h expiry), `api/src/bookings/idempotency.test.ts` (header parsing,
fingerprint) and `web/src/bookings.test.ts` (key reuse).

- "Same key with a different body": the booking POST takes no body (a body
  with fields is 400 `VALIDATION_FAILED`), so in practice a different
  request means the same key sent for a different event. The fingerprint
  still covers method, path and the parsed body, so it stays right if a
  field is ever added.
- A key that is too long (> 255) or has spaces / non-ASCII characters is
  400 `VALIDATION_FAILED` (the PRD's code for malformed input);
  `IDEMPOTENCY_KEY_REQUIRED` is only for a missing or empty header.
- Web: a new key per click, except that a click after an unknown outcome
  (network error or 5xx) for the same event reuses the previous key. The
  API client's automatic retry after a token refresh resends the same key.
- Expired keys (> 24 h) are deleted one at a time, when the same user sends
  the same key again; the nightly reset (issue 020) clears the rest. No
  background cleanup job.
