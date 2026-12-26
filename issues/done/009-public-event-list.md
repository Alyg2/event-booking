## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

The home page lists upcoming events, soonest first, with "Load more". Builds the cursor pagination module (PRD "Deep modules" #5) and `GET /v1/events` with the `upcoming` default and `from` / `to` filters (API only). Cancelled events are included with their status. See PRD "API contract" pagination and filter rules.

## Acceptance criteria

- [x] Cursor module: opaque base64url cursor of `(starts_at, id)`; a malformed cursor returns 400 `INVALID_CURSOR` (unit tested)
- [x] `GET /v1/events` returns `{ data, nextCursor }` ordered `(starts_at ASC, id)`; default 20, max 50; `limit > 50` returns 400
- [x] Pages are stable: inserting an event that sorts earlier doesn't duplicate or skip items on the next page (tested)
- [x] `upcoming` (default) returns `starts_at > now()`; `from` / `to` accept ISO 8601 instants with offset
- [x] Index on `(starts_at, id)`
- [x] `/` lists events (title, date/time, location, seats left, "Cancelled" badge) with a "Load more" button

## Blocked by

- Blocked by `issues/008-create-and-view-event.md`

## User stories addressed

- User story 1
- User story 2
- User story 3
- User story 4

## Notes

Done:

- `api/src/pagination.ts`: the cursor module (`encodeCursor`, `decodeCursor`,
  `buildPage` with limit + 1, `limitSchema`). Cursors are base64url JSON
  `{ scope, key }`; `scope` names the list and filter, so a cursor from
  another filter is 400 `INVALID_CURSOR`. Unit tested.
- `GET /v1/events` in `api/src/events/` (schema, service `listPublic`,
  route), going through `PUBLIC_EVENT_SELECT` + `toPublicEvent`. The cursor
  key's `startsAt` is Postgres text with microseconds (`starts_at_key`,
  `to_char(... AT TIME ZONE 'UTC', ...)`), compared as
  `(starts_at, id) > ($1::timestamptz, $2)`.
- Range rule (decision, see docs/todo-for-aly.md): no `from`/`to` =
  upcoming (`starts_at > now()`, database clock). If either is given, the
  range replaces upcoming: `from` inclusive, `to` exclusive, `from < to`
  required.
- The `(starts_at, id)` index already existed (migration 0003); nothing new.
- Web `/`: list with title (link), date/time in the viewer's timezone,
  location, seats left, "Cancelled" badge, and "Load more" (appends with
  `appendPage`, which also drops repeated ids). The API health line stays at
  the bottom of the page because the deploy check in docs/todo-for-aly.md
  relies on it.

Not done: no browser/UI component tests (the web app has no DOM test setup;
the non-trivial logic, `appendPage` and `listEvents`, is unit tested).
