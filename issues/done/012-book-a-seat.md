## Parent PRD

`docs/prd.md`

## Type

HITL

## What to build

The heart of the project: a logged-in user books one seat, and overbooking is impossible even when requests arrive at the same moment. Creates the `bookings` table with the partial unique index, `POST /v1/events/:id/bookings` using the conditional-`UPDATE` gate inside one transaction, the error mapping, and the Book button with the consent note on the event page. Idempotency keys come in the next issue. See PRD "Booking correctness" and design doc.

## Acceptance criteria

- [x] Migration creates `bookings` with partial unique index `(event_id, user_id) WHERE status = 'active'` and the attendee-list index
- [x] Booking runs in one transaction: conditional `UPDATE events … WHERE status = 'scheduled' AND starts_at > now() AND seats_booked < total_seats`, then the booking insert; `version` bumped in the same `UPDATE`
- [x] Returns 201 with `Location: /v1/bookings/:id`; `GET /v1/bookings/:id` returns it to its owner, 404 to anyone else
- [x] Errors: 404 unknown event; 409 `EVENT_FULL`, `EVENT_CANCELLED`, `EVENT_STARTED`, `ALREADY_BOOKED` (23505 mapped, unit tested); 401 without a token
- [x] Concurrency test: many users book the last seats at once through a connection pool; exactly `total_seats` get 201 and the rest 409 `EVENT_FULL`; afterwards `seats_booked` equals the number of active bookings
- [x] Event page has a Book button showing "The organizer will see your name and email", and shows the error message on failure

## Notes

Done:
- Migration `0004_create_bookings.sql`: `bookings` with named CHECKs, the
  partial unique index `bookings_one_active`, the attendee-list index
  `(event_id, created_at, id)` and `(user_id)` for My bookings.
- `api/src/bookings/service.ts` (deep module): `book` runs the
  conditional `UPDATE` gate then the INSERT in one `withTransaction`;
  zero rows is diagnosed (404, EVENT_CANCELLED, EVENT_STARTED,
  ALREADY_BOOKED, EVENT_FULL). Seams marked for 013 (key insert first,
  response stored last, same transaction) and 018 (publish after commit).
- `POST /v1/events/:id/bookings`, `GET /v1/bookings/:id` (owner only,
  otherwise 404 `BOOKING_NOT_FOUND`).
- Concurrency tests: 25 users / 5 seats; same user twice at once; a
  booking queued on the row lock re-checks after commit (and goes ahead
  after a rollback). Verified by hand that removing the
  `seats_booked < total_seats` guard makes them fail (20 x 500 from the
  CHECK instead of 409).
- `api/src/testing/invariants.ts` `seatCountMismatches(db)` for 013/014.
- Web: Book button with the consent note, booked state, refetch of the
  event, API error shown on failure; "Log in to book" when logged out.

Decision to confirm: when the event is full and you already hold one of
its seats, the answer is `ALREADY_BOOKED`, not `EVENT_FULL` (user story 25).

Not done (left to 014): telling the event page, after a reload, that the
user already holds a booking (for the "Cancel booking" button). Options
are in docs/todo-for-aly.md. Until then a reload shows "Book a seat" again
and clicking it says "You have already booked this event".

## Blocked by

- Blocked by `issues/008-create-and-view-event.md`

## User stories addressed

- User story 21
- User story 22
- User story 24
- User story 25
- User story 26
- User story 43
