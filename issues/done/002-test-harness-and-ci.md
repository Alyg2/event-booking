## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

Make tests safe and automatic. Tests run against a separate test database and Redis database index 1, so `npm run test` never touches dev data, and GitHub Actions runs typecheck and tests on every push with Postgres and Redis service containers. See PRD "Testing Decisions".

## Acceptance criteria

- [x] Tests use their own database (e.g. `event_booking_test`) and Redis index 1, configured in one place
- [x] Vitest runs test files one at a time (`fileParallelism: false`)
- [x] GitHub Actions workflow runs `npm run typecheck` and `npm run test` on every push, using Postgres and Redis service containers with the same major versions as docker-compose
- [x] The workflow is green on the current code
- [x] README explains how to run the tests locally

## Blocked by

- Blocked by `issues/001-api-and-web-skeleton.md`

## User stories addressed

- User story 49

## Notes

Done (branch `002-test-harness`, commits `aa84087` and `4fd6d38`; 36 api + 5 web tests passing, typecheck clean):

- `api/src/testing/config.ts` is the one place for test targets:
  `TEST_DATABASE_URL` (default `.../event_booking_test`) and `TEST_REDIS_URL`
  (default `redis://localhost:6379/1`), overridable by environment variables.
  `assertTestTargets` refuses any database not ending in `_test` and Redis
  database 0.
- `api/src/testing/global-setup.ts` (Vitest global setup) runs the guard, then
  creates `event_booking_test` via the built-in `postgres` database if it's
  missing. Safe to run repeatedly.
- `api/vitest.config.ts` registers the global setup and sets
  `fileParallelism: false`.
- `api/src/testing/targets.test.ts` checks with the servers themselves that
  tests run against `event_booking_test` and Redis database 1.
- `health.test.ts` uses the shared test config.

Left to do:

- Step 3: the GitHub Actions workflow (`.github/workflows/`) that runs
  `npm run typecheck` and `npm run test` on every push, with Postgres 17 and
  Redis 7 service containers (same major versions as `docker-compose.yml`).
  The defaults in `api/src/testing/config.ts` already match a service
  container on localhost with user/password/db `event_booking`, so no test
  environment variables should be needed; the global setup creates the test
  database. Use `npm ci`.
- Confirm the workflow is green on GitHub after pushing.
- README: update "Tests and type checks" (tests use the separate
  `event_booking_test` database and Redis database 1, created automatically;
  CI runs both checks on every push).

Update (workflow and README done): `.github/workflows/ci.yml` runs `npm ci`,
`npm run typecheck` and `npm run test` on every push with Postgres 17 and
Redis 7 service containers. README "Tests and type checks" is updated.
Typecheck and tests pass locally. Still open: the workflow has never run on
GitHub. Push the branch, confirm it is green, then tick the "green on the
current code" box and move this issue to `issues/done/`.

Closed: CI run #1 on GitHub is green for commit `8cffebe`. All acceptance
criteria met.
