## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

Make tests safe and automatic. Tests run against a separate test database and Redis database index 1, so `npm run test` never touches dev data, and GitHub Actions runs typecheck and tests on every push with Postgres and Redis service containers. See PRD "Testing Decisions".

## Acceptance criteria

- [ ] Tests use their own database (e.g. `event_booking_test`) and Redis index 1, configured in one place
- [ ] Vitest runs test files one at a time (`fileParallelism: false`)
- [ ] GitHub Actions workflow runs `npm run typecheck` and `npm run test` on every push, using Postgres and Redis service containers with the same major versions as docker-compose
- [ ] The workflow is green on the current code
- [ ] README explains how to run the tests locally

## Blocked by

- Blocked by `issues/001-api-and-web-skeleton.md`

## User stories addressed

- User story 49
