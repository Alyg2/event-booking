## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

Organizers see their own events and can cancel them. `GET /v1/me/events` (paginated, newest date first, includes cancelled) and `POST /v1/events/:id/cancel` (owner only, idempotent, final, never touches bookings, bumps `version`). The `/my-events` page lists them with a Cancel button; the event page shows the "Cancelled" badge. See PRD "Event lifecycle".

## Acceptance criteria

- [ ] `GET /v1/me/events` returns the caller's events ordered `(starts_at DESC, id)` with cursor pagination; index on `(organizer_id, starts_at DESC, id)`
- [ ] `POST /v1/events/:id/cancel` returns 200 with the cancelled event; repeating it returns 200 with the same state
- [ ] 401 without a token; 403 for a non-owner; 404 for an unknown event; 409 `EVENT_STARTED` once the event has started (tested by writing a past `starts_at`)
- [ ] `cancelled_at` set and `version` incremented in the same `UPDATE`
- [ ] `/my-events` lists my events with a Cancel button (with a confirm step); cancelled events show the badge

## Blocked by

- Blocked by `issues/008-create-and-view-event.md`

## User stories addressed

- User story 38
- User story 39
- User story 40
- User story 42
