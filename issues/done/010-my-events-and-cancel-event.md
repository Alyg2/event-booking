## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

Organizers see their own events and can cancel them. `GET /v1/me/events` (paginated, newest date first, includes cancelled) and `POST /v1/events/:id/cancel` (owner only, idempotent, final, never touches bookings, bumps `version`). The `/my-events` page lists them with a Cancel button; the event page shows the "Cancelled" badge. See PRD "Event lifecycle".

## Acceptance criteria

- [x] `GET /v1/me/events` returns the caller's events ordered `(starts_at DESC, id)` with cursor pagination; index on `(organizer_id, starts_at DESC, id)`
- [x] `POST /v1/events/:id/cancel` returns 200 with the cancelled event; repeating it returns 200 with the same state
- [x] 401 without a token; 403 for a non-owner; 404 for an unknown event; 409 `EVENT_STARTED` once the event has started (tested by writing a past `starts_at`)
- [x] `cancelled_at` set and `version` incremented in the same `UPDATE`
- [x] `/my-events` lists my events with a Cancel button (with a confirm step); cancelled events show the badge

## Blocked by

- Blocked by `issues/008-create-and-view-event.md`

## User stories addressed

- User story 38
- User story 39
- User story 40
- User story 42

## Notes

- Done: `GET /v1/me/events` and `POST /v1/events/:id/cancel` (api/src/events/), the
  My events list with Load more and a confirmed Cancel button (web/src/pages/MyEventsPage.tsx),
  README rows. The event page already showed the badge (008).
- Order is exactly the PRD's `(starts_at DESC, id)`: id ascending as tiebreaker. Because the two
  columns go in different directions, the keyset condition is spelled out
  (`starts_at <= x AND (starts_at < x OR id > y)`) instead of a row comparison. That matches the
  existing index `(organizer_id, starts_at DESC, id)` from migration 0003, so no new migration.
  A test runs EXPLAIN on the real query and checks the index is used with no Sort step.
- Cancel order of checks when the UPDATE matches nothing: 404 unknown, 403 not owner, 200 already
  cancelled (no version bump), 409 EVENT_STARTED. A cancelled event whose start has since passed
  still returns 200.
- Not built (later issues): the live update publish (018) and list cache invalidation (019); a
  comment marks the "after commit" spot in `cancel` in api/src/events/service.ts. Cancel has no
  rate limit: the PRD only rate-limits login, sign-up, refresh, booking and event creation (017).
