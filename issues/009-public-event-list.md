## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

The home page lists upcoming events, soonest first, with "Load more". Builds the cursor pagination module (PRD "Deep modules" #5) and `GET /v1/events` with the `upcoming` default and `from` / `to` filters (API only). Cancelled events are included with their status. See PRD "API contract" pagination and filter rules.

## Acceptance criteria

- [ ] Cursor module: opaque base64url cursor of `(starts_at, id)`; a malformed cursor returns 400 `INVALID_CURSOR` (unit tested)
- [ ] `GET /v1/events` returns `{ data, nextCursor }` ordered `(starts_at ASC, id)`; default 20, max 50; `limit > 50` returns 400
- [ ] Pages are stable: inserting an event that sorts earlier doesn't duplicate or skip items on the next page (tested)
- [ ] `upcoming` (default) returns `starts_at > now()`; `from` / `to` accept ISO 8601 instants with offset
- [ ] Index on `(starts_at, id)`
- [ ] `/` lists events (title, date/time, location, seats left, "Cancelled" badge) with a "Load more" button

## Blocked by

- Blocked by `issues/008-create-and-view-event.md`

## User stories addressed

- User story 1
- User story 2
- User story 3
- User story 4
