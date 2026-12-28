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

---

## 005 Sign up and log in

### What was built

- `api/migrations/0001_create_users.sql`: the first real table. `id integer
  GENERATED ALWAYS AS IDENTITY` (int4, so pg hands back a JS number),
  `email`, `password_hash`, `display_name`, `created_at timestamptz DEFAULT
  now()`. Three named constraints: `users_email_key UNIQUE (email)`,
  `users_email_lowercase CHECK (email = lower(email))` (the app lowercases;
  the database makes sure it never forgets), and
  `users_display_name_length CHECK (char_length(display_name) BETWEEN 1 AND
  50)`. The unique constraint is named so the code can recognise exactly
  that violation.
- `api/src/auth/schemas.ts`: zod schemas. Signup: email trimmed +
  lowercased, then checked as an email (max 254); password 8 characters to
  **72 bytes**; display name trimmed, 1–50. Login: email trimmed +
  lowercased but *not* format-checked (any odd email just fails like an
  unknown one), password 1 to 72 bytes.
- `api/src/auth/tokens.ts`: `signAccessToken(secret, userId, now)` and
  `verifyAccessToken(secret, token, now)` with `jose`. Header `{ alg: HS256,
  typ: JWT }`, claims `sub` (user id as a string), `iat`, `exp = iat + 900`.
  Verify passes `algorithms: ["HS256"]` and `currentDate: now`, and returns
  the user id or `null` for anything wrong (bad signature, expired, other
  algorithm, `alg: none`, garbage, a `sub` that isn't a positive integer).
- `api/src/auth/service.ts`: the auth deep module (PRD #2).
  `createAuthService({ db, jwtSecret, bcryptCost, now, hasher? })` returns
  `signUp`, `logIn`, `verifyAccessToken`, `getUser`. It also exports the
  `User` type, `USER_COLUMNS` (the only columns any user query selects, so
  `password_hash` can't slip into a response) and `toUser(row)`.
  - `signUp` hashes, then `INSERT … RETURNING`. It does not check "is the
    email taken?" first; it lets the unique constraint decide and maps
    `23505` on `users_email_key` to `409 EMAIL_TAKEN`.
  - `logIn` selects by email, then always runs **one** `compare`: against
    the user's hash, or against a dummy hash made at startup with the same
    cost. Both failures throw the same `401 INVALID_CREDENTIALS`.
  - `hasher` is bcrypt by default; tests pass a wrapper that records every
    `compare` call, which is how we prove the dummy compare happens.
- `api/src/auth/middleware.ts`: `requireAuth(auth)` reads `Authorization:
  Bearer <token>`, verifies it, and sets `req.userId` (typed via a small
  `declare global` on Express's `Request`, no `any`). Anything wrong is `401
  UNAUTHENTICATED`. `userIdOf(req)` reads it in a handler and throws (a 500)
  if a route forgot `requireAuth`, so a mistake fails loudly instead of
  making a route public.
- `api/src/auth/routes.ts`: `POST /v1/auth/signup` (201, `Location:
  /v1/me`, `{ user, accessToken }`), `POST /v1/auth/login` (200),
  `GET /v1/me` (401 too if the token is valid but the user no longer
  exists, e.g. after the nightly reset).
- `api/src/validation.ts`: `parse(schema, input)` returns the typed value
  or throws `400 VALIDATION_FAILED` with a message like `"email: Invalid
  email address; password: Must be at least 8 characters"`. It names
  fields, never values. Called inside handlers (Express 5's `req.query` is
  read-only, so middleware can't replace it with the parsed version).
- `api/src/pg-errors.ts`: `isUniqueViolation(err, constraint)`: true only
  for SQLSTATE `23505` *on that constraint*. Later issues add `23514`
  (`SEATS_BELOW_BOOKED`) next to it.
- `api/src/app.ts` / `index.ts`: `createApp` now takes `jwtSecret`
  (required), `bcryptCost` (default 10) and `now` (default real clock),
  builds the auth service and mounts the router. `index.ts` passes
  `config.JWT_SECRET`. Existing tests now pass `TEST_JWT_SECRET`.
- `api/src/testing/app.ts`: the shared integration-test helper.
  `useTestApp()` builds a real app on the test database + Redis db 1 with a
  capturing logger (`logs`), registers `beforeEach` (reset data, clear logs,
  reset the clock) and `afterAll` (close connections), and returns
  `{ app, db, redis, logs, createUser, setNow }`. `createUser()` inserts a
  user directly (one cached cost-4 hash of `TEST_PASSWORD`) and signs a
  token, so a test that needs 20 logged-in users doesn't do 20 signups.
  `setNow(date)` moves the app's clock (e.g. 16 minutes ahead to expire a
  token).
- Tests: `tokens.test.ts` (expiry with the clock, `none`, HS512, tampered,
  wrong secret), `schemas.test.ts` (72 bytes, emoji, trimming),
  `service.test.ts` (dummy compare, cost in the hash, same error),
  `routes.test.ts` (endpoints, 401 cases, logs contain no password/token),
  `logs-on-failure.test.ts` (database down: the 500's log line has no
  password), `validation.test.ts`, `pg-errors.test.ts`.
- Web:
  - `web/src/router.ts`: `matchPath("/events/:id", "/events/42")` →
    `{ id: "42" }`; `matchRoute(path)` → `home` | `login` | `notFound`;
    `isPlainLeftClick(event)`; `navigate(path)` (pushState + our own
    `app:navigate` event); `onPathChange(listener)` (popstate + ours).
  - `web/src/Link.tsx`: `<Link to>` renders a real `<a href>`, and on a plain
    left click calls `preventDefault` + `navigate`. `usePath()` re-renders on
    navigation and on back/forward.
  - `web/src/api.ts`: `apiRequest(path, { method, body })` sends JSON, adds
    `Authorization: Bearer` when a token is held, and returns `{ ok: true,
    data }` or `{ ok: false, code, message }` (never throws). The token is a
    module-level variable (`setAccessToken`, `getAccessToken`).
  - `web/src/auth.ts`: `signUp` and `logIn` store the token and return the user.
  - `web/src/pages/LoginPage.tsx` (log-in and sign-up forms, API message
    shown on failure), `HomePage.tsx` (the old health line, as a
    placeholder for the event list), `NotFoundPage.tsx`, `App.tsx` (header
    with "Logged in as <name>" or a Log in link), `styles.css`.

### Concepts, with examples

- **Password hashing with bcrypt.** We never store the password, only
  `bcrypt(password)`, e.g. `$2b$10$N9qo8uLOickgx2ZMRZoMye…`. That string
  holds the algorithm (`2b`), the **cost** (`10`), a random 16-byte **salt**
  and the hash. The salt means two users with the password "hunter22" get
  different hashes, so an attacker with the table can't use a precomputed
  table or crack both at once. The cost means 2^10 rounds; each +1 doubles
  the time (cost 10 ≈ 60 ms, cost 4 ≈ 1 ms, which is why tests use 4). Slow on
  purpose: one login can wait 60 ms, an attacker trying a billion guesses
  can't.
- **bcrypt's 72-byte limit.** bcrypt ignores everything after byte 72. If we
  allowed 100-byte passwords, "<72 bytes>A" and "<72 bytes>B" would be the
  same password. So signup rejects more than 72 **bytes** (not characters:
  "😀" is 4 bytes, so 24 emoji are 96 bytes and are rejected).
- **Timing attacks and the dummy hash.** If an unknown email returned at
  once (no bcrypt) and a wrong password took 60 ms, an attacker could time
  responses and learn which emails have accounts. So for an unknown email
  we still run `bcrypt.compare(password, dummyHash)`, where `dummyHash` is a
  real hash with the same cost. Both paths do one DB query and one compare.
  The test checks exactly that: one compare call, against a `$2b$04$…` hash.
- **User enumeration.** Learning "this email has an account" from the app.
  Login avoids it with one message for both cases ("Email or password is
  incorrect") and the dummy hash. Signup's `409 EMAIL_TAKEN` *does* reveal
  it: an accepted limitation in the PRD (a user must be told to log in
  instead); sign-up rate limiting (issue 007) slows anyone scanning with it.
- **JWT structure.** Three base64url parts joined by dots:
  `header.payload.signature`. Ours decodes to header `{"alg":"HS256",
  "typ":"JWT"}` and payload `{"sub":"42","iat":1797847200,"exp":1797848100}`.
  The signature is HMAC-SHA256 of the first two parts with `JWT_SECRET`.
  Anyone can *read* a JWT (it is encoded, not encrypted), so we put nothing
  secret in it, only the user id. Nobody without the secret can *change* it:
  edit `sub` to `"1"` and the signature no longer matches (tested).
- **Why the algorithm is pinned.** The header says which algorithm to use,
  and the header comes from the attacker. Classic attacks: send
  `"alg":"none"` with no signature and hope the library accepts it, or (with
  public-key setups) switch RS256 to HS256 so the public key is used as an
  HMAC secret ("algorithm confusion"). `algorithms: ["HS256"]` means: we
  decide the algorithm, not the token. Tests send an unsigned `none` token
  and an HS512 token; both are rejected.
- **Short-lived stateless access tokens vs. server-side sessions.** A
  session is a random id; the server looks it up in a table on every
  request and can delete it to log you out. A JWT is checked with maths
  only (no database), which is fast and works on any instance, but it can't
  be revoked: it is valid until `exp`. So we keep it short (15 minutes) and
  pair it with a revocable refresh token stored in the database (issue
  006). Example: a stolen access token works for at most 15 minutes.
- **Injectable clock.** Expiry depends on "now". Rather than sleeping 15
  minutes in a test, the service takes `now()`, passed to jose as
  `currentDate`. The test signs at 10:00 and verifies at 10:14:59 (valid)
  and 10:15:01 (expired).
- **Why the token is kept in memory.** `localStorage` is readable by any
  JavaScript on the page and lasts forever. One XSS bug (say, an event
  description rendered as HTML) and a script can send every visitor's token
  to an attacker. A module variable can still be used by injected script
  while the page is open, but can't be read after the tab closes and isn't
  sitting on disk. The refresh token will be an `HttpOnly` cookie, which
  JavaScript can't read at all. Cost: reloading the page logs you out until
  issue 006 restores the session from that cookie.
- **Authentication vs. authorization.** Authentication = who are you
  (`requireAuth` checks the token and sets `req.userId`). Authorization =
  may *you* do *this* (e.g. "is this event yours?"), checked in each handler
  in later issues. There are no roles; authorization is ownership.
- **401 vs. 403.** 401 "Unauthorized" really means *unauthenticated*: no
  token, a bad one or an expired one; the fix is to log in (again). 403
  means "I know who you are, and you may not", e.g. editing someone else's
  event. Exception (from CLAUDE.md): return 404 instead of 403 when a 403
  would reveal that the thing exists, like someone else's booking.
- **Let the constraint decide (no check-then-insert).** "SELECT the email;
  if none, INSERT" has a race: two signups with the same email both see
  none and both insert. The `UNIQUE` constraint can't be raced; we catch
  its error (`23505` on `users_email_key`) and turn it into 409. The same
  idea returns in bookings (`ALREADY_BOOKED`).
- **Client-side routing with pushState.** `history.pushState(null, "",
  "/login")` changes the URL bar without loading a page, but tells nobody,
  so `navigate` also fires an `app:navigate` event that `usePath()` listens
  to. The back button fires `popstate`, handled by the same listener. Links
  are real `<a href="/login">`, so Ctrl-click opens a new tab and the link
  works even if JavaScript fails; only a plain left click is intercepted. A
  refresh on `/login` asks the server, and the SPA fallback (issue 002)
  returns `index.html`, which then matches `/login` itself.

### Interview lines

- "Passwords are bcrypt-hashed with a per-password salt and cost 10; I
  reject passwords over 72 bytes because bcrypt silently truncates there."
- "Login gives one generic error, and for an unknown email I still run
  bcrypt against a dummy hash of the same cost, so neither the message nor
  the timing tells you whether the account exists."
- "Access tokens are 15-minute HS256 JWTs with only the user id in them.
  The verifier pins HS256, so `alg: none` or algorithm-confusion tokens are
  rejected."
- "Expiry is tested with an injected clock instead of sleeping."
- "The access token lives in a JavaScript variable, never localStorage, to
  limit what an XSS bug can steal; the refresh token will be an HttpOnly
  cookie."
- "Duplicate emails are caught by the unique constraint, not a pre-check, so
  two simultaneous signups can't both succeed."
- "Authentication is middleware; authorization is ownership checked in each
  handler. 401 means log in, 403 means you're not allowed."

### Explain-back questions

1. What's inside a bcrypt hash string? *Algorithm version, cost factor,
   salt and the hash itself, so compare needs nothing else.*
2. Why does a salt matter? *Same password, different hashes: no
   precomputed tables, and each password has to be cracked separately.*
3. Why reject passwords over 72 bytes instead of allowing them? *bcrypt
   ignores bytes after 72, so two different long passwords would both work.*
4. Why compare against a dummy hash for an unknown email? *So an unknown
   email takes as long as a wrong password; otherwise response time reveals
   which emails exist.*
5. Why must the dummy hash have the same cost as real ones? *A cheaper hash
   would be faster to compare, and the timing difference would come back.*
6. Can a user read their own JWT? Change it? *Read: yes, it's only base64url.
   Change: no, the signature would no longer match without the secret.*
7. What does `algorithms: ["HS256"]` protect against? *Tokens that choose
   their own algorithm, e.g. `alg: none` (no signature) or algorithm
   confusion.*
8. Why are access tokens only 15 minutes? *They can't be revoked (no server
   state), so a short life limits the damage of a stolen one.*
9. Why not keep the token in localStorage? *Any script on the page, including
   one injected through XSS, can read it, and it persists.*
10. A request has a valid token but the user was deleted. What does `/v1/me`
    return? *401: the token no longer identifies anyone.*
11. 401 or 403 for editing someone else's event? *403: you are logged in
    (authenticated) but not allowed (not the owner).*
12. Why not `SELECT` first to check if an email is taken? *Two requests can
    both pass the check and both insert; the unique constraint can't be raced.*
13. Why does `<Link>` render a real `<a href>`? *New tab, copy link and
    middle-click keep working; we only intercept a plain left click.*
14. What makes the back button work without a router library? *pushState
    adds history entries; the browser fires `popstate` on back, and we
    re-render from `window.location.pathname`.*

## 006 Refresh tokens

### What was built

- `api/migrations/0002_create_refresh_tokens.sql`: the `refresh_tokens`
  table. `id`, `user_id` (FK to `users`, `ON DELETE CASCADE`), `family_id
  uuid DEFAULT gen_random_uuid()`, `token_hash` (named unique constraint),
  `expires_at`, `revoked_at`, `revoked_reason` (CHECK: `rotated`, `logout`,
  `reuse_detected`), `created_at`. A second CHECK says `revoked_at` and
  `revoked_reason` are either both set or both empty. An index on
  `family_id`, because reuse detection updates "every token in this family".
- `api/src/auth/refresh-tokens.ts`: `newRefreshToken()` returns `{ token,
  hash }`: 32 random bytes (`crypto.randomBytes`) as base64url (43
  characters), and its SHA-256 in hex. `hashRefreshToken(token)`.
  `REFRESH_TOKEN_TTL_SECONDS` = 7 days.
- `api/src/auth/cookies.ts`: `setRefreshCookie(res, token)` (HttpOnly,
  Secure, SameSite=Strict, Path=/v1/auth, Max-Age 7 days, using Express 5's
  built-in `res.cookie`), `clearRefreshCookie(res)` (same flags, expiry in
  1970), and `readCookie(header, name)`: ten lines that read one cookie
  out of a `Cookie: a=1; b=2` header. That's the part of cookie-parser we
  need, so no dependency.
- `api/src/transaction.ts`: `withTransaction(pool, work)`: takes one
  client from the pool, `BEGIN`, runs `work(client)`, `COMMIT`; on any
  error `ROLLBACK` and rethrow; always releases the client. Booking (issue
  012) will use it too. Tested: commit, rollback, and no leaked connection
  (a pool of size 1 still works after both).
- `api/src/auth/service.ts`:
  - `signUp` and `logIn` now also return a `refreshToken`: a new row with a
    new family (`COALESCE($2::uuid, gen_random_uuid())`, `$2` null) and
    `expires_at = now() + 7 days` on the database clock.
  - `refresh(token)`, all inside one transaction:
    1. `UPDATE refresh_tokens SET revoked_at = now(), revoked_reason =
       'rotated' WHERE token_hash = $1 AND revoked_at IS NULL AND
       expires_at > now() RETURNING user_id, family_id`. One row back = it
       was live; insert its successor with the same `family_id`, return a
       new access token and the new refresh token.
    2. Zero rows: `SELECT` the row to learn why. Not found or expired →
       `null` (401). Revoked as `rotated` less than 10 s ago (`revoked_at >
       now() - 10 seconds`, database clock) → a new access token, but
       `refreshToken: null` (no new cookie, no new row).
    3. Anything else (rotated longer ago, logged out, already
       reuse-detected) → `UPDATE … SET revoked_reason = 'reuse_detected'
       WHERE family_id = $1 AND revoked_at IS NULL` → `null` (401).
  - `logOut(token)`: revokes it as `logout` if it is still live; does
    nothing otherwise (an already-revoked row keeps its first reason).
- `api/src/auth/routes.ts`: signup/login put the refresh token in the
  cookie and the rest (`{ user, accessToken }`) in the body (the token is
  never in JSON). `POST /v1/auth/refresh`: reads the cookie; on success
  sets the rotated cookie (unless it was a grace-window answer) and returns
  `{ accessToken }`; on failure clears the cookie and returns `401
  UNAUTHENTICATED` "Missing, invalid or expired refresh token". `POST
  /v1/auth/logout`: revoke, clear, `204`, always.
- Tests: `refresh.test.ts` (16 tests: cookie flags, hash-only storage,
  7-day lifetime, families per login, rotation chain, grace window,
  reuse after the window revokes the family (and only that family),
  logged-out and expired and unknown tokens, two simultaneous refreshes,
  logout), `cookies.test.ts`, `refresh-tokens.test.ts`,
  `transaction.test.ts`. The grace-window tests write `revoked_at = now() -
  interval '11 seconds'` instead of sleeping. Supertest doesn't keep
  cookies here (the Secure flag stops a cookie jar resending them over
  http), so tests read `Set-Cookie` and send `Cookie` themselves.
  I checked that the concurrency test can fail: with `AND revoked_at IS
  NULL` removed from the UPDATE, both requests rotate and it goes red.
- Web:
  - `web/src/api.ts`: `refreshAccessToken()`: `POST /v1/auth/refresh`,
    store the new access token (or forget it if refused; keep it on a
    network error). It is **single-flight**: while one refresh is running,
    every caller gets the same promise. `apiRequest` now, on a 401 for a
    request that was sent with a token and isn't under `/v1/auth/`,
    refreshes once and retries once. If the token already changed while
    the request was out (someone else refreshed), it just retries.
  - `web/src/auth.ts`: `restoreSession()` (refresh, then `GET /v1/me`;
    `null` if no session) and `logOut()` (`POST /v1/auth/logout`, then
    forget the token whatever happened).
  - `web/src/App.tsx`: calls `restoreSession` once on load (the header
    shows neither "Log in" nor the name until it answers, to avoid a
    flash); a **Log out** button next to "Logged in as …".
  - Tests with a fake `fetch`: retry with the new token, one refresh for
    two simultaneous 401s, failed refresh returns the 401 without retrying,
    retry only once, no refresh on `/v1/auth/*` or without a token,
    restore and log out.

### Concepts, with examples

- **Access token vs. refresh token.** The access token (JWT, 15 min) is
  sent on every API call and checked with maths only, so it can't be
  revoked. The refresh token (7 days) is sent to one endpoint only, is
  checked against the database, and *can* be revoked. Example: you log in
  Monday 09:00. At 09:15 the access token expires; the app quietly calls
  refresh and gets a new one. You close the laptop; on Wednesday you open
  the tab and the cookie still restores your session. If you log out, the
  refresh token row is revoked and that's it.
- **Opaque token vs. JWT.** A JWT carries data (`sub: 42`) and a
  signature; anyone can read it, the server verifies it without a lookup.
  An opaque token is just random bytes (`q3J9…`, 43 characters) meaning
  nothing without the database row it points to. For refresh tokens we
  *want* the lookup: it is where revocation and rotation happen.
- **Store only a hash.** If someone copies the `refresh_tokens` table (a
  leaked backup, a SQL injection elsewhere), raw tokens would let them log
  in as everyone. With only `sha256(token)` stored they have nothing usable:
  you can't turn a hash back into the token. Why SHA-256 and not bcrypt?
  bcrypt is slow to stop guessing of *weak passwords*; a 256-bit random
  token can't be guessed anyway, and a fast hash lets us look rows up by
  hash with a unique index.
- **Cookie flags.**
  - `HttpOnly`: `document.cookie` can't see it. An XSS script can still
    *make* requests from the page while it runs, but can't copy the token
    and use it from elsewhere later.
  - `Secure`: only sent over HTTPS, so nobody on café Wi-Fi sees it.
    Browsers treat `http://localhost` as secure, so local dev still works.
  - `SameSite=Strict`: the browser never attaches it to a request started
    by another site. Example CSRF attack: `evil.com` has a hidden form that
    POSTs to our `/v1/auth/refresh`; with Strict the cookie isn't sent, so
    it gets a 401. (It couldn't read our response anyway, but Strict also
    protects logout and anything we add later.)
  - `Path=/v1/auth`: sent only to the auth endpoints, not with every
    `/v1/events` request, which shrinks where it can leak (logs, proxies).
- **Rotation.** Every refresh kills the token it used and issues a new one.
  So each refresh token works exactly once, and a copied token goes stale
  the next time the real owner refreshes.
- **Token families and reuse detection (theft detection).** All tokens
  descended from one login share a `family_id`. Timeline: Monday 09:00 you
  log in (token A, family F). 10:00 malware copies A. 10:05 your app
  refreshes: A is `rotated`, you get B. 10:30 the thief uses A. A was
  revoked 25 minutes ago, outside the 10 s window: someone is using a dead
  token. We can't tell whether it is you or the thief, so we revoke the
  whole family F (B too). The thief gets a 401; your next refresh with B
  also gets a 401 and you log in again (new family G). Variant: the thief
  uses A first at 10:02 (gets B'), then your app sends A at 10:05: same
  result, family revoked, thief's B' dead. Your laptop's other login (a
  different family) is untouched; tested.
- **The grace window (10 seconds).** Two tabs share one cookie. Both wake
  up after the access token expired and both send refresh with token A at
  the same moment. The first rotates A → B; without a grace window the
  second would look like theft and log you out everywhere. So reuse of a
  token rotated less than 10 s ago gets a new access token only: no new
  refresh token (the browser already has B from the first response), no
  new row. After 10 s it's treated as theft again. The trade-off: a thief
  who uses a token within 10 s of you rotating it gets one 15-minute access
  token, but can't keep the session going.
- **Conditional UPDATE for race safety.** "SELECT the token; if live,
  UPDATE it" has a gap: two requests both read "live" and both rotate (two
  new tokens, a split family). Instead the UPDATE itself carries the
  condition `WHERE … revoked_at IS NULL`. Postgres locks the row for the
  first UPDATE; the second waits, then re-checks the WHERE on the updated
  row, sees it revoked, and changes 0 rows. 0 rows → the lookup → grace
  window. The concurrency test fires both at once and checks: both 200,
  exactly one new cookie, exactly two rows.
- **Database clock for token times.** Expiry and the grace window use
  Postgres's `now()`, not the app's clock, so every API instance agrees
  (no clock skew between servers) and tests move time by writing past
  timestamps. The access-token expiry still uses the injected app clock.
- **Single-flight refresh on the client.** Page loads, access token just
  expired, three requests each get a 401. Without single-flight, three
  refreshes go out with the same cookie: one rotates, two rely on the grace
  window. That works but is wasteful, and in a slow network the later ones
  could fall outside the window and trigger reuse detection. With
  single-flight the first caller starts the refresh and stores its promise
  in `refreshInFlight`; the other two `await` that same promise; then all
  three retry with the new token. One refresh call (unit tested).
- **Retry once, never loop.** A retry after refresh can still get a 401
  (e.g. the user was deleted). We return it rather than refreshing again,
  and never refresh on `/v1/auth/*` (a 401 from login is a real answer).

### Interview lines

- "Access tokens are short-lived stateless JWTs; refresh tokens are opaque,
  stored as SHA-256 hashes, rotated on every use and grouped into families."
- "The refresh cookie is HttpOnly, Secure, SameSite=Strict and scoped to
  /v1/auth, so JavaScript can't read it, it never travels over plain HTTP,
  other sites can't trigger it, and it isn't sent on normal API calls."
- "If a rotated token is used again after a 10-second grace window, I
  assume it was stolen and revoke the whole family, which logs out both the
  thief and the victim on that device."
- "The grace window exists because two tabs can refresh with the same
  cookie at the same instant; I tested it by writing revoked_at in the past,
  not by sleeping."
- "Rotation is a conditional UPDATE with RETURNING, so the check and the
  change are one atomic statement; a concurrency test fires two refreshes
  at once and proves only one rotation happens."
- "On the client, refresh is single-flight: concurrent 401s share one
  in-flight promise, then retry once."

### Explain-back questions

1. Why two kinds of token instead of one long JWT? *A JWT can't be revoked;
   a short one limits damage, and the revocable refresh token keeps you
   logged in.*
2. What does the database store for a refresh token, and why? *Only its
   SHA-256 hash, so a leaked table can't be used to log in.*
3. Why is SHA-256 fine here when passwords need bcrypt? *The token is 256
   random bits; there's nothing to guess, so slowness buys nothing.*
4. What does HttpOnly stop, and what doesn't it stop? *Stops scripts reading
   the cookie; doesn't stop an XSS script making requests while the page is
   open.*
5. What attack does SameSite=Strict prevent? *CSRF: another site making the
   browser send our cookie.*
6. Why `Path=/v1/auth`? *The cookie only goes to the auth endpoints, not
   with every API request.*
7. A token rotated 3 s ago is sent again. What happens? *200 with a new
   access token, no new cookie, no new row.*
8. The same token 30 s later? *401, the whole family is revoked
   (`reuse_detected`), the cookie is cleared.*
9. Why revoke the whole family and not just that token? *We can't tell the
   thief from the user, and the thief may already hold a newer token in
   that family.*
10. Two refreshes with the same token arrive at once. Why can't both
    rotate? *The UPDATE's `WHERE revoked_at IS NULL`: the second waits for
    the row lock, re-checks, matches 0 rows, and falls into the grace
    window.*
11. Why compare times with Postgres's `now()`? *One clock for all
    instances, and tests can set timestamps directly.*
12. What happens to an expired refresh token? *401 and the cookie is
    cleared; it isn't treated as theft.*
13. What is single-flight refresh? *Concurrent callers share one in-flight
    refresh promise, so N 401s cause one refresh call.*
14. Why retry only once? *If the retry also fails, refreshing again won't
    help and could loop forever.*
15. How does the app know who you are after a reload? *It calls refresh
    (the browser sends the cookie), gets a new access token, then calls
    `GET /v1/me`.*

---

## 007 Rate limiter on auth

### What was built

- `api/src/rate-limit.ts`: the rate limiter, a deep module (small interface,
  the Redis details hidden inside).
  - `createLimiter(deps, { name, limit, windowSeconds })` returns
    `{ hit(key), reset(key) }`. `hit` answers `{ allowed: true }` or
    `{ allowed: false, retryAfterSeconds }`.
  - How `hit` works: the window number is `floor(now / window)`, so for a
    60 s window 12:00:00–12:00:59 is one number and 12:01:00 starts the
    next. The Redis key is `rate:<name>:<key>:<window number>`, e.g.
    `rate:login-ip:203.0.113.9:29440080`. One `MULTI` sends `INCR key` and
    `EXPIRE key <window>` together. If the count is over the limit, the
    answer is "no, retry in (window end − now) seconds", rounded up, at
    least 1. The next window is a different key, which starts at 0.
  - `deps` is `{ redis, logger, now }`. `now` is the app's injected clock
    (the same one access tokens use), so tests jump to "15 minutes later"
    with `setNow` instead of sleeping.
  - Fail open: if the `MULTI` throws (Redis down, timed out), `hit` says
    "allowed" and logs `rate limiter failing open: redis unavailable` with
    the limiter's name, at most once a minute per limiter (it remembers when
    it last warned, using the same clock).
  - `rateLimit(deps, { name, key, limit, windowSeconds })` is the
    middleware factory: one `hit(key(req))` per request; over the limit it
    sets `Retry-After` and throws `429 RATE_LIMITED`, which the one error
    handler turns into the standard error body.
  - `rateLimited(res, seconds)`: sets the header and returns that error,
    for the per-email check, which isn't a middleware.
- `api/src/auth/routes.ts`: the four limits.
  - Middleware on signup (`signup-ip`, 5 an hour), login (`login-ip`, 20 a
    minute) and refresh (`refresh-ip`, 30 a minute), keyed by `req.ip`.
  - Login per email (`login-email`, 5 failures per 15 minutes) lives inside
    the handler: parse the body (the schema trims and lowercases the email),
    `hit` the email's counter, refuse with 429 if over, then check the
    password. Wrong password: the 401 is thrown and the hit stays counted.
    Right password: `reset` the counter, then respond.
  - The email key is `sha256(email)`, so Redis never stores addresses.
- `api/src/app.ts`: passes `{ redis, logger, now }` to the auth router.
- `api/src/index.ts`: the production Redis client gets
  `enableOfflineQueue: false` (while disconnected, commands fail at once
  instead of queueing until Redis comes back) and `commandTimeout: 1000`
  (a connected but silent Redis fails after 1 s). Shutdown uses
  `quit().catch(() => disconnect())`, because `quit` is refused during an
  outage now. `/v1/health` is unaffected: it reads `redis.status`, it doesn't
  send a command.
- `api/src/testing/redis.ts`: `unavailableRedis()`, a client pointed at
  port 1 (nothing listens) with the same no-queue setting and no
  reconnecting: a Redis outage for tests.
- `api/src/testing/app.ts`: `useTestApp({ trustProxyHops, appRedis })`
  options, so a test can build the app behind "1 proxy", or with a dead
  Redis while resets still use the real one.
- `api/src/auth/logs-on-failure.test.ts`: used `new Redis({ lazyConnect:
  true })`, which is localhost Redis **database 0**. Now that login and
  signup send Redis commands, that would have written counters into your
  development Redis, so it uses `unavailableRedis()`. Its "at least 2 log
  lines" check now counts `error` lines only, because the new fail-open
  warnings would otherwise satisfy it on their own (that keeps the test as
  strict as before).
- Tests: `rate-limit.test.ts` (11: limit and Retry-After, next window,
  separate keys and names, TTL set, 10 concurrent hits with limit 3 = exactly
  3 allowed, reset, Retry-After ≥ 1, fail open, warning throttle, middleware
  429 and fail open) and `auth/rate-limits.test.ts` (13: each limit, its
  Retry-After and its next window; email normalisation; per-email
  independence; successes don't count; success resets; 15 simultaneous
  wrong passwords = 5 × 401 and 10 × 429; X-Forwarded-For with 1 hop and 0
  hops; everything still works with Redis down, one warning per limiter).
  No existing test went over a limit (the most any test does from one IP is
  4 sign-ups), so none had to change for that reason.

### Concepts, with examples

- **Rate limiting algorithms.**
  - *Fixed window* (what we use): one counter per clock window. Login per
    IP: 20 allowed between 12:00:00 and 12:00:59, the counter for 12:01
    starts at 0. One `INCR` per request, one small key per client. Cheap
    and easy to explain.
  - *Sliding window* (log or counter): looks at "the last 60 seconds" from
    now, e.g. keeps a sorted set of request times and counts those newer
    than now − 60 s. Smoother, but more memory (a log stores every
    request) or an approximation (weighting the previous window's count).
  - *Token bucket*: a bucket holds up to N tokens, refilled at a steady
    rate (e.g. 20 per minute = one every 3 s); each request takes one.
    Allows a short burst up to N, then a steady rate. Needs "read tokens,
    refill by elapsed time, take one" to be atomic, so in Redis it's a Lua
    script. The design doc's 100x upgrade.
- **The 2x boundary burst.** Fixed windows reset all at once. An attacker
  sends 20 logins at 12:00:59 (end of window A) and 20 more at 12:01:00
  (start of window B): 40 attempts in 2 seconds, twice the "20 a minute".
  Accepted here: 40 bcrypt guesses is still nothing for an attacker, and
  the per-email limit caps guesses at one account at 10 in a window
  boundary. A sliding window or token bucket removes it.
- **Atomic INCR + EXPIRE.** Two separate commands can be split: the server
  crashes, or the connection drops, after `INCR` and before `EXPIRE`. Then
  the counter has no TTL and stays in Redis forever. In designs that rely
  on the TTL to end the window (key `rate:login-email:<hash>` with no
  window number), that is a permanent lockout of that account. `MULTI`/
  `EXEC` makes Redis run both or neither, and no other client's command
  lands in between. (`INCR` alone is atomic: 10 simultaneous hits get
  1..10, never two 3s; tested.) Our keys also carry the window number, so
  even a missing TTL couldn't lock anyone out; it would only waste a few
  bytes. Belt and braces.
- **Why Redis, not a counter in memory.** With two API instances behind a
  load balancer (issue 022), an in-memory counter gives each instance its
  own 20, so an attacker gets 40 a minute, and a restart resets it. Redis is
  one shared counter all instances `INCR`. It's also fast (in-memory) and
  has TTLs built in, so old windows clean themselves up.
- **Fail open vs fail closed.** When Redis is down we must pick: allow every
  request (open) or refuse every rate-limited request (closed). Closed means
  "Redis down = nobody can log in", and an attacker who can overload Redis
  can take login down. Open means limits are off during the outage. We chose
  open: the per-IP and per-email limits stop brute force against one account
  but barely slow distributed credential stuffing anyway (see below), so
  failing open changes the risk little. The accepted risk: during an outage
  one IP can make the server do ~100 ms of bcrypt work per request without
  limit. The once-a-minute warning makes the outage visible without
  flooding the logs (1,000 requests a minute = 1 line, not 1,000).
- **Failing fast (no offline queue).** ioredis by default *queues* commands
  while disconnected and sends them after reconnecting. During an outage,
  every login would wait for Redis to come back, so "fail open" would really
  be "hang". `enableOfflineQueue: false` makes those commands fail at once,
  and `commandTimeout: 1000` covers the other case: the socket looks fine
  but Redis never answers.
- **Throttling vs locking accounts.** Locking ("5 wrong passwords and the
  account is locked until support unlocks it") is a denial-of-service tool:
  anyone who knows your email can lock you out by typing 5 wrong passwords,
  forever, on purpose. Throttling only says "not now, try again in N
  seconds", and the window always ends. Our per-email limit is a throttle:
  someone can still annoy a user for up to 15 minutes, but never lock them.
- **Brute force vs credential stuffing.** Brute force: many passwords
  against one account (`aly@example.com` with `123456`, `password`, ...).
  The per-email limit stops it: 5 guesses per 15 minutes from any number
  of IPs is 480 a day, hopeless against a decent password. Credential
  stuffing: one leaked email + password pair per account, against many
  accounts, from many IPs (a botnet). Each account sees one attempt, each
  IP a few, so neither limit triggers. The defences there are MFA,
  checking passwords against breach lists, and bot detection, out of scope
  for v1.
- **Successful logins don't count; a success resets.** The real user
  mistyping twice shouldn't use up their own allowance; and once someone
  has proven they know the password there is nothing left to guess, so the
  failure count is cleared. We count *before* checking the password and
  refund on success, rather than "check if under 5, then count after a
  failure": with check-then-count, 100 guesses sent at the same instant all
  read "0 failures so far" and all reach bcrypt. Count-first means the
  atomic `INCR` hands out 1..100 and only 1..5 get through (tested with 15).
- **X-Forwarded-For and trust proxy hops.** Behind Render's proxy, every
  request's socket address is the proxy's, so per-IP limits would lump
  all users together. The proxy appends the real client address to
  `X-Forwarded-For`. But the client can send its own header first:
  `X-Forwarded-For: 6.6.6.6`, and the proxy appends, giving
  `6.6.6.6, 203.0.113.9`. Only the rightmost entry was written by our
  proxy. `trust proxy = 1` tells Express to take exactly one entry from
  the right (`203.0.113.9`). `true` would take the leftmost, `6.6.6.6`,
  which the attacker chooses, so they could pick a new IP per request and
  never hit a limit. Locally there is no proxy, so 0: the header is ignored
  entirely (tested: changing it doesn't reset the limit).
- **Retry-After.** The HTTP header that tells a 429'd client how long to
  wait, in seconds: `Retry-After: 45`. Well-behaved clients (and our UI's
  message) can back off instead of hammering. We compute it as seconds until
  the window ends, rounded up, never 0 (an instant retry would still be in
  this window).

### Interview lines

- "Rate limiting is a fixed window in Redis: INCR and EXPIRE in one MULTI,
  keyed by limiter, client and window number, so every instance shares one
  counter and old windows expire on their own."
- "I know fixed windows allow a 2x burst at the boundary; at 20 logins a
  minute that's acceptable, and a token bucket in a Lua script is the
  upgrade."
- "The per-email limit counts failed logins and resets on success. It
  counts before the password check so a parallel burst can't race past it,
  and it throttles rather than locks, so it can't be used to lock someone
  out."
- "It fails open: Redis being down shouldn't take login down. The client
  doesn't queue commands while disconnected, so requests don't hang, and the
  warning is throttled to once a minute."
- "Client IPs come from trust proxy set to the exact number of proxies, so
  X-Forwarded-For can't be spoofed to dodge per-IP limits."
- "Per-IP and per-email limits stop brute force, not credential stuffing;
  that needs MFA and breached-password checks."

### Explain-back questions

1. What is in a rate-limit Redis key, and why the window number? *Limiter
   name, client key, window number; a new window is a new key, so the count
   restarts without deleting anything.*
2. Why send INCR and EXPIRE in one MULTI? *So there is never a counter
   without a TTL, even if something fails between them.*
3. What is the 2x boundary burst? *20 at 12:00:59 plus 20 at 12:01:00: 40
   in two seconds, because both windows allow 20.*
4. Name two other algorithms and what they fix. *Sliding window (no
   boundary burst), token bucket (bursts up to N, then a steady rate).*
5. Why are the counters in Redis and not in memory? *All instances share
   them, and they survive a restart.*
6. Redis is down. What happens to a login? *It's allowed (fail open); a
   warning is logged at most once a minute per limiter.*
7. Why `enableOfflineQueue: false`? *Otherwise ioredis queues the command
   and the request waits until Redis is back.*
8. Why not lock an account after 5 failures? *Anyone could lock any user
   out on purpose; a throttle ends with the window.*
9. Why does the per-email limit count before checking the password? *So
   simultaneous guesses can't all pass a "fewer than 5?" check; the atomic
   INCR lets only 5 through.*
10. What does a successful login do to the failure count? *Clears it.*
11. Brute force vs credential stuffing: which do our limits stop? *Brute
    force on one account; credential stuffing (one try per account, many
    IPs) mostly gets through.*
12. Why must trust proxy never be `true`? *It takes the leftmost
    X-Forwarded-For entry, which the client controls, so anyone could fake
    a new IP per request.*
13. With `TRUST_PROXY_HOPS=1` and `X-Forwarded-For: 6.6.6.6, 203.0.113.9`,
    what is `req.ip`? *203.0.113.9, the entry Render's proxy added.*
14. What does Retry-After say, and why at least 1? *Seconds until the window
    ends; 0 would invite a retry that still lands in this window.*
15. How do the tests check "15 minutes later" without waiting? *The limiter
    uses the app's injected clock; `setNow` moves it to the next window.*

## 008 Create and view event

### What was built

- `api/migrations/0003_create_events.sql`: the `events` table, with every
  column from the PRD.
  - `organizer_id` references `users` (a foreign key, FK). No `ON DELETE
    CASCADE`: deleting a user must never make their events, and everyone's
    bookings for them, silently disappear.
  - `starts_at` is `timestamptz`: an instant, stored internally in UTC.
  - `seats_booked` (default 0) is the denormalized counter of active
    bookings; `status` defaults to `scheduled`; `version` starts at 1.
    `version` is `integer`, not the PRD's `bigint`, because pg returns
    bigint as a string (same reason as the ids).
  - `details_changed_at` and `cancelled_at` are empty until issue 011.
  - Named CHECK constraints: `events_total_seats_range` (1 to 10000),
    `events_seats_booked_within_total` (0 ≤ seats_booked ≤ total_seats; issue
    011 turns its error into 409 `SEATS_BELOW_BOOKED`), `events_status_check`
    (`scheduled` or `cancelled`), `events_cancelled_consistent` (cancelled
    exactly when `cancelled_at` is set), and length checks on title (1–120),
    description (≤ 5000) and location (1–200).
  - The two list indexes from the PRD, created now with the table:
    `(starts_at, id)` for the public list and `(organizer_id, starts_at DESC,
    id)` for My events (which also serves the foreign key).
- `api/src/events/schemas.ts`: the zod schemas.
  - `createEventSchema(now)`: title, location trimmed and length-checked,
    description optional (default `''`), `startsAt` an ISO 8601 date-time
    **with** `Z` or an offset (`z.iso.datetime({ offset: true })`) that is
    after the app's clock, `totalSeats` a whole number 1–10000. It takes the
    clock as a parameter so "in the future" uses the same injected clock as
    token expiry, and tests can move it. Unknown fields (`seatsBooked`,
    `organizerId`, `status`) are dropped.
  - `eventIdSchema`: the `:id` in the URL. Digits only, no leading zero, at
    most 2,147,483,647 (the integer column's maximum). Without the upper
    bound, `/v1/events/99999999999` would make Postgres throw "out of range
    for type integer", a 500. `z.coerce.number()` was avoided because it
    accepts `" 1"`, `"1e3"` and `"0x10"`.
- `api/src/events/service.ts`: the events service (PRD deep module #4), so
  far `create` and `getOne`.
  - `PUBLIC_EVENT_SELECT` + `toPublicEvent(row)`: **the one public read
    path**. Every public read starts from this SELECT (events joined to
    users for the organizer's display name) and maps rows with this
    function. A later rule such as "hide events of banned organizers" goes
    in one spot.
  - `toPublicEvent` turns snake_case columns into the camelCase JSON the
    API speaks, computes `seatsLeft = total_seats - seats_booked`, and turns
    timestamps into ISO UTC strings. It includes `organizer: { id,
    displayName }` and never the email.
  - `create` inserts with parameters `$1..$6` and passes `startsAt` as the
    client's string, so Postgres parses the offset itself (and keeps
    microseconds). Then it reads the row back through `getOne`, so the 201
    body is byte for byte what `GET` returns. (Two queries; a CTE could do
    it in one, but this keeps one read path.)
- `api/src/events/routes.ts`: `POST /v1/events` (behind `requireAuth`; the
  organizer is the token's user, never a body field; 201 + `Location:
  /v1/events/:id`) and `GET /v1/events/:id` (public; 404 `EVENT_NOT_FOUND`).
- `api/src/app.ts`: builds the events service and mounts the router.
- `web/src/events.ts`: the `PublicEvent` type, `getEvent` and `createEvent`
  (through the existing API client), `localInputToIso` (turns the
  `datetime-local` input's "2027-01-15T19:30" into a UTC instant, reading it
  as the browser's local time; refuses malformed values and dates like 30
  February), and `formatEventTime` (`Intl.DateTimeFormat` in the viewer's
  locale and timezone, plus the zone's short name, e.g. "CET").
- `web/src/router.ts`: routes `event` (`/events/:id`) and `myEvents`
  (`/my-events`).
- `web/src/pages/EventPage.tsx`: title, a "Cancelled" badge, when (in your
  timezone), where, seats left, organizer, description. 404 (and 400) show
  the not-found page; a late response for an old id is ignored.
- `web/src/pages/MyEventsPage.tsx`: the create form. Not logged in = a link
  to `/login`. On success it navigates to the new event's page; on failure
  it shows the API's message, which names the field
  (`startsAt: Must be in the future`).
- `web/src/pages/NotFoundPage.tsx`: takes an optional title ("Event not
  found"). `web/src/App.tsx`: a **My events** link in the header and the two
  new screens. `web/src/styles.css`: event layout and the badge.
- Tests: `events/schemas.test.ts` (10), `events/migration.test.ts` (9, the
  constraints checked with direct SQL), `events/routes.test.ts` (12),
  `web/src/events.test.ts` (7), and one more router test.

### Concepts, with examples

- **Validation at the edge vs constraints in the database.** zod at the API
  gives a friendly 400 that names the field (`totalSeats: Must be at most
  10000`). The CHECK constraints are the last line of defence: a seed
  script, a bug in a later handler, or someone in `psql` still can't store
  `total_seats = 0` or `seats_booked = 11` of 10. Two layers, two jobs: the
  edge is for helpful messages; the database is for "impossible, whoever
  asks". `NOT NULL` and the foreign key are the same idea: no event without
  a title or with an organizer who doesn't exist.
- **Named constraints.** `CONSTRAINT events_seats_booked_within_total CHECK
  (...)`. When it fires, Postgres reports code `23514` *and* that name, so
  the app can map exactly that one to 409 `SEATS_BELOW_BOOKED` (issue 011)
  and leave any other violation as a 500 bug.
- **UTC storage, local display.** The database stores an instant:
  "2027-01-15 18:30 UTC". Aly in London sees "18:30 GMT", a friend in Tokyo
  sees "03:30 GMT+9" the next day. Same moment, two clocks. Storing local
  times ("19:30", no zone) would make the Tokyo viewer arrive at the wrong
  time.
- **ISO 8601 with an offset, and why the API never guesses.**
  `2027-01-15T19:30:00+01:00` and `2027-01-15T18:30:00Z` are the same
  instant. `2027-01-15T19:30` is not an instant at all: 19:30 in which
  city? A server guessing "probably UTC" or "probably the server's zone" is
  wrong for someone, silently. So the API refuses it (400), and the browser,
  which does know the user's timezone, converts the form's local time
  before sending.
- **Denormalized counter (`seats_booked`).** The "true" number of booked
  seats is the count of active bookings, but counting on every page view is
  slow, and the booking gate needs one row to lock and check (`WHERE
  seats_booked < total_seats`). So we keep a copy on the event row and
  update it in the same transaction as the booking (issue 012). The cost:
  every code path that changes bookings must keep it in step; tests will
  assert it always equals the real count.
- **The `version` column.** A number that goes up on every change to the
  event. Live updates (issue 015) carry it, so if messages arrive out of
  order ("version 7: 3 seats left" after "version 8: 2 seats left") the
  browser keeps 8 and drops 7.
- **REST resource design: 201 + Location.** `POST /v1/events` creates a
  resource in the `events` collection; the answer is `201 Created`, a
  `Location: /v1/events/42` header saying where it now lives, and the event
  itself (so the client needn't fetch it again). Plural noun, HTTP verb for
  the action, no `/createEvent`.
- **A single read path.** Every public read goes through
  `PUBLIC_EVENT_SELECT` + `toPublicEvent`. Example: v2 adds "hide events of
  banned organizers". With one read path that's one `WHERE` in one place.
  With five hand-written SELECTs, one gets forgotten and banned events leak
  through the list but not the page. It also means the email can't leak:
  the shape is defined once.
- **Never trust ownership from the body.** The organizer is taken from the
  verified access token. A body with `organizerId: 7` is ignored (tested),
  otherwise anyone could create events in someone else's name.
- **Integer range as input validation.** URL params are strings. The id
  column holds up to 2,147,483,647; Postgres errors on anything bigger. The
  schema refuses it first, so a crafted URL is a 400, never a 500.

### Interview lines

- "Validation lives at the edge for good error messages, and the same rules
  are CHECK constraints in Postgres, so even a bug or a manual query can't
  store an invalid event."
- "Timestamps are stored as timestamptz, an instant in UTC. The API only
  accepts ISO 8601 with an explicit offset, because a time without a zone
  is ambiguous, and the browser formats it in the viewer's timezone."
- "seats_booked is a deliberate denormalized counter: one row to read and
  lock, kept in step inside the booking transaction."
- "Every public read goes through one SELECT and one mapping function, so a
  visibility rule or a field we must never expose is handled in one place."
- "POST returns 201 with a Location header and the created resource; the
  organizer comes from the token, never from the body."

### Explain-back questions

1. Why have CHECK constraints when zod already validates? *zod gives helpful
   400s at the API; constraints stop every other path (scripts, bugs,
   psql) from storing bad data.*
2. Why name the constraints? *So the app can recognise one specific
   violation (23514 + name) and map it to a domain error.*
3. What is wrong with `startsAt: "2027-01-15T19:30"`? *No timezone: it isn't
   one instant, and the server would have to guess. 400.*
4. Where does the timezone conversion happen? *In the browser:
   `localInputToIso` turns the local form value into UTC before sending;
   `formatEventTime` turns UTC back into the viewer's local time.*
5. A Tokyo viewer and a London viewer open the same event. What differs?
   *Only the display; the stored instant is the same.*
6. Why keep `seats_booked` instead of counting bookings? *One row to read
   and to lock in the booking gate; counting is slower and harder to lock.*
7. What's the risk of a denormalized counter? *It can drift if some path
   forgets to update it; so only the booking and cancel transactions touch
   it, and tests compare it with the real count.*
8. What is `version` for? *Ordering live updates: the browser ignores a
   message older than the one it has.*
9. What does a create return? *201, `Location: /v1/events/:id`, and the
   event body.*
10. Why can't a user create an event for someone else? *The organizer is
    the token's user; `organizerId` in the body is dropped.*
11. Why does `GET /v1/events/99999999999` return 400, not 500? *The schema
    caps ids at the integer column's maximum; Postgres would throw an
    out-of-range error otherwise.*
12. What does "one public read path" buy us? *Visibility rules and the
    public shape (no email) live in one place and can't be forgotten.*

## 009 Public event list

### What was built

- `api/src/pagination.ts`: the cursor pagination module (PRD deep module
  #5), shared by every list endpoint (this one now; My events, My bookings
  and attendee lists later).
  - `encodeCursor(scope, key)`: base64url of the JSON `{ scope, key }`.
    `key` is the sort key of the last item on the page, e.g. `{ startsAt:
    "2030-01-01T19:00:00.123456Z", id: 42 }`. `scope` says which list and
    filter made it.
  - `decodeCursor(cursor, scope, keySchema)`: the reverse, checked
    strictly. Not base64url, longer than 512 characters, not JSON, wrong
    shape, or a different `scope` all give 400 `INVALID_CURSOR`. The caller
    supplies a zod schema for the key, because each list has its own sort
    key. The error never echoes the cursor.
  - `buildPage({ rows, limit, scope, toItem, keyOf })`: the caller fetched
    `limit + 1` rows; if the extra row came back there's another page, so
    it is dropped and `nextCursor` is made from the last row kept;
    otherwise `nextCursor` is `null`.
  - `limitSchema`: `?limit=` as a string of digits, 1 to 50, default 20.
    51 is a 400, not quietly clamped to 50.
- `api/src/events/schemas.ts`:
  - `listEventsQuerySchema`: `limit`, optional `cursor`, optional `from` /
    `to` (ISO 8601 with `Z` or an offset; `2027-03-01T00:00` is refused),
    and `from` must be before `to` (compared as instants, so `01:00+01:00`
    equals `00:00Z`). Unknown parameters are dropped. The result is a plain
    object of strings and numbers, easy to turn into a cache key for issue
    019.
  - `cursorKeySchema`: what a public-list cursor's key may contain: a UTC
    instant with exactly six fractional digits (a real calendar date, year
    1 or later) and an id within the integer range. Anyone can forge a
    cursor, so a value Postgres couldn't parse must be a 400 here, not a
    500 there.
- `api/src/events/service.ts`:
  - `PUBLIC_EVENT_SELECT` gains one column, `starts_at_key`:
    `to_char(e.starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    the start time as text with all six microsecond digits. Only cursors use
    it; `toPublicEvent` doesn't send it to clients. (The brief suggested
    `starts_at::text`; `to_char` in UTC gives one fixed format whatever the
    database session's timezone is, which makes the cursor easy to validate.)
  - `publicListScope({ from, to })`: `["events", from, to]` as JSON, the
    cursor's scope.
  - `listPublic(query)`: decodes the cursor (if any), builds the WHERE from
    fixed SQL fragments with `$n` placeholders (upcoming: `e.starts_at >
    now()`; or `e.starts_at >= $1::timestamptz` / `e.starts_at <
    $2::timestamptz`; plus the keyset condition `(e.starts_at, e.id) >
    ($3::timestamptz, $4)`), orders by `e.starts_at, e.id`, fetches `limit +
    1`, and hands the rows to `buildPage`. It goes through the one public
    read path, so a list item is exactly what `GET /v1/events/:id` returns.
- `api/src/events/routes.ts`: `GET /v1/events`, public, `200 { data,
  nextCursor }`.
- The `(starts_at, id)` index already existed (migration 0003), so no new
  migration.
- `web/src/events.ts`: `listEvents(cursor)` (`/v1/events` or
  `/v1/events?cursor=...`, URL-encoded), the `ListPage<T>` type, and
  `appendPage(shown, next)`, which puts the next page after what's shown
  and drops any id already there (a double click appending one page twice
  can't show an event twice or give React duplicate keys).
- `web/src/pages/HomePage.tsx`: `/` lists events: the title links to
  `/events/:id`, then date and time in the viewer's timezone, location,
  "N of M seats left" and a "Cancelled" badge. "Load more" fetches the next
  page with `nextCursor` and appends it, so the list never jumps or
  repeats; the button is disabled while loading and disappears on the last
  page. The API health line stays at the bottom (the deploy check in
  docs/todo-for-aly.md uses it). `web/src/styles.css`: list styling.
- README: the `GET /v1/events` row and a "Lists and pagination" section.
- Tests: `pagination.test.ts` (9), 8 more in `events/schemas.test.ts`,
  `events/list.test.ts` (18, against the real database), 5 more in
  `web/src/events.test.ts`.

### Concepts, with examples

- **Offset pagination and why it breaks.** `ORDER BY starts_at LIMIT 3
  OFFSET 3` means "skip 3 rows, take 3". Say the list is A B C | D E F.
  You load page 1 (A B C). Meanwhile someone creates event Z that starts
  sooner. Now the list is Z A B C D E F, and page 2 = skip 3 = C D E: C
  shows up twice. Delete A instead and page 2 becomes E F G: D is skipped,
  and you never see it. Offset is also slow deep down: `OFFSET 100000`
  makes the database read and throw away 100,000 rows.
- **Keyset (cursor) pagination.** Instead of "skip N rows", say "start after
  the last row I saw": `WHERE (starts_at, id) > (C's starts_at, C's id)`.
  Insert Z before A? Page 2 is still "after C" = D E F. No duplicates, no
  gaps (the stability test does exactly this). And it's fast at any depth,
  because the index jumps straight to C.
- **Why a tiebreaker column.** Two events can start at the same moment
  (two gigs at 19:00). If we sorted by `starts_at` alone, "after 19:00"
  would skip the second 19:00 event, and "at or after 19:00" would repeat
  the first. Adding the unique `id` makes every position in the order
  unique: (19:00, 4) then (19:00, 9). The ORDER BY and the cursor must use
  the same columns.
- **Row-value comparison.** `(a, b) > (x, y)` is SQL for "a > x, or a = x
  and b > y", which is exactly the order `ORDER BY a, b` walks. Postgres can
  use the `(starts_at, id)` index for it as one range scan: find (x, y) in
  the index, read forward `limit + 1` entries, stop. Writing it by hand as
  `a > x OR (a = x AND b > y)` means the same, but the planner is much less
  likely to use the index well.
- **The limit + 1 trick.** Ask for 21 rows when the page is 20. Got 21?
  There's more: return 20 and a cursor. Got 20 or fewer? Last page:
  `nextCursor: null`. One query, no `COUNT(*)`, and no "Load more" button
  that leads to an empty page when the last page is exactly full (tested).
- **Opaque cursors.** The client gets `eyJzY29wZSI6...` and sends it back
  unchanged. It is just base64 of JSON (not secret, not signed), but we
  promise nothing about what's inside, so we can change the format later
  (add a field, change the sort) without breaking clients. Because anyone
  can decode and edit it, it's validated like any other input: a forged
  `startsAt` of `'; DROP TABLE events; --` is a 400 `INVALID_CURSOR`
  (and even if it got through, it travels as a `$n` parameter, never as SQL).
- **A cursor belongs to one list and filter.** The cursor carries a scope,
  `["events", from, to]`. A cursor from "events from 1 March" used on
  "upcoming events" is refused, because its position only makes sense in
  the list that made it.
- **Capping page size.** `limit` is at most 50. Without a cap, one request
  for `limit=1000000` makes the database read, the API serialize and the
  network send a million rows: an easy way to hurt the service. A 400
  (rather than silently clamping) tells the client the rule.
- **Why no total counts.** "Showing 20 of 4,812" needs `SELECT count(*)`,
  which in Postgres reads every matching row, on every page view. The UI
  only needs "is there more?", which limit + 1 answers for free. With
  infinite scroll / "Load more", a total isn't needed.
- **The microsecond pitfall.** Postgres stores timestamps to the
  microsecond (`10:00:00.123001`); a JS `Date` only to the millisecond.
  If the cursor held a Date, events at .123001, .123002 and .123003 would
  all become .123. Page 1 ends at the .123001 event; the cursor says
  ".123"; `(starts_at, id) > (.123000, id1)` lets the .123001 row in again
  if its id is higher... and depending on ids it either repeats or skips.
  Seed data made with `now() + interval '3 days'` has microseconds, so this
  happens for real. So the cursor stores Postgres's own text,
  `"2030-03-01T10:00:00.123001Z"`, and Postgres parses it back exactly
  (tested with three events a microsecond apart, one per page).
- **Upcoming by the database's clock.** `starts_at > now()` uses
  Postgres's time, so every API instance agrees on what "upcoming" means
  at a given moment, whatever their own clocks say.
- **Inclusive start, exclusive end.** `from <= starts_at < to`. Ask for
  January (`from=Jan 1, to=Feb 1`) and then February (`from=Feb 1, to=Mar
  1`): an event at exactly midnight on 1 February is in February only, never
  in both and never in neither.

### Interview lines

- "Lists use keyset pagination: the cursor holds the last row's (starts_at,
  id), and the next page is WHERE (starts_at, id) > the cursor. Unlike
  OFFSET, inserts and deletes between requests can't cause duplicates or
  gaps, and it's an index range scan at any depth."
- "id is the tiebreaker, so the order is total even when two events start
  at the same moment."
- "I fetch limit + 1 rows to know if there's another page, so there's no
  COUNT(*); we deliberately don't return totals."
- "Cursors are opaque base64url JSON, validated with zod like any input,
  and scoped to the filter that produced them; a forged or mismatched
  cursor is a 400, never a 500."
- "Timestamps in the cursor are Postgres text with microseconds, because a
  JS Date would truncate to milliseconds and break the comparison."
- "Page size is capped at 50 to protect the database."

### Explain-back questions

1. Page 1 shows A B C. Someone adds Z before A. What does OFFSET 3 show
   next, and what does the cursor show? *OFFSET: C D E (C repeats). Cursor:
   D E F.*
2. Why is `id` in the sort and the cursor? *Several events can share a
   start time; id makes each position unique so nothing is skipped or
   repeated.*
3. What does `(starts_at, id) > ($1, $2)` mean? *starts_at later, or the
   same starts_at and a bigger id: exactly the ORDER BY.*
4. Why is it fast on page 500? *The (starts_at, id) index finds the cursor's
   position directly; OFFSET would read and discard all earlier rows.*
5. How do we know there's a next page without counting? *Fetch limit + 1;
   if the extra row exists, there's more.*
6. What happens with `limit=51`? *400 VALIDATION_FAILED; the cap protects
   the database.*
7. Is the cursor secret? *No, it's base64 JSON. It's opaque (clients mustn't
   rely on its contents) and validated like any input.*
8. What if someone edits the cursor? *If it doesn't decode or doesn't match
   the key schema or scope: 400 INVALID_CURSOR. Values are SQL parameters,
   so no injection.*
9. Why not put a JS Date in the cursor? *It drops microseconds, so rows a
   few microseconds apart would repeat or be skipped.*
10. What does the list show with no filter? *Upcoming events: starts_at
    after the database's now(), cancelled ones included with their status.*
11. With `from` and `to`, which ends are included? *from yes, to no, so
    back-to-back ranges don't overlap.*
12. Why no total count? *count(*) reads every matching row on every
    request; "Load more" only needs to know if there's more.*
13. Why does the web app still dedupe by id in `appendPage`? *Belt and
    braces: a double click could append the same page twice; React also
    needs unique keys.*

## 010 My events and cancel event

### What was built

- `api/src/events/schemas.ts`: `listMyEventsQuerySchema`, the query of
  `GET /v1/me/events`: just `limit` (1 to 50, default 20, the shared
  `limitSchema`) and an optional `cursor`. The cursor key reuses
  `cursorKeySchema` (`{ startsAt, id }`), because My events sorts on the
  same two columns as the public list.
- `api/src/events/service.ts`:
  - `myEventsScope(organizerId)`: the cursor scope, `["me/events", 7]`.
    The user id is part of it, so a cursor from someone else's My events
    (or from the public list) is `400 INVALID_CURSOR`.
  - `myEventsPageQuery(organizerId, after, limit)`: builds the SQL for one
    page. It starts from `PUBLIC_EVENT_SELECT` (the one public read path),
    so every item has exactly the shape of `GET /v1/events/:id`. Exported so
    a test can run `EXPLAIN` on the very same SQL.
  - `listMine(organizerId, query)`: decode the cursor, run the page query,
    hand the rows to the shared `buildPage` (the limit + 1 trick).
  - `cancel(id, userId)`: one conditional `UPDATE` does the check and the
    change together. If it matches no row, one `SELECT` finds out why and
    picks the answer: 404, 403, 200 (already cancelled) or 409. A comment
    marks where the "after commit" work of issues 018 (publish the live
    update) and 019 (invalidate the list cache) will go: only on a real
    change, not on the idempotent repeat.
  - `eventNotFound` moved here from the routes, so GET and cancel return
    the same 404.
- `api/src/events/routes.ts`: `GET /v1/me/events` and
  `POST /v1/events/:id/cancel`, both behind `requireAuth`. The user id
  always comes from the token, never from the request.
- No new migration: the index `(organizer_id, starts_at DESC, id)` from
  0003 is exactly what this query needs (see "index direction" below).
- `web/src/events.ts`: `listMyEvents(cursor)`, `cancelEvent(id)`, and
  `replaceEvent(list, updated)`, which swaps the server's new copy of one
  event into the list without reloading it.
- `web/src/pages/MyEventsPage.tsx`: under the create form, "Your events":
  title (links to the event page), "Cancelled" badge, date in the viewer's
  timezone, location, "N of M seats booked", Load more. Each scheduled
  event has a "Cancel event" button; it asks `window.confirm` first
  (cancel is final), is disabled while the request runs, and on success
  replaces the item with the server's copy (so the badge appears and the
  button goes). On failure (e.g. `409 EVENT_STARTED`) the message shows
  under that event. The button isn't hidden for events that look started:
  the server's clock decides, not the browser's.
- README: the two API rows and two curl lines. (Also fixed a broken
  character in the `GET /v1/events` row: an en dash saved in the wrong
  encoding.)
- Tests: `api/src/events/mine.test.ts` (9), `api/src/events/cancel.test.ts`
  (12), 4 more in `web/src/events.test.ts`. All against the real database.

### Concepts, with examples

- **Soft delete vs hard delete.** A hard delete is `DELETE FROM events
  WHERE id = 7`: the row is gone, and so is any history (and every booking
  pointing at it would break, or vanish with `ON DELETE CASCADE`). A soft
  delete keeps the row and changes a status: `status = 'cancelled'`,
  `cancelled_at = now()`. Here that matters: 30 people booked event 7; after
  the organizer cancels, their bookings still exist and My bookings can say
  "Event cancelled" (issue 015) instead of the booking silently
  disappearing. The PRD's rule "cancel never touches bookings" is checked by
  a test (seats_booked stays 3).
- **Idempotent operations.** An operation is idempotent if doing it twice
  leaves the same result as doing it once. "Set status to cancelled" is;
  "add one seat" isn't. At the HTTP level that means a repeat gets the same
  answer: cancel twice = `200` with the same event, same `version`. Why it
  helps: the organizer's phone sends "cancel", the event is cancelled, but
  the response is lost in a tunnel. The app retries. If the second try said
  `409 ALREADY_CANCELLED`, the app would show an error for something that
  worked. With idempotency, a client can retry any time it's unsure, and
  the answer is always "it's cancelled". (Booking isn't naturally
  idempotent, which is why issue 013 needs Idempotency-Key headers.)
- **Conditional UPDATE = atomic check-and-set.** The naive way is two
  steps: `SELECT status ...`, check in JavaScript, then `UPDATE`. That has a
  race. Interleaving: request A reads "scheduled"; request B reads
  "scheduled"; A updates (version 1 → 2); B updates (version 2 → 3). The
  event was "cancelled twice" and version went up by two, so a live-update
  client would see a fake change. Worse, in issue 011 an edit could read
  "scheduled", a cancel commits, and the edit then overwrites a cancelled
  event. Our version puts the check inside the write:
  `UPDATE events SET status='cancelled', cancelled_at=now(), version=version+1, updated_at=now()
  WHERE id=$1 AND organizer_id=$2 AND status='scheduled' AND starts_at > now() RETURNING id`.
  Postgres locks the row while updating it. If B arrives while A holds the
  lock, B waits; when A commits, Postgres re-checks B's WHERE against the
  new row, sees 'cancelled', and B updates zero rows. The concurrency test
  fires three cancels at once: all get 200, version is 2, not 4.
- **Diagnosing a zero-row update.** "0 rows updated" only says "some
  condition was false". To give a useful error we look the row up once:
  no row → `404 EVENT_NOT_FOUND`; someone else's → `403 FORBIDDEN`;
  already cancelled → `200` with it as it is (the idempotent case); start
  time passed → `409 EVENT_STARTED`. The order is a security decision:
  ownership before "already cancelled = success", so a stranger who tries
  to cancel my already-cancelled event gets 403, never 200 (tested).
  Edge case: if the row looks fine on lookup (mine, scheduled, upcoming)
  the row changed between the two statements, e.g. an edit moved the start
  time; the code tries once more rather than guessing.
- **403 vs 404.** 404 hides existence; 403 admits it. For someone else's
  *booking*, the PRD says 404: a 403 would confirm "booking 55 exists".
  Events are public (anyone can open `/events/7`), so saying "this exists
  but isn't yours" reveals nothing new. A clear 403 FORBIDDEN is more
  honest and easier to debug.
- **Keyset pagination in descending order, and index direction.** My
  events is newest start first, ties by id ascending: `ORDER BY starts_at
  DESC, id`. Page 2 must be "rows that come after the last one I saw".
  With the public list (both ascending) that's a neat row comparison:
  `(starts_at, id) > (x, y)`. A row comparison only works if every column
  goes the same way, and here starts_at goes down while id goes up. So we
  write it out: `starts_at < x OR (starts_at = x AND id > y)`. Example:
  last row seen was (1 June, id 12). Next come other 1 June events with id
  13, 14..., then 31 May events with any id. We add the redundant
  `starts_at <= x`, which says the same thing but in a form the index can
  use as a starting point. The index `(organizer_id, starts_at DESC, id)`
  is stored in exactly this order (newest first, then id up), so Postgres
  jumps to (my id, 1 June) and reads forward. `EXPLAIN` of the real page-2
  query (in a test):
  `Index Scan using events_organizer_starts_at_id_idx`,
  `Index Cond: organizer_id = 1 AND starts_at <= '2030-01-01 10:00'`,
  `Filter: starts_at < '2030-01-01 10:00' OR id > 5`, and no Sort step.
  The Filter only throws away rows that tie on starts_at with the cursor,
  so it costs nothing in practice. The alternative was ordering
  `(starts_at DESC, id DESC)` so the row comparison `(starts_at, id) <
  (x, y)` works, plus a new migration to flip the index's id direction.
  We kept the PRD's literal order and the existing index instead: no
  migration, no deviation. (Postgres can also read an index backwards, so
  an all-ascending index serves an all-descending ORDER BY, but not a mixed
  one: mixed directions need an index built in that mixed order, which is
  why 0003 wrote `starts_at DESC`.)

### Interview lines

- "Cancel is a soft delete: a status and a timestamp, never a DELETE, so
  attendees' bookings survive and can be labelled 'Event cancelled'."
- "Cancel is one conditional UPDATE: the business rule is in the WHERE
  clause, so check and write are atomic under the row lock. Three
  concurrent cancels give three 200s and one version bump; there's a test."
- "It's idempotent at the HTTP level: a retry after a lost response gets
  200 with the same state, so clients can retry safely."
- "When the UPDATE matches nothing, I look up why, in a deliberate order:
  404, then 403, then the idempotent 200, then 409. Ownership comes before
  success so a stranger never gets a 200."
- "403 rather than 404 because events are public; 404 is for things whose
  existence is private, like someone else's booking."
- "My events uses keyset pagination with mixed sort directions, so the
  cursor condition is written out instead of a row comparison, and I
  checked with EXPLAIN that it walks the (organizer_id, starts_at DESC, id)
  index without a sort."

### Explain-back questions

1. Why is cancel a status change and not a DELETE? *Soft delete: the
   history and the bookings stay, attendees can see "Event cancelled".*
2. What does cancelling twice return? *200 with the same event, same
   version. Idempotent, so retries are safe.*
3. Why not SELECT the status, check it, then UPDATE? *Two requests can
   both read "scheduled" and both update: version bumps twice, and later
   an edit could overwrite a cancelled event. The conditional UPDATE does
   check and write in one atomic step.*
4. Two cancels arrive at the same instant. What happens in Postgres? *The
   first takes the row lock and updates; the second waits, then re-checks
   its WHERE on the committed row, sees 'cancelled', updates 0 rows, and
   the lookup returns 200 with the current state.*
5. The UPDATE matched 0 rows. How do you know which status code to send?
   *Look the row up: missing 404, not yours 403, already cancelled 200,
   started 409 EVENT_STARTED.*
6. Why check ownership before "already cancelled"? *Otherwise a stranger
   would get 200 for "cancelling" someone else's event.*
7. Why 403 here but 404 for someone else's booking? *Events are public, so
   403 reveals nothing; a booking's existence is private.*
8. How was "event already started" tested without waiting? *By writing a
   past starts_at straight into the table; the check uses the database's
   now().*
9. Which columns change in the cancel UPDATE, and why together? *status,
   cancelled_at, version, updated_at: in one statement so the CHECK
   "cancelled iff cancelled_at" always holds and version marks the change.*
10. Why is `(starts_at, id) < (x, y)` wrong for My events? *It means both
    descending; our order is starts_at down but id up, so the condition is
    `starts_at < x OR (starts_at = x AND id > y)`.*
11. What is the extra `starts_at <= x` for? *It's implied already, but in
    that form the index can start the scan at x instead of filtering
    everything.*
12. Why is the user id in the My events cursor scope? *Each user's list is
    a different list; someone else's cursor is refused with INVALID_CURSOR.*
13. Where will live updates and cache invalidation hook in? *Right after
    the successful UPDATE in `cancel`, only on a real change, not on the
    idempotent repeat.*

## 011 Edit event

### What was built

- `api/src/events/schemas.ts`:
  - `eventFields(now)`: the five editable fields and their limits (title
    1 to 120, description up to 5000, location 1 to 200, startsAt an
    instant with a timezone and in the future, totalSeats 1 to 10000), all
    trimmed. Create and edit both build from it, so the two can never
    disagree about a limit.
  - `createEventSchema` now spreads those fields (and keeps
    `description` defaulting to `""`). Behaviour unchanged.
  - `editEventSchema(now)`: the body of `PATCH /v1/events/:id`. Every
    field optional, `null` refused, at least one field required (an empty
    body is a 400), and *strict*: an unknown field such as `seatsBooked`
    or `status` is a 400 instead of being dropped.
- `api/src/pg-errors.ts`: `isCheckViolation(err, constraint)`, the sibling
  of `isUniqueViolation`: true only for code `23514` on the named
  constraint.
- `api/src/events/service.ts`:
  - `EDIT_EVENT_SQL`: the one `UPDATE` (see "partial updates" below).
  - `edit(id, userId, input)`: runs it. If Postgres throws `23514` on
    `events_seats_booked_within_total`, that becomes `409
    SEATS_BELOW_BOOKED`. If the update matched one row, it reads the event
    back through the public read path and returns it (the after-commit
    hook point for 018/019 is marked, as in cancel). If it matched zero
    rows, one `SELECT` finds out why, in cancel's order: missing 404, not
    yours 403, cancelled 409 `EVENT_CANCELLED`, started 409
    `EVENT_STARTED`.
- `api/src/events/routes.ts`: `PATCH /v1/events/:id` behind
  `requireAuth`. The user id comes from the token, the id from the path,
  the changes from the body.
- No migration: every column (`version`, `details_changed_at`, the named
  CHECK) has existed since 0003.
- No web UI: editing is API only in v1 (PRD). README has the endpoint row
  and a `curl -X PATCH` example.
- Tests: `api/src/events/edit.test.ts` (21, real database), 6 schema
  tests, 3 `isCheckViolation` unit tests.

### Concepts, with examples

- **PATCH vs PUT.** `PUT /events/7` means "here is the whole new event,
  replace it": leave out `description` and, strictly, you've set it to
  empty. `PATCH /events/7` with `{"location":"Room 2"}` means "change just
  this". Organizers usually fix one thing (a typo, a new room), so PATCH is
  the natural fit, and a client can't wipe a field by forgetting it.
- **Partial updates without SQL injection.** The tempting way is to build
  `SET` from the body's keys: `"SET " + key + " = '" + value + "'"`. A key
  like `title = 'x', organizer_id = 99 --` would then hand the event to
  someone else. Our SQL text never changes: every column name is written in
  the code, and every value is a `$n` parameter, sent to Postgres
  separately from the SQL, so a value can never be read as SQL. A field the
  client left out is sent as `NULL`, and `title = COALESCE($3::text,
  title)` means "the new title, or if none was sent, the current one".
  That trick only works because no column here can be NULL (and the schema
  refuses `null`), so NULL can only mean "not sent". The casts
  (`::text`, `::timestamptz`, `::integer`) tell Postgres the type of a
  parameter that may be a bare NULL. The other safe way, building the SET
  list from a fixed whitelist of column names, is fine too; COALESCE keeps
  it to one constant string you can read top to bottom.
- **A CHECK constraint enforces the invariant under concurrency.** Rule:
  total_seats never below seats_booked. The check-in-code version races.
  Interleaving with a booking (issue 012): event has 10 seats, 3 booked.
  The edit reads seats_booked = 3 and decides "lowering to 4 is fine".
  Meanwhile two bookings commit: seats_booked = 5. The edit writes
  total_seats = 4. Now 5 people hold seats in a 4-seat event. In our
  version the edit's `UPDATE` takes the event's row lock. If a booking
  transaction holds the lock, the edit waits; when the booking commits,
  Postgres re-reads the committed row (seats_booked = 5), applies the edit
  (total_seats = 4) and the CHECK `seats_booked <= total_seats` fails, so
  the edit is refused and nothing changes. The test does exactly this: it
  opens a transaction that sets seats_booked to 5 and holds it, waits until
  Postgres reports the edit as waiting on a lock (`pg_stat_activity`,
  `wait_event_type = 'Lock'`), commits, and gets `409 SEATS_BELOW_BOOKED`.
  The lock serializes edits, cancels and bookings of the same event; the
  CHECK is the last word.
- **Mapping database errors to domain errors via constraint names.**
  Postgres says *what* went wrong with a code (`23514` = a CHECK failed)
  and *which rule* with the constraint name. The events table has several
  CHECKs (seat range, title length, ...). Only
  `events_seats_booked_within_total` means "below the booked seats", so we
  match on code and name together. A different CHECK failing (which zod
  should have caught first) stays an unexpected 500 and gets logged, rather
  than being mislabelled as a seats problem. That's why 0003 named every
  constraint.
- **Last write wins.** Two organizer tabs: tab A changes the title to
  "Jazz", tab B (opened earlier) changes the location. Both edits apply,
  because each only sets its own fields. But if both change the title, the
  later one silently wins. Optimistic locking would fix that and is out of
  scope (PRD). `version` makes it easy later: the client sends the version
  it saw (`If-Match: "3"`), the UPDATE adds `AND version = $8`, and zero
  rows with a current version of 4 means "someone changed it since you
  looked": `409` (or `412`). No new column needed.
- **IS DISTINCT FROM and NULL.** In SQL, `NULL = NULL` and `NULL <> 'x'`
  are both NULL ("unknown"), not true, so a plain `<>` can quietly give
  the wrong answer when either side is NULL. `a IS DISTINCT FROM b` is
  always true or false: NULL vs NULL is "not distinct", NULL vs 'x' is
  "distinct". Here the columns are NOT NULL, but it's the habit that's
  right for "did this value change?". It also compares values, not text:
  `2030-01-01T20:00:00+01:00` and `2030-01-01T19:00:00Z` are the same
  timestamptz, so moving an event "to the same time" isn't a change (a
  test checks this, and that re-sending the same location isn't either).
  On the right of `SET`, `location` means the old value, so the CASE
  compares new against old in one statement.
- **details_changed_at for the "Updated" label.** Attendees care if the
  time or place moved, not about a typo in the description. So only those
  two fields set `details_changed_at = now()`; any other edit keeps the
  earlier value (tested). Issue 015 uses it to show "Updated" on My
  bookings: e.g. "changed after you booked" when `details_changed_at` is
  later than the booking's `created_at`.

### Interview lines

- "Edit is a PATCH: only the fields sent change, as one conditional UPDATE
  with fixed SQL and parameters; `COALESCE($n, column)` keeps what wasn't
  sent. No value ever becomes SQL text."
- "The rule 'never below the seats booked' is a named CHECK constraint, not
  an if statement. The UPDATE takes the row lock, so it's serialized with
  bookings, and the CHECK runs against the committed row. A test holds a
  booking transaction open to prove it."
- "I map Postgres errors by SQLSTATE plus constraint name: 23514 on
  `events_seats_booked_within_total` is 409 SEATS_BELOW_BOOKED; any other
  CHECK stays a logged 500."
- "Same zero-rows diagnosis as cancel: 404, 403, 409 cancelled, 409
  started, in that order."
- "It's last-write-wins in v1; the version column is already there, so
  optimistic locking is one extra `AND version = $n`."
- "details_changed_at only moves when time or place really change, using
  IS DISTINCT FROM against the old value."

### Explain-back questions

1. PATCH or PUT for edit, and why? *PATCH: the body is the change, not the
   whole event; a missing field means "leave it".*
2. How do you update only the sent fields without building SQL from the
   body? *Fixed SQL, `col = COALESCE($n::type, col)`, values as
   parameters; unsent fields are NULL.*
3. Why is COALESCE safe here? *No editable column can be NULL and null is
   refused, so NULL only ever means "not sent".*
4. Why the `::text` / `::timestamptz` casts? *A bare NULL parameter has no
   type; the cast tells Postgres what it is.*
5. Why not check seats_booked in JavaScript before updating? *A booking can
   commit between the read and the write, leaving more people booked than
   seats. The CHECK runs at write time under the row lock.*
6. A booking holds the row lock when the edit arrives. What happens? *The
   edit waits, then runs against the committed row; if total_seats would
   now be below seats_booked, the CHECK fails: 409 SEATS_BELOW_BOOKED.*
7. Why match on the constraint name, not just 23514? *Other CHECKs exist;
   only this one means "below booked". Others must not be mislabelled.*
8. What does `{}` or `{"status":"cancelled"}` get? *400 VALIDATION_FAILED:
   empty edits and unknown fields are refused.*
9. What's the order of checks when the UPDATE matches nothing? *404
   missing, 403 not yours, 409 EVENT_CANCELLED, 409 EVENT_STARTED.*
10. Sending the location it already has: does details_changed_at move?
    *No: IS DISTINCT FROM the old value is false. version still bumps.*
11. Why IS DISTINCT FROM instead of `<>`? *`<>` with a NULL gives NULL,
    not true/false; IS DISTINCT FROM is NULL-safe.*
12. Two tabs edit the title. Who wins? *The later write. Optimistic locking
    via `AND version = $n` would turn that into a 409; out of scope.*
13. Where do live updates and cache invalidation go? *Right after the
    successful UPDATE in `edit`, as in cancel (issues 018, 019).*

## 012 Book a seat

### What was built

- `api/migrations/0004_create_bookings.sql`: the `bookings` table: `id`,
  `event_id` and `user_id` (foreign keys), `status` (`active` or
  `cancelled`, default `active`), `created_at`, `cancelled_at`. Named
  CHECKs: only those two statuses, and "cancelled exactly when
  `cancelled_at` is set" (same pattern as events). Three indexes:
  - `bookings_one_active`: a partial unique index on `(event_id, user_id)
    WHERE status = 'active'`. One active booking per person per event, but
    cancelled rows don't count, so cancel-then-rebook works (issue 014).
  - `bookings_event_created_at_id_idx` on `(event_id, created_at, id)`: the
    attendee list (issue 016) is `WHERE event_id = $1 ORDER BY created_at,
    id`, so the index already holds the rows in page order.
  - `bookings_user_id_idx` on `(user_id)`: My bookings (issue 015) is
    sorted by the *event's* `starts_at`, a column in another table, so no
    index on bookings can hold that order. This one finds one person's
    bookings fast; sorting a handful of rows after the join is cheap. Both
    non-unique indexes also cover their foreign key.
- `api/src/bookings/service.ts`: the booking service (PRD deep module #3).
  - `TAKE_SEAT_SQL`: the gate, one conditional `UPDATE events SET
    seats_booked = seats_booked + 1, version = version + 1, updated_at =
    now() WHERE id = $1 AND status = 'scheduled' AND starts_at > now() AND
    seats_booked < total_seats RETURNING ...`.
  - `book(userId, eventId)`: inside `withTransaction`: take the seat, then
    `INSERT INTO bookings`. If the UPDATE matches zero rows, one `SELECT`
    explains why, in this order: missing 404 `EVENT_NOT_FOUND` (the same
    error events use), 409 `EVENT_CANCELLED`, 409 `EVENT_STARTED`, 409
    `ALREADY_BOOKED` (you hold one of the seats), 409 `EVENT_FULL`. If the
    lookup finds nothing wrong (a seat was freed in between), it tries the
    gate once more, like cancel and edit do. Comments mark where issue 013
    puts "insert the idempotency key" (first) and "store the response"
    (last) inside the same transaction, and where 018 publishes after
    commit.
  - `mapBookingInsertError(err)`: `23505` on `bookings_one_active` becomes
    409 `ALREADY_BOOKED`; anything else is left alone (a bug, so a 500).
  - `getOwn(userId, bookingId)`: `WHERE id = $1 AND user_id = $2`, so "not
    yours" and "doesn't exist" are the same answer: no row.
- `api/src/bookings/routes.ts`: `POST /v1/events/:id/bookings` (201 +
  `Location: /v1/bookings/:id`, body `{ id, eventId, status, createdAt,
  cancelledAt }`) and `GET /v1/bookings/:id` (owner only, else 404
  `BOOKING_NOT_FOUND`). Both behind `requireAuth`. Organizers may book
  their own events.
- `api/src/app.ts`: builds the bookings service and mounts the router.
- `api/src/testing/invariants.ts`: `seatCountMismatches(db)`, every event
  whose `seats_booked` differs from its count of active bookings. `[]`
  means the invariant holds. For reuse in 013 and 014.
- `api/src/testing/app.ts`: `useTestApp({ poolMax })` to size the pool; and
  a fix in `createUser`: it read the shared counter *after* an `await`, so
  25 users created with `Promise.all` all got the same email. It now takes
  its number before awaiting (a tiny race condition in the test helper,
  found by the concurrency test).
- Tests: `bookings/migration.test.ts` (6), `bookings/book.test.ts` (17),
  `bookings/concurrency.test.ts` (4), `bookings/errors.test.ts` (3),
  `web/src/bookings.test.ts` (4).
- Web: `web/src/bookings.ts` (`Booking` type, `bookEvent`, `isBookable`);
  `EventPage` gets the `user` and shows "The organizer will see your name
  and email." with a **Book a seat** button when the event is scheduled,
  in the future and has seats; "Booking…" while it runs; "You're booked"
  on success; the API's message on failure ("Could not book: The event is
  full"); and refetches the event either way so seats left is current.
  Logged out, it says "Log in to book a seat".
- README: the two endpoint rows, curl lines and a "booking gate" section.

### Concepts, with examples

- **Race condition and lost update.** Event: 5 seats, 4 booked. Ann and
  Ben click Book at the same moment. Naive code, two statements:
  1. Ann: `SELECT seats_booked` → 4. "4 < 5, a seat is free."
  2. Ben: `SELECT seats_booked` → 4. "4 < 5, a seat is free."
  3. Ann: `UPDATE events SET seats_booked = 5`, insert booking.
  4. Ben: `UPDATE events SET seats_booked = 5`, insert booking.
  Result: six bookings for five seats, and the counter says 5, because
  Ben's write overwrote Ann's: a **lost update**. Both "checks" were true when they ran; the world changed
  between check and act (a "time-of-check to time-of-use" gap). Even
  `SET seats_booked = seats_booked + 1` after a separate SELECT overbooks:
  the counter is right (6) but the check was stale, and only our CHECK
  constraint would stop it, with a 500.
- **The conditional UPDATE is the gate.** Put the check in the write:
  `... SET seats_booked = seats_booked + 1 WHERE ... AND seats_booked <
  total_seats`. Same race: Ann's UPDATE finds the row, locks it, sets 5.
  Ben's UPDATE finds the same row but it's locked, so Ben **waits**. Ann
  commits. Under READ COMMITTED (Postgres's default) Ben's UPDATE now
  re-reads the newest committed version of the row and re-checks its
  WHERE: `5 < 5` is false, so it updates zero rows. Ben gets 409
  EVENT_FULL. There is no gap: the decision and the change happen under
  the same lock. The row lock also queues edits (011) and cancels (010) of
  that event behind the booking.
- **Why not SERIALIZABLE, or SELECT ... FOR UPDATE?**
  - `SELECT ... FOR UPDATE` then `UPDATE` also works: the SELECT takes the
    lock, so the check is fresh. But it's two statements and two round
    trips where one does, and the rule lives partly in JavaScript, where a
    future edit can forget the lock.
  - `SERIALIZABLE` makes Postgres detect any interleaving that couldn't
    happen one-at-a-time and abort one transaction with error `40001`.
    Correct, but then *we* must catch and retry every serialization
    failure, and under a rush for one popular event many transactions
    abort and retry, wasting work. The single UPDATE needs no retry loop:
    losers just wait a few milliseconds and get a clean answer.
  - Trade-off of ours: every booking of one event goes through one row
    lock, so a single hot event is serialized (thousands per second is
    still fine; at huge scale you'd shard seats or queue requests).
- **Transactions and rollback of the counter.** Step 1 adds the seat; step
  2 inserts the booking. If Ann already holds a booking, the INSERT fails
  (unique index). Without a transaction, the seat counter would stay +1
  with no booking behind it: a "phantom" seat that nobody can use. In one
  transaction, the error makes `withTransaction` send ROLLBACK and the
  increment, the version bump and the INSERT all vanish. A test checks the
  event row is byte-for-byte unchanged after a 409 ALREADY_BOOKED.
- **Partial unique index.** A normal `UNIQUE (event_id, user_id)` would
  forbid rebooking forever, because the cancelled row stays. `CREATE
  UNIQUE INDEX ... WHERE status = 'active'` only indexes active rows: Ann
  can have ten cancelled bookings and one active one for the same event,
  never two active. The database enforces it even when two of Ann's
  requests arrive together: the second INSERT waits for the first
  transaction, then fails with `23505`. We map that by its *name*
  (`bookings_one_active`), not just the code, so an unrelated unique
  violation stays a 500.
- **Denormalized counter and the invariant test.** "Seats left" could be
  `total_seats - (SELECT count(*) FROM bookings WHERE ...)` on every read.
  Instead `events.seats_booked` stores the count: reads are one row, and
  the gate can check it inside one UPDATE. The cost: two places hold the
  same fact and could drift. So only the booking and cancel-booking
  transactions change it, and tests assert the invariant "seats_booked =
  active bookings" with `seatCountMismatches(db)`, a query that lists any
  event where they differ.
- **Database clock vs app clock.** "Has it started?" is `starts_at >
  now()` in SQL. With two API servers whose clocks differ by a few
  seconds, each would disagree about an event starting at 19:00; the
  database is one clock for everybody, and it's the clock that wrote
  `created_at`. Tests never fake it: they write a past `starts_at`
  (`2020-01-01`) directly.
- **404 vs 403 for private resources.** Events are public, so "not your
  event" is a 403 (010). A booking says "Ann is going to the support group
  on Friday", which is private. If `GET /v1/bookings/12` said 403 to a
  stranger and 404 for `/bookings/13`, they would learn booking 12 exists
  and could count bookings. So someone else's booking is 404
  BOOKING_NOT_FOUND, identical to a missing one; ownership is in the
  WHERE, so it's one query either way.
- **Proving concurrency correctness with a test.** A sequential test (book,
  book, book) can never show a race. Ours fires 25 real HTTP requests at
  once (`Promise.all`) through the real app into a 20-connection pool, so
  up to 20 transactions overlap inside Postgres on the same row. It checks
  exactly 5 x 201, 20 x 409 EVENT_FULL, `seats_booked = 5` and the
  invariant. A good proof must be able to fail: I removed `AND
  seats_booked < total_seats` from the UPDATE and re-ran it: the test went
  red (the 20 losers got 500s from the `seats_booked <= total_seats` CHECK
  instead of 409s, and the lock-wait test got 500 instead of 409), then put
  it back. A second, deterministic test holds the row lock in its own
  transaction, waits until Postgres reports our booking's UPDATE as
  waiting on a lock (`pg_stat_activity`), commits a full event, and sees
  the booking come back EVENT_FULL: the "re-check after waiting" behaviour
  itself, not just its outcome. A twin test rolls back instead, and the
  waiting booking goes ahead.

### Interview lines

- "Booking is one transaction: a conditional UPDATE that takes the seat
  only if the event is scheduled, hasn't started and has a seat, then the
  booking INSERT. The check and the write are one statement, so there's no
  gap for a race."
- "Concurrent bookings queue on the event's row lock; under READ COMMITTED
  each one re-evaluates the WHERE against the committed row after waiting,
  so the last seat goes to exactly one request."
- "I chose that over SERIALIZABLE because it needs no retry loop, and over
  SELECT FOR UPDATE because it's one statement with the rule in SQL."
- "One active booking per person is a partial unique index; 23505 on that
  name is 409 ALREADY_BOOKED, and the rollback returns the seat."
- "seats_booked is a deliberate denormalized counter; a test helper
  asserts it equals the active bookings after every booking test, and a
  CHECK constraint is the last line of defence."
- "The concurrency test sends 25 simultaneous requests for 5 seats through
  a real pool: exactly 5 win. I checked it goes red if I remove the guard."
- "Someone else's booking is a 404, not a 403, so existence isn't leaked."

### Explain-back questions

1. Why does "SELECT seats, then UPDATE" overbook? *Both requests can read
   4 of 5 before either writes; both think a seat is free.*
2. What does the conditional UPDATE do when the row is locked? *Waits for
   the other transaction, then re-checks its WHERE on the committed row;
   if no seat is left it updates zero rows.*
3. Zero rows updated: how do you know why? *A follow-up SELECT: missing
   404, cancelled, started, you already hold a seat, full, in that order.*
4. Why is ALREADY_BOOKED checked before EVENT_FULL? *If you hold the last
   seat and click again, "full" would wrongly suggest you have no seat.*
5. The INSERT fails after the UPDATE took a seat. What happens to the
   counter? *The transaction rolls back; the +1 and the version bump are
   undone.*
6. Why a partial unique index and not a plain UNIQUE? *A plain one would
   block rebooking after cancelling; the partial one only counts active
   rows.*
7. Why match 23505 by constraint name? *Only `bookings_one_active` means
   "already booked"; any other unique violation is a bug (500).*
8. Why not SERIALIZABLE? *It aborts conflicting transactions (40001) and
   you must retry; the single UPDATE just waits and answers cleanly.*
9. Why `now()` in SQL and not `new Date()` in Node? *One clock for all
   servers, the same one that writes timestamps.*
10. Someone requests another user's booking. What do they get, and why?
    *404 BOOKING_NOT_FOUND, same as a missing one; 403 would reveal that it
    exists.*
11. How do you know the concurrency test really tests concurrency? *It
    fires requests in parallel through a 20-connection pool, and it fails
    when the guard is removed (tried).*
12. What does `seatCountMismatches` check? *For every event, seats_booked
    equals the number of active bookings; it lists any that don't.*
13. Where does idempotency (013) plug in? *Insert the key first and store
    the 201 response last, inside the same transaction; comments mark
    both spots.*
14. Where does the live update (018) go, and why there? *After commit, in
    `book`; a rolled-back booking must never be announced.*

## 013 Idempotency keys

### What was built

- `api/migrations/0005_create_idempotency_keys.sql`: the `idempotency_keys`
  table: `user_id` (foreign key to users), `key`, `request_hash` (SHA-256
  hex of the request), `response_status`, `response_body` (jsonb),
  `created_at` (default `now()`). Primary key `(user_id, key)`, so keys are
  per user. A named CHECK `idempotency_keys_key_length` keeps keys 1 to 255
  characters (the API refuses longer ones first; the CHECK is the last line
  of defence). The two response columns are nullable only because the row
  is inserted before the booking exists; nobody else can see the row until
  commit, and by then both are filled in.
- `api/src/bookings/idempotency.ts`: two small pure functions.
  - `parseIdempotencyKey(header)`: missing or empty = 400
    `IDEMPOTENCY_KEY_REQUIRED`; over 255 characters or anything but visible
    ASCII (`!` to `~`) = 400 `VALIDATION_FAILED`, with a message that names
    the header but never echoes the value.
  - `bookingFingerprint(eventId, body)`: SHA-256 of
    `"POST /v1/events/<id>/bookings\n" + JSON.stringify(body)`. It takes the
    zod-*parsed* body, whose keys come out in the schema's order, so the
    same fields in a different order give the same hash.
- `api/src/bookings/service.ts`: `book(userId, eventId, { key, requestHash })`
  now returns `{ status, booking, replayed }`. Inside the one booking
  transaction, a new first step, `claimKey`:
  1. `DELETE` this user's row for this key if it is older than 24 hours
     (`IDEMPOTENCY_KEY_TTL_HOURS`), so an expired key counts as new.
  2. `INSERT ... ON CONFLICT (user_id, key) DO NOTHING RETURNING key`. One
     row back = a new key: carry on and book. Zero rows = a repeat:
     `SELECT` the stored row; different `request_hash` = 422
     `IDEMPOTENCY_KEY_REUSED`; same = return the stored status and body
     without booking.
  Then the seat `UPDATE` and the booking `INSERT` as in 012, then a last
  step: `UPDATE idempotency_keys SET response_status = 201, response_body
  = <the booking>`, then commit. Any failure (404, 409) throws, the whole
  transaction rolls back, and the key row goes with it.
- `api/src/bookings/routes.ts`: after `requireAuth`, parses the header,
  the event id, and the body with `z.strictObject({})` (no fields allowed;
  no body at all counts as `{}`), computes the fingerprint and calls `book`.
  The response status and `Location` come from the result, so a replay
  gets the same `Location` as the original.
- `web/src/api.ts`: `apiRequest` takes extra `headers`; they are resent
  unchanged when the request is retried after a token refresh.
- `web/src/bookings.ts`: `bookEvent(eventId, key)` sends the header.
  `createBooker()` returns a `book(eventId)` function that makes a new key
  (`crypto.randomUUID()`) per click, except when the previous click for the
  same event had an unknown outcome (network error or 5xx): then it reuses
  that key. `EventPage` holds one booker per page.
- Tests: `bookings/idempotency-keys.test.ts` (18: table, header rules,
  replay, replay after cancel, 422, failed attempt stores nothing, per-user
  scope, 23 h vs 25 h, 10 concurrent copies, waiting on an uncommitted key
  row that commits or rolls back), `bookings/idempotency.test.ts` (7),
  `web/src/bookings.test.ts` (+5), `web/src/api.test.ts` (+1). The 012 tests
  (`book.test.ts`, `concurrency.test.ts`) now send a fresh key per request.
- README: the endpoint row, curl lines, and a "Safe retries" section.

### Concepts, with examples

- **Why retrying a POST is dangerous.** A concrete timeline:
  - 12:00:00.000 Ann taps Book. The request leaves her phone.
  - 12:00:00.200 The server books seat 37 and commits.
  - 12:00:00.250 The answer is lost: the train enters a tunnel, or a
    proxy's timeout fired just before the answer got back.
  - 12:00:10.000 Her app sees "timed out". Did it book? It can't know.
  - If it retries blindly, Ann may end up with two bookings (or a confusing
    409 ALREADY_BOOKED). If it doesn't retry, she may have no booking.
  GET, PUT and DELETE are *idempotent* by definition (doing them twice
  leaves the same state as once). POST "create a booking" is not, unless we
  make it so.
- **Idempotency keys (the Stripe pattern).** The client picks a unique key
  for each *attempt* and sends it as `Idempotency-Key`. Retries of the same
  attempt send the same key. The server remembers "key K for user U was
  answered with 201 {booking 37}" and, when K arrives again, answers the
  same without doing the work again. Example: Ann's retry at 12:00:10 has
  key `0b8e…`, the server finds it, and replies 201 with booking 37: one
  booking, and the app now knows it worked.
- **Store the key in the same transaction as the side effect.** The key
  row and the booking commit together or not at all. If they were separate
  (say, book, commit, then save the key), a crash in between leaves a
  booking without its key, and the retry books again. Why Postgres and not
  Redis here: Redis can't join a Postgres transaction, so "booking
  committed but key not saved" (or the reverse) would be possible; and the
  booking already needs Postgres, so this costs one extra row, no extra
  system. Redis is fine for idempotency when the side effect itself isn't
  in a database you can transact with.
- **Insert first, as a lock.** The key row is the first thing the
  transaction writes. Two copies of the same request at the same moment:
  - Copy A: `INSERT (Ann, K)` succeeds (not committed yet), goes on to book.
  - Copy B: `INSERT (Ann, K)` hits the primary key's unique index, finds
    A's uncommitted row and **waits**: Postgres can't say yet whether it's
    a conflict, because A might roll back.
  - A commits. B's INSERT now sees a real conflict; `ON CONFLICT DO NOTHING`
    returns zero rows; B reads A's stored 201 and returns it.
  - If A had rolled back instead, B's INSERT would go through and B would
    book. Either way exactly one booking. The test fires 10 copies at once
    and checks one booking and ten identical 201s; two more tests hold an
    uncommitted key row open by hand to show the wait, then commit or roll
    back.
  A "SELECT the key, then INSERT if missing" version would have the same
  race as "SELECT seats, then UPDATE" in 012: both copies see "no key".
- **Only store successes.** A failed attempt (409 EVENT_FULL) throws, so
  the whole transaction rolls back, key row included. Nothing remembers the
  failure; the retry with the same key runs for real and can succeed if a
  seat has freed up. That is the PRD's rule ("failed attempts are simply
  re-run"). Storing failures would freeze a temporary "full" forever (for
  24 h) for that key.
- **Request fingerprinting and 422.** The key says "same attempt"; the
  fingerprint checks it really is the same request. Example: a buggy client
  reuses key K for event 8 after using it for event 7. Without the check,
  it would get event 7's booking back and believe it booked event 8. With
  it: 422 `IDEMPOTENCY_KEY_REUSED`, "use a new key". 422 (not 400) because
  the request is well formed; it just conflicts with what the key already
  means.
- **Per-user scoping.** The primary key is `(user_id, key)`. If Ben happens
  to pick the same key as Ann (a fixed string in a script, say), he gets
  his own booking, never Ann's stored response. Scoping by user also means
  nobody can probe for other people's keys.
- **TTL / expiry.** Keys are kept 24 hours: long enough for any realistic
  retry, short enough that the table doesn't grow forever. "Expired" is
  decided by the database clock (`created_at <= now() - 24 h`), and an
  expired row is deleted right before the INSERT in the same transaction,
  so the key starts fresh. Tests write `created_at` 23 and 25 hours in the
  past instead of waiting. The nightly demo reset clears all rows.
- **At-least-once delivery + idempotency = effectively once.** Networks can
  give you at-most-once (never retry: may lose the booking) or
  at-least-once (retry until you get an answer: may duplicate). Nobody can
  give exactly-once delivery. But at-least-once delivery to an idempotent
  receiver gives exactly-once *effect*: the client retries until it hears
  back, and the server makes repeats harmless. Same idea as message queues
  with deduplication.
- **Client side: one key per attempt.** A new click is a new attempt, so a
  new key (`crypto.randomUUID()`). A click after "Cannot reach the API" or
  a 5xx is a retry of an attempt whose outcome is unknown, so it reuses the
  key. After a definite answer (201, 409, ...) the next click gets a new
  key. Reusing a key after a definite 409 would be harmless (failures
  aren't stored) but pointless.

### Interview lines

- "Booking requires an Idempotency-Key. The key row is inserted first in
  the same Postgres transaction as the booking, and the 201 is stored on it
  before commit, so a booking never exists without its key."
- "Concurrent duplicates serialize on the primary key: the second INSERT
  waits on the first's uncommitted row, then hits ON CONFLICT and returns
  the stored response. Exactly one booking; I test it with ten parallel
  copies and with a hand-held open transaction."
- "Only successes are stored. A 409 rolls back the key row too, so a retry
  re-runs and can succeed."
- "A reused key with a different request fingerprint is a 422, so a client
  bug can't get another request's answer."
- "Keys are scoped per user and expire after 24 hours, judged by the
  database clock."
- "I kept it in Postgres rather than Redis because the side effect is in
  Postgres: one transaction covers both, so there's no window where one
  exists without the other."
- "At-least-once retries plus an idempotent server give exactly-once
  effect."

### Explain-back questions

1. Why can't the client just retry a timed-out booking? *It may have
   succeeded; a blind retry can book twice.*
2. What does the server do with a repeat key? *Returns the stored status
   and body (and the same Location), and books nothing.*
3. Why insert the key first rather than last? *It acts as a lock: a
   concurrent copy waits on the uncommitted row instead of booking too.*
4. Two identical requests arrive together. Walk through it. *A inserts the
   key; B's insert waits; A commits; B gets the conflict and returns A's
   stored 201.*
5. And if A fails with EVENT_FULL? *A rolls back, key row included; B's
   insert proceeds and B runs the booking itself.*
6. Why not store failures? *They are often temporary (a seat frees up);
   the PRD says failed attempts simply re-run.*
7. Same key, different event: what happens and why? *422
   IDEMPOTENCY_KEY_REUSED: the fingerprint differs, and returning the other
   booking would lie to the client.*
8. Why is the primary key (user_id, key) and not just key? *Keys are per
   user: two users may pick the same key, and neither should see the
   other's response.*
9. Why Postgres and not Redis for the keys? *Same transaction as the
   booking, so they can't get out of step; Redis can't join it.*
10. How is the 24-hour expiry tested? *By writing created_at 23 h and 25 h
    in the past; no sleeping, no fake clock.*
11. The booking was cancelled after the first request. What does a replay
    return? *The original 201 (status active): the stored answer to that
    request. The current state is a GET away.*
12. Missing header vs bad header? *Missing or empty: 400
    IDEMPOTENCY_KEY_REQUIRED. Too long or invalid characters: 400
    VALIDATION_FAILED.*
13. Why is the token checked before the key? *A key belongs to a user; we
    need to know who's asking first. No token is 401.*
14. When does the web app make a new key? *Every click, unless the last
    click for the same event ended in a network error or 5xx; then it
    reuses that key.*
15. What is "effectively once"? *At-least-once delivery (retry until
    answered) plus an idempotent server (repeats are harmless).*

## 014 Cancel booking and rebook

### What was built

- `api/src/bookings/service.ts`: two new methods on the bookings service.
  - `cancel(userId, bookingId)`: one transaction, three steps.
    1. **Lock the event row first**: `SELECT e.status, e.starts_at <= now()
       AS started FROM events e WHERE e.id = (SELECT b.event_id FROM
       bookings b WHERE b.id = $1 AND b.user_id = $2) FOR UPDATE`. The
       subquery holds the ownership check, so "not yours" and "doesn't
       exist" both find no row = `404 BOOKING_NOT_FOUND`.
    2. **The conditional UPDATE**: `UPDATE bookings SET status =
       'cancelled', cancelled_at = now() WHERE id = $1 AND user_id = $2 AND
       status = 'active' AND EXISTS (event is scheduled and starts_at >
       now()) RETURNING ...`.
    3. **Only if step 2 returned a row**: `UPDATE events SET seats_booked =
       seats_booked - 1, version = version + 1, updated_at = now()`.
    If step 2 returned nothing, it reads the booking and explains why, in
    this order: already cancelled = return it (`200`, nothing changed);
    event cancelled = `409 EVENT_CANCELLED`; started = `409 EVENT_STARTED`.
    A comment marks the after-commit spot where issue 018 will publish the
    freed seat.
  - `activeForEvent(userId, eventId)`: one query, `events LEFT JOIN
    bookings` (only this user's active booking). No row = the event doesn't
    exist (`404 EVENT_NOT_FOUND`); a row with NULL booking columns = no
    booking (`null`).
- `api/src/bookings/routes.ts`: `POST /v1/bookings/:id/cancel` and
  `GET /v1/events/:id/bookings/mine` (returns `{ booking }`, `null` when
  none). Both behind `requireAuth`, ids validated with zod.
- `api/src/bookings/cancel.test.ts` (16 tests, real Postgres): cancel frees
  the seat and bumps version; a second cancel is the same `200` and changes
  no counter; **5 cancels at the same moment** free exactly one seat; 401;
  someone else's booking and an unknown id give the same 404 and change
  nothing; 400 for a bad id; 409 after the start (start time written into
  the past directly); 409 for a cancelled event (cancelled through the real
  organizer endpoint); a cancelled booking stays `200` after the event
  starts; **rebooking** after a cancel makes a new active row; a cancel
  frees a full event's seat for someone else; **cancel + rebook at the same
  moment, 10 rounds**, never a 500; the `/mine` endpoint (null, active,
  ignores cancelled and others' bookings, 401/404/400). An `afterEach`
  checks `seatCountMismatches(db)` is empty after *every* test in the file.
- `web/src/bookings.ts`: `bookingAction(event, myBooking, loggedIn, now)`
  decides which control the page shows: `"cancel"` (you hold an active
  booking of an upcoming, scheduled event; even when it's full, because
  one of those seats is yours), `"book"`, `"login"` or `"none"`.
  `cancelBooking(id)` and `getMyBooking(eventId)` call the two endpoints.
  7 new unit tests.
- `web/src/pages/EventPage.tsx`: on load, a logged-in user's page also asks
  `/bookings/mine`, so "Cancel booking" shows after a reload, not only
  right after booking. Cancel asks `window.confirm` first, then calls the
  API; after book or cancel the page re-fetches the event (seats left) and
  `/mine` (so a failed cancel, e.g. you already cancelled in another tab,
  shows the true state). Errors appear as "Could not cancel: <message>".
- README: two API rows and curl lines.

### Concepts, with examples

- **Idempotent cancel: only the request that changed the row adjusts the
  counter.** `UPDATE ... WHERE ... AND status = 'active' RETURNING` either
  flips the row and returns it, or matches nothing. A double-click, step by
  step (event has 3 seats booked):
  - Click 1 (transaction A) and click 2 (B) arrive together.
  - A locks the event row. B wants the same lock and waits.
  - A: booking is active -> UPDATE returns the row -> seats_booked 3 -> 2.
    A commits.
  - B gets the lock. B's UPDATE now sees `status = 'cancelled'` -> zero
    rows -> no decrement. B reads the booking, sees it's cancelled, and
    returns the same `200`.
  - Result: 2, not 1. Both users of the button got a success, the seat was
    freed once.
- **Why "SELECT the status, then UPDATE" would double-decrement.** Same two
  clicks, but code that first does `SELECT status` and decides in
  JavaScript: A reads "active", B reads "active" (A hasn't committed yet),
  both run `seats_booked - 1`. 3 -> 1, and the event now claims one more
  free seat than exists: someone can overbook it. The check and the change
  must be the same statement (or the check must happen under a lock).
  That's the same idea as the booking gate in 012, in reverse.
- **Lock ordering and deadlock avoidance.** A deadlock is two transactions
  each holding a lock the other one needs, so neither can go on; Postgres
  notices after about a second and kills one (error `40P01`, a 500 for us).
  Booking takes its locks in this order: the **event row** (gate UPDATE),
  then a **booking row** (the INSERT; if the same user has an active
  booking whose cancel isn't committed yet, the unique index makes the
  INSERT wait for that cancel). If cancel went the other way, booking row
  first and then the event row:
  - Cancel (C) updates Ann's booking -> holds the booking row.
  - Rebook (R) takes the event row, then its INSERT waits for C (unique
    index, same event and user).
  - C now wants the event row to decrement -> waits for R.
  - C waits for R, R waits for C: deadlock.
  So cancel locks the event row first (`SELECT ... FOR UPDATE`), then the
  booking. Everyone takes the event first; they queue instead of circling.
  I checked this for real: removing `FOR UPDATE` makes the "cancel +
  rebook at the same moment" test fail with Postgres's `deadlock detected`.
  Locking the event first also settles the race with an organizer
  cancelling the event (which locks the same row): we either see the event
  as cancelled (409) or we finish first and our cancel stands. With only an
  `EXISTS` check and no lock, the check could read the event as scheduled
  a moment before the organizer's cancel commits.
- **404, not 403, for someone else's booking (privacy).** A booking says
  who is going where. If Bob tries `POST /v1/bookings/41/cancel` on Ann's
  booking and gets `403 FORBIDDEN`, he has learned that booking 41 exists.
  With 404 he can't tell it apart from an id that was never used. The
  ownership check sits in the SQL `WHERE`, so both cases are literally the
  same query result: no row.
- **The partial unique index lets you rebook.** `bookings_one_active` is a
  unique index on `(event_id, user_id) WHERE status = 'active'`. Only
  active rows are in it. Ann books (row 1, active), cancels (row 1 becomes
  cancelled and leaves the index), books again (row 2, active): allowed.
  Two *active* rows for Ann on the same event are still impossible. And the
  cancelled row stays as history, nothing is deleted.
- **The invariant test.** `seats_booked` is a *denormalized* counter: a copy
  of "how many active bookings" kept on the event so the gate can check
  seats in one row. Copies can drift, so every test in the file ends by
  asserting `seatCountMismatches(db)` is empty (for every event,
  seats_booked = count of active bookings). One rule checked everywhere
  catches bugs no single test thought of.
- **Which button to show is a hint, not a rule.** `bookingAction` uses the
  browser's clock and a copy of the event that may be a few seconds old.
  The server re-checks everything in the transaction and the page shows its
  409 if the hint was wrong.

### Interview lines

- "Cancel is one transaction: lock the event row, then a conditional
  UPDATE on the booking with `AND status = 'active' RETURNING`; only if a
  row comes back do I decrement the seat counter. A double-click frees the
  seat once, and I test it with five concurrent cancels."
- "Cancel is idempotent: a repeat returns 200 with the cancelled booking.
  'Already cancelled' is checked before the event's state, so a retry
  after the event started still succeeds."
- "Booking and cancel take locks in the same order, event row first. I
  proved the other order deadlocks with a cancel-and-rebook race test."
- "Someone else's booking is a 404, the same as a missing one, so the API
  never confirms who booked what."
- "The one-active-booking rule is a partial unique index, so cancelled
  rows don't block rebooking and history is kept."
- "Every test ends by checking seats_booked equals the number of active
  bookings: the denormalized counter can't drift silently."
- "The page asks a small authenticated endpoint, /events/:id/bookings/mine,
  whether I hold a seat, so the public event GET stays the same for
  everyone and can be cached."

### Explain-back questions

1. Two cancels of the same booking at once: how many seats get freed and
   why? *One. Only the UPDATE that flips active to cancelled returns a row,
   and only that request decrements.*
2. What does the second cancel return? *200 with the same cancelled
   booking; no counter changes.*
3. Why not SELECT the status first and then UPDATE? *Both requests could
   read "active" before either commits, and both would decrement.*
4. Why lock the event row before touching the booking? *Booking locks the
   event first too. Same order everywhere = no circular wait = no
   deadlock.*
5. Describe the deadlock with the wrong order. *Cancel holds the booking
   row and wants the event; rebook holds the event and its INSERT waits on
   the booking row (unique index). Each waits on the other.*
6. Bob cancels Ann's booking id. What does he get, and why not 403? *404
   BOOKING_NOT_FOUND; a 403 would tell him the booking exists.*
7. The event started 1 minute ago and the booking is active? *409
   EVENT_STARTED; nothing changes.*
8. The booking was already cancelled, and the event has since started?
   *200: already-cancelled is checked first; the user wanted "cancelled"
   and it is.*
9. How can Ann book again after cancelling when there's a unique index?
   *It's partial (`WHERE status = 'active'`); her cancelled row isn't in
   it.*
10. What is the invariant test checking? *For every event, seats_booked
    equals the number of active bookings, after every test.*
11. How does the page know to show "Cancel booking" after a reload?
    *It calls GET /v1/events/:id/bookings/mine, which returns the active
    booking or null.*
12. Why `{ booking: null }` and not 404 when you hold none? *"No booking"
    is a normal answer; a 404 already means "no such event" there.*
13. Why not add "my booking" to GET /v1/events/:id? *That endpoint is
    public and the same for everyone; per-user data would make it harder
    to cache and mix public and private data.*
14. After a cancel, the user replays the original booking's Idempotency-Key.
    What happens? *The stored 201 comes back (013's rule); to book again
    they need a new key.*
15. Where will the live update (018) be published? *After commit, and only
    when this request actually changed the row; never for a repeat.*

## 015 My bookings page

### What was built

- `api/src/bookings/schemas.ts` (new): `listMyBookingsQuerySchema`, the
  query of `GET /v1/me/bookings`: `when` is `"upcoming"` (the default) or
  `"past"`, anything else is `400 VALIDATION_FAILED`; plus the shared
  `limit` (1 to 50, default 20) and an optional `cursor`.
- `api/src/bookings/service.ts`:
  - `MyBooking`, the shape of one item: the booking's `id`, `status`,
    `createdAt`, `cancelledAt`; an `event` summary (`id`, `title`,
    `startsAt`, `location`, `status`); and two labels, `eventCancelled`
    and `detailsChanged`.
  - `myBookingsScope(userId, when)`: the cursor scope,
    `["me/bookings", 7, "past"]`. It holds the user AND the tab.
  - `myBookingsPageQuery(userId, when, after, limit)`: the SQL for one
    page. `bookings JOIN events`, `WHERE b.user_id = $1` (from the token),
    the tab's range (`starts_at > now()` or `<= now()`), the keyset
    condition after the cursor, `ORDER BY` and `LIMIT limit + 1`. The two
    labels are computed right in the SELECT. Exported so a test can
    `EXPLAIN` the exact SQL the service runs.
  - `listMine(userId, query)`: decode the cursor (with the scope for this
    user and tab), run the page query, hand rows to the shared `buildPage`.
- `api/src/bookings/routes.ts`: `GET /v1/me/bookings`, behind
  `requireAuth`. There is no user parameter in the URL at all: the list is
  always the token's user.
- No migration. The existing `bookings_user_id_idx` is used (see "index
  limits" below for why no better index exists without changing the
  schema).
- `api/src/bookings/mine.test.ts` (14 tests, real Postgres): 401; the exact
  item shape; upcoming is the default and includes cancelled bookings,
  soonest first; past is most recent first; bad `when` is 400; ties broken
  by booking id ascending in both tabs (including the same event booked,
  cancelled and booked again); paging through everything exactly once at
  limits 1, 2, 3 with starts_at values that differ only in microseconds;
  page size default and cap; someone else's bookings never appear; cursors
  from the other tab, another user, My events or garbage are all `400
  INVALID_CURSOR`; the "Event cancelled" label; `detailsChanged` true after
  a location or time edit made after booking; false when the edit came
  before the booking, or only touched title/description; and an `EXPLAIN`
  check that the query uses `bookings_user_id_idx`. Events with past
  `starts_at` are written straight into the table (no sleeping, no fake
  clock). The edits and some bookings go through the real endpoints, so
  the timestamps come from the database clock in the real order. An
  `afterEach` checks the seat counter invariant still holds.
- `web/src/bookings.ts`: the `MyBooking` type, `listMyBookings(when,
  cursor)` and `myBookingLabels(item)`, which turns an item into the
  badges to show, in order: "Booking cancelled", "Event cancelled",
  "Updated". 2 + 2 new unit tests (with the router test).
- `web/src/router.ts`: the `/my-bookings` route. `web/src/App.tsx`: the
  route and a "My bookings" header link when logged in.
- `web/src/pages/MyBookingsPage.tsx` (new): Upcoming and Past tabs; each
  tab is its own list component (`key={tab}`), so switching tabs starts
  that tab from its first page with its own cursor. Each item: the event
  title linking to the event page, the badges, the date in the viewer's
  timezone and the location; Load more at the bottom.
- `web/src/styles.css`: an orange "Updated" badge and the tab buttons.
- README: the API row and a curl line.

### Concepts, with examples

- **Keyset pagination over a join.** The rows are bookings, but the sort
  key comes from the joined event: `(e.starts_at, b.id)`. The cursor
  stores exactly that pair from the last row of the page, e.g.
  `{ startsAt: "2030-01-01T10:00:00.000001Z", id: 41 }` (41 is the
  booking id). The next page is "rows after that pair". The tiebreaker has
  to be unique per *row of the list*, so it's the booking id, not the event
  id: Ann can have two bookings of the same event (one cancelled, one
  active), same `starts_at`, and only the booking id tells them apart. If
  we broke ties by event id, both rows would have the same key, and a page
  ending between them would skip or repeat one.
- **Mixed sort directions (the past tab).** Past is `starts_at DESC,
  b.id ASC`. A row comparison `(a, b) < (x, y)` only works when both
  columns go the same way, so "after the cursor" is written out, like 010:
  `e.starts_at <= x AND (e.starts_at < x OR b.id > y)`, i.e. "an earlier
  start, or the same start and a bigger booking id". The upcoming tab goes
  ASC/ASC, so it can use the compact `(e.starts_at, b.id) > (x, y)`.
- **Filter-scoped cursors, and why mixing would be wrong.** The scope
  `["me/bookings", userId, when]` is inside the cursor. Take an upcoming
  cursor `{ startsAt: 2030-01-02, id: 9 }` and send it to the past tab:
  the past query would look for "started events earlier than 2030-01-02",
  which is *every* past booking, so you'd get page 1 again, labelled as if
  it were page 2. Worse with the user: Bob's cursor in Ann's list would
  start Ann's list at a spot in Bob's. Nothing private leaks (the WHERE
  still says `user_id = Ann`), but the page would be nonsense. So a wrong
  cursor is a loud `400 INVALID_CURSOR`, not a quiet wrong answer.
- **Deriving labels at read time vs storing flags.** We could have a
  `bookings.details_changed` column and set it on every booking when the
  organizer edits the event. That's a write to N booking rows on every
  edit, and it can drift (forget one code path and the flag is wrong
  forever). Instead the SELECT computes it each time:
  `COALESCE(e.details_changed_at > b.created_at, false)`, and
  `eventCancelled` is just `e.status = 'cancelled'`. One source of truth
  (the event row), nothing to keep in sync, and the cost is one comparison
  per row we already read.
- **`details_changed_at > created_at`, and why typo fixes don't trigger
  it.** The event edit (011) only moves `details_changed_at` when the
  location or start time really changes (compared with `IS DISTINCT
  FROM`), never for title or description. So for one booking:
  - Booked at 10:00, organizer moves the venue at 11:00:
    `11:00 > 10:00` -> "Updated". You need to know.
  - Venue moved at 09:00, you booked at 10:00: `09:00 > 10:00` is false.
    You booked the event as it already was; nothing changed *for you*.
  - Booked at 10:00, organizer fixes "Jaz night" -> "Jazz night" at 11:00:
    `details_changed_at` didn't move (still NULL), so no label. A typo fix
    doesn't change where you need to be or when.
  - Never changed: `details_changed_at` is NULL, `NULL > x` is NULL,
    `COALESCE(..., false)` makes it false.
- **Index limits with ORDER BY on a joined column.** A B-tree index can
  only hand back rows in order for columns of *its own* table. Our sort
  column, `starts_at`, lives in `events`; the filter column, `user_id`,
  lives in `bookings`. No single index covers both, so Postgres does: find
  this user's bookings with `bookings_user_id_idx`, join each to its event
  by primary key, filter by the tab, then **sort** them and take the first
  `limit + 1`. The sort happens on every page and covers all of this
  user's bookings in that tab, so deep pages don't get cheaper the way
  they do on the public list. That's fine here: one person has a handful
  or a few hundred bookings. At 100x (users with thousands of bookings),
  I'd denormalize: copy `starts_at` onto `bookings` (updated in the same
  transaction as an event's time edit), add an index on `(user_id,
  starts_at, id)`, and the keyset could jump straight to the page with no
  sort. The cost is a second copy of `starts_at` that has to be kept in
  step, so I wouldn't do it before it's needed. The `EXPLAIN` test checks
  the part we can promise: the user's rows are found by index, not by
  reading every booking.
- **Users only see their own data: authorization in the WHERE clause.**
  The route has no `?userId=` to tamper with; the service gets the id from
  the token and the SQL says `WHERE b.user_id = $1`. There's no "fetch,
  then check the owner in JavaScript" step that could be forgotten, and
  someone else's booking can't appear because it never matches the query.
  This also keeps user story 33 (nobody but the organizer sees that I
  booked): the only other place bookings are listed is the organizer's
  attendee list (016).
- **"Now" from the database.** The tab boundary is `starts_at > now()` in
  SQL, so the app server's clock can't disagree with the database's. A
  booking can move from Upcoming to Past between two Load more clicks;
  that's correct (the event started) and the cursor stays valid.

### Interview lines

- "My bookings is keyset-paginated over a join: the sort key is the
  event's start time plus the booking id, because the booking id is what's
  unique per row of this list."
- "The cursor is scoped to the user and the tab, so an Upcoming cursor on
  the Past tab is a 400, never a page of the wrong list."
- "'Event cancelled' and 'Updated' are computed in the SELECT, not stored.
  'Updated' is `details_changed_at > booking.created_at`, and only time or
  location edits move `details_changed_at`, so typo fixes don't alarm
  anyone."
- "I was honest about the index: the sort column is in another table, so
  Postgres finds the user's bookings by index and sorts them. Fine per
  user; at 100x I'd denormalize starts_at onto bookings and index
  (user_id, starts_at, id)."
- "Authorization is in the WHERE clause: the user id comes from the token
  and there's no parameter to ask for anyone else's list."

### Explain-back questions

1. Why is the tiebreaker the booking id, not the event id? *One user can
   have two bookings of the same event (cancelled and active); only the
   booking id is unique per row.*
2. Why is the past tab's keyset condition written out instead of `(a, b) <
   (x, y)`? *It sorts starts_at DESC but id ASC; a row comparison needs
   both in the same direction.*
3. What would happen if the past tab accepted an upcoming cursor? *It
   would start from a meaningless point (usually "everything"), showing
   page 1 again as if it were page 2. So it's 400 INVALID_CURSOR.*
4. What's in the cursor scope? *`["me/bookings", userId, when]`.*
5. Booked at 10:00, venue moved at 09:00. Is it "Updated"? *No: 09:00 is
   not after 10:00; you booked the event as it already was.*
6. Booked, then the title changed. "Updated"? *No: title edits don't set
   details_changed_at.*
7. Why compute the labels at read time? *One source of truth (the event
   row), no N-row writes on each edit, nothing to drift.*
8. Why COALESCE in the detailsChanged expression? *details_changed_at is
   NULL if never changed, and NULL > x is NULL; COALESCE makes it false.*
9. Which index does the query use, and what can't it do? *bookings_user_id_idx
   finds the user's rows; it can't give them in starts_at order, so
   Postgres sorts them.*
10. What would you change at 100x? *Copy starts_at onto bookings, keep it
    in step on event edits, index (user_id, starts_at, id).*
11. How do you make sure Bob never sees Ann's bookings? *`WHERE b.user_id =
    $1` with the id from the token; no user parameter exists.*
12. Are cancelled bookings listed? *Yes, in both tabs, with a "Booking
    cancelled" badge.*
13. Why `when=all` is a 400 instead of showing upcoming? *A typo should be
    an error the client notices, not a silently different list.*
14. Whose clock decides upcoming vs past? *The database's (`now()` in the
    query).*

## 016 Attendee list

### What was built

- `api/src/events/schemas.ts`: `listAttendeesQuerySchema` (just `limit`
  1 to 50, default 20, and an optional `cursor`) and
  `attendeeCursorKeySchema`, what the cursor holds: `{ bookedAt, id }`,
  where `bookedAt` is the booking's `created_at` as Postgres text with six
  microsecond digits (`"2029-06-01T10:00:00.000002Z"`) and `id` is the
  booking id. Checked strictly, because anyone can forge a cursor.
- `api/src/events/service.ts`:
  - `Attendee`, the shape of one item: `{ bookingId, displayName, email,
    bookedAt }`. Nothing else (see "data minimization" below).
  - `attendeesScope(eventId)`: the cursor scope, `["events/attendees", 12]`.
    A cursor from event 11's list used on event 12 is `400 INVALID_CURSOR`.
  - `attendeesPageQuery(eventId, after, limit)`: the SQL for one page:
    `bookings JOIN users`, `WHERE b.event_id = $1 AND b.status = 'active'`,
    then `(b.created_at, b.id) > ($2, $3)` after a cursor, `ORDER BY
    b.created_at, b.id`, `LIMIT limit + 1`. It also selects
    `to_char(b.created_at AT TIME ZONE 'UTC', ...)` as `created_at_key`,
    the microsecond text for the cursor (the same pattern as
    `starts_at_key`). Exported so a test can `EXPLAIN` it.
  - `listAttendees(eventId, userId, query)`: first the authorization check
    (`SELECT organizer_id FROM events WHERE id = $1`: no row is 404, someone
    else's id is 403), and only then decode the cursor and run the page
    query through the shared `buildPage`. So a stranger never learns
    anything from the list, not even whether their cursor was valid.
- `api/src/events/routes.ts`: `GET /v1/events/:id/attendees` behind
  `requireAuth` (401 first), the id validated by the same `eventIdSchema`
  as the other event routes.
- No migration: the index `bookings_event_created_at_id_idx (event_id,
  created_at, id)` was created for this list in 0004.
- `api/src/events/attendees.test.ts` (12 tests, real Postgres): 401 with
  no token or a bad one; 404 for an unknown event and 400 for `abc`; 403
  for someone who booked the event but isn't its organizer (and their own
  email isn't in the response); the exact item shape; active only, in
  booking order, ties by booking id, another event's attendees never
  appear; paging through everything exactly once at limits 1, 2 and 3
  with `created_at` values that differ only in microseconds (written
  straight into the table); paging stays stable when someone cancels and
  someone else books between pages; default 20 and cap 50; cursors from
  another event's list, from My events, or garbage are all `400
  INVALID_CURSOR`; a cancelled event's attendees are still shown to its
  organizer; the public `GET /v1/events/:id` and `GET /v1/events` never
  contain an attendee's name or email; and an `EXPLAIN` check (below). An
  `afterEach` checks the seat counter invariant.
- `web/src/attendees.ts` (new): the `Attendee` type,
  `listAttendees(eventId, cursor)` and `appendAttendees` (Load more that
  never shows the same booking twice; keyed by `bookingId`). 4 unit tests.
- `web/src/pages/MyEventsPage.tsx`: each event in "Your events" gets a
  "Show attendees" button. Clicking it loads the first page (name, email as
  a `mailto:` link, booked-at in your timezone), with "Load more
  attendees" when there's a next page and "Hide attendees" to close it.
  Showing again reloads page one, so it's never stale. Loading only on
  click means /my-events doesn't fire one query per event on every visit.
- `README.md`: the API table row.

### Decision: cancelled events keep their attendee list

Cancelling an event leaves its bookings active (010: a soft delete, the
bookings are marked "Event cancelled" for the attendee). The organizer is
exactly the person who may need to email those people ("sorry, we've
cancelled, here's what happens next"), so the list stays available for
cancelled and past events. Noted in docs/todo-for-aly.md to confirm.

### Concepts, with examples

- **Authorization = authentication + ownership, checked on the server.**
  Authentication answers "who are you?" (the JWT, checked by
  `requireAuth`: no token or a bad one is 401). Ownership answers "is this
  yours?" (`events.organizer_id === userId`, checked in the service: not
  yours is 403). Both happen on the server for every request. Hiding the
  "Show attendees" button for other people's events would not be
  security: anyone can send `GET /v1/events/12/attendees` with curl.
  Example: Bob booked Ann's event 12. Bob's token is valid (authenticated),
  but he isn't the organizer, so he gets 403 and no emails.
- **403 vs 404: the decision rule.** Ask: "does the error itself reveal
  something the caller couldn't already know?" Event 12 is public (anyone
  can `GET /v1/events/12`), so "403, not your event" tells Bob nothing new;
  it's the honest answer and helps clients show "you're not the
  organizer". A booking is private: if `GET /v1/bookings/55` said 403 to
  Bob, he'd learn booking 55 exists (and could probe who booked what), so
  it says 404 for both "doesn't exist" and "not yours". Same rule, two
  answers, because one resource's existence is public and the other's
  isn't. The checks also run in a fixed order: existence (404), then
  ownership (403), then the request details (bad cursor = 400), so the
  answer never leaks more than the step before allows.
- **Data minimization.** Return only the fields the screen needs. The
  organizer needs to know who's coming and how to reach them: display
  name, email, when they booked, plus the booking id as a stable key. Not
  the user id (an internal number that could be used to correlate people
  across events), not the booking status (the list is active-only by
  definition), not anything about the attendee's other bookings. And the
  email appears in exactly one place in the whole API: this owner-only
  list. The public event endpoints show the organizer's display name only,
  never an email, and never attendees; a test checks that.
- **Composite index matching filter + order.** The query is `WHERE
  event_id = 12 ORDER BY created_at, id`. The index is `(event_id,
  created_at, id)`. In a B-tree, entries are sorted by the first column,
  then the second, then the third. So all of event 12's entries sit next
  to each other, already in `created_at, id` order. Postgres jumps to
  "event 12, after the cursor" and reads the next 21 entries: no sort, no
  scan of the event's other bookings, page 1 and page 100 cost the same.
  If the index were `(created_at, event_id)` instead, event 12's rows
  would be scattered through the whole index. Rule of thumb: equality
  columns first, then the ORDER BY columns in the same order.
  `status = 'active'` is not in the index, so cancelled rows are read and
  skipped (a "Filter" in the plan); that's cheap because cancellations are
  a small share.
- **Proving it with EXPLAIN, honestly.** On an empty table the planner
  can't tell the indexes apart and picked `bookings_one_active (event_id,
  user_id)` and then sorted. That's a correct choice for zero rows, not a
  bug. So the test builds a realistic shape inside a transaction that's
  rolled back: one event with 2,000 bookings, `ANALYZE` for fresh
  statistics, then `EXPLAIN` the exact page query. With real numbers the
  planner chooses `bookings_event_created_at_id_idx` and the plan has no
  Sort. Rolling back means no other test ever sees those rows or stats.
- **Keyset pagination, recap.** The cursor holds the last row's sort key,
  `{ bookedAt, id }`. The next page is `WHERE (created_at, id) > (that
  key)`. Compared with `OFFSET 20`: if someone on page 1 cancels while
  you're reading, OFFSET would shift everything up by one and you'd miss
  an attendee; the keyset says "after this exact booking", so nothing is
  skipped or repeated (there's a test for exactly that). The tiebreaker
  (booking id) makes the order total, so two bookings at the same instant
  still have a fixed order. And the timestamp travels as Postgres text
  with microseconds, because bookings made in the same millisecond (easy
  when two people click at once) would merge if we used a JS Date, and the
  next page would skip one.

### Interview lines

- "Authorization is authentication plus ownership, both on the server:
  requireAuth gives 401, the service compares the event's organizer_id
  with the token's user id and gives 403."
- "I return 403 here but 404 for someone else's booking. The rule: 403 is
  fine when the resource's existence is already public, 404 when a 403
  would leak that it exists."
- "The attendee list is the only place an email leaves the API, and only
  for the organizer. That's data minimization: name, email, booked-at,
  booking id, nothing else."
- "The composite index (event_id, created_at, id) matches the WHERE and
  the ORDER BY column for column, so each page is an index range read with
  no sort. I verified it with EXPLAIN against realistic data, not an empty
  table."
- "Cursors are scoped to one event's list, so a cursor from another event
  is a 400, never a page of the wrong list."

### Explain-back questions

1. A logged-in attendee asks for the list. Status? *403 FORBIDDEN: they're
   authenticated but not the organizer.*
2. Why 403 and not 404 here? *The event is public; 403 reveals nothing new.*
3. Why 404 for someone else's booking instead? *A 403 would confirm the
   booking exists.*
4. In which order are the checks done, and why? *Token (401), event exists
   (404), ownership (403), then query/cursor (400). Each step reveals no
   more than the one before allows.*
5. Which fields come back, and why not the user id? *bookingId,
   displayName, email, bookedAt. The user id isn't needed and could link
   people across lists.*
6. Are cancelled bookings shown? *No, active only.*
7. Can the organizer see attendees of a cancelled event? *Yes: those
   bookings are still active and the organizer may need to contact them.*
8. Why does the index start with event_id? *It's the equality filter; all
   of one event's entries are then next to each other, in created_at, id
   order.*
9. Why is the EXPLAIN test run on 2,000 rows with ANALYZE? *On an empty
   table the planner legitimately picks another plan; realistic stats make
   the check meaningful and stable. It's rolled back afterwards.*
10. Someone cancels while you're on page 1. Does page 2 skip anyone?
    *No: the cursor is "after booking X", not "skip 20 rows".*
11. Why is bookedAt in the cursor text and not a JS Date? *JS Dates keep
    milliseconds only; two bookings in the same millisecond would merge
    and one could be skipped.*
12. What happens with event 11's cursor on event 12's list? *400
    INVALID_CURSOR: the scope is ["events/attendees", 11].*
13. Why load attendees only on "Show attendees"? *Most visits don't need
    them; loading every event's list up front would be one query per event.*

## 017 Rate limit booking and event creation

### What was built

- `api/src/bookings/routes.ts`: a `booking-user` limiter, 10 requests per
  minute, made with the same `rateLimit(...)` factory as the auth limits
  from 007. Its key function is `String(userIdOf(req))`: the user id from
  the access token. It sits in the route's middleware list *after*
  `requireAuth(auth)` and *before* the handler:
  `router.post("/events/:id/bookings", requireAuth(auth), bookingPerUser, handler)`.
  The router now takes `limits` (Redis, logger, clock) as a dependency.
- `api/src/events/routes.ts`: an `event-create-user` limiter, 10 per hour,
  same pattern, on `POST /v1/events`.
- `api/src/app.ts`: builds the `limits` object once (`{ redis, logger, now }`)
  and passes it to the auth, events and bookings routers, so all limits use
  the app's clock (tests move it with `setNow`).
- `api/src/user-rate-limits.test.ts` (new, 9 tests): 11th booking request in
  a minute is 429 with the right `Retry-After` and takes no seat; the next
  minute works again; failures and idempotent replays count; two users have
  separate buckets; requests with a bad token are 401 and don't count; the
  11th event in an hour is 429 (and no 11th row is stored), the next hour
  works; invalid (400) create requests count; no warning while Redis is up;
  with Redis down both routes still work and each limiter logs one warning.
- `api/src/bookings/cancel.test.ts`: the "cancel and rebook at the same
  moment" test runs 10 rounds of up to 2 booking requests for one user,
  which is more than 10 a minute. It now moves the app clock one minute per
  round, so each round lands in a fresh window. Nothing it checks changed;
  it's still a test about locking, not about the limit. (No other test
  makes more than 10 bookings or events per user through the API: the
  list/paging tests already insert rows straight into the database.)
- `web/src/api.ts`: `rateLimitMessage(retryAfter)` turns the header into
  "Too many requests, try again in 40 seconds." (or "in 2 minutes", or "in
  a moment" if the header is missing or not whole seconds). `apiRequest`
  uses it for every `RATE_LIMITED` error, so the Book button ("Could not
  book: Too many requests, try again in 40 seconds.") and the create-event
  form show it without page-specific code. Login gets it for free.
- `web/src/api.test.ts`: 4 tests for the message logic and the 429 path.
- README rate-limit table, `docs/design.md` (who counts, replays count).

### Concepts, with examples

- **Keying by user vs by IP.** Before login, the only thing we know about a
  caller is their IP, so sign-up and login are per IP. After login we know
  exactly who they are, and the user id is a better key: a whole office
  behind one IP (NAT) doesn't share one booking budget, and one person
  can't dodge the limit by switching from Wi-Fi to 4G. Example: Sam and Lee
  on the same café Wi-Fi each get 10 bookings a minute.
- **Where the limiter sits in the chain.** Express runs middleware left to
  right: `requireAuth` → limiter → handler. The limiter needs the user id,
  which only exists after `requireAuth`. Bonus: a flood of requests with no
  or bad tokens is rejected with 401 before it touches Redis or anyone's
  counter, so nobody can burn your budget without your token. The limiter
  still runs *before* the handler, so a refused request never reaches the
  booking transaction (the test checks `seats_booked` stays 0).
- **Limits as abuse control on a public demo.** There's no admin role to
  delete spam. The event limit (10 an hour) bounds what one account can do
  until the nightly reset; the booking limit (10 a minute) stops a script
  from hammering the booking transaction. Not a complete defence (someone
  can sign up more accounts, which is itself limited to 5 per IP an hour),
  but it turns "unbounded" into "small and bounded".
- **Rate limiting vs idempotent retries.** Decision: every request counts,
  replays too. A replay with the same `Idempotency-Key` is cheap (one
  SELECT) but still a request; a client that retries 11 times in a minute
  is buggy or abusive either way. The web app only retries on a click after
  a network error, so a real person never gets near 10. If a replay *is*
  refused with 429, nothing is lost: the booking already exists and the
  next retry after `Retry-After` gets the stored 201.
- **Showing Retry-After to users.** The API's message is deliberately
  generic ("try again later"); the header carries the exact number. The web
  app reads it and says "try again in 40 seconds", which is more useful
  than "something went wrong" and stops people clicking repeatedly. It's
  done once, in the fetch wrapper, so every screen benefits.
- **Fail open (reused).** With Redis down both routes still work and each
  limiter logs one warning a minute. Booking correctness never depended on
  Redis: Postgres's transaction stops overbooking either way.

### Interview lines

- "After login I rate-limit by user id, not IP: it's the identity I trust,
  it's fair to people behind shared IPs, and switching networks doesn't
  reset it."
- "The limiter is middleware after authentication, so unauthenticated
  floods are 401s that never touch a user's counter, and before the
  handler, so a 429 never reaches the database transaction."
- "Idempotent replays count toward the limit. Idempotency makes retries
  safe; rate limiting makes them bounded. They solve different problems."
- "The client turns Retry-After into 'try again in 40 seconds' in one place,
  the fetch wrapper."

### Explain-back questions

1. Why per user and not per IP for booking? *We know who they are after
   auth; shared IPs (NAT) would otherwise share one budget, and switching
   networks would reset it.*
2. Why must the limiter come after `requireAuth`? *Its key is the user id,
   which `requireAuth` sets. Also, bad-token requests get 401 without
   counting.*
3. Why before the handler? *So a refused request never starts the booking
   transaction.*
4. Does a replay with the same Idempotency-Key count? *Yes, every request
   counts. If it's refused, the booking still exists and a later retry
   replays it.*
5. User makes 10 bookings at 12:00:10. When can they book again, and what
   does Retry-After say at 12:00:20? *At 12:01:00; it says 40.*
6. What does the user see in the web app? *"Could not book: Too many
   requests, try again in 40 seconds."*
7. Redis is down. Can people still book? *Yes, fail open, one warning a
   minute per limiter. Overbooking is still impossible: that's Postgres.*
8. Why did the cancel/rebook test change? *It made up to 20 booking
   requests in a minute for one user; it now moves the app clock a minute
   per round. Its assertions are unchanged.*
9. Why not count only successful bookings? *A failed request still costs a
   transaction; abuse looks like many failures (e.g. 409s), so they must
   count.*

## 018 Live seat count over SSE

### What was built

- `api/src/live.ts` (new, the "live updates" deep module). One factory,
  `createLiveUpdates({ publisher, subscriber, logger, heartbeatMs })`, with a
  small interface:
  - `publish(update)`: sends `{ eventId, version, seatsLeft, status, title,
    location, startsAt }` as JSON
    to the Redis channel `event-updates`. It never throws: if Redis is down it
    logs `live update not published` and returns. The change it describes is
    already committed, so a Redis problem must not turn a successful booking
    into an error.
  - `openStream(eventId, res)`: turns an HTTP response into an SSE stream. It
    adds `res` to a `Map<eventId, Set<Response>>` *first*, then sends the
    headers (`Content-Type: text/event-stream`, `Cache-Control: no-cache,
    no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`) with
    `res.flushHeaders()`. It starts a `setInterval` that writes `: ping` every
    25 s, and on the response's `close` event removes the connection and
    clears the timer.
  - When a message arrives on the subscriber connection, it is validated with
    zod (anything malformed is logged and dropped), and written as
    `data: <json>\n\n` to every response in that event's Set, and nobody else.
  - `connectionCount()` (for tests), `ready` (resolves once Redis confirms the
    SUBSCRIBE), `close()` (ends every stream and unsubscribes, for shutdown).
- `api/src/events/routes.ts`: `GET /v1/events/:id/stream`. Validates the id,
  checks the event exists (normal JSON `404 EVENT_NOT_FOUND` while it's still
  a normal request), then hands the response to `live.openStream`. Public, no
  login: the seat count is public anyway.
- `api/src/bookings/service.ts`: `createBookingsService({ db, publish })`.
  - `book`: the gate UPDATE's `RETURNING` gives the event's columns right
    after the seat was taken (`LIVE_COLUMNS`: id, version, seats left,
    status, title, location, starts_at), and `takeSeat` turns them into the
    live update. That value is saved in a variable inside the
    transaction, and `publish` is called only after `withTransaction` has
    returned (i.e. after COMMIT), and only if a seat was really taken (a
    replay leaves it null).
  - `cancel`: the UPDATE that gives the seat back now has
    `RETURNING ${LIVE_COLUMNS}` too; only the
    request that actually flipped the booking sets the update, and it is
    published after commit.
- `api/src/events/service.ts`: `createEventsService({ db, publish })`. Cancel
  and edit publish `liveUpdateOf(event)` (the live fields of the event they
  return, including the new title, place and time after an edit) only on the `rowCount === 1` path: the real change. The repeat
  cancel and the refused edits publish nothing.
- `api/src/app.ts`: `createApp` takes `live` and passes `live.publish` to
  both services and `live` to the events router.
- `api/src/index.ts`: a second Redis connection, `subscriber`, for SUBSCRIBE,
  with ioredis's offline queue left on (see concepts). On shutdown:
  `server.close()` (no new connections), then `live.close()` (end every SSE
  stream), then wait for the server to finish, then close Postgres and both
  Redis connections. Without ending the streams, `server.close()` would wait
  for them forever (until the 10 s forced exit).
- `api/src/testing/sse.ts` (new): `startServer(app)` (a real server on a free
  port; `close()` also cuts open streams), `openSse(url)` (an SSE client on
  `node:http` that parses frames: `next()`, `nextMessage()`, `body()`,
  `close()`; every wait has a 2 s limit so a broken test fails instead of
  hanging), `waitFor(check)` (re-checks each event-loop turn, no fixed sleeps).
  Supertest can't be used for streams: it waits for the response to end.
- `api/src/testing/app.ts`: `useTestApp` now builds a real `live` with its own
  subscriber connection, waits for `live.ready` in `beforeAll`, closes it in
  `afterAll`, and returns `live`. New option `heartbeatMs`.
- `api/src/testing/live.ts` (new): `noLiveUpdates()` for the few tests that
  call `createApp` directly and never open a stream (health, app, logging).
- `api/src/live.test.ts` (new, 9 tests): headers; a message reaches only that
  event's streams; every watcher gets it; two instances fan out through
  Redis; `: ping` with `heartbeatMs: 20`; a hang-up is forgotten; `close()`
  ends streams; malformed channel messages are ignored and logged; a failed
  publish (Redis down) is logged and doesn't throw.
- `api/src/events/stream.test.ts` (new, 14 tests, real HTTP, real Postgres
  and Redis): 404 and 400; a booking announces the new version and seat
  count; EVENT_FULL, a rolled-back booking (ALREADY_BOOKED after the seat was
  taken), an idempotent replay, a repeat booking cancel, a repeat event
  cancel and a refused edit announce nothing; cancel booking, cancel event
  and edit announce; **two instances** (`a` and `b`, each its own app and
  subscriber on Redis DB 1): a booking through A reaches a stream on B;
  disconnect cleanup; with Redis down a booking still succeeds.
- `web/src/live.ts` (new): pure rules `newer(current, incoming)`,
  `applyUpdate(event, update)`, `parseLiveUpdate(text)`, and
  `watchEvent(id, { onEvent, onFetchFailed })`, which opens the
  `EventSource`, fetches the event, refetches on every `open` (first connect
  and every reconnect), lays newer messages over the event, and returns
  `stop()` and `refresh()`. EventSource and fetch are parameters, so it is
  tested with fakes.
- `web/src/live.test.ts` (new, 19 tests): the version rules; stream opened
  before the fetch; an older message ignored; a message that beats the first
  fetch is kept if newer; refetch on reconnect with out-of-order answers;
  404 closes the stream; a failed refetch keeps the page; `stop()`.
- `web/src/pages/EventPage.tsx`: uses `watchEvent` in its effect and calls
  `stop()` in the cleanup (leaving the page closes the stream). The page's
  own refresh after Book/Cancel goes through the watcher, so a slow fetch
  can't overwrite a newer live update. The Book/Cancel button follows live
  changes (sold out, event cancelled) because it is derived from the event.
- README: the endpoint, the message format, and `curl -N`.

### Follow-up: time and place update live too

PRD user story 7 says the page updates live when the event is cancelled
*or its time or location changes*. The first version sent only seats and
status, so a moved event only showed on the next fetch. Now every message
also carries `title`, `location` and `startsAt`:

- `api/src/live.ts`: the zod schema has the three new string fields, so
  only they (and the old four) ever reach a browser.
- `api/src/events/service.ts`: `liveUpdateOf` copies them from the event;
  the edit path already published it, so an edit now announces its new
  values.
- `api/src/bookings/service.ts`: booking and cancelling also send them
  (from the same `RETURNING`), so every message is a complete "live" copy
  and the page never mixes an old place with a new version.
- `web/src/live.ts`: `parseLiveUpdate` requires the new fields and
  `applyUpdate` lays them over the event, under the same "only if the
  version is higher" rule.
- Why the title but not the description: all three are short and equally
  simple to send; the description can be long and would go to every
  watcher on every booking, so it waits for the next fetch.
- Tests: a stream test edits the location and time and expects them in the
  message; web tests check they are applied when newer, ignored when older,
  and that a message missing them is rejected.

### Concepts, with examples

- **Polling vs long polling vs SSE vs WebSockets.** Polling: the page asks
  "how many seats?" every 5 s; simple, but 1,000 open pages = 200 requests a
  second, mostly answered "same as before", and updates are up to 5 s late.
  Long polling: the server holds each request open until something changes,
  then the client asks again; fewer empty answers, but a new request per
  update. SSE: one long HTTP response the server keeps writing to; one-way,
  server to browser. WebSockets: a two-way channel after an HTTP "upgrade",
  needs its own protocol handling and a library. Our data only flows one way
  (the browser never sends anything on this channel; bookings are normal
  POSTs), so SSE is the simplest thing that fits: plain HTTP, built into
  browsers, automatic reconnect, no dependency.
- **The SSE wire format.** Text, one frame per blank line:
  `data: {"eventId":1,"version":7,"seatsLeft":38,"status":"scheduled"}\n\n`.
  A line starting with `:` is a comment that the browser ignores
  (`: ping\n\n`). The browser's `EventSource` reads frames and fires a
  `message` event per `data:` frame. If the connection drops it reconnects by
  itself after a few seconds and fires `open` again. A 404 (not
  `text/event-stream`) makes it give up for good, which is why the existence
  check comes before `openStream`.
- **Heartbeats and idle proxies.** Between the browser and us sit proxies
  (Render's, a company proxy, nginx in issue 022). Many close a connection
  that has sent nothing for 30 to 60 s. A booking might not happen for
  minutes, so every 25 s we send `: ping`: a few bytes that count as traffic.
  `X-Accel-Buffering: no` tells nginx not to collect output in a buffer, and
  `no-transform` tells proxies not to compress it (compression would hold
  bytes back until a block fills).
- **Redis pub/sub fan-out across instances.** Each API instance only knows
  its own connections. Example: Ann's browser is connected to instance B;
  Bob's booking is handled by instance A. A commits and runs `PUBLISH
  event-updates {...}`. Redis sends the message to every connection
  subscribed to `event-updates`: both A's and B's subscriber. B looks up
  event 1 in its Map, finds Ann's response, and writes the frame. A finds no
  watchers and does nothing. Pub/sub is fire-and-forget: Redis doesn't store
  the message, and an instance that is disconnected at that moment never
  gets it. That's acceptable because of the next two points.
- **Publish after commit, never before or inside the transaction.** Inside
  the transaction the change isn't real yet. Example: Ann already has a
  seat; she books again. The gate UPDATE takes a second seat (seats left 8),
  then the one-active-booking index refuses the INSERT, and everything rolls
  back (seats left still 9). If we had published right after the UPDATE,
  every browser would show 8 for a seat that was never taken. So publish
  runs after `withTransaction` returns, which only happens after COMMIT. The
  test "never announces a rolled-back booking" does exactly this, and it
  fails if you move `publish` into the transaction (I tried). The trade-off:
  if the process dies between COMMIT and PUBLISH the message is lost, and
  the next message or a refetch fixes it.
- **Absolute values + version handle loss, duplicates and reordering.** A
  message says "38 seats left, version 7", not "one fewer". A duplicate
  changes nothing; a lost one is overwritten by the next. Order: two
  bookings commit on two instances; their messages could reach a browser in
  the wrong order (version 8 then version 7). The browser keeps the higher
  version (`newer`) and ignores 7, so it never jumps back to a stale count.
  `version` goes up in the same UPDATE as the change, so it orders changes
  exactly as Postgres did.
- **Refetch on reconnect: the database is the source of truth.** The stream
  is a hint. Example: Ann's laptop sleeps for 10 minutes; 5 bookings happen;
  pub/sub didn't keep them. When EventSource reconnects it fires `open`, and
  the page fetches `GET /v1/events/:id`, which reads Postgres. The page opens
  the stream first and fetches on `open`, because the server registers the
  connection before it answers: any change after that comes as a message,
  any change before it is in the fetch. A message that arrives before the
  first fetch answers is kept and applied if it's newer than the fetch.
- **Connection cleanup and memory leaks.** Each open stream is a Response in
  a Map plus a timer. If we never removed them, every closed tab would leave
  both behind forever: memory grows, and the timer keeps writing to a dead
  socket. The response's `close` event fires when the browser goes away, and
  the cleanup deletes the entry and clears the timer (the test checks
  `connectionCount()` drops to 0). On the browser side, the page closes its
  EventSource when you leave it.
- **Why the subscriber needs its own connection.** After `SUBSCRIBE`, Redis
  puts that connection in "subscriber mode": it may only (un)subscribe or
  ping. If the rate limiter's `INCR` went down it, Redis would refuse it. So
  `index.ts` opens a second connection. Its options differ on purpose: the
  main client has `enableOfflineQueue: false` so requests fail fast while
  Redis is down; the subscriber keeps the offline queue (the default)
  because its only command is the one SUBSCRIBE at startup, which should
  wait for the connection rather than fail for good, and no request ever
  waits on it. After a reconnect ioredis re-sends the SUBSCRIBE itself
  (`autoResubscribe`).
- **Not holding up graceful shutdown.** `server.close()` waits for open
  connections to finish, and an SSE response never finishes. So shutdown
  ends the streams itself (`live.close()`); browsers see the end and
  reconnect, behind a load balancer to another instance.

### Interview lines

- "Seat updates are one-way, so I used Server-Sent Events: plain HTTP,
  built into the browser with auto-reconnect, no WebSocket library."
- "Each instance holds its own SSE connections; Redis pub/sub fans every
  update out to all instances, so a booking on server A reaches a browser on
  server B. I have a test with two app instances on one Redis that proves it."
- "I publish only after commit. A rolled-back booking is never announced;
  there's a test where the seat is taken and then the transaction rolls
  back, and the stream stays silent."
- "Messages carry absolute values and the event's version, so loss and
  duplicates don't matter, and the client ignores anything older than what
  it has, so reordering doesn't either."
- "Pub/sub is fire-and-forget, so the client refetches over REST on every
  reconnect. The database is the source of truth; the stream is a hint."
- "Every 25 seconds I send an SSE comment so idle proxies don't cut the
  connection, and I clean up each connection on close so closed tabs don't
  leak memory or timers."

### Explain-back questions

1. Why SSE and not WebSockets? *Data only flows server to browser; SSE is
   plain HTTP, built in, auto-reconnects, needs no library.*
2. What does one message look like on the wire? *`data: {json}` then a blank
   line. A line starting with `:` is a comment.*
3. Why `: ping` every 25 s? *Proxies close connections that look idle
   (often after 30 to 60 s).*
4. Ann is on instance B, Bob books on A. How does Ann see it? *A publishes
   to Redis; B's subscriber gets it and writes it to Ann's stream.*
5. Why publish after commit? *Before commit the change may still roll back;
   we'd announce a seat that was never taken.*
6. What if Redis is down when we publish? *The booking still succeeds (it's
   committed); the failure is logged; the next message or a refetch fixes
   the browser.*
7. Messages for version 8 then 7 arrive. What does the page show? *Version
   8; 7 is older and ignored.*
8. Why does the page refetch on every reconnect? *Pub/sub keeps nothing, so
   messages sent while disconnected are lost; the database has the truth.*
9. Why open the stream before fetching? *So no change falls between the
   fetch and the subscription; the refetch on `open` closes the gap.*
10. Does an idempotent replay publish? *No, it changed nothing.*
11. Why a separate Redis connection for SUBSCRIBE? *A subscribed connection
    can't run other commands, like the rate limiter's INCR.*
12. What happens when a browser tab closes? *The response's `close` event
    fires; we remove it from the Map and clear its timer.*
13. Why must shutdown end the streams? *`server.close()` waits for every
    connection to finish and an SSE stream never does.*
14. Why is the 404 checked before switching to SSE? *Once headers are sent
    we can't send a JSON error; and EventSource stops retrying on a 404.*
15. An organizer moves the event to another hall. How does an open page
    find out? *The edit publishes a message with the new location and a
    higher version; the page applies it. The description is not sent; it
    comes with the next fetch.*

## 019 Event list cache

### What was built

- `api/src/list-cache.ts` (new, the "list cache" deep module, PRD #7). One
  factory, `createListCache({ redis, logger, ttlSeconds = 30, now })`, with
  two functions:
  - `getOrLoad(filter, cursor, loader)`: reads `events:list:ver` (missing
    counts as 0) **first**, then `GET events:list:v{ver}:{filter}:{cursor or
    "-"}`. A hit is parsed and returned. A miss runs `loader()` (the Postgres
    query), stores its result with `SET key json EX 30` under the `ver` it
    read at the start, and returns it. If the loader throws (e.g.
    `INVALID_CURSOR`), nothing is stored. A value that isn't valid JSON is
    treated as a miss.
  - `invalidate()`: `INCR events:list:ver`. That is the whole invalidation.
  - Any Redis error, on read, write or invalidate, is caught: the request
    goes on with Postgres, and a warning `list cache bypassed: redis
    unavailable` is logged at most once a minute (same throttle as the rate
    limiter). The cache can never fail a request.
- `api/src/events/schemas.ts`: three small functions.
  - `canonicalInstant(value)`: one spelling per instant.
    `2030-01-01T01:00:00+01:00` and `2030-01-01T00:00:00Z` both become
    `2030-01-01T00:00:00.000Z`. It uses `toISOString`, but a JS Date only
    keeps milliseconds, so digits past the millisecond are cut off first and
    put back after (`...00.123456-05:00` → `...05:00:00.123456Z`); otherwise
    `from=...00.000001Z` would quietly mean `...00.000Z` and match a
    different set of events.
  - `canonicalListQuery(query)`: the parsed query with from / to canonical.
  - `listCacheFilter(query)`: `{"limit":20,"from":null,"to":null}`, always
    in that key order, built from the **zod-parsed** query (so the default
    limit of 20 is already filled in), never from the raw query string.
- `api/src/events/service.ts`:
  - `listPublic` now canonicalises the query, then calls
    `listCache.getOrLoad(listCacheFilter(query), query.cursor, () =>
    loadPublicPage(query))`. `loadPublicPage` is the old body, unchanged.
    The cursor scope is built from the canonical query too, so a cursor made
    with `+01:00` works with the `Z` spelling. Without that, two readers who
    share one cache key but spelled `from` differently would get a
    `nextCursor` whose scope only matched one of them.
  - `create`, and `edit` / `cancel` when the UPDATE really changed a row,
    `await listCache.invalidate()` right after the write commits. A refused
    edit (409) or a repeated cancel (idempotent, no change) doesn't.
  - Bookings and booking cancels don't invalidate (they're in the bookings
    service, which never sees the cache).
- `api/src/app.ts`: builds the cache with the app's Redis client, logger and
  clock, and passes it to the events service.
- `api/src/index.ts`: no new code; the main Redis client already has
  `enableOfflineQueue: false` and `commandTimeout: 1000`, so during an outage
  cache commands fail at once (or after 1 s at worst) instead of hanging the
  list. Comment updated.
- `api/src/events/routes.ts`: comment on `GET /v1/events` about staleness.
- Tests:
  - `api/src/list-cache.test.ts` (9, unit, real Redis): hit after miss with
    the loader called once (a spy); filters and cursors kept apart; key shape
    and TTL; invalidate makes every filter miss; **the race** (invalidate
    called inside the loader: the result lands under v0, the next reader
    reads v1 and misses); bad JSON is a miss; Redis down = loader every time
    and one warning a minute; only the SET failing still returns the page; a
    throwing loader is not cached.
  - `api/src/events/schemas.test.ts` (+5): canonical instants and filters
    (`?limit=20` = no limit, `+01:00` = `Z`, different filters differ,
    cursor not part of the filter).
  - `api/src/events/list-cache.test.ts` (14, end to end): an event inserted
    straight in SQL (bypassing invalidation) doesn't show on the second
    request, which proves it came from Redis; equivalent query strings share
    an entry; key and TTL checked with `TTL`; later pages cached and cursors
    work across spellings; `INVALID_CURSOR` not cached; anonymous and
    logged-in readers get the same body and the cached value has no email
    or token; create, edit and cancel each make the next request miss; one
    bump covers every filter; refused edit / repeat cancel don't bump; a
    booking doesn't invalidate (list still says 10 seats left, the event page
    says 9); with Redis unavailable the list comes from Postgres with the
    warning, and creating an event still works.
- README: a short "Event list cache" section.

### Concepts, with examples

- **Cache-aside vs read-through vs write-through.** Cache-aside (what we
  do): the app checks Redis, and on a miss reads Postgres and fills Redis
  itself. Redis knows nothing about Postgres. Read-through: the cache
  library loads from the database for you on a miss (same idea, the loading
  code lives in the cache layer). Write-through: every write goes to the
  cache and the database together, so the cache is always warm. We'd need
  to know every page a new event affects to write-through; cache-aside plus
  "throw everything away on a change" is far simpler.
- **TTL as a backstop.** Every page lives 30 s at most (`SET ... EX 30`).
  If an invalidate is lost (Redis blipped during the `INCR`), the worst case
  is 30 s of stale list, then the key disappears by itself. The TTL also
  cleans up old-version keys: nobody deletes `v3:*` after a bump to `v4`.
- **Invalidation by namespace version.** One event change can affect many
  pages: every filter (`upcoming`, `from=March`, `limit=5`) and every page of
  each. Finding them means `KEYS events:list:*` (scans the whole keyspace and
  blocks Redis while it does, banned in production) or `SCAN` (doesn't block,
  but many round trips, and keys written during the scan can be missed), then
  `DEL`. Instead every key contains the version: `events:list:v4:...`.
  `INCR events:list:ver` makes it 5; every reader now builds `v5` keys, which
  don't exist, so all of them miss. One O(1) command, nothing to find.
- **Read the version first: the race, step by step.** Version is 4, the
  cache is empty.
  1. Reader R reads `ver = 4`, misses, starts the Postgres query.
  2. Organizer O's edit commits, then O runs `INCR` → `ver = 5`.
  3. R's query had started before the commit, so it returns the OLD title.
     R writes it under `v4`.
  4. The next reader reads `ver = 5`, misses `v5`, queries, sees the NEW
     title. Nobody reads `v4` any more; it expires in 30 s.
  If R read the version *after* the query instead, step 3 would read `5`
  and file the old title under `v5`, the live namespace: stale for 30 s.
  The rule: the version you write under must be from before your read of
  the data. (The unit test does exactly this by calling `invalidate()`
  inside the loader.) And the bump comes *after* commit: if it came before,
  a reader could read the new version, query before the commit lands, and
  store old data in the new namespace.
- **Cache stampede (dogpile).** When a popular key expires, every request
  that arrives in that moment misses together and all of them query
  Postgres. Not handled here: at our traffic it's a handful of cheap
  indexed queries. Fixes if it mattered: a short Redis lock (`SET lock NX EX
  5`) so one request loads while the others wait or serve the old value;
  "stale-while-revalidate" (keep serving the old page while one request
  refreshes it); or random jitter on the TTL so keys don't all expire at
  once.
- **Staleness budget.** We decided, on purpose, how stale each thing may be.
  Event details (title, time, cancelled): fresh on the next request (the
  bump). `seatsLeft` in the list: up to 30 s stale, because bookings don't
  invalidate (on a busy event every booking would wipe the whole cache,
  making it useless). That's safe because the list is only a preview: the
  event page is live over SSE, and the booking transaction is what enforces
  the seat limit, never the list. Also: "upcoming" is decided by Postgres's
  `now()` at query time, so a cached page may still show an event for up to
  30 s after it starts. Fine for a list.
- **Fail-open caching.** The cache is an optimisation, never a dependency.
  On any Redis error we log (throttled to once a minute so an outage doesn't
  flood the logs) and query Postgres. The production client rejects
  commands at once while disconnected (`enableOfflineQueue: false`) and
  gives up after 1 s (`commandTimeout`), so a dead Redis costs at most a
  second, usually nothing.
- **Never cache per-user data in a shared key.** The key has no user in it,
  so whatever is stored is served to everyone. The public list has no
  per-user fields (no "you booked this", no emails). If it ever did, it would
  need the user in the key, or (better) the per-user part fetched separately.
  A test checks anonymous and logged-in readers get the identical body.
- **Canonical keys.** Two requests that mean the same thing must build the
  same key, or the cache is split and the hit rate drops: so the key comes
  from the parsed query (defaults applied, instants in UTC, fixed field
  order), not the raw URL.
- **Honest framing.** Postgres answers this indexed query in about a
  millisecond at our size. The cache is here to show the pattern and its
  trade-offs (invalidation, staleness, failure). In a real system I'd
  load-test first and only add it if the database were the bottleneck.

### Interview lines

- "The event list is cache-aside in Redis with a 30-second TTL. Keys carry a
  version number; invalidating every page and filter is a single INCR after
  commit, no KEYS or SCAN."
- "Readers read the version before querying Postgres. If a write lands while
  they're querying, their stale result goes into a namespace nobody reads
  any more. I have a test that triggers exactly that interleaving."
- "Bookings don't invalidate the list on purpose: seatsLeft can be 30 s old
  in the list, the event page is live over SSE, and the transaction enforces
  the limit. Otherwise a busy event would flush the cache on every booking."
- "The TTL is the backstop: if an invalidate is lost, the worst case is 30
  seconds of staleness."
- "The cache fails open. If Redis is down, the list comes from Postgres and
  we log a throttled warning; there's a test with an unreachable Redis."
- "Honestly, Postgres is fast enough here. I'd load-test before relying on a
  cache; this one demonstrates the pattern. I didn't handle stampedes; with
  real traffic I'd add a lock or stale-while-revalidate."

### Explain-back questions

1. What is cache-aside? *The app checks the cache; on a miss it reads the
   database and stores the result itself.*
2. What does a key look like? *`events:list:v3:{"limit":20,"from":null,"to":null}:-`
   (version, filter, cursor or `-` for page 1).*
3. How do we invalidate every cached page? *`INCR events:list:ver`; new
   keys use the new number, old ones expire.*
4. Why not `KEYS events:list:*` then `DEL`? *`KEYS` blocks Redis while it
   scans everything; `SCAN` is many round trips and can miss keys. INCR is
   one O(1) command.*
5. Why read the version before the query, not after? *So a result computed
   during an invalidation is filed under the old version, which nobody
   reads.*
6. Why bump after commit, not before? *Before commit, a reader could read
   the new version and still query the old data, caching it under the new
   version.*
7. Why don't bookings invalidate? *The list would be flushed on every
   booking; `seatsLeft` there may be 30 s stale, the event page is live and
   the transaction enforces the limit.*
8. What if the `INCR` fails? *We log and carry on; pages can be stale until
   their 30 s TTL ends.*
9. What if Redis is down completely? *Every list request goes to Postgres
   and we log a warning at most once a minute.*
10. Why build the key from the parsed query? *So `?limit=20` and no limit,
    or `+01:00` and `Z`, share one key.*
11. Why keep the microsecond digits when normalising? *`toISOString` keeps
    only milliseconds; cutting them would change which events `from`
    includes.*
12. What is a cache stampede and do we handle it? *Many requests missing
    the same key at once and all hitting the database. Not handled; fixes:
    a lock, stale-while-revalidate, TTL jitter.*
13. Can one user see another user's data from the cache? *No: the list is
    public data only and the same for everyone; a test checks it.*
14. Is an `INVALID_CURSOR` answer cached? *No, only successful pages; the
    loader threw, so nothing was stored.*

---

## 020 Demo seed and nightly reset

### What was built

- `api/src/seed.ts`: the demo data and two functions.
  - `seedDemo(db, { now?, bcryptCost })` adds the demo data, or puts it back
    the way the seed makes it. One transaction: (1) upsert the demo users by
    email (2 organizers, the demo attendee, 8 seeded attendees); (2) delete
    the demo organizers' events from an earlier run, with every booking of
    them and any stored idempotent answer pointing at those bookings;
    (3) insert 8 events dated from `now`; (4) insert the bookings;
    (5) set `seats_booked` from a `count(*)` of the active bookings.
  - `resetDemo(db, options)`: `truncateDataTables` (from issue 003) then the
    same seed, in ONE transaction.
  - `DEMO_ATTENDEE` = `demo@example.com` / `demo-password`: the published
    login, public by design. Everyone else gets one random password that
    only exists in memory, so nobody can log in as an organizer and cancel
    the demo events.
  - Passwords are hashed *before* the transaction opens (bcrypt is slow on
    purpose; TRUNCATE locks every table until COMMIT).
  - `pg_advisory_xact_lock(hashtext('event-booking:demo-seed'))` at the
    start, so two seeds started at once run one after the other.
- `api/src/cli/seed.ts` and `api/src/cli/reset-demo.ts`, plus the scripts
  `seed` and `reset-demo` in `api/package.json`: same pattern as the migrate
  CLI (read `DATABASE_URL`, `--env-file-if-exists=../.env`, exit code 1 on
  failure). bcrypt cost 10, like real sign-ups.
- `.github/workflows/nightly-reset.yml`: cron `0 3 * * *` plus a manual
  "Run workflow" button. `npm ci`, migrate Neon, then `reset-demo`, both
  with `secrets.NEON_DATABASE_URL` passed through `env` (never echoed).
  `concurrency: deploy-main`, the deploy's own group.
- `web/src/App.tsx` + `styles.css`: a yellow banner above the header on
  every page: "Demo site: data resets every night at 03:00 UTC."
- Tests: `api/src/seed.test.ts` (9): about 8 events from 2 organizers, one
  with exactly 1 seat left, invariant holds; dates relative to a given
  `now`; with the real clock every event is in the public list; seed twice
  = same snapshot; demo login works through `POST /v1/auth/login`; an
  existing demo account gets its password back; other users' events
  survive while their bookings of demo events go; reset empties everything
  then seeds. `api/src/cli/seed.test.ts` (4): the real commands as separate
  processes against a throwaway database (seed twice, reset, unmigrated
  database = exit 1, no `DATABASE_URL` = exit 1).
- README: "Try the demo" (the login) and "Demo data: seed and nightly reset".

### Concepts, with examples

- **Idempotent seed script.** Running it once or five times ends in the same
  state. Example: `INSERT ... ON CONFLICT (email) DO UPDATE` makes the demo
  user exist exactly once with the published password, whether or not it
  was there before; "delete the demo organizers' events, then create them"
  means the 8 events never become 16. That's what makes `npm run seed` safe
  to re-run and safe in a scheduled job.
- **Seed data relative to now.** Hard-coded dates ("2027-01-15") turn into
  past events and the demo looks dead. We compute midnight UTC of the day
  the seed runs, then add days and a time: run on 10 March at 15:45 UTC,
  "days 3, 18:00" becomes 13 March 18:00 UTC. The smallest offset is 2 days,
  so even a run at 23:59 leaves every event more than a day ahead.
- **Bounding abuse without moderation.** There's no admin role, so nobody
  can remove spam. Instead it is bounded: event creation is rate-limited
  (10 per hour per user) and everything is wiped every night. Worst case,
  spam lives under 24 hours.
- **Cron in CI.** `0 3 * * *` = minute 0, hour 3, every day. GitHub cron is
  always UTC (so the banner says UTC), runs only from the default branch
  (it won't fire from `build-all`), and may start late when GitHub is busy.
- **Truncation vs deletion.** `DELETE` removes rows one by one, fires
  checks for foreign keys and leaves ids counting up. `TRUNCATE ... RESTART
  IDENTITY CASCADE` empties whole tables at once and restarts ids at 1. The
  reset uses TRUNCATE (everything goes); the seed uses DELETE (only its own
  rows go, other users' events stay). The app itself never hard-deletes
  (cancel = a status change); the seed may, because it owns those rows.
- **Transactional reset.** TRUNCATE is transactional in Postgres. If the
  seed fails halfway, the ROLLBACK brings yesterday's data back instead of
  leaving an empty site.
- **Why migrations run before the reset.** The seed writes to the current
  schema. If a new migration was merged but the deploy hasn't run yet, the
  reset would hit a missing column. Migrations are idempotent (applied files
  are skipped), so running them first costs nothing on a normal night.
- **Keeping derived counters consistent.** `seats_booked` is a copy of
  "how many active bookings". The seed doesn't type the numbers in; it
  inserts the bookings and then sets `seats_booked = count(*)` of them, so
  the two can't disagree. The CHECK `seats_booked <= total_seats` would
  refuse a seed that overbooked.
- **Concurrency group shared with the deploy.** A reset and a deploy never
  run at the same time, so the reset never truncates mid-migration.

### Interview lines

- "The public demo has no moderation; I bound abuse instead: rate limits
  on creation, and a nightly GitHub Action that truncates and reseeds."
- "The seed is idempotent: upserts for users, delete-and-recreate for the
  demo events, all in one transaction. Dates are relative to the run, so
  the demo never goes stale."
- "The reset is TRUNCATE plus seed in one transaction: if the seed fails,
  the old data is still there."
- "I derive the denormalized counter from the rows instead of writing
  numbers by hand, and the same invariant check as the booking tests runs
  after seeding."
- "The nightly job runs migrations first, and shares the deploy's
  concurrency group so it never overlaps a deploy."

### Explain-back questions

1. What does "idempotent" mean for the seed? *Running it twice gives the
   same result as running it once: no duplicate users, events or bookings.*
2. Why `ON CONFLICT (email) DO UPDATE` and not delete-and-insert for users?
   *Updating keeps the user's id, so their tokens and bookings elsewhere
   still point at them, and it resets the demo password.*
3. Why are event dates computed from `now`? *Fixed dates go into the past;
   relative ones are always upcoming.*
4. Why does the seed set `seats_booked` with a `count(*)` instead of a
   number? *So the counter can't disagree with the bookings table.*
5. Why truncate and seed in one transaction? *If the seed fails, the
   truncate rolls back and the site keeps yesterday's data.*
6. Why hash the passwords before opening the transaction? *bcrypt is slow
   on purpose and TRUNCATE locks the tables until commit; keep the locks
   short.*
7. Why does the workflow migrate first? *The seed needs the latest schema;
   applied migrations are skipped, so it's safe every night.*
8. Why won't the 03:00 run happen from `build-all`? *Scheduled workflows run
   only from the default branch.*
9. Why is the banner in UTC? *GitHub cron is UTC; each visitor's local time
   differs.*
10. Why can't visitors log in as the demo organizers? *Their password is
    random and never stored; otherwise anyone could cancel the demo events.*
11. Is `demo-password` a leaked secret? *No: it's published on purpose, and
    the account is wiped every night.*
12. What can be stale right after a reset? *The Redis list cache, for up to
    its 30 s TTL; we accepted it rather than add a Redis secret to the
    workflow.*

---

## 021 README and design doc

### What was built (docs only, no code)

- `README.md`: reorganised for a reviewer who has five minutes. Top: what
  the app proves in four bullets, the live link (a placeholder until the
  first deploy), the demo login, a screenshots table (images still to be
  captured), and a **Mermaid** architecture diagram, which GitHub renders
  from a fenced ` ```mermaid ` block: browser → one Express origin (web +
  `/v1`) → Postgres and Redis, the SSE stream back to the browser, Redis
  pub/sub back to every instance, and GitHub Actions → Neon migrations →
  Render deploy, plus the nightly reset. Then setup, tests, migrations, demo
  data, deploy, the **API reference** (all 18 routes, checked against the
  routers; the error format, `INVALID_JSON`, `INTERNAL_ERROR` and the 429
  note now sit at the top of it) and "How it works" (booking gate,
  idempotency, pagination, sessions, SSE, cache, rate limits). A comment
  marks where issue 022's nginx section goes.
- `docs/design.md`: rewritten around the PRD's ten deep modules, each with
  how it works and why this option over the alternatives (e.g. conditional
  `UPDATE` vs `SELECT FOR UPDATE` vs `SERIALIZABLE`; keyset vs offset;
  fixed window vs token bucket; SSE vs WebSockets). New sections: testing
  strategy, a longer known-limitations list, "What I'd change at 100x users"
  and a table "Decisions that changed during the build".
- `docs/prd.md`: every place the build differs from or fills in the PRD is
  marked **(changed during build: ...)**, including the API table (new
  `GET /events/:id/bookings/mine` row, SSE message fields, no booking body,
  error codes). Scope is unchanged.
- `docs/todo-for-aly.md`: a "Start here" priority list at the top and a 021
  section (screenshot steps, live link, review).

### How to explain the system in 2 minutes

> "It's an event booking app: people publish events with a limited number
> of seats and others book them. The forms are simple; the interesting part
> is correctness under concurrency.
>
> Architecture: one Express server serves the React app and a REST API from
> one origin. Postgres is the source of truth; Redis holds only things I can
> lose: a list cache, rate-limit counters and a pub/sub channel.
>
> Booking is one transaction. It inserts the idempotency key, then runs one
> conditional `UPDATE ... SET seats_booked = seats_booked + 1 WHERE
> seats_booked < total_seats AND the event is scheduled and upcoming`. The
> row lock makes concurrent bookings queue and re-check the condition, so
> overbooking is impossible; a concurrency test races 25 users for 5 seats.
> A partial unique index allows one active booking per person.
>
> Retries are safe because the client sends an Idempotency-Key; it's stored
> in the same transaction as the booking with the response, so a retry gets
> the original 201 instead of a second booking.
>
> Seat counts update live with Server-Sent Events. After commit, the server
> publishes the new absolute values plus a version number to Redis; every
> instance forwards it to its open streams, and the browser ignores anything
> older than what it has and refetches on reconnect.
>
> Auth is a 15-minute JWT in memory plus a rotating refresh token in an
> HttpOnly cookie, with reuse detection. Login, sign-up and booking are
> rate-limited in Redis, failing open if Redis is down.
>
> It's tested against real Postgres and Redis, and CI only deploys `main`
> after the migrations succeed. At 100x I'd add a load balancer (the servers
> are already stateless), PgBouncer and read replicas, a token bucket, and
> optimistic locking for edits."

### The 10 most likely interview questions

1. **How do you stop two people booking the last seat?** *One conditional
   `UPDATE` (`WHERE seats_booked < total_seats`) inside a transaction. The
   row lock serializes concurrent bookings of the same event and each
   re-checks the condition; zero rows updated means full. A `CHECK`
   constraint is the backstop, and a concurrency test proves it.*
2. **Why not `SELECT` the count, then `INSERT`?** *Two transactions can both
   read "4 of 5" and both insert: a race between check and act. Making the
   check part of the write removes the gap.*
3. **What happens if a booking request times out and the client retries?**
   *It sends the same Idempotency-Key. The key row was stored with the 201
   in the booking's transaction, so the retry gets the original response
   and no second booking. Failed attempts aren't stored, so they re-run.*
4. **Why store idempotency keys in Postgres, not Redis?** *They must commit
   atomically with the booking; across two stores you can get one without
   the other.*
5. **How does the live seat count work with several servers?** *Each server
   publishes changes to Redis pub/sub after commit and forwards messages to
   its own SSE connections. Messages carry absolute values and a version so
   lost or reordered ones are harmless, and the client refetches on
   reconnect.*
6. **Why SSE and not WebSockets?** *Data only flows server to browser. SSE is
   plain HTTP, built into browsers, reconnects automatically and needs no
   library.*
7. **How do sessions work, and what if a refresh token is stolen?** *Short
   JWT in memory, opaque refresh token in an HttpOnly, Secure, SameSite
   cookie, stored hashed. Every refresh rotates it; reusing a rotated token
   (after a 10 s grace for parallel tabs) revokes the whole family.*
8. **What happens when Redis goes down?** *The site keeps working: the list
   comes from Postgres, rate limits fail open with a throttled warning, live
   messages are lost (pages refetch), and health reports Redis "degraded"
   but returns 200.*
9. **How is the event list cached and invalidated?** *Cache-aside with a
   30 s TTL; keys include a version number, so invalidating every page is
   one `INCR`. Readers read the version before querying, so a stale page
   lands in a namespace nobody reads. Bookings don't invalidate; the event
   page is live instead.*
10. **What would you change at 100x users?** *Several stateless instances
    behind a load balancer, PgBouncer and read replicas, a token bucket or
    sliding window, caps on SSE connections, cache stampede protection,
    optimistic locking for edits, and parallel tests with per-worker
    databases.*

Also worth having ready: why keyset pagination (stable pages, index-backed,
no `OFFSET` scan); why migrations are forward-only with expand/contract
(they run before the new code is live); why 404 instead of 403 for someone
else's booking (a 403 would reveal it exists); why login compares against
a dummy hash (equal timing, so no email enumeration).

## 022 Local load balancer (nginx + two API instances)

Added by Aly after the PRD. The README always claimed "the API is
stateless, so it can run behind a load balancer"; this issue proves it on
your machine with nginx in front of two copies of the production image,
and a script that shows four things happening.

### What was built

- `api/src/health.ts`, `api/src/app.ts`: `GET /v1/health` now returns
  `{ db, redis, instance }`. `createApp` takes a required `instanceId`
  and hands it to the health router. Required (not defaulted) so every
  caller says explicitly which server it is; the tests pass `"test"`.
  Why: without it you can't *see* which server answered, so round robin
  and failover would be invisible.
- `api/src/config.ts`: optional `INSTANCE_ID` (non-empty string if set).
- `api/src/index.ts`: passes `config.INSTANCE_ID ?? os.hostname()`. In
  Docker the hostname is the container id, so even without the variable
  two containers report different names. The fallback lives in index.ts
  because it is the only file that touches the real machine.
- Tests: `health.test.ts` (the existing body checks now include
  `instance`, plus a new test with two apps, `api-1` and `api-2`, each
  reporting its own name); `config.test.ts` (optional, set, and empty is
  rejected); the other `createApp` callers (`app.test.ts`,
  `auth/logs-on-failure.test.ts`, `testing/app.ts`) pass `instanceId:
  "test"`. Web: `web/src/health.ts` returns `instance` too, and the home
  page says "API is up. Database: ok. Redis: ok. Served by: api-1." so
  reloading http://localhost:8080 shows the alternation in a browser
  (`web/src/health.test.ts` updated first).
- `docker-compose.yml`: four new services, all under `profiles: ["lb"]`,
  so `docker compose up -d --wait` still starts only Postgres and Redis.
  - `migrate`: builds the root Dockerfile once (image `event-booking:lb`),
    runs `node dist/cli/migrate.js` and exits. Why a separate one-off job:
    the schema must be current before any instance serves, and two
    instances migrating at the same moment would race.
  - `api-1`, `api-2`: the same image, `depends_on` migrate with
    `service_completed_successfully` and Postgres/Redis healthy. Shared
    environment through a YAML anchor (`&api-env`, merged with `<<:`):
    `DATABASE_URL` and `REDIS_URL` use the compose service names
    (`postgres:5432`, `redis:6379`), because inside a container
    `localhost` is the container itself. `JWT_SECRET:
    ${JWT_SECRET:?...}` is interpolated by compose from your `.env` (or
    shell) and fails with a clear message if missing; the secret never
    appears in the file. `TRUST_PROXY_HOPS: "1"` (exactly one nginx in
    front). `INSTANCE_ID` api-1 / api-2. Host ports 8081 / 8082 so the
    demo can talk to one instance directly. Docker healthcheck with
    `node -e "fetch(...)"` (the slim image has no curl). `stop_grace_period:
    12s` (the app's own shutdown gives up after 10 s).
  - `nginx` (`nginx:1.27`): host port 8080, our config mounted read-only,
    starts only once both APIs are healthy.
  - Decision: the instances use the dev database and Redis db 0, the same
    as `npm run dev`. A separate Redis db would have kept demo counters
    apart, but the list cache must live next to the database it caches:
    with dev data in Postgres and a different Redis db, an event created
    by `npm run dev` wouldn't invalidate the demo's cached list. (Pub/sub
    ignores db numbers anyway.)
- `nginx/nginx.conf` (new, commented line by line): an `upstream api`
  with `api-1:3000` and `api-2:3000`, round robin (the default),
  `max_fails=1 fail_timeout=10s`, `resolve` + `resolver 127.0.0.11` so a
  restarted container's new IP is picked up, `keepalive 16`.
  `proxy_next_upstream error timeout http_502 http_503` with 2 tries;
  `X-Forwarded-For $proxy_add_x_forwarded_for`, `Host`,
  `X-Forwarded-Proto`; `add_header X-Upstream $upstream_addr` so the demo
  can see who answered; an access log line with `upstream=` and
  `upstream_status=`. A separate `location` for `/v1/events/:id/stream`
  with `proxy_buffering off` and `proxy_read_timeout 1h`.
- `scripts/lb-demo.mjs` (new), run with `npm run demo:lb` (root
  `package.json`): plain Node 22 (`fetch`, `child_process`), no
  dependencies. Four labelled parts: 6 health checks through nginx;
  log in on api-1, create an event and book it on api-2 with api-1's
  token, while an SSE stream on api-1 receives the booking; 6
  wrong-password logins through nginx for a fresh email, the 6th `429`;
  `docker compose stop api-2`, 6 requests all `200` from api-1, then
  `start api-2` and wait until nginx balances across both again. It's
  re-runnable: the demo account `lb-demo@example.com` is logged in, or
  signed up on the first run only (sign-up is limited to 5 an hour per
  IP); part 3 uses a new email each run. Each run creates one event (the
  demo user can create 10 an hour). Ran end to end twice; output is in
  the README.
- README: section "Load-balanced demo" (run, what to look for in each
  part, how to stop only the demo containers), project layout, health in
  the API table; `.env.example` (commented `INSTANCE_ID`);
  `docs/design.md` and `docs/prd.md` note the new `instance` field.

### Concepts, with examples

- **Load balancing.** One address (localhost:8080) in front of several
  servers; the balancer picks one per request. Strategies:
  - *Round robin* (what we use): 1st request api-1, 2nd api-2, 3rd api-1.
    Simple and fair when requests cost about the same.
  - *Least connections* (`least_conn`): send to whoever has fewest open
    connections. Better when some requests are long, e.g. SSE streams
    that stay open for an hour: round robin could pile 500 streams on
    one server just by bad luck in the order.
  - *Sticky sessions* (`ip_hash`, or a cookie): one client always goes to
    the same server. Needed only when a server keeps per-user state in
    memory (an in-memory session, an in-memory rate-limit counter). We
    don't, so we don't need it, and that's good: sticky sessions make
    load uneven and lose the user's "session" when that server dies.
- **Stateless servers.** "Stateless" doesn't mean no state; it means the
  state isn't *in the server process*. Ours lives in Postgres (users,
  events, bookings, refresh tokens, idempotency keys) and Redis
  (rate-limit counters, list cache). Three concrete consequences you can
  see in the demo:
  - The access token is a JWT signed with `JWT_SECRET`. Any instance with
    the same secret can verify it without asking anyone: in part 2 the
    token signed by api-1 (login on :8081) creates an event on api-2. If the two
    instances had different secrets, every other request would be a 401.
    That's why compose takes one `JWT_SECRET` for both.
  - Rate-limit counters are in Redis (part 3). If each instance counted in
    its own memory, a client would get 5 tries per instance, 10 with two,
    50 with ten: the limit would grow with your server count.
  - The one thing that *is* per-instance is an open SSE connection (a TCP
    socket can only be held by one process). Redis pub/sub bridges that:
    the instance that commits a booking publishes; every instance is
    subscribed and writes to the streams it holds (part 2).
- **Health checks.** Two kinds:
  - *Active*: the balancer calls `/health` every few seconds and removes a
    failing server before users notice. nginx Plus and cloud load
    balancers do this; Render does it on our `/v1/health`.
  - *Passive*: no probing; the balancer watches real traffic. Open-source
    nginx only has this: `max_fails=1 fail_timeout=10s` means "one failed
    attempt (as defined by `proxy_next_upstream`) and the server is left
    out for 10 s, then tried again with a real request". The cost: one
    real request per outage hits the dead server first. In part 4 that is
    "nginx tried: api-2 then api-1, 2006 ms": the stopped container's IP
    no longer answered, nginx waited `proxy_connect_timeout` (2 s), then
    retried on api-1, and the user still got a 200, only slower.
  - *Docker healthchecks* are a third, separate thing: compose uses them
    to decide startup order (`--wait`, `depends_on: service_healthy`), not
    to route traffic.
  - What `/v1/health` means: Postgres down = 503 (unhealthy: take me out,
    nothing works without it). Redis down = 200 `"redis": "degraded"`: the
    app still works (limits and cache fail open), so a load balancer
    should keep sending traffic. If Redis outages were 503, one Redis blip
    would take *every* instance out at once, a total outage caused by the
    health check itself.
- **X-Forwarded-For and trusted proxy hops.** Behind nginx, the API's
  socket peer is nginx, so every client would look like the same IP and
  share one login limit. nginx appends the real client address:
  `$proxy_add_x_forwarded_for` = whatever the client sent + its real
  address. Example: an attacker sends `X-Forwarded-For: 6.6.6.6`; nginx
  forwards `6.6.6.6, 172.18.0.1`. With `TRUST_PROXY_HOPS=1` Express
  trusts exactly one entry from the right (the one our nginx wrote), so
  `req.ip` is `172.18.0.1` and the fake `6.6.6.6` is ignored. With 0 it
  would use the socket (nginx's IP, everyone shares a limit); with 2 it
  would trust the attacker's entry (and they could reset their limit by
  changing the header every request). The number must equal the real
  number of proxies you control: 1 here, 1 behind Render.
- **Retries at the proxy vs idempotency.** `proxy_next_upstream error
  timeout http_502 http_503` lets nginx retry a failed request on the
  other server. But nginx deliberately won't re-send a POST that it has
  already sent once (unless you add `non_idempotent`, which we don't).
  Example: nginx sends "book a seat" to api-1, api-1 books it and then
  takes too long to answer; re-sending to api-2 could book twice for
  someone who only clicked once. A POST is only moved to api-2 when api-1
  couldn't be connected to at all (nothing was sent, so nothing
  happened). Safe repeats are the client's job: it retries with the same
  `Idempotency-Key`, and the API returns the stored result.
- **SSE through a proxy.** Two defaults break streaming:
  `proxy_buffering on` (nginx collects the response before passing it on,
  so a 200-byte message sits in a buffer) and `proxy_read_timeout 60s`
  (nginx cuts an upstream that's been silent for 60 s). We turn buffering
  off and set the timeout to 1 h; the API's `: ping` every 25 s keeps the
  connection from ever looking idle to any proxy with a shorter limit.
  `proxy_http_version 1.1` + `Connection ""` keeps one long-lived HTTP/1.1
  connection to the instance (nginx speaks HTTP/1.0 to upstreams by
  default).
- **Graceful shutdown when an instance stops.** `docker compose stop
  api-2` sends SIGTERM. The app (issue 004/018) stops accepting
  connections, ends its SSE streams so `server.close()` can finish, lets
  in-flight requests complete, closes Postgres and Redis, logs `shutdown
  complete` (checked in the container log). Browsers whose stream was on
  api-2 reconnect through nginx, land on api-1, and refetch the event, so
  nothing is missed. Only if it hangs does Docker kill it after
  `stop_grace_period` (12 s).

### Interview lines

- "I proved the API is stateless by running two instances behind nginx:
  requests alternate, a token from one works on the other, rate limits
  are shared through Redis, and killing one instance loses no requests."
- "Sticky sessions are a smell: they mean a server holds state it
  shouldn't. Our only per-instance state is open SSE sockets, and Redis
  pub/sub fans every update out to all instances."
- "Health returns 503 only when Postgres is down. Redis down is
  'degraded' but 200, otherwise one Redis blip would pull every instance
  out of the pool at once."
- "TRUST_PROXY_HOPS equals the number of proxies I control. Trust more
  and the client can spoof its IP through X-Forwarded-For; trust fewer
  and everyone shares the proxy's IP."
- "The proxy only retries a POST if it never reached the server. Retrying
  a request that may have been processed is the client's decision, made
  safe with an Idempotency-Key."

### Explain-back questions

1. Why does `/v1/health` return `instance`? *To see which server answered,
   so round robin and failover are visible.*
2. Where does the instance id come from? *`INSTANCE_ID`, else
   `os.hostname()` (the container id in Docker), chosen in index.ts.*
3. Why must api-1 and api-2 have the same `JWT_SECRET`? *Tokens are
   verified locally with the secret; a token signed by one must verify on
   the other, or every other request would be 401.*
4. What would break if rate-limit counters were in process memory? *Each
   instance would count separately: 5 failures allowed per instance, so
   the limit grows with the number of servers.*
5. An SSE client is on api-1, the booking goes to api-2. How does api-1
   know? *api-2 publishes to the Redis channel after commit; api-1 is
   subscribed and writes the message to its own streams.*
6. Round robin vs least connections: when is the second better? *When
   request lengths vary a lot, e.g. long SSE streams.*
7. Do we need sticky sessions? Why not? *No: no per-user state in memory.
   Sticky sessions would make load uneven and lose state when a server
   dies.*
8. Active vs passive health checks; which does nginx OSS have? *Active =
   the balancer probes; passive = it watches real requests. OSS nginx
   only has passive (`max_fails` / `fail_timeout`).*
9. Why was one request in part 4 slow (about 2 s)? *It was the passive
   check finding api-2 dead: nginx waited `proxy_connect_timeout` (2 s),
   then retried on api-1. After that api-2 was skipped.*
10. Why is Redis down "degraded" and still 200? *The app works without
    Redis (fail open). A 503 would make the balancer remove every instance
    at once.*
11. A client sends `X-Forwarded-For: 6.6.6.6`. What IP does the rate
    limiter see, and why? *The address nginx appended (the last entry),
    because `TRUST_PROXY_HOPS=1` trusts only one hop from the right.*
12. Why doesn't nginx retry a POST booking on the other server after a
    timeout? *It may already have been processed; resending could book
    twice. Only connection failures (nothing sent) are retried. Clients
    retry safely with the same Idempotency-Key.*
13. Which two nginx defaults break SSE, and what did we set? *Buffering
    (turned off) and the 60 s read timeout (set to 1 h).*
14. Why a separate `migrate` service? *Schema must be current before
    either instance serves, and two instances migrating at once would
    race; the APIs wait for it to exit successfully.*
15. What happens to an open SSE stream when its instance is stopped? *The
    app ends the stream during graceful shutdown; the browser reconnects
    through nginx to the other instance and refetches the event.*
16. Why not `docker compose --profile lb down` to stop the demo? *It would
    also stop and remove the Postgres and Redis containers; we only stop
    and remove the demo containers.*

---

# After v1: issues 023 to 029

Built on the `more-features` branch, at Aly's request, one fresh agent per
issue. Same rule as before: read an entry, then answer its questions without
looking.

---

## 023 Keep-alive

### What was built

- `.github/workflows/keep-alive.yml`: every 10 minutes GitHub calls the live
  site, because Render's free server falls asleep after 15 idle minutes and
  then takes about a minute to wake. The address is the repository variable
  `APP_URL`; until it is set, the job says so and succeeds.
- `api/src/health.ts`: a second health endpoint, `GET /v1/health/live`. It
  answers 200 without touching Postgres or Redis. `GET /v1/health` is
  unchanged.

### Why it doesn't call `/v1/health`

`/v1/health` runs a query. Neon's free database sleeps after 5 idle minutes
and gets 100 CU-hours a month, which is 400 hours at its smallest size. A
month has about 730. Render also polls its health check path every few
seconds while the server is awake, so a server that never sleeps would mean a
database that never sleeps, and Neon would suspend it around day 17.

### Concepts, with examples

- **Liveness vs readiness.** "Is the process running?" and "can it do useful
  work?" are different questions. A platform that restarts servers should ask
  the first: restarting ours doesn't fix a database that is down.
- **Capacity arithmetic.** Render gives 750 free hours, so one always-on
  server fits in a 730-hour month. Neon's 400 hours don't.
- **Retry only what waiting can fix.** A 503 or a timeout may recover, so it
  is retried. A 404 won't, so it fails at once.
- **Least privilege.** The job's GitHub token has no permissions at all.

### Interview lines

- "My keep-alive calls a liveness endpoint that never touches the database,
  because pinging the normal health check would have used up Neon's free
  hours."
- "The platform checks liveness, not readiness: restarting my server can't
  fix someone else's outage."
- "GitHub schedules are best effort. Fine for a demo; for a real product I'd
  pay for an always-on server."

### Explain-back questions

1. Why not ping `/v1/health`? *It queries Postgres, which would keep Neon
   awake: about 182 CU-hours against 100 free.*
2. Why must Render's health check path change too? *Render polls it every few
   seconds, so it would keep Neon awake by itself.*
3. Why every 10 minutes? *Render sleeps after 15, which leaves room for a
   late run.*
4. Why does the job succeed when `APP_URL` isn't set? *Otherwise GitHub would
   send a failure email every 10 minutes before setup is done.*
5. How does the test prove the database isn't touched? *A pool only connects
   on its first query, and the pool still has 0 connections afterwards.*

---

## 024 Email module

### What was built

- `api/src/email/sender.ts`: the interface. One method, `send({ to, subject,
  text })`. It resolves when the email was handed over (or skipped on
  purpose) and throws when it failed. The caller decides what to do then.
- `brevo.ts`: really sends, with plain `fetch` to Brevo's HTTPS API. Has a
  10 s timeout and skips reserved domains such as `example.com`.
- `folder.ts`: development and the browser tests. Each email becomes a file.
- `create.ts`: picks Brevo, the folder, or "off" once at startup.
- `html.ts`: makes the HTML part from the plain text, escaping everything.
- `config.ts`: `BREVO_API_KEY`, `EMAIL_FROM`, `EMAIL_FILE_DIR`, `APP_URL`,
  checked together.

### Concepts, with examples

- **Interface and dependency injection.** The app knows only "send this".
  Production plugs in Brevo, development a folder, tests a fake that keeps
  emails in an array. Changing provider means one new file.
- **Fail fast.** A Brevo key without a sender address stops the server at
  startup, not weeks later when somebody needs a password reset.
- **Graceful degradation.** With no email settings at all, the app still runs
  and warns once.
- **Host header attack.** Links are built from `APP_URL`, never from the
  request. Otherwise an attacker could ask for *your* reset link with *their*
  host in the request, and the email would point at their site.
- **Output escaping and header injection.** An event title can't become HTML,
  and a line break in it can't add a header such as `Bcc:`.
- **Sender reputation.** Mail to `example.com` always bounces, and many
  bounces get a sender treated as a spammer, so we never send there.

### Interview lines

- "Email sits behind a one-method interface, so changing provider means one
  new file, and tests never touch the network."
- "I use the provider's HTTPS API because Render's free tier blocks the SMTP
  ports."
- "Email errors contain only a status, because the provider's answer can
  quote the address or the text, and the text may hold a reset link."
- "Without a domain I can't set up SPF, DKIM and DMARC, so mail may land in
  spam. That's the first thing I'd fix in a real product."

### Explain-back questions

1. Why not build links from `req.headers.host`? *The client controls it, so
   an attacker could point the link at their own site.*
2. Why does development write files instead of printing emails? *Emails
   contain tokens, and we never log tokens.*
3. Why skip `example.com`? *Nobody has a mailbox there; bounces hurt our
   reputation.*
4. Why check for `appUrl + "/"` and not just `appUrl`? *Otherwise
   `https://our-site.dev.evil.com` would count as our site.*
5. Why does `send` throw instead of retrying? *Only the caller knows what is
   right: attendee emails retry, for a reset the user asks again.*

---

## 025 Forgot password

### What was built

- Migration `0006`: `email_tokens`, one row per user and purpose, holding the
  SHA-256 of a token, when it expires and when it was used.
- `api/src/auth/email-tokens.ts`: make a token, use a token.
- `api/src/auth/password-reset.ts`: email the link; set the new password and
  end every session.
- `api/src/background.ts`: work that goes on after the response was sent. It
  logs failures and never crashes the server; shutdown waits for it.
- `POST /v1/auth/forgot-password` and `POST /v1/auth/reset-password`.
- Screens `/forgot-password` and `/reset-password`.
- **Changed in your core code** (`auth/service.ts`): login and refresh now
  lock the user's row for a moment. See "Row locks" below.

### Concepts, with examples

- **Hashed single-use token.** The email holds the secret, the database only
  its fingerprint, so a leaked database gives no working links.
- **Atomic check-and-set.** One `UPDATE ... WHERE used_at IS NULL AND
  expires_at > now()` both checks and uses the token, in the same transaction
  as the password change. Two clicks at once: the second waits for the row
  lock, sees it used, and gets a 400.
- **User enumeration.** "No account with this email" would tell an attacker
  who has an account. So the answer is always the same, and it is sent
  *before* the lookup, so its speed says nothing either.
- **Row locks.** Imagine a thief logging in at the exact moment you reset.
  The reset ends every session it can see, but the thief's isn't there yet.
  Now both take turns on the user's row (`FOR SHARE` against `UPDATE`): the
  login either finishes first and is ended, or comes second and finds the
  password changed.
- **URL fragment.** The token comes after `#`, the part of an address that
  browsers never send to a server, so it can't end up in an access log.

### Interview lines

- "The response goes out before I look up the email, so neither the text nor
  the timing reveals who has an account."
- "A reset ends every session, including one being created at that moment. I
  reproduced that race in a test, then fixed it with a row lock."
- "Each user has room for one reset token, so the newest link always replaces
  the older one."

### Explain-back questions

1. Why is SHA-256 enough for the token but not for a password? *The token is
   256 random bits; passwords can be guessed.*
2. Why hash the new password before the transaction? *bcrypt takes about
   60 ms, too long to hold row locks.*
3. Why revoke tokens that were already rotated? *The grace window lets them
   buy an access token for 10 more seconds.*
4. Why does an unknown email count towards the rate limit? *Otherwise a 429
   would show that the account exists.*
5. Why can a thief still act for up to 15 minutes after a reset? *Access
   tokens are stateless; we don't check the database for each one.*

---

## 026 Email verification

### What was built

- Migration `0007`: `users.email_verified_at`. Existing users are marked
  verified, because they joined under the old rules.
- `api/src/auth/email-verification.ts`: email the link, confirm the address.
- `POST /v1/auth/verify-email` and `POST /v1/auth/resend-verification`.
- `requireVerifiedEmail` in `auth/middleware.ts`, used by `POST /v1/events`.
- A banner with "Resend email", and the `/verify-email` screen.

### The decision: what can an unverified user do?

They can browse, log in, book, cancel and manage their account. They can't
create events, and they get no emails about their bookings.

Publishing puts content in front of everyone and makes the app email other
people, so it needs a real address behind it. Booking is what visitors come
for, and a wrong address there mostly hurts the person who typed it. Asking
for an inbox round-trip first would cost more than it protects.

### Concepts, with examples

- **Authentication vs authorization.** Being logged in says who you are, not
  what you may do.
- **Stale claims.** A fact stored inside an access token stays old until the
  token expires, up to 15 minutes. So this rule is read from the database: it
  works the second you confirm.
- **Safe GET.** Opening a link must not change anything. Mail scanners open
  links to check them, so the page has a button that sends a POST.
- **Backward-compatible migration.** The column is nullable, so the old code
  can still sign people up while the new version is being deployed.
- **Graceful degradation.** Sign-up answers first and emails afterwards, so
  it works even when the email provider is down.

### Interview lines

- "I block publishing, not booking: publishing affects everyone, a wrong
  address on a booking mostly hurts the booker."
- "The check costs one primary-key lookup per created event, and works the
  second you confirm."
- "The browser tests verify through the real email, with no back door in the
  API."

### Explain-back questions

1. Why not put `emailVerified` in the access token? *It would be out of date
   for up to 15 minutes.*
2. Why does a password reset verify the address too? *Both links prove access
   to the mailbox.*
3. What happens to someone who signs up between the migration and the deploy?
   *They're unverified and can press Resend.*
4. Why is there no race between the check and creating the event? *An address
   never becomes unverified again.*
5. Why does an older link stop working after Resend? *There's one row per
   user and purpose, and the new token overwrites it.*

---

## 027 Search and filter

### What was built

- `GET /v1/events?q=`: every word must appear, in any case, in the title,
  description or location. It combines with the dates and the paging that
  were already there.
- `web/src/search.ts`: filters to URL, URL to filters, and the viewer's days
  to the instants the API wants.
- A search form on the home page: text, From, To, Search, Clear.
- `navigate()` and `useAddress()` now know the query string, not only the
  path.

### Concepts, with examples

- **Wildcards vs SQL injection.** The `$1` parameter stops text from becoming
  SQL. But inside the value, `%` still means "anything" to `ILIKE`, so
  searching for `100%` needs escaping too. Two different problems.
- **Why no index helps.** A normal (B-tree) index is sorted from the first
  letter, like a phone book. It can't find "everyone with *ann* in the middle
  of the name". The next step would be a trigram index (`pg_trgm`), then
  full-text search. A few thousand events don't need either.
- **When not to cache.** A cache helps when people ask the same question.
  Every search text is a new question, and random ones could fill Redis, so
  searches go straight to Postgres.
- **The URL is the source of truth.** The form only changes the URL, and the
  page shows what the URL says. So sharing, reload and Back work for free.
- **Answers out of order.** You search "jazz", then "blues", and the answer
  for "jazz" arrives last. Starting "blues" marked it as old, so it's ignored.
- **Calendar days aren't 24 hours.** When the clocks change, a day has 23 or
  25. So "until the 12th" means "before the next local midnight".

### Interview lines

- "Search is `ILIKE` on purpose: at a few thousand events a scan is fine, and
  I know the next step is a trigram index."
- "The filters live in the URL, so a search can be shared and Back works."
- "The API only accepts instants. The browser turns the viewer's days into
  instants, because only it knows the timezone."

### Explain-back questions

1. Why escape `%` if the query is parameterised? *Parameters prevent
   injection, but `%` is still a wildcard to `ILIKE`.*
2. Why does the cursor contain the search text? *So a cursor from one search
   is refused in another, instead of silently skipping events.*
3. Why is "to 12 January" sent as midnight on the 13th? *`to` is exclusive,
   so the whole 12th is included.*
4. Why is "now" worked out once per search? *Otherwise page 2 would have a
   different filter, and its cursor would be refused.*
5. Why send no dates when neither is set? *The API's own "upcoming" list is
   used, and everyone shares its cached copy.*

---

## 028 Emails to attendees

### What was built

- Migration `0008`: `email_outbox`. One row means "this person still has to be
  told about this event". No address and no text in it.
- `api/src/email/outbox.ts`: `queueEventEmails` writes the rows, and a worker
  sends them.
- `api/src/email/event-emails.ts`: the wording.
- `events/service.ts`: cancel and edit are still one conditional `UPDATE`,
  now in a transaction together with the outbox rows.

### How it works, with an example

You move your event to another room. One transaction changes the event *and*
writes a row for each attendee, due in a minute. After the commit the worker
is woken. It takes a row, writes the email from the event as it is now, sends
it, and deletes the row. If you fix a typo in the room thirty seconds later,
the waiting rows are replaced, so people get one email, not two.

### Concepts

- **Transactional outbox.** Postgres and Brevo can't share a transaction. So
  the *intention* to send commits together with the change. Sending right
  after the commit instead would lose the emails if the server stopped in
  between, and sending before it could announce a change that never happened.
- **At-least-once delivery.** If the server dies after sending but before
  deleting the row, that one email goes out twice. Exactly-once isn't possible
  across two systems; a rare duplicate beats a missing "it's cancelled".
- **A lease with `SKIP LOCKED`.** A worker takes a row by moving its due time
  one minute ahead. Others skip it, no transaction stays open during the HTTP
  call, and if the worker dies the row is simply due again.
- **Backoff.** After a failure, wait 1 minute, then 10, 1 hour, 6 hours and
  24, then give up. The last ones are for the day Brevo's 300 emails run out.
- **No polling.** One timer, and only while something is waiting. Asking an
  empty table every few seconds would keep Neon awake all month (023).

### Interview lines

- "Postgres and the email provider can't share a transaction, so I commit the
  intention to send together with the change."
- "Exactly-once isn't possible across two systems. I chose a rare duplicate
  over a missing cancellation."
- "The `UPDATE` holds the event's row lock, which every booking needs too, so
  the list of attendees is exact."
- "The email is written when it is sent, so it's never out of date."

### Explain-back questions

1. Why not send right after the commit? *A restart in between loses the
   emails.*
2. Why not a message queue? *Writing to Postgres and to a queue is again two
   systems, the same problem.*
3. What does `SKIP LOCKED` do? *Skips rows another worker is taking, instead
   of waiting for them.*
4. Why replace waiting rows instead of updating them? *A worker finishing the
   old row would delete the newer message.*
5. Why don't password-reset emails use the outbox? *They contain a token, and
   we store only its hash.*

---

## 029 Account page

### What was built

- `/account`: change your name, change your password, delete your account.
- Migration `0009`: `users.deleted_at`.
- `api/src/auth/account.ts` (the three actions), `erase-account.ts` (what
  deleting does), `active-user.ts` (the lock that booking and creating events
  take first).
- **Changed in your core code**: `book()` in `bookings/service.ts` now locks
  the user's row before the idempotency key. The booking gate itself is the
  same.

### The decision: what does deleting do?

- Upcoming events are cancelled and attendees get an email, because nobody
  would be left to run them. Past events stay, by "Deleted user".
- Upcoming bookings are cancelled and the seats freed. Past ones stay.
- Email, name and password are overwritten. The address can sign up again.

The row itself stays, because events and bookings point at it. Deleting it
with a cascade would silently delete other people's bookings.

### Concepts, with examples

- **Anonymise instead of delete.** The history stays, the person goes.
- **A check that is also a lock.** You delete your account in one tab and book
  in another. Asking "is this account active?" with `FOR SHARE` keeps the
  answer true until the booking commits. So the booking either commits first
  and gets cancelled by the deletion, or finds no active user and gets a 401.
- **Lock ordering.** Two people going through two doors in opposite order can
  block each other forever: a deadlock. If everyone uses the same order, they
  queue. Here: email tokens, then the user, then events by id, then the user's
  final change.
- **Lock strength.** `FOR NO KEY UPDATE` lets through the weak lock Postgres
  takes when a new row points at this user; `FOR UPDATE` doesn't. An organizer
  cancelling an event needs that weak lock to queue your email, while you wait
  for that same event.
- **Slow work outside the transaction.** bcrypt runs first; inside, we check
  that the password hash is still the one we compared.

### Interview lines

- "Deleting an account is one transaction: cancel, free seats, queue emails,
  erase. All or nothing."
- "I proved the lock order by breaking each rule and watching a test fail."
- "A wrong password here is 403, not 401, because our web app treats 401 as an
  expired token."

### Explain-back questions

1. Why not `ON DELETE CASCADE`? *It would silently delete other people's
   bookings.*
2. Why does booking lock the user before inserting the idempotency key? *The
   insert takes a weak lock on the user; strengthening it while a deletion
   waits is a deadlock.*
3. Why is the email overwritten last? *It's a unique column, so it needs the
   strongest lock.*
4. Why lock events in the order of their ids? *Two deletions sharing events
   then queue instead of waiting for each other.*
5. Why can't the demo account be changed or deleted? *Its login is published:
   one visitor would lock everyone else out until the nightly reset.*

---

## QA pass over 023 to 029

Every flow was tried in Chrome as a first-time visitor at 1280 and 375 px,
against a throwaway database, reading the emails too. One bug found:

- An event cancelled *while you were looking at it* said "This event has been
  cancelled" and "You're booked. See you there!" at the same time. The second
  message was left over from booking. It is now hidden once the event is
  cancelled (`web/src/pages/EventPage.tsx`), with a browser test.

**Concept: derived vs leftover state.** The live update changed the event, but
the message was a separate piece of state that nobody told. Working out what
to show from the current event, instead of remembering it, prevents this whole
kind of bug.
