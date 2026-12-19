## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

Organizers see who has booked their event: display name, email and booking time, in booking order. `GET /v1/events/:id/attendees` (owner only, paginated) and an attendee list per event on `/my-events`. Nobody else sees attendees. See PRD "Auth and authorization".

## Acceptance criteria

- [ ] `GET /v1/events/:id/attendees` returns active bookings as `{ data, nextCursor }` with display name, email and booked-at, ordered `(created_at ASC, booking id)`
- [ ] 401 without a token; 403 for a non-owner (the event is public, so 403 reveals nothing); 404 for an unknown event
- [ ] Cancelled bookings are not listed
- [ ] `/my-events` shows the attendee list for each of my events

## Blocked by

- Blocked by `issues/010-my-events-and-cancel-event.md`
- Blocked by `issues/012-book-a-seat.md`

## User stories addressed

- User story 33
- User story 41
- User story 42
