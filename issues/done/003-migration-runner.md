## Parent PRD

`docs/prd.md`

## Type

HITL

## What to build

The hand-written, forward-only migration runner (PRD "Deep modules" #1, design doc "Deployment and migrations"). Numbered `.sql` files run in order, each in its own transaction, recorded in `schema_migrations`, under `pg_advisory_lock` held on one dedicated connection. Tests build their schema with this runner, and get helpers to reset data between tests.

## Acceptance criteria

- [x] `npm run migrate` (in `api`) applies pending migrations against `DATABASE_URL` and is a no-op when nothing is pending
- [x] Each migration file runs in its own transaction; a failing file rolls back and stops the run with a clear error
- [x] The advisory lock is taken and released on one checked-out client, not via `pool.query`
- [x] Test setup builds the test database schema by running the real runner
- [x] Test helpers: truncate all data tables (`RESTART IDENTITY CASCADE`) and `FLUSHDB`, used before each test
- [x] Integration tests: applies files once, skips already-applied files, a failing file rolls back
- [x] The backward-compatibility rule (expand/contract) is noted in the README's migrations section

## Blocked by

- Blocked by `issues/002-test-harness-and-ci.md`

## User stories addressed

- User story 49

## Notes

Done on branch `build-all`. Test helpers (`resetData`) exist and are used by
every integration test file from issue 005 on (there are no data tables
before that). See docs/build-log.md.
