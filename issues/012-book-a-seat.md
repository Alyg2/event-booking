## Parent PRD

`docs/prd.md`

## Type

HITL

## What to build

The heart of the project: a logged-in user books one seat, and overbooking is impossible even when requests arrive at the same moment. Creates the `bookings` table with the partial unique index, `POST /v1/events/:id/bookings` using the conditional-`UPDATE` gate inside one transaction, the error mapping, and the Book button with the consent note on the event page. Idempotency keys come in the next issue. See PRD "Booking correctness" and design doc.

## Acceptance criteria

- [ ] Migration creates `bookings` with partial unique index `(event_id, user_id) WHERE status = 'active'` and the attendee-list index
- [ ] Booking runs in one transaction: conditional `UPDATE events … WHERE status = 'scheduled' AND starts_at > now() AND seats_booked < total_seats`, then the booking insert; `version` bumped in the same `UPDATE`
- [ ] Returns 201 with `Location: /v1/bookings/:id`; `GET /v1/bookings/:id` returns it to its owner, 404 to anyone else
- [ ] Errors: 404 unknown event; 409 `EVENT_FULL`, `EVENT_CANCELLED`, `EVENT_STARTED`, `ALREADY_BOOKED` (23505 mapped, unit tested); 401 without a token
- [ ] Concurrency test: many users book the last seats at once through a connection pool; exactly `total_seats` get 201 and the rest 409 `EVENT_FULL`; afterwards `seats_booked` equals the number of active bookings
- [ ] Event page has a Book button showing "The organizer will see your name and email", and shows the error message on failure

## Blocked by

- Blocked by `issues/008-create-and-view-event.md`

## User stories addressed

- User story 21
- User story 22
- User story 24
- User story 25
- User story 26
- User story 43
