## Parent PRD

`docs/prd.md`

## Type

HITL

## What to build

The event page updates live as people book and cancel, and when the event is cancelled or edited. `GET /v1/events/:id/stream` (SSE); after every commit that changes an event (book, cancel booking, cancel event, edit), publish `{ eventId, version, seatsLeft, status }` to Redis pub/sub, and every instance forwards it to its local SSE connections. The client keeps the highest version it has seen. See PRD "Live updates" and design doc.

## Acceptance criteria

- [ ] `GET /v1/events/:id/stream` sends SSE messages and a `: ping` comment about every 25 s; 404 for an unknown event
- [ ] Messages are published only after commit (a rolled-back booking is never announced, tested)
- [ ] Book, cancel booking, cancel event and edit all publish
- [ ] Two-instance test: two app instances on one Redis; a booking through one reaches an SSE client connected to the other
- [ ] Web: the event page opens the stream, then fetches the event, keeps whichever has the higher version, and refetches on every reconnect; the "ignore older version" rule is unit tested
- [ ] Connections are cleaned up when the client disconnects

## Blocked by

- Blocked by `issues/011-edit-event.md`
- Blocked by `issues/013-idempotency-keys.md`
- Blocked by `issues/014-cancel-booking-and-rebook.md`

## User stories addressed

- User story 6
- User story 7
