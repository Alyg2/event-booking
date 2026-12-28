# Design doc

Trade-offs behind the main decisions, module by module, then the known
limitations, what I'd change at 100x users, and the decisions that changed
while building. Scope is in `docs/prd.md`; how each part was built, with
examples, is in `docs/build-log.md`.

## Architecture in one paragraph

One Express process serves the built React app and the `/v1` JSON API from
one HTTPS origin (no CORS, so the refresh cookie can be `SameSite=Strict`).
Postgres is the only source of truth: every rule that must never break is a
transaction or a constraint there. Redis holds three things that may be lost
without losing data: the event-list cache, rate-limit counters, and the
pub/sub channel for live seat counts. The API servers keep no state in
memory except their open SSE connections, so they can be run several at a
time behind a load balancer. Production is one container on Render's free
tier, Neon Postgres and Upstash Redis, deployed only by GitHub Actions after
the migrations succeed.

The PRD names ten "deep modules": small interfaces hiding real logic, each
tested on its own. They are the sections below.

## 1. Migration runner

`migrate(databaseUrl, folder)` in `api/src/migrate.ts`, about 60 lines,
instead of a migration library.

- Numbered `.sql` files run in name order. Each file runs in its own
  transaction **together with** its row in `schema_migrations`, so a file is
  either applied and recorded, or neither. The first failing file stops the
  run (later files may depend on it).
- The whole run holds `pg_advisory_lock` on **one dedicated `pg.Client`**,
  not the pool: advisory locks belong to a session, and pool queries can land
  on different connections. Two runners started at once (two deploys, CI and
  a developer) queue instead of applying a file twice. A crash closes the
  connection, which releases the lock.
- `schema_migrations` is read *after* taking the lock, otherwise two runners
  both see "0002 pending".
- Forward-only, no down files. **Every migration must work with the code
  that is already running**, because migrations run before the new code goes
  live and a failed deploy leaves the old code on the new schema. Renames and
  drops take two releases (expand/contract). A failed deploy is then
  "stale", not "broken". It doesn't guarantee zero downtime: a migration that
  takes a heavy table lock still blocks queries while it runs.
- The same runner builds the test database from scratch on every test run,
  so the tests also prove the migrations apply cleanly.
- Trade-off: no down migrations means a bad migration is fixed with a new
  file. That is what production needs anyway (you can't "un-drop" a column),
  and it keeps the runner tiny.

## 2. Auth service

`createAuthService({ db, jwtSecret, bcryptCost, now })`: sign up, log in,
refresh, log out, verify an access token. The clock and the bcrypt cost are
injected so tests can check expiry without sleeping and hash quickly.

- **Passwords**: bcrypt, cost 10 in production. 8 characters to 72 *bytes*
  (bcrypt ignores anything past 72 bytes, so longer ones are rejected rather
  than silently truncated). Emails are trimmed and stored lowercased, with a
  `CHECK` so the database can't hold a mixed-case copy.
- **Login doesn't reveal which emails exist**: one `401 INVALID_CREDENTIALS`
  for an unknown email or a wrong password, and an unknown email still runs
  `bcrypt.compare` against a dummy hash so both paths take the same time.
  Sign-up does reveal it (`409 EMAIL_TAKEN`; see Known limitations).
- **Access tokens**: JWT signed with HS256 (`jose`, algorithm pinned so a
  token claiming `alg: none` or another algorithm is refused), 15 minutes,
  claim: user id. The browser keeps it in memory only, never in
  `localStorage`, so an XSS bug can't read a long-lived credential from
  storage.
- **Refresh tokens**: 256 random bits, opaque (not a JWT), stored only as a
  SHA-256 hash, sent in an `HttpOnly; Secure; SameSite=Strict;
  Path=/v1/auth` cookie, 7 days (sliding: each rotation gets a fresh 7 days).
  - **Rotation**: every refresh revokes the old token and issues a new one in
    the same *family* (one family per login).
  - **Grace window**: a token rotated less than 10 s ago still gets an access
    token, but no new cookie. Two tabs refreshing at the same moment would
    otherwise look like theft.
  - **Reuse detection**: any later use of a revoked token revokes the whole
    family (`reuse_detected`). If a thief and the real user both hold the
    token, whoever uses it second triggers it, and both must log in again.
  - Trade-off vs stateless JWT refresh tokens: one database lookup per
    refresh (every 15 minutes per user), in exchange for logout and theft
    detection that actually work.
- **Forgotten password**, **confirming an email address** and **your account**
  (new password, deleting it) have their own sections below.
- **Authorization** is authentication plus ownership (no roles in v1),
  checked on the server for every protected route. Missing or invalid token
  = `401 UNAUTHENTICATED`; someone else's event = `403 FORBIDDEN` (events are
  public, so a 403 reveals nothing); someone else's booking = `404
  BOOKING_NOT_FOUND`, because a 403 would confirm the booking exists.
- No cookie-parser: the `Cookie` header is parsed by hand (one function);
  Express 5 sets and clears cookies itself.

## 3. Booking service

`book(userId, eventId, idempotencyKey)` and `cancel(userId, bookingId)` in
`api/src/bookings/service.ts`. The service owns the transaction, so no route
can forget a step.

### The booking gate

One transaction, in this order:

1. **Insert the idempotency key row** (see below). A conflict means this is
   a repeat.
2. **Take a seat** with one conditional statement:
   `UPDATE events SET seats_booked = seats_booked + 1, version = version + 1
   WHERE id = $1 AND status = 'scheduled' AND starts_at > now() AND
   seats_booked < total_seats RETURNING ...`.
   The check and the change are a single statement. Postgres locks the event
   row while changing it, so concurrent bookings of the same event queue up,
   and each re-checks the `WHERE` against the row as the previous one left
   it (under Read Committed, an `UPDATE` that waited re-evaluates its
   condition on the new row version). Zero rows means no seat; one lookup
   says why: `404`, or `409 EVENT_CANCELLED` / `EVENT_STARTED` /
   `ALREADY_BOOKED` / `EVENT_FULL` (already holding a seat is reported
   before "full", so someone who took the last seat and clicks again isn't
   told the event is full).
3. **Insert the booking.** A partial unique index allows one *active*
   booking per person per event (rebooking after a cancel is allowed). A
   duplicate fails with `23505` → `409 ALREADY_BOOKED`, and the rollback
   gives back the seat step 2 took.
4. Store the `201` response on the key row, commit, **then** publish the
   live update (never before commit, or a rolled-back booking would be
   announced).

Why this and not the alternatives:

- **`SELECT ... FOR UPDATE` then `UPDATE`**: also correct, but two round
  trips holding the lock, and easy to get wrong (forget the `FOR UPDATE` and
  two requests both see "1 seat left"). The conditional `UPDATE` makes the
  check and the write one atomic step.
- **`SERIALIZABLE` isolation**: correct too, but losers get serialization
  failures that the app must retry. Here a loser simply gets "0 rows" and a
  clear 409.
- **`COUNT(*)` of bookings instead of a counter**: always right, but two
  transactions can both count 4 of 5 and both insert. `seats_booked` is a
  deliberate denormalized counter, changed only in the booking and cancel
  transactions; tests assert it always equals the number of active bookings,
  and `CHECK (seats_booked <= total_seats)` is the last line of defence.
- Times are compared with the database clock (`now()`), never the server's,
  so two API instances with drifting clocks agree.
- Proof: `api/src/bookings/concurrency.test.ts`, 25 users race for 5 seats
  through the real app and a 20-connection pool; exactly 5 get `201`.

### Idempotency keys

A booking request can time out after the server booked the seat: the client
can't tell "never arrived" from "booked, answer lost". So the booking POST
requires an `Idempotency-Key` header (`400 IDEMPOTENCY_KEY_REQUIRED` if
missing). The web app makes a new key per click, and reuses the last one
only if that click ended in a network error or a 5xx (outcome unknown).

- Keys are scoped per user (primary key `(user_id, key)`), 1 to 255 visible
  ASCII characters, honoured for 24 hours.
- The key row is inserted **first, in the same transaction** as the booking,
  and the `201` response is stored on it before commit. So "the booking
  exists" and "the key remembers it" commit together or not at all.
- Two copies arriving at once: the second blocks on the first's key row
  (primary key conflict on an uncommitted row), then sees the committed row
  and returns the same answer. One booking.
- A repeat with the same key and request returns the stored `201` exactly
  (same body, same `Location`), even if the booking was cancelled since.
- The request fingerprint is SHA-256 of the method, path (event id) and
  parsed body. The booking POST takes no body (the user comes from the token,
  the event from the path), so in practice `422 IDEMPOTENCY_KEY_REUSED`
  means the same key used for a different event.
- Only successes are stored. A failed attempt (e.g. `409 EVENT_FULL`) rolls
  back with its key row, so a retry simply runs again. Storing failures
  would freeze a "full" answer even after a seat frees up.
- Why Postgres and not Redis: the key must commit atomically with the
  booking. A key in Redis could be written without the booking or the other
  way round.

### Cancel booking

One transaction: lock the event row first (`SELECT ... FOR UPDATE`, through
a subquery that also checks the booking is yours), then
`UPDATE bookings SET status = 'cancelled' ... WHERE id = $1 AND user_id = $2
AND status = 'active'`, and only if that changed a row, give the seat back
(`seats_booked - 1`, `version + 1`). A second cancel changes nothing and
returns `200` with the cancelled booking, so a double click frees one seat.
Locking the event first, the same order as booking, avoids a deadlock that
really happened when cancel and rebook of the same event ran at once with
the opposite order.

## 4. Events service

Create, edit, cancel, get one, list public, list mine, list attendees, all
in `api/src/events/service.ts`. All public reads go through one SQL
fragment (`PUBLIC_EVENT_SELECT`), so the public shape (organizer display
name, never email; no attendees) can't be forgotten in one endpoint.

- **`version`** is bumped in the same `UPDATE` as every change to the event
  row (edit, cancel, booking, cancelled booking). Live messages carry it.
- **Soft delete only.** Cancel sets `status = 'cancelled'` and
  `cancelled_at`; nothing is ever hard-deleted, and cancelled events stay in
  the lists with a badge. Cancel is final, owner-only, idempotent (a repeat
  is `200` with the same event and no new version) and never touches
  bookings, so attendees still see "Event cancelled" in My bookings and the
  organizer keeps the attendee list.
- **Edit**: any of title, description, location, startsAt,
  totalSeats; unknown fields are a 400 (silently ignoring `status` would make
  a client think it changed something). Every edit bumps `version`;
  `details_changed_at` moves only when `starts_at` or `location` really
  changes, so My bookings marks "Updated" for changes that matter, not typo
  fixes. Lowering `total_seats` below `seats_booked` fails the `CHECK`;
  Postgres error `23514` on that named constraint becomes `409
  SEATS_BELOW_BOOKED`. The database decides, so a booking that lands at the
  same moment can't slip under the check.
- **Last write wins** for concurrent edits (no optimistic locking in v1; see
  100x).
- Create, edit and cancel invalidate the list cache and publish a live
  update, both after commit.
- Cancel and edit also queue the emails to attendees, in the same transaction:
  see "Telling attendees about changes".
- **Text search** (`?q=`): see "Searching events" below.
- Trade-off: malformed ids (`abc`, `0`, too big for the column) are `400
  VALIDATION_FAILED`, like every other schema failure; only a valid unknown
  id is `404`.

## 5. Cursor pagination

`encodeCursor`, `decodeCursor`, `buildPage` in `api/src/pagination.ts`,
used by every list (public events, My events, My bookings, attendees).

- **Keyset, not offset.** The cursor holds the sort key of the last row
  (e.g. `{ startsAt, id }`), and the next page is `WHERE (starts_at, id) >
  ($1, $2) ORDER BY starts_at, id LIMIT n + 1`. An index answers it however
  deep you page, and inserts don't shift pages (no duplicates or gaps, which
  `OFFSET` gives you when rows are added). Fetching `limit + 1` tells us
  whether there is a next page without a `COUNT(*)`.
- **Opaque**: base64url of `{ scope, key }`. Clients must not build or read
  it, so its contents can change. It isn't secret; it holds only public
  sort values.
- **Scoped**: the cursor carries which list and filter made it
  (`events` + canonical from/to + the search text; `my-events` + user; `my-bookings` + user +
  tab; `attendees` + event). Using it elsewhere is `400 INVALID_CURSOR`.
  Malformed cursors are the same 400, and the message never echoes them.
- **Microsecond keys**: Postgres timestamps have microseconds, JS `Date`
  only milliseconds. A cursor built from a JS Date would compare wrongly
  against rows in the same millisecond, so timestamp keys are produced by
  Postgres as text (`to_char(... AT TIME ZONE 'UTC', ...)`).
- **Mixed directions**: My events sorts `starts_at DESC, id ASC`. A row
  comparison `(a, b) < (x, y)` needs one direction for both columns, so the
  condition is written out: `starts_at <= x AND (starts_at < x OR id > y)`.
- Page size: default 20, max 50; over 50 is a 400 (not silently clamped).
  No total counts (they cost a full scan).
- Trade-off: no "jump to page 7". The UI only needs **Load more**.

## 6. Rate limiter

`createLimiter(deps, { name, limit, windowSeconds })` (with `hit(key)` and
`reset(key)`) plus a `rateLimit` middleware factory that adds a key function,
in `api/src/rate-limit.ts`. Hand-written: `INCR` + `EXPIRE` in Redis, so all
API instances share the same counters.

| Endpoint | Counted per | Limit |
| --- | --- | --- |
| `POST /v1/auth/login` | client IP, every attempt | 20 / minute |
| `POST /v1/auth/login` | email, failed attempts only | 5 / 15 minutes |
| `POST /v1/auth/signup` | client IP | 5 / hour |
| `POST /v1/auth/refresh` | client IP | 30 / minute |
| `POST /v1/auth/forgot-password` | client IP | 10 / hour |
| `POST /v1/auth/forgot-password` | email, known or not | 3 / hour |
| `POST /v1/auth/reset-password` | client IP | 20 / hour |
| `POST /v1/auth/verify-email` | client IP | 20 / hour |
| `POST /v1/auth/resend-verification` | user | 3 / hour |
| `POST /v1/events/:id/bookings` | user | 10 / minute |
| `POST /v1/events` | user | 10 / hour |

- **Fixed windows aligned to the clock** (a 15-minute window is :00 to :15,
  ...). Over the limit: `429 RATE_LIMITED` with `Retry-After` = seconds
  until the window ends.
- **Per-email failures, counted first, refunded on success.** The attempt
  is counted before bcrypt runs, so simultaneous guesses can't race past the
  limit; a successful login clears the email's count. Accounts are
  throttled, never locked, so an attacker can't lock a victim out for longer
  than one window.
- **Per-user limits run after the token check**: a request without a valid
  token is a 401 and isn't counted. Every authenticated request counts,
  whatever its outcome, including idempotent replays: a client retrying more
  than 10 times a minute is misbehaving whether or not it reuses its key.
- **Client IP** is `req.ip`, with Express `trust proxy` set to the exact
  number of proxies (`TRUST_PROXY_HOPS`: 1 on Render, 0 locally), never
  `true`. Each proxy appends to `X-Forwarded-For`, so only the entries added
  by our own proxies are trusted; anything the client wrote itself is
  ignored and can't be used to dodge the per-IP limit.
- **Fixed window vs the alternatives**: a fixed window allows up to 2x the
  limit in a burst across a boundary (10 at 12:00:59, 10 at 12:01:00).
  Sliding windows or a token bucket smooth that out at the cost of more
  Redis work per request (a sorted set, or a Lua script). Accepted at these
  numbers.
- **Fails open when Redis is down**, logging a warning at most once a
  minute. Per-IP and per-email limits stop brute-forcing one account, but
  barely slow distributed credential stuffing (one attempt per account from
  many IPs) even when Redis is healthy; that needs MFA and breached-password
  checks. So failing open barely changes the risk, while failing closed
  would make Redis a single point of failure for login and give attackers a
  way to take login down by attacking Redis. Accepted risk: during an
  outage, one IP can make the server spend about 100 ms of bcrypt CPU per
  request without limit. The production Redis client fails fast
  (`enableOfflineQueue: false`, 1 s `commandTimeout`), so an outage doesn't
  make every request wait.

## 7. Event list cache

`createListCache({ redis, logger, ttlSeconds: 30 })` with `getOrLoad(filter,
cursor, loader)` and `invalidate()`, in `api/src/list-cache.ts`. Honest
framing: at this scale Postgres is fast enough; the cache is here to show
the pattern and its invalidation trade-offs, and I'd load-test before
relying on it.

- **Cache-aside**: the app reads Redis; on a miss it queries Postgres and
  stores the page with a 30 s TTL. Postgres never knows the cache exists.
- **Version-namespaced keys**: `events:list:v{ver}:{filter}:{cursor}`.
  Invalidating every page of every filter is one `INCR events:list:ver`, with
  no `KEYS`/`SCAN`. Old keys simply expire.
- **The race it handles**: a reader reads `ver` *before* querying Postgres
  and writes under that `ver`. If an event is created while the query runs,
  the (now stale) page lands in the old namespace, which nobody reads any
  more.
- **Canonical keys**: the filter part is built from the zod-parsed query, so
  `?limit=20` and no limit, or the same instant written with `+01:00` and
  `Z`, share one entry. Cursor scopes use the same canonical filter, so a
  cached page's `nextCursor` works for every reader of that entry.
- **Invalidated on create, edit and cancel, awaited before the response**,
  so the organizer's very next list request shows the change. **Not on
  bookings**: `seatsLeft` in the list may be up to 30 s stale. Deliberate:
  the event page is live via SSE, and the booking transaction is what
  enforces the limit. Invalidating on every booking would empty the cache
  exactly when it's busiest.
- **Text searches skip it.** Every spelling would be a key of its own, so
  almost nobody would find their page there, and anyone could fill Redis with
  random words. A cache only helps when many people ask the same question.
- **Optional**: any Redis error is caught, the list comes from Postgres, and
  a warning is logged at most once a minute. The cache can never fail a
  request.
- Trade-offs accepted: no stampede protection (on a miss, every concurrent
  reader queries Postgres), no cap on the number of keys (different valid
  filters each make an entry for 30 s), and the nightly reset doesn't clear
  it (for up to 30 s the home page can show yesterday's events).

## 8. Live updates (SSE + Redis pub/sub)

`createLiveUpdates({ publisher, subscriber, logger })` with `publish(update)`
and `openStream(eventId, res)`, in `api/src/live.ts`; the browser side is
`watchEvent` in `web/src/live.ts`.

- **SSE, not WebSockets.** Seat updates only flow server → browser. SSE is
  plain HTTP, built into browsers (`EventSource`), reconnects by itself, and
  needs no dependency. WebSockets (or socket.io) would only pay off if the
  browser had to send on this channel.
- **Publish only after commit**, and only when something really changed: a
  refused or rolled-back booking, an idempotent replay, a repeat cancel and a
  refused edit publish nothing.
- **Absolute values, not deltas**: `{ eventId, version, seatsLeft, status,
  title, location, startsAt }`. A lost or duplicated message is corrected by
  the next one. Title, place and time are included so the page updates live
  when they change (user story 7); the description is left out (it can be
  long and would go to every watcher on every booking) and comes with the
  next fetch.
- **`version` orders messages.** With several instances, an older message
  can arrive after a newer one. The client keeps whichever copy (message or
  fetched event) has the higher version and ignores older ones.
- **The stream is a hint; the database is the truth.** The client opens the
  stream first, then fetches the event over REST, and refetches on every
  reconnect, because pub/sub is fire-and-forget and messages sent while a
  client was disconnected are gone.
- **Fan-out**: every instance subscribes to the Redis channel
  `event-updates` (on a second connection: a subscribed Redis connection can
  do nothing else) and writes each message to the streams *it* holds for
  that event (`Map<eventId, Set<Response>>`). A booking on instance A
  reaches a browser connected to instance B; a test proves it with two app
  instances on one Redis.
- **`: ping` every 25 s**, an SSE comment browsers ignore, so proxies don't
  close the connection as idle. `X-Accel-Buffering: no` stops nginx-style
  proxies from buffering the stream.
- If Redis is down, changes still succeed and the lost message is logged.
- Trade-offs accepted: no cap on open streams per IP (each costs a socket and
  a timer), and on shutdown streams are closed so clients reconnect to
  another instance.

## 9. HTTP plumbing

- **Config loader** (`api/src/config.ts`): every environment variable is
  validated with zod at startup; a missing or invalid one stops the process
  with a message naming it, never its value (it may be a secret). Fail fast
  instead of crashing on first use. `index.ts` is the only file that reads
  `process.env` or opens real connections; `createApp(deps)` takes its
  dependencies, so tests build the real app with test databases and clocks.
- **Errors** (`api/src/errors.ts`): handlers throw `AppError(status, CODE,
  message)`; one error middleware turns it into
  `{ "error": { "code", "message" } }`. Anything unexpected is logged and
  becomes a generic `500` (no stack traces or SQL in responses). Postgres
  errors are mapped by **named constraint** (`23505` on
  `bookings_one_active` → `ALREADY_BOOKED`, `users_email_key` →
  `EMAIL_TAKEN`; `23514` on `events_seats_booked_within_total` →
  `SEATS_BELOW_BOOKED`), so an unrelated violation is never mislabelled.
- **Validation**: every body, query and path parameter goes through a zod
  schema via a small `parse(schema, input)` helper called at the top of each
  handler (Express 5 makes `req.query` read-only, so a middleware can't
  replace it with the parsed value). A failure is `400 VALIDATION_FAILED`.
- **Logger** (`api/src/logger.ts`): JSON lines, one object per line. Any
  field whose name contains `password`, `token`, `authorization` or `secret`
  is replaced with `[REDACTED]` at any depth, so a careless log call can't
  leak a credential.
- **`/v1/health`**: `200 { db: "ok", redis: "ok" | "degraded", instance }`,
  `503` only when Postgres is down. `instance` names the server that answered
  (`INSTANCE_ID`, else the hostname), so load balancing is visible (issue 022). Redis being down doesn't make a server unhealthy, since the app
  works without it.
- **`/v1/health/live`**: `200 { status: "ok", instance }` whenever the process
  is running, touching neither Postgres nor Redis. This is the one the
  platform polls (see "Keeping the free tier awake").
- `helmet` sets the security headers; an SPA fallback returns `index.html`
  for any non-`/v1` GET that isn't a static file, while unknown `/v1` paths
  still get the JSON 404.

## 10. Web logic

React, a handful of screens, plain CSS, no router library. Logic lives in plain
`.ts` modules, unit-tested; the screens are checked by hand (component tests
would need a library outside the approved list).

- **Router** (`web/src/router.ts`): a path matcher (`/events/:id`),
  `history.pushState` navigation and a `popstate` listener, so every screen
  has its own URL and the back button works. The query string counts too:
  `/` and `/?q=jazz` are different places. About 80 lines instead of
  React Router.
- **API client** (`web/src/api.ts`): one fetch wrapper; the access token
  lives in a module variable (memory only). On page load it calls refresh to
  restore the session. On a 401 it refreshes once and retries once, and
  concurrent 401s share **one** refresh call (single-flight), because two
  parallel refreshes with the same cookie would look like token reuse.
  `RATE_LIMITED` becomes "Too many requests, try again in N seconds." from
  `Retry-After`.
- **Live seats** (`web/src/live.ts`): `watchEvent` opens the `EventSource`,
  fetches the event, refetches on every (re)connect, and lays only *newer*
  versions over what it holds (`newer`, `applyUpdate`). The event page uses
  it in an effect and stops it on unmount.
- **Booking button** (`web/src/bookings.ts`): `bookingAction` decides Book /
  Cancel booking / Log in / nothing; `createBooker` owns the
  Idempotency-Key reuse rule.
- Times are sent as UTC instants and shown in the viewer's own timezone;
  the create form converts the local input to an ISO instant with offset.

## Deployment and operations

- **$0 hosting**: one Docker container (`node:22-slim`, not Alpine, so
  bcrypt's native module builds cleanly; multi-stage, production
  dependencies only, runs as the unprivileged `node` user) on Render's free
  tier, Neon Postgres (direct connection, because the migration runner's
  advisory lock needs a real session, which a transaction-mode pooler
  doesn't give), Upstash Redis over TLS. Free tiers sleep when idle, and
  waking Render takes about a minute, so a scheduled job keeps it awake (next
  section). Production runs one instance.
- **Pipeline** (`.github/workflows/ci.yml`): every push runs typecheck and
  tests (Postgres and Redis service containers) and builds the image. On
  `main` only: migrate Neon → trigger Render's deploy hook → poll Render's
  API until the deploy is `live`, failing the workflow if it fails or takes
  over 15 minutes. Render keeps the old version serving if a deploy fails.
  Render's auto-deploy is off, so migrations always run first.
  `concurrency: deploy-main` stops pipelines from overlapping.
- Secrets live only in Render's environment and GitHub Actions secrets;
  `.env` is git-ignored and `.dockerignore` keeps it out of the image.

## Keeping the free tier awake

Render's free server sleeps after 15 minutes without traffic, and the next
visitor waits about a minute. `.github/workflows/keep-alive.yml` calls the
site every 10 minutes so that doesn't happen.

**Two health checks, two questions.**

- **Liveness**, `GET /v1/health/live`: "is this process running and
  answering?" It touches nothing else. Render's Health Check Path and the
  keep-alive job use it.
- **Readiness**, `GET /v1/health`: "can this server do useful work?" It runs
  `SELECT 1`, so it is 503 when Postgres is down. The footer, the
  load-balancer demo and people use it.

Liveness is also the better question for the platform to ask: restarting our
server doesn't repair a database that is down, and with one instance there is
no other server to send visitors to.

**Why the keep-alive must not use `/v1/health`.** The free limits are:

| Service | Free limit per month | Always on (about 730 hours) |
| --- | --- | --- |
| Render | 750 instance hours | about 730 (744 in a 31-day month): fits, for exactly one service |
| Neon | 100 CU-hours = 400 hours at 0.25 CU | about 182 CU-hours: doesn't fit |

Neon only sleeps after 5 minutes without queries. Render polls its health
check every few seconds while the server is awake, so if that check runs a
query, a server that never sleeps means a database that never sleeps, and Neon
suspends it part-way through the month. With `/v1/health/live` in both places,
Render stays awake and Neon still sleeps between visitors. The first
page that needs data then wakes Neon, a much shorter wait than Render's.

**Limits of a GitHub schedule.** It runs only from `main`. It can start late
or skip a run, so the site may still sleep now and then. GitHub disables it
after 60 days without activity in the repository (re-enable it in the Actions
tab). An outside uptime monitor would be more punctual, but it is one more
account.

## Sending email

`api/src/email/` has one small interface, `send({ to, subject, text })`, and
the rest of the app knows nothing else about email. `createEmailSender` picks
the implementation once, at startup:

| Settings | Sender | Used for |
| --- | --- | --- |
| `BREVO_API_KEY` + `EMAIL_FROM` | Brevo's HTTPS API | production |
| `EMAIL_FILE_DIR` | a text file per email | development, end-to-end tests |
| neither | sends nothing, warns once at startup | a fresh clone, before the key exists |
| (passed in by tests) | keeps emails in memory, can be told to fail | API tests |

**Why Brevo.** We don't own a domain, and many providers only send from
one. Brevo verifies a single address with a code and allows 300 emails a day
for free. It is called with plain `fetch` over HTTPS, not SMTP, because
Render's free servers block the SMTP ports (25, 465, 587). Changing provider
means writing one more file with a `send` function.

**Rules inside the module, so no caller can forget them:**

- **Links come from `APP_URL`**, never from the request's `Host` header. An
  attacker can ask for a password reset for someone else and send their own
  host name; a link built from it would hand them the victim's token. If a
  sender is configured without `APP_URL`, the server refuses to start.
- **Plain text is the source, HTML is made from it**: everything is escaped,
  and only links to our own site become clickable. Event titles are written by
  strangers and must not become markup or a link in an email from us. Subjects
  are reduced to one line, so a line break can't add a header.
- **Reserved domains are skipped** (`example.com`, `.test` and so on, RFC
  2606). The demo users live there, and bounced mail damages the sender's
  reputation. Only the Brevo sender does this; the tests need such addresses.
- **10-second timeout**, and errors that name only the status or kind of
  failure. Brevo's answer and the original error can quote the key or the
  address, so neither is passed on. The caller decides whether to retry.
- **Files, not the console, in development**: emails contain links with
  tokens, and tokens never go to the logs.

**What a real product would do.** Own a domain and set up SPF, DKIM and DMARC:
DNS records that let mailbox providers check that a message really comes from
that domain. Without them, mail from a verified gmail.com address may land in
spam or have its From address replaced by Brevo. It would also send from a
subdomain (`mail.ourdomain.com`), so a bad sending day can't hurt the main
domain, listen to the provider's bounce and complaint webhooks and stop
writing to those addresses, and pay for more than 300 emails a day.

## Forgotten password

`api/src/auth/password-reset.ts` (the two steps), `email-tokens.ts` (the
tokens) and `background.ts` (work after the response).

- **The token** is like a refresh token: 256 random bits, only its SHA-256 in
  the database. A leaked database can't be turned into working links. A plain
  hash is enough, because random bits can't be guessed the way a password can.
- **One row per user and purpose** (the primary key). Asking again overwrites
  the row, so an older email stops working. A rule the table can't break,
  even with two requests at once, and no old rows to clean up. The
  alternative, one row per token plus "mark the older ones as used", needs a
  lock to be safe.
- **Single use is one statement**: `UPDATE ... SET used_at = now() WHERE
  token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING
  user_id`, in the same transaction as the new password. Two requests with
  one link: the second waits for the row, sees it used, and gets a 400. If the
  password change fails, the token is unused again.
- **Nobody learns which emails have an account.** Same status and body, and
  the same timing, because the response is sent *before* the lookup. (Doing the
  lookup and the call to Brevo first would make known addresses visibly
  slower.) Rate limits count unknown emails too.
- **The price of answering first**: if sending fails, the user isn't told. It
  is logged, and they can ask again. The work lives in memory: a normal
  shutdown waits for it, a crash loses it. Fine for something the user can
  repeat; a message that must arrive goes in an outbox table (see "Telling
  attendees about changes").
- **The token is after the `#`**, the one part of a URL that browsers don't
  send to servers, so it stays out of access logs and `Referer` headers. The
  page then removes it from the address bar.
- **A reset ends every session**, since the reason may be a stolen password.
  Three details make that true:
  - A refresh token rotated less than 10 s ago normally still buys an access
    token (grace window). Those are revoked as well.
  - A refresh or a login already in progress could insert a new token that the
    reset doesn't see. All three lock the user's row first (refresh and login
    `FOR SHARE`, the reset by updating it), so they take turns; login also
    checks that the password hash is still the one it compared.
  - Access tokens can't be revoked: they live up to 15 more minutes. That is
    the known cost of stateless tokens; checking the database on every request
    would remove it, and the reason for using JWTs with it.
- **After a reset the failed-login count is cleared.** People who forgot their
  password have often just typed five wrong ones, and the new one would be
  refused for up to 15 minutes.
- **It doesn't log you in**: typing the new password once shows it was typed
  right, and the endpoint stays simple.

## Confirming an email address

`api/src/auth/email-verification.ts`, with the same tokens as a password
reset: 24 hours, single use, one per user, only the hash stored, after the
`#`.

**What an unconfirmed user can do:** browse, log in, book and cancel. **What
they can't:** create events (`403 EMAIL_NOT_VERIFIED`).

- *Why publishing is blocked*: an event is shown to everyone, so whoever
  makes one should have a real, reachable address.
- *Why booking isn't*: it is what people come for. A round trip to an inbox,
  or a spam folder, in the middle would lose them, and a wrong address mostly
  hurts the person who typed it. Fake accounts that hoard seats are slowed by
  the sign-up and booking rate limits.

Details:

- **The rule is checked in the database, not from the access token.** A claim
  in the token would stay "not confirmed" for up to 15 minutes after
  confirming. The cost is one primary-key lookup per created event. The
  address never becomes unconfirmed again, so nothing can change between the
  check and the insert.
- **Order of the checks**: 401, 429, 403, 400. The rate limit comes before
  the 403, like everywhere: every request with a valid token counts. The 403
  comes before the body is checked: no point in correcting a form you can't
  send.
- **Sign-up answers first and sends afterwards**, so it can't be slowed down
  or broken by the email provider. If the email is lost, the banner offers a
  new one.
- **A button confirms, not opening the page.** Mail scanners and link previews
  open links, and that would use up the token before the person sees it. A
  `GET` shouldn't change anything anyway.
- **Using the token and marking the user are one transaction**, locking the
  token's row and then the user's, the same order as a password reset. Two
  transactions that lock the same rows in the same order can't deadlock.
- **A password reset confirms the address too**: opening that link proves the
  same thing, access to the mailbox.
- **The migration** adds a nullable column, so the version that was running
  keeps working, and marks everyone who already had an account as confirmed.
  Someone who signs up through the old version in between is simply
  unconfirmed and can ask for a link.
- **In the browser**, the banner goes away without a reload: the page asks for
  `/v1/me` again after confirming, and a tab you come back to does the same,
  because mail programs open links in a new one.

## Telling attendees about changes

`api/src/email/outbox.ts` (queueing and the worker), `event-emails.ts` (the
text), table `email_outbox`.

**The problem: two systems, no shared transaction.** Cancelling is a commit in
Postgres; the email is a call to Brevo. Send after the commit, and a restart in
between loses the emails (Render may restart a free server at any time). Send
before it, and the commit may still fail: people hear about a change that never
happened.

**The answer: a transactional outbox.** The transaction that changes the event
also inserts one row per attendee: "this still has to be sent". Both commit or
neither does. A worker in the same process reads the rows and sends them.

- **The list of attendees is exact.** The `UPDATE` holds the event's row lock,
  and booking or cancelling a booking needs that lock first. So nobody joins or
  leaves between the change and the `INSERT ... SELECT`, which is one statement
  even for 10,000 attendees.
- **What counts as a change** is the rule of `details_changed_at`: a different
  time or place. The `UPDATE` itself reports it (`RETURNING`), so there is no
  separate read that could be out of date.
- **Rows hold ids and a kind, no address and no text.** The email is written
  when it is sent, from the event as it is then, and the worker checks again
  that the person still has a booking and a confirmed address.
- **A newer change replaces the waiting rows** of that event with new ones. So
  five quick edits are one email, sent a minute after the last, and a
  cancellation replaces a "changed" email. New rows, not updated ones: if the
  worker is sending the old row at that moment, it deletes that row when it's
  done, not the newer message.
- **Claiming: `FOR UPDATE SKIP LOCKED` plus a lease.** Two instances never take
  the same row. Taking it moves its `due_at` a minute ahead and commits at
  once, so no transaction or connection is held during the call to Brevo. If
  the worker dies, the lease runs out and the row is due again.
- **At-least-once.** A crash after Brevo accepted the email but before the row
  was deleted sends it again. Exactly-once isn't possible across two systems,
  and a rare duplicate beats a missing "it's cancelled".
- **No polling.** The worker runs at startup, after a commit that queued
  emails, and on one timer for the earliest waiting row. Nothing waiting: no
  timer, no query. Polling an empty table would keep Neon awake all month (see
  "Keeping the free tier awake").
- **After a database error** it logs, pauses a minute and tries again.
- **Shutdown**: it takes no new row, lets the email on its way finish, and then
  the pool closes. The rest waits in the table for the next server.
- **Email off** (no settings): the "off" sender accepts every email and does
  nothing, so rows are removed as if sent. Turning email on later doesn't send
  old news.
- **The title and place are a stranger's words** in an email from us. Each is
  cut to one line behind a label of ours, only links to our own site are
  clickable in the HTML, the subject starts with our words, and the email says
  that the organizer wrote them. A mail app may still turn a web address inside
  a title into a link by itself.
- **Password and confirmation emails don't use the outbox.** They contain a
  token, and storing it would undo keeping only its hash. If one is lost, the
  user asks for another.

**Above 300 emails a day.** Brevo's free plan stops there, and the password and
confirmation emails share the same 300. We treat any refusal as a failure and
try again after 1 minute, 10 minutes, 1 hour, 6 hours and 24 hours: 31 hours in
total, so that at least one attempt falls after the daily limit resets. For one
big event that means very roughly 600 people reached; the rest are marked
failed and logged, and still see the change on My bookings. On the day of a big
cancellation, a new user's confirmation email can fail too. On the public demo
the nightly reset ends it sooner: at 03:00 UTC it removes the events and the
waiting emails with them. A real product would pay for more, and keep a separate
allowance for password resets.

**Alternatives.** *The in-memory background work of the password reset*: simple,
but a crash loses it. *A message queue (SQS, RabbitMQ)*: one more service, and
it doesn't remove the problem, since writing to Postgres and to the queue is
again two systems; you would still need the outbox to feed it. *`LISTEN/NOTIFY`*
would let a second instance hear about new rows at once, but holds a connection
open. Today another instance looks only when it starts or queues something
itself, which is fine with one instance.

## Your account

`api/src/auth/account.ts` (what you can do), `erase-account.ts` (the deletion
itself), `active-user.ts` (the lock that booking and creating an event take).

**Deleting = anonymising.** Events and bookings point at the user's row. A
cascading delete would silently take other people's bookings with it. So the row
stays, and everything personal in it is overwritten, with `deleted_at` as the
mark. "Deleted user" is simply the name in the row, so queries need no special
case. The email becomes `deleted-<id>`: unique, and without an `@`, so nobody can
sign up with it. Only the attendee list looks at `deleted_at`, to show no address
instead of a made-up one.

**What is upcoming goes, what has started stays.** Nobody would be left to run an
upcoming event, so it is cancelled, and the outbox tells the attendees. A past
event is part of other people's history.

**Nothing may slip through at the same moment.** Checking "is this account
deleted?" before a booking isn't enough: the deletion can commit right after the
check. So the check is a lock. Booking and creating an event start with `SELECT
... WHERE deleted_at IS NULL FOR SHARE` on their own user, like login and refresh.
Either they come first, and the deletion waits and then cancels what they made;
or the deletion comes first, and they find nobody and answer 401. `FOR SHARE` can
be shared, and every user has their own row, so bookings don't wait for each
other because of it.

**No deadlocks: one order of locks.** Two transactions that each hold what the
other wants would wait forever; Postgres then kills one, and a user sees a 500.
The deletion takes its locks in this order:

1. *Tokens from emails*, because a password reset takes token, then user.
2. *The user, `FOR NO KEY UPDATE`.* That stops everything that takes `FOR SHARE`,
   but not the weak `FOR KEY SHARE` that Postgres takes on a user when a new row
   points at them. It must not: an organizer cancelling an event holds that event
   and queues an email for our user, while we wait for that event. A plain `FOR
   UPDATE` would be a deadlock.
3. *The events, by id*, so two deletions that share events queue up.
4. *The user again*, by changing the email. A unique column needs the strongest
   lock, so this comes last.

Booking takes its lock before it stores the idempotency key: that insert takes
the weak lock, and asking for a stronger one while a deletion is already waiting
is a deadlock too. Each of these rules has a test that fails without it.

**Changing the password.** bcrypt runs before the transaction, because it is slow
and would hold the locks; inside, we check that the hash is still the one we
compared. Every other session ends, including tokens rotated less than 10 seconds
ago, which would otherwise pass in the grace window. "This session" is the
*family* of the refresh cookie, so a second tab keeps working even if it is
refreshing right now. The browser sends that cookie only to `/v1/auth`, so the
endpoint lives there. Alternative: the family id as a claim in the access token.
That works on any path, but makes every token carry something one endpoint needs.

**403 for a wrong password**, not 401: the web app takes a 401 as "your access
token expired" and would refresh and try again. Guesses are limited to 5 per 15
minutes per user, for someone who finds a computer you left logged in.

**The demo account is off limits**, or one visitor would lock everyone else out
until the nightly reset. The API says so with `isDemo`, so the web app doesn't
need to know the address.

## Searching events

Issue 027. `GET /v1/events?q=` and the form on the home page
(`web/src/search.ts`, `web/src/pages/HomePage.tsx`).

- **What matches**: every word of `q` must be somewhere in the title,
  description or location, so `postgres library` finds a Postgres talk at the
  library. One condition per word: `(title ILIKE $1 OR description ILIKE $1 OR
  location ILIKE $1)`, joined with `AND`.
- **`%`, `_` and `\` are escaped**, so a search for `100%` means that text.
  Two separate things: `$1` stops the text becoming SQL; escaping stops it
  becoming a wildcard.
- **No index helps.** A B-tree is sorted from the first letter, so it can't
  find `%jazz%`. Postgres can walk the events in date order through the
  `starts_at` index and checks the text of each, stopping once the page is
  full. A search with few matches reads all upcoming events: fine for a few
  thousand. The number of words is capped because each is another check on
  every row.
- **Next step, not built**: a `pg_trgm` GIN index, which indexes every
  three-letter piece, so the same `ILIKE` query becomes fast (for words of
  three letters or more). After that full-text search (`tsvector`), which
  understands word forms ("run" finds "running") and can rank results, but no
  longer finds the middle of a word. Both make every write slower, and at this
  size there is nothing to gain.
- **The URL holds the filters**, not the component's state. The page shows
  what the URL says and the form only changes the URL, so sharing, reload,
  Back and Forward need no code of their own. A URL can come from anyone: a
  date that isn't a real day counts as not set.
- **Days belong to the viewer.** The API only takes instants. The browser
  turns "to 12 January" into the midnight *after* it, where the viewer is,
  counting in calendar days and not in 24 hours (a day with a clock change has
  23 or 25).
- **"Now" is decided once per search.** A "to" without a "from" starts now. If
  every page worked out "now" again, `from` would differ, and with it the
  cursor's scope, and **Load more** would be `400 INVALID_CURSOR`. So the first
  request's query is kept and sent again. With no dates at all nothing is
  sent, and the plain home page keeps using its cached list.
- **Late answers are ignored.** Two quick searches can be answered in the
  wrong order; when a new one starts, the old one's answer no longer counts.
- Trade-offs: "now" is the visitor's clock when a date is set, so a wrong one
  can show an event that just started (booking it is still refused by the
  server). Accents matter: `soiree` doesn't find `Soirée`. Search isn't
  rate-limited; the caps and the page size bound the work of one request.

## Public demo without moderation

v1 has no admin role, so nobody can remove an event. Spam on the public demo
is bounded instead:

- An idempotent seed (`npm run seed -w api`) creates two demo organizers, 8
  realistic upcoming events dated relative to "now" (2 to 21 days ahead),
  some bookings, one event with exactly 1 seat left, and the demo attendee
  `demo@example.com` / `demo-password` (public by design). Only the demo
  attendee can log in; the organizers get a random password that is never
  stored or printed, so visitors can't cancel the demo events for everyone.
- A scheduled GitHub Action at 03:00 UTC runs migrations, then truncates
  every data table and reseeds **in one transaction** (if the seed fails,
  nothing is lost). It shares the deploy's concurrency group, so it never
  runs mid-deploy. This also clears expired idempotency keys and refresh
  tokens. Every page shows a banner saying the demo resets nightly.
- Event creation is rate-limited to 10 per hour per user, and needs a
  confirmed email address.
- Next step: an admin role with soft removal (`status = 'removed'`, hidden
  from public reads, `removed_by` / `removed_at` kept). It was designed and
  then cut from v1 because no other feature needed a role.

## Testing strategy

- Real Postgres and Redis everywhere, no database mocks: docker-compose
  locally, service containers in CI. A mock would have hidden every bug that
  mattered here (row locks, constraint names, microsecond timestamps,
  deadlocks).
- A separate test database, rebuilt from the migration files on every run,
  and Redis database 1; every integration test starts by truncating all data
  tables and flushing Redis. The setup refuses any database whose name
  doesn't end in `_test`.
- Test files run one at a time because they share that database (simple and
  reliable; the cost is speed, see 100x).
- Time is never slept on and Postgres's clock is never faked: tests write
  past timestamps directly (an event that "has started"), and JWT expiry and
  rate-limit windows use an injected clock.
- Tests check behaviour through the public interface (HTTP or the module's
  functions), so refactoring doesn't break them.

## Known limitations

- **Sign-up reveals registered emails.** `409 EMAIL_TAKEN` confirms an account
  exists. The way to hide it is to answer "check your inbox" for every address
  and only log people in after they confirm; that would make everybody wait for
  an email before their first booking. Rate limiting slows bulk probing. Login does not leak this:
  it returns one generic error and equalizes timing with a dummy bcrypt check.
- **Concurrent edits: last write wins.** Two organizers' tabs editing at once
  silently overwrite each other's fields.
- **Expired idempotency keys are removed lazily** (when the same user reuses
  the key after 24 h) and by the nightly reset; there is no periodic cleanup.
- **No cap on open SSE streams** per IP or per instance.
- **The list cache has no stampede protection or key cap**, and isn't
  cleared by the nightly reset (up to 30 s of yesterday's list).
- **Anyone can throttle one email's logins for up to 15 minutes** by sending
  5 wrong passwords for it: the accepted cost of a per-email limit that
  throttles instead of locking.
- **Anyone can use up one email's 3 reset links an hour**, and each new link
  replaces the one before. The owner still gets the emails, and the newest
  link works.
- **A reset email that can't be sent is only logged**; the page can't say so
  without revealing that the account exists.
- **One production instance**, kept awake only by a best-effort schedule. Multi-instance behaviour
  (shared rate limits, SSE fan-out) is proven by tests, and locally by the
  nginx setup of issue 022, not in production.
- **Search reads every upcoming event** when few match, and has no rate limit.
- **UI checked by hand.** Only the front end's logic has automated tests.
- **No monitoring or alerting** beyond JSON logs.
- **Email off means no new organizers.** Without a working email provider, new
  accounts can't confirm their address, so they can't create events. The demo
  account and older ones still can.
- **Email without a domain** may land in spam, is limited to 300 a day, and
  bounces aren't noticed (see "Sending email").
- **A big event can use up the day's emails**, also those for password resets
  (see "Telling attendees about changes").
- **Attendees who haven't confirmed their address get no email** about a
  change; the banner tells them so.
- **Moving an event and moving it back** still sends one email, with the
  details it had all along.

- **A deleted account's access token lives on for up to 15 minutes.** It can't
  book, create or open `/v1/me`, but it can still read the lists that belonged to
  that account, e.g. the attendees of its past events: those endpoints trust the
  token without asking the database who is behind it.
- **What you typed into an event stays** if the event does: deleting an account
  doesn't look for personal data in titles and descriptions.
- **An email that is being sent at that very moment** can still arrive after the
  account is gone.

## What I'd change at 100x users

Roughly in the order I'd do them; each is a response to a measured problem,
not something to build in advance.

- **Horizontal scaling behind a load balancer.** The servers are already
  stateless (sessions are tokens, counters and pub/sub are in Redis, the
  truth is in Postgres), so: several instances behind a load balancer with
  health checks on `/v1/health`, `TRUST_PROXY_HOPS` set to the real number
  of proxies, and graceful shutdown (already there) so deploys drain
  connections. SSE connections are long-lived, so the balancer must allow
  long idle timeouts and spread new connections, not requests.
- **Connection pooling for Postgres**: PgBouncer (or Neon's pooler) in
  transaction mode for the app, while the migration runner keeps a direct
  connection for its session-level advisory lock. Then **read replicas** for
  the public list and event page, accepting a little replication lag (the
  booking gate always runs on the primary).
- **Rate limiting**: a sliding-window log or a token bucket (one Lua script
  per check) to remove the 2x boundary burst; limits per API key or tier;
  and, for credential stuffing, MFA and breached-password checks, since IP
  limits barely slow a botnet.
- **SSE limits**: a cap on open streams per IP and per instance (`429` past
  it), and possibly a dedicated, horizontally scaled streaming tier so long
  connections don't compete with API requests. Pub/sub per event channel
  (`event-updates:{id}`) instead of one channel every instance filters, once
  most instances hold streams for only a few events.
- **Cache**: stampede protection (one loader per key via a short Redis lock,
  or serve-stale-while-revalidate), a cap on cached filters, and the nightly
  reset clearing the namespace. Then a **CDN** in front of the public list
  and the static front end (hashed asset files can be cached forever).
- **Search**: a `pg_trgm` GIN index, then full-text search, and a rate limit
  per IP (see "Searching events").
- **CDN for the front end**: serve `web/dist` from a CDN instead of the API
  container, keeping the same origin through the CDN's routing so cookies
  and no-CORS still hold.
- **Optimistic locking for concurrent edits**: the client sends the
  `version` it edited (`If-Match` or a body field), and the `UPDATE ... WHERE
  version = $n` returns `409` if someone else changed it first. `version`
  already exists, so this is a small change.
- **My bookings at scale**: copy `starts_at` onto `bookings` (kept in step by
  the event edit, in the same transaction) and index `(user_id, starts_at,
  id)`, so the page is an index range instead of a join plus sort.
- **Background jobs**: a periodic `DELETE` of idempotency keys and refresh
  tokens older than their lifetime (with an index on `created_at`), instead
  of relying on the nightly reset.
- **Email in its own worker process**, reading the same outbox, with several
  sends at once up to the provider's rate limit. Failed rows would raise an
  alert instead of only a log line.
- **Admin moderation**: the designed `removed` status and an admin role.
- **Tests**: per-worker test databases (one `event_booking_test_N` per Vitest
  worker, built by the same runner) so test files run in parallel; and a
  load test (e.g. k6) of the booking gate and the list before trusting any
  cache numbers.
- **Observability**: request ids in every log line, metrics (latency, 4xx/5xx
  rates, pool usage, Redis errors) and alerts, instead of reading logs.

## Decisions that changed during the build

Where the build differs from the PRD as first written, or filled a gap it
left open. Each is also marked "(changed during build: ...)" in
`docs/prd.md`, and listed for confirmation in `docs/todo-for-aly.md`.

| Area | PRD as written | What was built, and why |
| --- | --- | --- |
| Schema | `events.version` bigint | `integer`, like every id: `pg` returns bigint as a JS string, int4 as a number. 2 billion changes per event is plenty. |
| Passwords | not specified | 8 characters to 72 bytes (bcrypt's limit), rejected rather than truncated. |
| Error codes | "401" / "403" | `401 UNAUTHENTICATED` for a missing, invalid or expired token (access or refresh); `403 FORBIDDEN`. |
| Malformed ids | not specified | `400 VALIDATION_FAILED`; only a valid unknown id is 404. |
| Sign-up | 201 | 201 plus `Location: /v1/me` (every 201 has a Location). |
| Refresh lifetime | 7 days | Sliding 7 days: every rotation gets a fresh expiry. |
| Booking POST | "same key, different body = 422" | The POST takes no body (a body with fields is 400). The fingerprint is method + path + body, so 422 in practice means the same key for a different event. 401 is checked before the key. |
| Booking errors | full = `EVENT_FULL` | You already hold a seat → `ALREADY_BOOKED`, checked before `EVENT_FULL`. |
| "Do I hold a booking?" | no endpoint | `GET /v1/events/:id/bookings/mine` → `{ booking }` or `{ booking: null }`, so the event page shows "Cancel booking" after a reload; the public event stays free of per-user data. |
| Cancel booking | one UPDATE on bookings | Locks the event row first (same order as booking): the other order deadlocked under cancel + rebook. Already cancelled returns 200 even after the event started. |
| Edit | allowed fields listed | Unknown fields are 400; an edit that changes nothing still bumps `version`. |
| Live messages | `{ eventId, version, seatsLeft, status }` | Also `title`, `location`, `startsAt`, so time and place update live (user story 7). |
| Public list filters | `from` / `to` instants | `from` inclusive, `to` exclusive, either open; a range *replaces* "upcoming" (can include past events); `from` must be before `to`. |
| Cursor scopes | "valid only for its list and filter" | Scope = list + canonical filter (same instant in `Z` or `+01:00` is one filter, since issue 019), user for My events / My bookings (+ tab), event for attendees. |
| List orders | as listed | Implemented literally; the `id` / booking id tiebreak is ascending in every list, including the descending ones. |
| Attendee list | owner only | Active bookings only; still available for cancelled and past events. Check order 401, 404, 403, then 400. |
| My bookings item | not specified | Booking fields at top level, the event nested, plus `eventCancelled` and `detailsChanged`; a cancelled booking shows "Booking cancelled". No new index (see 100x). |
| Rate limits | limits listed | Clock-aligned fixed windows; every authenticated request counts (including replays); unauthenticated ones are 401 and not counted; a successful login resets that email's failures; the per-email attempt is counted before bcrypt. |
| List cache | "invalidate is one INCR" | Invalidation is awaited before create / edit / cancel respond, so the organizer sees the change at once. |
| Validation | "zod validation middleware" | A `parse` helper called in each handler (Express 5's `req.query` is read-only). |
| Web live updates | "live-seat hook" | A plain `watchEvent` function (testable with fake EventSource and fetch), used from the page's effect. |
| Seed | about 8 events, a demo login | Two organizers, 8 events 2 to 21 days ahead, one with 1 seat left; only the demo attendee can log in. Re-running replaces only the demo organizers' events. |
| Nightly reset | truncate and reseed | Runs migrations first, truncate + seed in one transaction, shares the deploy's concurrency group; the list cache is not cleared. |
| CI | typecheck, tests, deploy | Also an `image` job building the Dockerfile on every push. |
| Environment | five variables | Plus optional `WEB_DIST_DIR` (set by the image), `INSTANCE_ID` (issue 022) and, added after the build, the email settings (issue 024); CI secret `NEON_DATABASE_URL`. |
| Health | `{ db, redis }` | Also `instance` (issue 022, added after the PRD): which server answered, for the load-balanced demo. |
| Load balancing | "works with more than one server" (stated, not demonstrated) | Issue 022: a local nginx + two API instances setup (compose profile `lb`) and `npm run demo:lb`. Local only; production stays one Render instance. |
| Process | concept core built hands-on | Issues 003 onward built on `build-all` by an agent at Aly's request, with `docs/build-log.md` as the explain-back substitute; the mock interview happens after the build. |
