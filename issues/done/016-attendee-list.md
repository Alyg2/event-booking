## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

Organizers see who has booked their event: display name, email and booking time, in booking order. `GET /v1/events/:id/attendees` (owner only, paginated) and an attendee list per event on `/my-events`. Nobody else sees attendees. See PRD "Auth and authorization".

## Acceptance criteria

- [x] `GET /v1/events/:id/attendees` returns active bookings as `{ data, nextCursor }` with display name, email and booked-at, ordered `(created_at ASC, booking id)`
- [x] 401 without a token; 403 for a non-owner (the event is public, so 403 reveals nothing); 404 for an unknown event
- [x] Cancelled bookings are not listed
- [x] `/my-events` shows the attendee list for each of my events

## Notes

Done. `GET /v1/events/:id/attendees` (owner only, keyset-paginated with a
per-event cursor scope, microsecond-safe `created_at` key) and a "Show
attendees" toggle with Load more on each event in /my-events. Uses the
existing `bookings_event_created_at_id_idx`; an EXPLAIN test on 2,000
rolled-back rows proves the index is used with no sort. Decision: the
organizer can still see the attendees of a cancelled or past event (noted
in docs/todo-for-aly.md). The web part has unit tests for the API call and
Load more logic only (no component tests, as elsewhere).

## Blocked by

- Blocked by `issues/010-my-events-and-cancel-event.md`
- Blocked by `issues/012-book-a-seat.md`

## User stories addressed

- User story 33
- User story 41
- User story 42
