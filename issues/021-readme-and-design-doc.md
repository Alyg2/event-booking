## Parent PRD

`docs/prd.md`

## Type

HITL (needs my screenshots and my own words)

## What to build

Finish the portfolio story. The README gets screenshots, an architecture diagram and the demo login; `docs/design.md` gets its final pass, including what I'd change at 100x users and any decisions that changed during the build.

## Acceptance criteria

- [ ] README: what the app is, live link, demo login, screenshots of the five screens, architecture diagram (browser, Express, Postgres, Redis cache / rate limit / pub-sub, SSE), local setup, how to run tests
- [ ] Design doc covers every concept in the PRD's deep-modules list, with trade-offs
- [ ] Design doc has a "What I'd change at 100x users" section (e.g. token-bucket rate limiting, optimistic locking, per-worker test databases, admin moderation, email notifications, CDN for the front end)
- [ ] Every decision that changed during the build is reflected in the PRD or design doc
- [ ] I can explain every section without notes

## Blocked by

- Blocked by `issues/015-my-bookings-page.md`
- Blocked by `issues/016-attendee-list.md`
- Blocked by `issues/017-rate-limit-booking-and-event-creation.md`
- Blocked by `issues/018-live-seat-count-sse.md`
- Blocked by `issues/019-event-list-cache.md`
- Blocked by `issues/020-demo-seed-and-nightly-reset.md`

## User stories addressed

- User story 52
- User story 53
