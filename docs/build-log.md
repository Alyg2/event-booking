# Build log

One entry per issue, written for someone coming back to the code rusty.
Each entry has: what was built (file by file, and why), the system design
concepts with a concrete example, lines you can use in an interview, and
explain-back questions with short answers.

Issues 003 onward were built on the `build-all` branch without hands-on
sessions (a change of plan from CLAUDE.md, at Aly's request). This log is the
substitute: read an entry, then answer its questions without looking.

---

## 003 Migration runner

### What was built

- `api/src/migrate.ts`: the runner. `migrate(databaseUrl, folder)` opens
  **one** `pg.Client`, takes `pg_advisory_lock(727001)`, creates
  `schema_migrations` if missing, reads which files are recorded, then for
  each new `.sql` file (sorted by name) runs `BEGIN` → file SQL → `INSERT INTO
  schema_migrations` → `COMMIT`. On error: `ROLLBACK`, then throw
  `Migration <file> failed: <reason>` (original error kept as `cause`), which
  stops the run. The lock is released in `finally`, and the connection is
  closed in an outer `finally`. `MIGRATIONS_DIR` points at `api/migrations`
  relative to the source file, so it works from `src/` and from compiled
  `dist/`.
- `api/src/cli/migrate.ts`: `npm run migrate -w api`. Reads `DATABASE_URL`
  (from `.env` locally via `--env-file-if-exists`, from the environment in
  CI). Logs each applied file, or "no pending migrations". Exits 1 on failure
  so CI stops. An optional argument picks another folder (used by tests).
- `api/migrations/README.md`: the naming rule (the folder is otherwise empty
  until issue 005 adds the first table).
- `api/src/testing/databases.ts`: `recreateDatabase(name)` and
  `dropDatabase(name)` for throwaway test databases. Both connect to the
  built-in `postgres` database (you can't create or drop the database you're
  connected to), refuse names not ending in `_test`, quote names with
  `escapeIdentifier`, and drop `WITH (FORCE)` so a leftover connection can't
  block it.
- `api/src/testing/global-setup.ts`: now drops and recreates
  `event_booking_test` on every run and builds it with the real runner and
  real files. (Before, it only created the database if it was missing.)
- `api/src/truncate.ts`: `truncateDataTables(db)`: one `TRUNCATE … RESTART
  IDENTITY CASCADE` over every table except `schema_migrations`, with the
  table list read from `pg_tables`. Shared by tests and (issue 020) the
  nightly reset.
- `api/src/testing/reset.ts`: `resetData(db, redis)` = truncate + `FLUSHDB`.
  Every integration test file from issue 005 on calls it in `beforeEach`.
- Tests: `migrate.test.ts` (8 tests, each on a fresh throwaway database:
  order, skip applied, new file later, broken file rolls back, fixed file
  reapplies, five concurrent runners, lock released after failure, record
  failure rolls back the file), `cli/migrate.test.ts` (real process: applies
  then no-op; failing file exits 1 naming it; missing `DATABASE_URL` exits 1),
  `testing/reset.test.ts`.
- README: a "Migrations" section with the expand/contract rule.

### Concepts, with examples

- **Versioned schema migrations.** The schema is code: numbered files in git.
  `schema_migrations` is the database's record of what it has. Example: your
  laptop has 0001–0004, production has 0001–0003; running the runner on
  production applies only 0004.
- **Idempotency.** Running it twice = running it once. That's why CI can run
  it on every deploy without thinking.
- **Atomicity (ACID "A").** Each file and its record commit together.
  Example the tests proved: without `BEGIN`, a file whose SQL succeeded but
  whose record failed left an "orphan" row behind. Postgres also lets you
  run `CREATE TABLE` inside a transaction (transactional DDL); MySQL can't.
- **A hidden Postgres rule the tests uncovered.** Several statements sent as
  one string already run as one implicit transaction. So "a broken file rolls
  back" passed even before `BEGIN` was added; only "the record failed" needed
  the explicit transaction.
- **Advisory lock (a mutex in the database).** `pg_advisory_lock(n)` is a
  lock on a number you choose. It doesn't lock any table. Every runner asks
  for the same number, so they queue. Example: five runners started at once
  without the lock crashed (`duplicate key … pg_type_typname_nsp_index`,
  i.e. two `CREATE TABLE` at once); with it, each file ran exactly once.
- **Session-scoped locks need one connection.** The lock belongs to the
  connection that took it. With a pool, `pool.query(lock)` and
  `pool.query(unlock)` can land on different connections. The lock would
  then never be released, or the work would run unprotected. One `pg.Client`
  = one connection. If the process crashes, Postgres releases the lock when
  the connection drops.
- **Forward-only + expand/contract.** No down migrations. A rename becomes:
  release 1 adds the new column (old code still works); release 2 switches
  the code; release 3 drops the old column. A failed deploy is then "stale",
  not "broken".
- **Test isolation.** Runner tests use their own throwaway database, so fake
  migrations never mix with the real `schema_migrations`. Integration tests
  start from empty tables (`TRUNCATE … RESTART IDENTITY`) and an empty Redis.

### Interview lines

- "Migrations are hand-written: about 60 lines. Each file runs in a
  transaction with its bookkeeping row, and the whole run holds a Postgres
  advisory lock on one dedicated connection, so concurrent deploys can't
  double-apply."
- "I hold the lock on a single client, not the pool, because advisory locks
  are session-scoped."
- "Migrations are forward-only and must be backward compatible with the
  running code: expand/contract for renames and drops."
- "The test database is rebuilt from the migration files on every test run,
  so the tests also prove the migrations apply from scratch."

### Explain-back questions

1. Why must the `schema_migrations` insert be in the same transaction as the
   file? *Otherwise a file can be applied but unrecorded; the next run
   re-applies it and crashes, or double-inserts data.*
2. Why did the "broken file rolls back" test pass before `BEGIN` existed?
   *Postgres runs a multi-statement simple query as one implicit
   transaction. The explicit transaction is what joins the file to its
   record.*
3. Why does the run stop at the first failing file instead of skipping it?
   *Later files may depend on it, and skipping would leave a schema nobody
   has tested.*
4. Why `pg.Client` instead of `pg.Pool` for the lock? *Advisory locks belong
   to a session. Pool queries can use different connections, so lock and
   unlock could land on different sessions.*
5. What happens to the lock if the process crashes mid-run? *The connection
   closes and Postgres releases all of that session's advisory locks.*
6. Why read `schema_migrations` *after* taking the lock? *Otherwise two
   runners both read "0002 pending" before either applies it.*
7. Why does the global test setup recreate the test database every run?
   *So the schema always matches the files exactly, and the run proves the
   migrations apply from scratch.*
8. What is expand/contract, and why do we need it? *Change the schema in
   backward-compatible steps (add, migrate code, later drop), because
   migrations run before the new code is live.*
