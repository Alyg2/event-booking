## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

Organizers can edit their event through the API (no UI in v1). `PATCH /v1/events/:id` as one conditional `UPDATE`, so the seat `CHECK` constraint enforces "never below the number booked" even under concurrent bookings. Changing `starts_at` or `location` bumps `details_changed_at`; every edit bumps `version`. See PRD "Event lifecycle".

## Acceptance criteria

- [ ] `PATCH /v1/events/:id` accepts any subset of title, description, location, starts_at, total_seats (validated with the same limits as create) and returns 200 with the updated event
- [ ] Lowering `total_seats` below `seats_booked` returns 409 `SEATS_BELOW_BOOKED` (Postgres 23514 mapped in the error mapper, unit tested)
- [ ] 401 without a token; 403 for a non-owner; 404 for an unknown event; 409 `EVENT_CANCELLED` for a cancelled event; 409 `EVENT_STARTED` once started
- [ ] `details_changed_at` changes only when `starts_at` or `location` changes (tested both ways); `version` increments on every edit
- [ ] README shows a `curl` example for editing an event

## Blocked by

- Blocked by `issues/010-my-events-and-cancel-event.md`

## User stories addressed

- User story 36
- User story 37
- User story 39
