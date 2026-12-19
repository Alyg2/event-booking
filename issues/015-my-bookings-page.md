## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

Attendees see their bookings in two tabs: Upcoming (next first) and Past (most recent first). `GET /v1/me/bookings?when=upcoming|past` with its own cursor per filter, and the `/my-bookings` page with "Event cancelled" and "Updated" labels. See PRD "API contract" list orders.

## Acceptance criteria

- [ ] `GET /v1/me/bookings?when=upcoming` returns active and cancelled bookings for events with `starts_at > now()`, ordered `(starts_at ASC, booking id)`; `when=past` returns `starts_at <= now()`, ordered `(starts_at DESC, booking id)`
- [ ] Cursor pagination per filter; a cursor from one filter is rejected or ignored by the other, never mixing results
- [ ] Each item includes the event summary, booking status, and whether the event is cancelled or its details changed after the booking (`details_changed_at > booking created_at`)
- [ ] 401 without a token; users only ever see their own bookings
- [ ] `/my-bookings` shows Upcoming and Past tabs with "Load more", "Event cancelled" and "Updated" labels

## Blocked by

- Blocked by `issues/011-edit-event.md`
- Blocked by `issues/014-cancel-booking-and-rebook.md`

## User stories addressed

- User story 30
- User story 31
- User story 32
