## Parent PRD

`docs/prd.md`

## Type

HITL (needs my screenshots and my own words)

## What to build

Finish the portfolio story. The README gets screenshots, an architecture diagram and the demo login; `docs/design.md` gets its final pass, including what I'd change at 100x users and any decisions that changed during the build.

## Acceptance criteria

- [ ] README: what the app is, live link, demo login, screenshots of the five screens, architecture diagram (browser, Express, Postgres, Redis cache / rate limit / pub-sub, SSE), local setup, how to run tests (all done except two parts only Aly can do: the live link is a `https://<app>.onrender.com` placeholder until the first deploy, and the five screenshot links point to `docs/screenshots/*.png`, which Aly captures; see Notes)
- [x] Design doc covers every concept in the PRD's deep-modules list, with trade-offs
- [x] Design doc has a "What I'd change at 100x users" section (e.g. token-bucket rate limiting, optimistic locking, per-worker test databases, admin moderation, email notifications, CDN for the front end)
- [x] Every decision that changed during the build is reflected in the PRD or design doc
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

## Notes

- **README** restructured for a reviewer: what the app proves (top), live
  link placeholder, demo login, a screenshots table linking
  `docs/screenshots/{event-list,event-page,login,my-bookings,my-events}.png`,
  a Mermaid architecture diagram (browser, Express serving web + `/v1`,
  Postgres, Redis cache / rate limits / pub-sub, SSE, GitHub Actions →
  Neon migrations → Render deploy, nightly reset), stack, layout, local
  setup, tests, migrations, demo data, deploy, the full API reference (all
  18 routes, checked against the routers, including
  `GET /v1/events/:id/bookings/mine`), "How it works" concept sections and
  links to the docs. A comment after "Tests and type checks" marks where
  issue 022's load-balancer section goes.
- **Not done, Aly's part:** the screenshots (no images were faked; exact
  capture steps are in `docs/todo-for-aly.md` under 021), filling in the
  live link after deploying, and the "explain without notes" box.
- **docs/design.md** rewritten around the PRD's ten deep modules (each with
  how it works and its trade-offs), plus deployment, the demo, testing
  strategy, known limitations, "What I'd change at 100x users" and a
  "Decisions that changed during the build" table.
- **docs/prd.md**: every deviation is marked "(changed during build: ...)"
  in place (schema, booking/cancel order, idempotency rules, auth codes and
  password limits, the API table including the new `/bookings/mine` row and
  the SSE message, cursor scopes, list orders, filters, rate-limit counting,
  cache invalidation, seed and reset, CI, env vars, process). No scope
  added or removed.
- No code changed; `npm run test` and `npm run typecheck` pass.
