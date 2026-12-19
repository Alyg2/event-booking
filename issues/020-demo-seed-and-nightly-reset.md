## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

Keep the public demo presentable. An idempotent seed script, a scheduled GitHub Action that truncates and reseeds production every night at 03:00 UTC, and a banner on every page saying the demo resets nightly. See design doc "Public demo without moderation".

## Acceptance criteria

- [ ] `npm run seed` creates about 8 realistic upcoming events from two demo organizers, some bookings, one event with exactly 1 seat left, and a demo attendee account; running it twice gives the same result
- [ ] Seeded event dates are relative to the time the seed runs, so they're always upcoming
- [ ] Scheduled workflow at 03:00 UTC truncates data tables and runs the seed against Neon, using the existing secrets
- [ ] Every page shows "Demo site: data resets every night at 03:00 UTC."
- [ ] README lists the demo attendee login

## Blocked by

- Blocked by `issues/004-deploy-pipeline.md`
- Blocked by `issues/014-cancel-booking-and-rebook.md`

## User stories addressed

- User story 9
- User story 10
- User story 51
