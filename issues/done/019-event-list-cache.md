## Parent PRD

`docs/prd.md`

## Type

HITL

## What to build

Cache public event list pages in Redis (cache-aside, PRD "Deep modules" #7). Keys are namespaced by a version counter and built from the zod-parsed, canonical filter; create, edit and cancel invalidate with one `INCR` after commit; bookings don't. 30-second TTL; on any Redis error, log and query Postgres. See design doc "Event list cache".

## Acceptance criteria

- [x] Keys look like `events:list:v{ver}:{canonical filter}:{cursor}`; equivalent query strings map to the same key (unit tested)
- [x] The reader reads `ver` before querying Postgres and writes under that `ver`
- [x] A second identical request is served from Redis (tested)
- [x] Create, edit and cancel each make the next list request miss the cache (tested); a booking does not
- [x] With Redis unavailable, the list is served from Postgres and a warning is logged
- [x] Cached responses contain no per-user data

## Blocked by

- Blocked by `issues/009-public-event-list.md`
- Blocked by `issues/011-edit-event.md`

## User stories addressed

- None directly (demonstrates cache-aside; see PRD "Deep modules" #7)

## Notes

- Done: `api/src/list-cache.ts` (getOrLoad + invalidate, versioned keys, 30 s
  TTL, fail-open with a throttled warning), wired into the events service:
  `listPublic` goes through the cache; `create`, and `edit` / `cancel` on a
  real change, `await listCache.invalidate()` after commit. Bookings and
  booking cancels don't touch it.
- Canonical filter: `canonicalListQuery` turns from / to into UTC
  (`toISOString`, plus any digits past the millisecond, so
  `...00.000001Z` keeps its meaning); `listCacheFilter` is
  `{"limit","from","to"}` in a fixed order. The canonical query is also what
  the cursor scope and SQL use, so a cursor from `from=...+01:00` works with
  `from=...Z` (otherwise a cached page could hand out a cursor whose scope
  didn't match the reader's spelling).
- Tests: 9 unit tests (api/src/list-cache.test.ts), 5 canonical-filter unit
  tests (schemas.test.ts), 14 integration tests (api/src/events/list-cache.test.ts).
- Not done (accepted): stampede protection; a cap on distinct keys (forged
  but valid cursors each get a 30 s entry). See the build log.
