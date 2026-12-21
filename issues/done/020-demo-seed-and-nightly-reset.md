## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

Keep the public demo presentable. An idempotent seed script, a scheduled GitHub Action that truncates and reseeds production every night at 03:00 UTC, and a banner on every page saying the demo resets nightly. See design doc "Public demo without moderation".

## Acceptance criteria

- [x] `npm run seed` creates about 8 realistic upcoming events from two demo organizers, some bookings, one event with exactly 1 seat left, and a demo attendee account; running it twice gives the same result
- [x] Seeded event dates are relative to the time the seed runs, so they're always upcoming
- [x] Scheduled workflow at 03:00 UTC truncates data tables and runs the seed against Neon, using the existing secrets
- [x] Every page shows "Demo site: data resets every night at 03:00 UTC."
- [x] README lists the demo attendee login

## Blocked by

- Blocked by `issues/004-deploy-pipeline.md`
- Blocked by `issues/014-cancel-booking-and-rebook.md`

## User stories addressed

- User story 9
- User story 10
- User story 51

## Notes

- Done: `api/src/seed.ts` (`seedDemo`, `resetDemo`), CLIs `npm run seed -w api`
  and `npm run reset-demo -w api`, `.github/workflows/nightly-reset.yml`
  (03:00 UTC + manual run; migrate, then reset; shares the `deploy-main`
  concurrency group), the banner in `web/src/App.tsx`, README "Try the demo"
  and "Demo data".
- Tests: `api/src/seed.test.ts` (9) and `api/src/cli/seed.test.ts` (4,
  spawned processes against a throwaway database).
- The workflow can only be proven on GitHub after merging to `main`
  (scheduled workflows run from the default branch only); see
  docs/todo-for-aly.md. The criterion is ticked for the code; the first real
  run is Aly's check.
- Not done on purpose: the reset doesn't bump the Redis list cache version
  (no new `REDIS_URL` secret for the workflow); pages may be up to 30 s stale
  right after 03:00 UTC.
