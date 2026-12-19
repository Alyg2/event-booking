## Parent PRD

`docs/prd.md`

## Type

HITL

## What to build

Attendees can cancel their booking before the event starts, which frees the seat, and can book again later. `POST /v1/bookings/:id/cancel` runs as one transaction where the seat counter is decremented only if this request actually changed the booking, so a double-click can't free a seat twice. The event page shows "Cancel booking" when you hold one. See PRD "Booking correctness".

## Acceptance criteria

- [ ] `POST /v1/bookings/:id/cancel` sets `status = 'cancelled'` with a conditional `UPDATE … AND status = 'active' RETURNING`, and only then decrements `seats_booked` and bumps `version`
- [ ] A second cancel returns 200 with the cancelled booking and changes no counters (tested, including two concurrent cancels)
- [ ] 401 without a token; 404 for someone else's or an unknown booking; 409 `EVENT_STARTED` after the start; 409 `EVENT_CANCELLED` for a cancelled event
- [ ] After cancelling, the same user can book the event again
- [ ] `seats_booked` equals the number of active bookings after every test
- [ ] Event page shows "Cancel booking" instead of "Book" when the user has an active booking

## Blocked by

- Blocked by `issues/012-book-a-seat.md`

## User stories addressed

- User story 27
- User story 28
- User story 29
