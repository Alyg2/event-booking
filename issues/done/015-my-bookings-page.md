## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

Attendees see their bookings in two tabs: Upcoming (next first) and Past (most recent first). `GET /v1/me/bookings?when=upcoming|past` with its own cursor per filter, and the `/my-bookings` page with "Event cancelled" and "Updated" labels. See PRD "API contract" list orders.

## Acceptance criteria

- [x] `GET /v1/me/bookings?when=upcoming` returns active and cancelled bookings for events with `starts_at > now()`, ordered `(starts_at ASC, booking id)`; `when=past` returns `starts_at <= now()`, ordered `(starts_at DESC, booking id)`
- [x] Cursor pagination per filter; a cursor from one filter is rejected or ignored by the other, never mixing results
- [x] Each item includes the event summary, booking status, and whether the event is cancelled or its details changed after the booking (`details_changed_at > booking created_at`)
- [x] 401 without a token; users only ever see their own bookings
- [x] `/my-bookings` shows Upcoming and Past tabs with "Load more", "Event cancelled" and "Updated" labels

## Blocked by

- Blocked by `issues/011-edit-event.md`
- Blocked by `issues/014-cancel-booking-and-rebook.md`

## User stories addressed

- User story 30
- User story 31
- User story 32

## Notes

- Done: `GET /v1/me/bookings?when=upcoming|past` (bookings service `listMine`, `myBookingsPageQuery`), with cursors scoped to `["me/bookings", userId, when]`, so a cursor from the other tab, another user or another list is `400 INVALID_CURSOR` (rejected, never mixed). Anything but `upcoming` / `past` is `400 VALIDATION_FAILED`.
- Item shape: the booking's own fields (`id`, `status`, `createdAt`, `cancelledAt`) at the top level, plus `event: { id, title, startsAt, location, status }`, `eventCancelled` and `detailsChanged`. Both labels are computed in the SELECT at read time, not stored.
- Past tab ties are broken by booking id ascending (`starts_at DESC, b.id ASC`), the same reading of the PRD as My events in 010.
- No new index: `bookings_user_id_idx` finds a user's bookings; the sort on `events.starts_at` is an in-memory sort over that user's rows (explained in the build log, with what to do at 100x). A test EXPLAINs the real query and checks the index is used.
- Web: `/my-bookings` page (header link when logged in) with Upcoming / Past tabs, Load more per tab, "Booking cancelled", "Event cancelled" and "Updated" badges, each linking to the event page. Logic unit-tested (`listMyBookings`, `myBookingLabels`, the route).
- Tests: 14 API integration tests in `api/src/bookings/mine.test.ts`, 4 web unit tests.
