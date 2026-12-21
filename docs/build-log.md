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

---

## 004 Deploy pipeline

### What was built

- `Dockerfile`: two stages, both `node:22-slim` (Debian, so bcrypt's native
  module builds and runs cleanly; Alpine uses a different C library).
  - Stage 1 (`build`) copies only the `package.json` files and the lockfile,
    runs `npm ci`, then copies the source and runs `npm run build -w web`
    (Vite → `web/dist`) and `npm run build -w api` (tsc → `api/dist`).
  - Stage 2 (the image that runs) installs production dependencies only
    (`npm ci --omit=dev -w api`), copies `api/dist`, `api/migrations` and
    `web/dist` from stage 1, sets `NODE_ENV=production` and
    `WEB_DIST_DIR=/app/web/dist`, switches to `USER node`, and runs
    `node dist/index.js`. No TypeScript, no Vite, no tests inside.
- `.dockerignore`: keeps `node_modules`, `dist`, `.git` and every `.env*`
  (except `.env.example`) out of the build context, so a secret can never be
  copied into an image layer by accident.
- `api/tsconfig.build.json` + scripts `build` / `start` in
  `api/package.json`: compile `src/` to `dist/`, leaving out `*.test.ts` and
  `src/testing`. The compiled migration CLI is `node dist/cli/migrate.js`.
- `api/src/config.ts`: optional `WEB_DIST_DIR`. `api/src/index.ts` passes it
  and `TRUST_PROXY_HOPS` to `createApp`.
- `api/src/app.ts`: `app.set("trust proxy", trustProxyHops)` (default 0).
  Before this issue the variable was validated but never used. Tests in
  `app.test.ts`: by default a client-sent `X-Forwarded-For` is ignored; with
  1 hop, `req.ip` is the entry the proxy appended. (Serving `web/dist` with
  an SPA fallback already existed from issue 002.)
- `.github/workflows/ci.yml`: the `check` job is unchanged (every push). New
  `image` job: `docker build` on every push. New `deploy` job: only for pushes
  to `main`, `needs: [check, image]`, `concurrency: deploy-main`, then
  migrate Neon → trigger Render's deploy hook → wait for the deploy.
- `scripts/wait-for-render-deploy.sh`: polls
  `GET /v1/services/{service}/deploys/{deploy}` every 10 s; exits 0 on `live`,
  1 on `build_failed` / `update_failed` / `canceled` / `deactivated` /
  `pre_deploy_failed` or after 15 minutes. A failed HTTP request is retried,
  not treated as a failed deploy.
- `README.md`: "Production and deploy" (pipeline, cold start, env vars, run
  the image locally). `docs/todo-for-aly.md`: account and secret setup.

### Concepts, with examples

- **Multi-stage build.** Stage 1 has everything needed to *build* (TypeScript,
  Vite, dev dependencies); stage 2 copies out only the results. Example: the
  final image's `node_modules` is about 18 MB of runtime packages, with no
  compiler or test runner an attacker could use.
- **Layer caching.** Docker caches each step and reuses it while its inputs
  are unchanged. Copying `package.json` + lockfile *before* the source means
  a code-only change skips the slow `npm ci` step. Copy the source first and
  every edit would reinstall everything.
- **Immutable artifact.** The image is built once from a commit and run
  unchanged. Configuration comes from environment variables at start time,
  so the same image runs on your laptop (pointing at docker-compose) and on
  Render (pointing at Neon/Upstash). We proved that locally: same image,
  different `DATABASE_URL`.
- **Run as non-root.** `USER node` means a bug that lets someone run code in
  the container doesn't give them root inside it.
- **Migrations before deploy.** CI migrates Neon first, while the old code is
  still serving; only then does the new code start. If the migration fails,
  nothing is deployed. This is why every migration must work with the old
  code too (expand/contract, from issue 003).
- **Deploy gating and polling.** The deploy hook only *starts* a deploy and
  answers at once ("deploy dep-123 created"). CI asks Render every 10 s
  "is dep-123 live yet?" so a deploy that crashes on start turns the
  workflow red. Render keeps the old version serving when a deploy fails, so
  users see the old version, and we see red in GitHub.
- **Concurrency groups.** `concurrency: deploy-main` with
  `cancel-in-progress: false`: two quick pushes to `main` run their deploys
  one after the other. Without it, push B's migration could run while push
  A's deploy is half done, or the two deploys could finish in the wrong order.
  We don't cancel, because cancelling halfway through a migration or deploy
  leaves things in an unclear state.
- **Trust proxy hops.** On Render the request goes browser → Render proxy →
  our app, so the TCP peer is always the proxy. The proxy appends the
  address it saw to `X-Forwarded-For`. With `trust proxy = 1`, Express takes
  the rightmost entry (written by our proxy). Example: the client sends
  `X-Forwarded-For: 6.6.6.6` to fake an IP; the proxy makes it
  `6.6.6.6, 203.0.113.9`; `req.ip` is `203.0.113.9`. With `true`, Express
  would believe the leftmost `6.6.6.6`, and anyone could dodge the rate
  limiter by changing a header.
- **Secrets in environment variables.** Real values live only in Render's
  and GitHub's secret settings. GitHub masks them in logs; the workflow
  never echoes them; `.dockerignore` keeps `.env` out of images.
- **Free-tier cold starts.** Render's free service sleeps after ~15 minutes
  idle; the next request waits while the container starts (about a minute).
  Neon's free compute also suspends, adding a second or two. Fine for a
  portfolio demo, not for a paid product.
- **Graceful shutdown in containers.** A redeploy sends `SIGTERM`; our
  handler stops taking requests, finishes in-flight ones and closes Postgres
  and Redis. Checked locally with `docker stop` (logged "shutdown complete").

### Interview lines

- "One image, two stages: build with dev tools, run with production
  dependencies only, as a non-root user. The same image runs locally and in
  production; only environment variables differ."
- "On main, CI runs the tests, migrates the database, triggers the deploy,
  and then polls the deploy until it's live. A failed migration or a failed
  deploy turns the pipeline red, and the old version keeps serving."
- "Auto-deploy is off on Render, so code can't go live before its
  migrations."
- "A concurrency group serialises deploys; I don't cancel in-progress ones
  because half a migration is worse than waiting."
- "I set `trust proxy` to the exact number of hops, never `true`, so
  `X-Forwarded-For` can't be spoofed to get around rate limits."

### Explain-back questions

1. Why copy `package.json` and the lockfile before the source in the
   Dockerfile? *So Docker can reuse the cached `npm ci` layer when only code
   changed.*
2. What's in the final image, and what isn't? *Compiled JS, migrations, the
   built web app, production dependencies. No TypeScript, Vite, tests or
   `.env`.*
3. Why run migrations before deploying, not when the app starts? *A failed
   migration then stops the deploy before new code runs, and only one runner
   (CI) migrates. The old code must keep working on the new schema.*
4. Why poll Render after the deploy hook? *The hook only starts the deploy;
   without polling, CI would be green even if the new version never came up.*
5. What does `cancel-in-progress: false` protect against? *Killing a deploy
   or migration halfway when a newer push arrives.*
6. Why turn Render's auto-deploy off? *Otherwise Render would deploy every
   push to main immediately, possibly before CI has run the migrations or
   the tests.*
7. With `TRUST_PROXY_HOPS=1`, a client sends `X-Forwarded-For: 1.2.3.4`.
   What is `req.ip`? *The address Render's proxy appended (the real one),
   not `1.2.3.4`.*
8. Why does Neon need the direct connection, not the pooled one? *The
   migration runner holds a session-level advisory lock; a transaction
   pooler can move you to another server connection between statements.*
9. Why is the first request after a quiet hour slow? *Free-tier cold start:
   Render stopped the container and has to start it again.*
