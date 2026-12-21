## Parent PRD

`docs/prd.md`

## Type

HITL

## What to build

Attendees can cancel their booking before the event starts, which frees the seat, and can book again later. `POST /v1/bookings/:id/cancel` runs as one transaction where the seat counter is decremented only if this request actually changed the booking, so a double-click can't free a seat twice. The event page shows "Cancel booking" when you hold one. See PRD "Booking correctness".

## Acceptance criteria

- [x] `POST /v1/bookings/:id/cancel` sets `status = 'cancelled'` with a conditional `UPDATE … AND status = 'active' RETURNING`, and only then decrements `seats_booked` and bumps `version`
- [x] A second cancel returns 200 with the cancelled booking and changes no counters (tested, including two concurrent cancels)
- [x] 401 without a token; 404 for someone else's or an unknown booking; 409 `EVENT_STARTED` after the start; 409 `EVENT_CANCELLED` for a cancelled event
- [x] After cancelling, the same user can book the event again
- [x] `seats_booked` equals the number of active bookings after every test
- [x] Event page shows "Cancel booking" instead of "Book" when the user has an active booking

## Blocked by

- Blocked by `issues/012-book-a-seat.md`

## User stories addressed

- User story 27
- User story 28
- User story 29

## Notes

Done. `POST /v1/bookings/:id/cancel` (api/src/bookings/service.ts `cancel`,
routes.ts) runs one transaction: lock the booking's event row first
(`SELECT ... FOR UPDATE`, ownership in the subquery), then the conditional
`UPDATE bookings ... AND status = 'active' AND EXISTS (event scheduled and
not started) RETURNING`, and only if a row came back the `seats_booked - 1,
version + 1` UPDATE on the event. Zero rows are diagnosed in the order:
not yours / unknown = 404, already cancelled = 200 (checked before the
event's state, so a repeat is always a success), event cancelled = 409,
started = 409.

The event page learns about your booking from a new endpoint,
`GET /v1/events/:id/bookings/mine` (`200 { booking }`, `null` when none),
so the public `GET /v1/events/:id` stays free of per-user data. See
docs/todo-for-aly.md "014".

Tests: api/src/bookings/cancel.test.ts (16, with the seat invariant checked
after every test, 5 concurrent cancels, a cancel + rebook race run 10 times
that deadlocks if the event lock is removed: tried by hand). Replay of the
original key after a cancel stays covered in idempotency-keys.test.ts (013).
web/src/bookings.test.ts +7 (`bookingAction`, `cancelBooking`,
`getMyBooking`). The page itself has no component test (no testing-library
in the approved list); its logic lives in `bookingAction`.

Live publish (018): the after-commit seam is marked in `cancel`.
