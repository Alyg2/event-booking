## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

Organizers can edit their event through the API (no UI in v1). `PATCH /v1/events/:id` as one conditional `UPDATE`, so the seat `CHECK` constraint enforces "never below the number booked" even under concurrent bookings. Changing `starts_at` or `location` bumps `details_changed_at`; every edit bumps `version`. See PRD "Event lifecycle".

## Acceptance criteria

- [x] `PATCH /v1/events/:id` accepts any subset of title, description, location, starts_at, total_seats (validated with the same limits as create) and returns 200 with the updated event
- [x] Lowering `total_seats` below `seats_booked` returns 409 `SEATS_BELOW_BOOKED` (Postgres 23514 mapped in the error mapper, unit tested)
- [x] 401 without a token; 403 for a non-owner; 404 for an unknown event; 409 `EVENT_CANCELLED` for a cancelled event; 409 `EVENT_STARTED` once started
- [x] `details_changed_at` changes only when `starts_at` or `location` changes (tested both ways); `version` increments on every edit
- [x] README shows a `curl` example for editing an event

## Blocked by

- Blocked by `issues/010-my-events-and-cancel-event.md`

## User stories addressed

- User story 36
- User story 37
- User story 39

## Notes

Done. `PATCH /v1/events/:id` is one conditional `UPDATE` (fixed SQL,
`COALESCE($n, column)` per field, rules in the `WHERE`), with the zero-rows
diagnosis from cancel (404, 403, 409 `EVENT_CANCELLED`, 409 `EVENT_STARTED`).
`23514` on `events_seats_booked_within_total` maps to 409
`SEATS_BELOW_BOOKED` via `isCheckViolation` in `api/src/pg-errors.ts` (unit
tested; other CHECKs are not mislabelled). Create and edit share one set of
field definitions. The edit body is strict (unknown fields are 400) and
must not be empty. A test holds a "booking" transaction on the row lock and
shows the edit waits, then fails the CHECK against the committed row.
Tests: `api/src/events/edit.test.ts` (21), 6 in `schemas.test.ts`, 3 in
`pg-errors.test.ts`. No migration (all columns exist since 0003). No web UI
(API only in v1). After-commit hook point for 018/019 is marked in
`edit` in `api/src/events/service.ts`.
