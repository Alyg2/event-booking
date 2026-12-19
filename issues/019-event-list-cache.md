## Parent PRD

`docs/prd.md`

## Type

HITL

## What to build

Cache public event list pages in Redis (cache-aside, PRD "Deep modules" #7). Keys are namespaced by a version counter and built from the zod-parsed, canonical filter; create, edit and cancel invalidate with one `INCR` after commit; bookings don't. 30-second TTL; on any Redis error, log and query Postgres. See design doc "Event list cache".

## Acceptance criteria

- [ ] Keys look like `events:list:v{ver}:{canonical filter}:{cursor}`; equivalent query strings map to the same key (unit tested)
- [ ] The reader reads `ver` before querying Postgres and writes under that `ver`
- [ ] A second identical request is served from Redis (tested)
- [ ] Create, edit and cancel each make the next list request miss the cache (tested); a booking does not
- [ ] With Redis unavailable, the list is served from Postgres and a warning is logged
- [ ] Cached responses contain no per-user data

## Blocked by

- Blocked by `issues/009-public-event-list.md`
- Blocked by `issues/011-edit-event.md`

## User stories addressed

- None directly (demonstrates cache-aside; see PRD "Deep modules" #7)
