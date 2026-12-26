## Parent PRD

`docs/prd.md`

## Type

HITL

## What to build

The event page updates live as people book and cancel, and when the event is cancelled or edited. `GET /v1/events/:id/stream` (SSE); after every commit that changes an event (book, cancel booking, cancel event, edit), publish `{ eventId, version, seatsLeft, status }` to Redis pub/sub, and every instance forwards it to its local SSE connections. The client keeps the highest version it has seen. See PRD "Live updates" and design doc.

## Acceptance criteria

- [x] `GET /v1/events/:id/stream` sends SSE messages and a `: ping` comment about every 25 s; 404 for an unknown event
- [x] Messages are published only after commit (a rolled-back booking is never announced, tested)
- [x] Book, cancel booking, cancel event and edit all publish
- [x] Two-instance test: two app instances on one Redis; a booking through one reaches an SSE client connected to the other
- [x] Web: the event page opens the stream, then fetches the event, keeps whichever has the higher version, and refetches on every reconnect; the "ignore older version" rule is unit tested
- [x] Connections are cleaned up when the client disconnects

## Blocked by

- Blocked by `issues/011-edit-event.md`
- Blocked by `issues/013-idempotency-keys.md`
- Blocked by `issues/014-cancel-booking-and-rebook.md`

## User stories addressed

- User story 6
- User story 7

## Notes

- Done: `api/src/live.ts` (deep module: publish, openStream, connectionCount,
  ready, close), `GET /v1/events/:id/stream`, publish after commit in book,
  cancel booking, cancel event and edit, a separate Redis subscriber
  connection in `index.ts`, SSE streams ended on graceful shutdown, and the
  web watcher (`web/src/live.ts`) used by the event page.
- Tests: `api/src/live.test.ts` (module, 9), `api/src/events/stream.test.ts`
  (end to end over real HTTP, 14, including the two-instance test and "a
  rolled-back booking is never announced"), `web/src/live.test.ts` (19).
- Decisions: an idempotent replay, a repeat cancel (booking or event) and a
  refused edit publish nothing (they changed nothing). The heartbeat is a
  `createLiveUpdates` option (default 25 s), so tests use 20 ms instead of
  waiting. Live messages carry seats, status, title, location and
  startsAt (an extension of the PRD's message shape, for user story 7: a new
  time or place shows live); the description comes with the next fetch.
- Not done (not in this issue): a cap on SSE connections per IP. See
  docs/todo-for-aly.md.
