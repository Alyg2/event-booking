# Event booking

A web app where anyone can publish an event with a limited number of seats
and other people can book them. The forms are simple on purpose; the point is
what happens underneath. It shows that:

- **Overbooking is impossible**, even when many people book the last seat at
  the same moment (one conditional `UPDATE` in a transaction, proven by a
  concurrency test: 25 users race for 5 seats, exactly 5 win).
- **Retries are safe**: a booking that times out and is retried with the same
  `Idempotency-Key` returns the original booking instead of a second one.
- **Seat counts are live** (Server-Sent Events fanned out through Redis
  pub/sub), the event list is cached (cache-aside), and login, sign-up and
  booking are rate-limited, with Redis only ever an optional helper.
- It is tested against real Postgres and Redis, and deployed by CI only
  after the migrations succeed.

**Live demo:** `https://<app>.onrender.com` (link filled in after the first
deploy). Free tier: the first request after 15 idle minutes can take about a
minute while the server wakes up.

- What and why: [docs/idea.md](docs/idea.md)
- Scope (source of truth): [docs/prd.md](docs/prd.md)
- Design decisions, trade-offs and what I'd change at 100x users:
  [docs/design.md](docs/design.md)
- How each part was built, concept by concept: [docs/build-log.md](docs/build-log.md)

## Try the demo

Log in as the demo attendee to book seats without signing up:

- Email: `demo@example.com`
- Password: `demo-password`

This login is public on purpose (it's not a secret): anyone can use the
account, so expect other people's bookings on it. Its name and password can't
be changed, and it can't be deleted. The demo data resets every
night at 03:00 UTC (see [Demo data](#demo-data-seed-and-nightly-reset)).

## Screenshots

| Event list (`/`) | Event page (`/events/:id`) |
| --- | --- |
| ![Event list](docs/screenshots/event-list.png) | ![Event page with live seat count](docs/screenshots/event-page.png) |
| **Log in / sign up (`/login`)** | **My bookings (`/my-bookings`)** |
| ![Log in and sign up](docs/screenshots/login.png) | ![My bookings, Upcoming and Past tabs](docs/screenshots/my-bookings.png) |
| **My events (`/my-events`)** | |
| ![My events with create form and attendee list](docs/screenshots/my-events.png) | |

(The images are captured from the running app and added by hand; until then
these links show as broken images.)

## Architecture

```mermaid
flowchart LR
  B["Browser<br/>React app (Vite build)"]

  subgraph Render["Render: one Docker container"]
    E["Express (Node.js)<br/>serves the web app + /v1 API<br/>(single origin, no CORS)"]
  end

  P[("Postgres (Neon)<br/>source of truth:<br/>users, events, bookings,<br/>idempotency keys, refresh tokens")]
  R[("Redis (Upstash)<br/>list cache · rate-limit counters<br/>pub/sub channel event-updates")]

  B -- "HTTPS: pages and /v1 JSON" --> E
  E -- "SSE: GET /v1/events/:id/stream<br/>(live seat count)" --> B
  E -- "parameterised SQL,<br/>booking transaction" --> P
  E -- "GET/SET cache, INCR counters,<br/>PUBLISH after commit" --> R
  R -- "SUBSCRIBE: fan-out to<br/>every API instance" --> E

  subgraph GHA["GitHub Actions"]
    C["every push: typecheck + tests<br/>(Postgres + Redis containers)<br/>+ docker build"]
    M["main only: migrate Neon"]
    D["Render deploy hook,<br/>poll until live"]
    N["nightly 03:00 UTC:<br/>migrate + reset demo data"]
    C --> M --> D
  end

  M --> P
  D --> Render
  N --> P
```

- **One origin.** In production Express serves the built React app and the
  `/v1` API from the same HTTPS address, so there is no CORS and the refresh
  cookie can be `SameSite=Strict`. Locally, Vite serves the page and forwards
  `/v1` to the API, which gives the same effect.
- **Postgres is the only source of truth.** Every rule that must never break
  (seat limits, one active booking per person, idempotency keys) is enforced
  in a Postgres transaction or constraint.
- **Redis is optional.** It holds the list cache, the rate-limit counters and
  the pub/sub channel for live updates. If it's down, the site keeps working:
  the list comes from Postgres, rate limits are skipped (fail open, with a
  warning), live messages are lost (pages refetch on reconnect) and
  `/v1/health` says `"redis": "degraded"` but still returns 200.
- **Stateless API servers.** No session or counter lives in a server's
  memory (only its open SSE connections), so more instances can run behind a
  load balancer: they share Postgres and Redis, and pub/sub delivers each
  live update to all of them. See it locally with nginx and two instances:
  [Load-balanced demo](#load-balanced-demo-nginx--two-api-instances).
- **Deploys go through CI only.** Migrations run against Neon first; if one
  fails, nothing is deployed. Render's auto-deploy is off.

## Stack

TypeScript (strict) everywhere. API: Node.js + Express 5, raw `pg`
(parameterised SQL, no ORM), `ioredis`, `zod`, `bcrypt`, `jose`, `helmet`.
Web: React + Vite, no router library. PostgreSQL 17 for data, Redis 7 for
caching, rate limiting and pub/sub. Tests: Vitest + Supertest, against real
Postgres and Redis. The migration runner, rate limiter, cache, SSE fan-out,
cookie parsing and client-side routing are small hand-written modules
instead of libraries, so every part can be explained.

## Project layout

```
api/                 Express API (npm workspace)
  migrations/        numbered .sql files (the schema)
  src/auth/          sign-up, login, refresh-token rotation, password reset,
                     email confirmation, your account (name, password,
                     delete), auth middleware
  src/events/        events service, routes and schemas
  src/bookings/      booking gate, idempotency keys, cancel, My bookings
  src/email/         sending email: Brevo, files (development) or off; the
                     outbox and its worker (emails to attendees)
  src/*.ts           migrate, background work, rate-limit, list-cache, live (SSE), pagination,
                     config, logger, errors, health, seed
  src/testing/       test helpers (test app, throwaway databases, SSE client)
web/                 React app (npm workspace)
  src/pages/         the screens, one file each
  src/*.ts           API client, router, live updates and other logic
docs/                idea, PRD, design doc, build log
issues/              task list, one file per issue (done ones in issues/done/)
scripts/             CI helper scripts (deploy polling), lb-demo.mjs
nginx/               nginx.conf for the load-balanced demo
.github/workflows/   ci.yml (test, build, deploy), nightly-reset.yml,
                     keep-alive.yml
```

## Run it locally

You need **Node.js 22+** and **Docker** (Docker Desktop on Windows/macOS).

1. Install dependencies:

   ```
   npm install
   ```

2. Start Postgres and Redis (waits until both are healthy):

   ```
   docker compose up -d --wait
   ```

3. Create your `.env` from the example and fill in `JWT_SECRET`:

   ```
   cp .env.example .env
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```

   Paste the generated value after `JWT_SECRET=` in `.env`. The other values
   already work for local development. `.env` is git-ignored: never commit it,
   and use a different secret in production.

4. Create the tables (run again whenever new migration files arrive):

   ```
   npm run migrate -w api
   ```

   Optional: add the demo events and the demo login (`demo@example.com` /
   `demo-password`) with `npm run seed -w api`.

5. Start the API and the web app, each in its own terminal:

   ```
   npm run dev -w api
   npm run dev -w web
   ```

6. Open http://localhost:5173. The home page lists upcoming events (with
   **Load more**). The footer of every page shows the system status, e.g.
   "All systems normal"; hover it for the details ("Database: ok. Redis: ok.
   Served by: <your hostname>."). Click **Log in** to sign up or log in; the
   header then shows your display name.

In development the page is served by Vite on port 5173, and Vite forwards
every `/v1/*` request to the API on port 3000, so the browser talks to one
origin, as in production.

**Emails** aren't sent in development. With `EMAIL_FILE_DIR=.emails` (in
`.env.example`) each one becomes a text file in `api/.emails/`: open the
newest to follow its link. Without any email setting the app still runs and
warns once at startup that email is off; a new account then can't confirm its
address, so it can't create events.

If the API refuses to start, it prints which environment variables are missing
or invalid (never their values).

## Tests and type checks

Postgres and Redis must be running (`docker compose up -d --wait`).

```
npm run test        # unit and integration tests, both workspaces
npm run typecheck   # TypeScript, both workspaces and e2e/
npm run build       # production builds of both workspaces
npm run test:e2e    # the main flows in a real browser (Playwright)
```

The end-to-end tests (`e2e/`) need a browser once: `npx playwright install
chromium`. They build the web app, start the real API on port 3200 and click
through sign up, confirming the email address, log in, log out, a forgotten
password, booking, cancelling, a full event, editing, the emails to
attendees and the account page, each at desktop and phone size. They use their own database
(`event_booking_e2e_test`, rebuilt on every run) and Redis database 2, and
emails are written to `e2e/.emails/`, never sent.

Tests never touch your development data. They use a separate Postgres
database, `event_booking_test`, and Redis database 1. Each test run drops and
recreates the test database and builds its schema with the real migration
runner, and the test run refuses any target whose database name doesn't end
in `_test`. Every integration test starts by emptying all data tables and
Redis database 1. Test files run one at a time
because they share that database. To point tests elsewhere, set
`TEST_DATABASE_URL` and `TEST_REDIS_URL`.

GitHub Actions runs the type check, the tests and the end-to-end tests on every push, with
Postgres 17 and Redis 7 service containers (`.github/workflows/ci.yml`).

## Load-balanced demo (nginx + two API instances)

A local setup that shows the API is stateless and works with more than one
server: nginx (http://localhost:8080) balances round robin across two
containers of the production image, `api-1` (also on http://localhost:8081)
and `api-2` (http://localhost:8082). Both use the same Postgres, Redis and
`JWT_SECRET`. It's behind the compose profile `lb`, so the plain
`docker compose up -d --wait` above still starts only Postgres and Redis.
Production doesn't use it (one Render instance behind Render's proxy).

Needs Docker and your `.env` with `JWT_SECRET` (compose reads it from
there; nothing else is taken from `.env`). It uses your dev database and
Redis db 0, like `npm run dev`.

```
docker compose --profile lb up -d --build --wait   # migrate, api-1, api-2, nginx
npm run demo:lb
```

`up` first runs a one-off `migrate` container (the APIs start only after it
succeeds), then the two APIs, then nginx once both pass their health check.
The config is commented in [`nginx/nginx.conf`](nginx/nginx.conf). Open
http://localhost:8080 and reload, hovering the status in the footer each
time: it says "Served by: api-1", then "api-2".

What the demo prints, and what to look for (trimmed sample run):

```text
=== 1. Round robin: 6 health checks through nginx (:8080) ===
  request 1: 200 answered by api-1  (db ok, redis ok)
  request 2: 200 answered by api-2  (db ok, redis ok)
  request 3: 200 answered by api-1  (db ok, redis ok)
  ...
=== 2. SSE fan-out: listen on api-1 (:8081), book through api-2 (:8082) ===
  logged in lb-demo@example.com on api-1 (the access token was signed by api-1)
  api-2 accepted that token (same JWT_SECRET) and created event 1: 10 seats left
  SSE stream open on api-1: 200 text/event-stream; charset=utf-8
  booked one seat through api-2: 201
  api-1's stream received: {"eventId":1,"version":2,"seatsLeft":9,...}
=== 3. Shared rate limit: wrong-password logins through nginx (5 failures per email per 15 min) ===
  attempt 1: 401 INVALID_CREDENTIALS from api-1
  attempt 2: 401 INVALID_CREDENTIALS from api-2
  ...
  attempt 5: 401 INVALID_CREDENTIALS from api-1
  attempt 6: 429 RATE_LIMITED from api-2, Retry-After 785s
=== 4. Failover: stop api-2, keep sending requests to nginx ===
  docker compose stop api-2 ...
  request 1: 200 answered by api-1  (nginx tried: api-1, 4 ms)
  request 2: 200 answered by api-1  (nginx tried: api-2 then api-1, 2006 ms)
  request 3: 200 answered by api-1  (nginx tried: api-1, 3 ms)
  ...
  docker compose start api-2 ...
  api-2 is back; nginx is balancing across: api-1, api-2
```

1. **Round robin.** The `instance` field of `/v1/health` alternates. Every
   request can go to either server because neither keeps anything in memory
   that the other needs.
2. **SSE fan-out.** The stream is held by api-1, the booking is made on
   api-2, and api-1's stream still gets the new seat count: api-2 publishes
   to Redis pub/sub, every instance is subscribed and writes to its own
   streams. Also note the token from one instance works on the other (same
   `JWT_SECRET`, no server-side session).
3. **Shared rate limit.** The failed logins alternate between instances
   but share one Redis counter, so the 6th is `429` wherever it lands. (The
   client IP the per-IP limits see is the one nginx puts in
   `X-Forwarded-For`; the instances run with `TRUST_PROXY_HOPS=1`.)
4. **Failover.** After `docker compose stop api-2` (the app shuts down
   gracefully on SIGTERM), every request still gets `200` from api-1. One
   request shows nginx trying api-2 first, failing to connect (up to
   `proxy_connect_timeout`, 2 s) and retrying on api-1; after that api-2 is
   left out (`max_fails` / `fail_timeout`). Once api-2 is started again,
   nginx sends it traffic again.

The demo can run again straight away (a new email for part 3, a new event
each run; the demo account `lb-demo@example.com` is reused). Each run adds
one event to your dev data, and the demo user may create 10 events an hour.
Watch nginx's choices live with `docker compose logs -f nginx`
(`upstream=` shows the container address that answered).

Stop it, keeping Postgres, Redis and your data running:

```
docker compose --profile lb stop nginx api-1 api-2
docker compose --profile lb rm -f nginx api-1 api-2 migrate
```

(Don't use `docker compose --profile lb down` for this: it stops and
removes the Postgres and Redis containers too.)

## Migrations

The database schema lives in numbered `.sql` files in `api/migrations/`,
applied by a small hand-written runner (`api/src/migrate.ts`):

```
npm run migrate -w api   # applies pending files to DATABASE_URL from .env
```

- Files run in name order (`0001_...`, `0002_...`), each in its own
  transaction together with its row in `schema_migrations`, so a file is
  either fully applied and recorded or not applied at all. The first failing
  file stops the run with an error naming it.
- The whole run holds a Postgres advisory lock on one connection, so two
  runners started at once (two deploys, or CI and a developer) can't apply
  the same file twice.
- Forward-only: there are no "down" files. Never edit a file that has been
  applied anywhere; fix mistakes with a new file.
- **Every migration must work with the code that is already running.**
  Migrations run before the new code goes live, and a failed deploy leaves the
  old code on the new schema. So renames and drops take two releases
  (expand/contract): first add the new column and ship code that uses it;
  only in a later release drop the old one. A failed deploy is then "stale",
  never "broken". (A migration that takes a heavy table lock can still block
  queries while it runs.)

## Demo data: seed and nightly reset

```
npm run seed -w api         # add the demo data to DATABASE_URL (safe to re-run)
npm run reset-demo -w api   # EMPTY every data table, then seed
```

The seed (`api/src/seed.ts`) creates two demo organizers, 8 upcoming events
with realistic titles, a few bookings (one event has exactly 1 seat left),
and the demo attendee above. Event dates are relative to when it runs
(2 to 21 days ahead, at fixed UTC times), so they are always upcoming.

- **Idempotent:** running `seed` again gives the same result. Demo users are
  upserted by email (the demo password is put back); the demo organizers'
  events, with everyone's bookings of them, are deleted and created again.
  Other users' events are left alone.
- **`reset-demo`** truncates every data table (users, tokens, events,
  bookings, idempotency keys, waiting emails) and seeds, in one transaction: if the seed
  fails, nothing is lost. Locally this wipes your development data too.
- Only the demo attendee can log in. The organizers and the seeded attendees
  have a random password that is never stored or printed, so visitors can't
  edit or cancel the demo events.

**Nightly reset.** `.github/workflows/nightly-reset.yml` runs at 03:00 UTC
(and by hand with **Run workflow** in the Actions tab): migrations first,
then `reset-demo` against Neon, using the `NEON_DATABASE_URL` secret. It
shares the `deploy-main` concurrency group with the deploy, so it never runs
in the middle of one. Every page shows "Demo site: data resets every night at
03:00 UTC." Scheduled workflows only run from the default branch (`main`),
and GitHub may start them a few minutes late. The Redis list cache isn't
touched: for up to 30 s after a reset the home page may still list
yesterday's events (opening one gives "not found").

## Production and deploy

Production is one Docker container on Render's free tier, with Neon
(Postgres) and Upstash (Redis). Express serves both the API (`/v1`) and the
built web app, so the browser talks to a single HTTPS origin.

> **Cold start:** the free tier puts the service to sleep after about 15
> minutes without traffic. The first request after that wakes it up and can
> take about a minute. Later requests are fast.

**Keep-alive.** To avoid that wait, `.github/workflows/keep-alive.yml` calls
`/v1/health/live` every 10 minutes. The address comes from the GitHub
repository variable `APP_URL`; until it is set, the job does nothing and
succeeds. That endpoint, and not `/v1/health`, because it never touches the
database: see "Keeping the free tier awake" in
[docs/design.md](docs/design.md#keeping-the-free-tier-awake).

**How a change reaches production.** Every push runs the `check` job
(typecheck + tests) and the `image` job (builds the Dockerfile). A push to
`main` then also runs `deploy` (`.github/workflows/ci.yml`):

1. `npm run migrate -w api` against Neon. A failing migration stops here, and
   nothing is deployed.
2. Trigger Render's deploy hook (Render builds the same Dockerfile).
3. `scripts/wait-for-render-deploy.sh` polls Render's API until the deploy is
   `live`, and fails the workflow if it fails or takes over 15 minutes. If a
   deploy fails, Render keeps the old version serving.

`concurrency: deploy-main` makes a second push wait for the running deploy
instead of overlapping it. Render's own auto-deploy is turned off, so the
only way to deploy is through CI, after the migrations. Setup steps for the
accounts and secrets: [docs/todo-for-aly.md](docs/todo-for-aly.md).

Production environment variables (set in Render, never in git):
`DATABASE_URL` (Neon, direct connection, `sslmode=require`), `REDIS_URL`
(Upstash, `rediss://`), `JWT_SECRET`, `TRUST_PROXY_HOPS=1` (Render's proxy is
the one hop in front of the app). For email: `BREVO_API_KEY`, `EMAIL_FROM`
(the sender verified in Brevo) and `APP_URL` (the site's own address, used in
links); without them the app runs with email off.
`EMAIL_CHANGE_DELAY_SECONDS` is optional (default 60). See "Sending email" in
[docs/design.md](docs/design.md#sending-email). Render sets `PORT` itself. The image sets
`WEB_DIST_DIR`.

### Run the production image locally

With docker-compose's Postgres and Redis running and your `.env` filled in:

```
docker build -t event-booking:local .
docker run --rm -e DATABASE_URL=postgres://event_booking:event_booking@host.docker.internal:5432/event_booking event-booking:local node dist/cli/migrate.js
docker run --rm -p 3001:3000 --env-file .env \
  -e DATABASE_URL=postgres://event_booking:event_booking@host.docker.internal:5432/event_booking \
  -e REDIS_URL=redis://host.docker.internal:6379/0 \
  -e APP_URL=http://localhost:3001 -e EMAIL_FILE_DIR=/tmp/emails \
  event-booking:local
```

Then open http://localhost:3001 (the web page) and
http://localhost:3001/v1/health. Inside a container `localhost` is the
container itself, so the URLs use `host.docker.internal` (Docker Desktop's
name for your machine; on Linux add `--add-host=host.docker.internal:host-gateway`).
`-e` values override the ones from `--env-file`. The image runs as the
unprivileged `node` user and contains only production dependencies and
compiled JavaScript.

## API reference

Everything is under `/v1`, JSON in and out. Protected routes need
`Authorization: Bearer <accessToken>`. Every error uses one format:

```json
{ "error": { "code": "SNAKE_CASE_CODE", "message": "Human readable" } }
```

A body, query or path parameter that fails its schema is
`400 VALIDATION_FAILED`; a body that isn't valid JSON is `400 INVALID_JSON`;
an unexpected failure is `500 INTERNAL_ERROR` (details only in the server
log). The rate-limited endpoints (sign-up, login, refresh, both password reset ones,
both email confirmation ones, changing a password, deleting an account, booking,
creating an event) can also answer `429 RATE_LIMITED` with `Retry-After`
(see [Rate limits](#rate-limits)). Every list endpoint uses cursor
pagination (see [Lists and pagination](#lists-and-pagination)).

| Method and path        | What it does                                                                                          |
| ---------------------- | ----------------------------------------------------------------------------------------------------- |
| `GET /v1/health`       | `200 { "db": "ok", "redis": "ok" \| "degraded", "instance": "api-1" }`, or `503 DATABASE_UNAVAILABLE` if Postgres is down. `instance` is the server that answered (`INSTANCE_ID`, else the hostname) |
| `GET /v1/health/live`  | `200 { "status": "ok", "instance": "api-1" }` whenever the server is running. Never touches Postgres or Redis. For the keep-alive job and Render's health check |
| `POST /v1/auth/signup` | Body `{ email, password, displayName }`. `201 { user, accessToken }` + refresh cookie + `Location: /v1/me`; a confirmation link is emailed after the response. `400 VALIDATION_FAILED`, `409 EMAIL_TAKEN` |
| `POST /v1/auth/login`  | Body `{ email, password }`. `200 { user, accessToken }` + refresh cookie. `400 VALIDATION_FAILED`, `401 INVALID_CREDENTIALS` (same error for unknown email and wrong password) |
| `POST /v1/auth/refresh` | Needs the refresh cookie. `200 { accessToken }` + a rotated cookie. `401 UNAUTHENTICATED` (and the cookie is cleared) if it is missing, unknown, expired or reused |
| `POST /v1/auth/logout` | Revokes the refresh cookie's token and clears the cookie. Always `204` |
| `POST /v1/auth/forgot-password` | Body `{ email }`. Always `202` with the same body, whether or not the email has an account; if it has, a reset link is emailed after the response. `400 VALIDATION_FAILED` (not an email address) |
| `POST /v1/auth/reset-password` | Body `{ token, password }`, the token from the link. `204`: the password is changed and every session of the user ends (it doesn't log you in). `400 VALIDATION_FAILED` (password rules; the link still works), `400 INVALID_RESET_TOKEN` (unknown, expired, used or replaced alike) |
| `POST /v1/auth/verify-email` | Body `{ token }`, the token from the link. `204`: the email address is confirmed (no login needed, and it doesn't log you in). `400 VALIDATION_FAILED`, `400 INVALID_VERIFICATION_TOKEN` (unknown, expired, used or replaced alike) |
| `POST /v1/auth/resend-verification` | Needs a token. No body. `202`: a new link is emailed after the response, and older ones stop working. The same `202` if the address is already confirmed; then nothing is sent. `401 UNAUTHENTICATED` |
| `GET /v1/me`           | Needs `Authorization: Bearer <accessToken>`. `200` user. `401 UNAUTHENTICATED` if the token is missing, invalid or expired, or the account was deleted |
| `PATCH /v1/me`         | Needs a token. Body `{ displayName }`. `200` user. The new name shows at once on your events, in the cached list too. `400 VALIDATION_FAILED`, `401 UNAUTHENTICATED`, `403 DEMO_ACCOUNT` |
| `POST /v1/auth/change-password` | Needs a token. Body `{ currentPassword, newPassword }`. `204`: the password is changed and every session ends except the one of the refresh cookie sent along (without a cookie: all of them). `400 VALIDATION_FAILED` (password rules, or the same password), `401 UNAUTHENTICATED`, `403 WRONG_PASSWORD`, `403 DEMO_ACCOUNT` |
| `POST /v1/me/delete`   | Needs a token. Body `{ password }`. `204` and the refresh cookie is cleared (see [Deleting an account](#deleting-an-account)). `400 VALIDATION_FAILED`, `401 UNAUTHENTICATED`, `403 WRONG_PASSWORD`, `403 DEMO_ACCOUNT` |
| `POST /v1/events`      | Needs a token and a confirmed email address. Body `{ title, description?, location, startsAt, totalSeats }`. `201` event + `Location: /v1/events/:id`. `400 VALIDATION_FAILED`, `401 UNAUTHENTICATED`, `403 EMAIL_NOT_VERIFIED` (checked before the body) |
| `GET /v1/events`       | Public. Query `limit` (1 to 50, default 20), `cursor`, `from`, `to`. `200 { data, nextCursor }`, events ordered by start time. `400 VALIDATION_FAILED`, `400 INVALID_CURSOR` |
| `GET /v1/events/:id`   | Public. `200` event. `404 EVENT_NOT_FOUND`; `400 VALIDATION_FAILED` if the id isn't a positive whole number in range |
| `GET /v1/events/:id/stream` | Public. Live seat count as Server-Sent Events (see "Live seat count" below). `200 text/event-stream` that stays open. `404 EVENT_NOT_FOUND` and `400 VALIDATION_FAILED` as normal JSON errors, before the stream starts |
| `POST /v1/events/:id/cancel` | Needs a token; organizer only. `200` the cancelled event (`status: "cancelled"`, `cancelledAt` set, `version` + 1). Idempotent: cancelling again is `200` with the same event and no new version. Bookings are untouched; attendees are emailed. `401 UNAUTHENTICATED`, `403 FORBIDDEN` (not your event), `404 EVENT_NOT_FOUND`, `409 EVENT_STARTED` |
| `PATCH /v1/events/:id` | Needs a token; organizer only. Body: any of `title`, `description`, `location`, `startsAt`, `totalSeats` (same limits as create; at least one; any other field is `400`). Only the fields sent change. `200` the updated event; `version` + 1 on every edit; `detailsChangedAt` is set, and attendees are emailed, only when `startsAt` or `location` really changes. `400 VALIDATION_FAILED`, `401 UNAUTHENTICATED`, `403 FORBIDDEN`, `404 EVENT_NOT_FOUND`, `409 EVENT_CANCELLED`, `409 EVENT_STARTED`, `409 SEATS_BELOW_BOOKED` (`totalSeats` lower than the seats already booked). Last write wins |
| `GET /v1/events/:id/attendees` | Needs a token; organizer only. Who has booked: active bookings only (cancelled ones are left out), oldest booking first (ties by booking id). Works on cancelled and past events too. Query `limit` (1 to 50, default 20), `cursor` (only valid for the same event's list). Each item: `{ bookingId, displayName, email, bookedAt }` (`email` is `null` if they deleted their account). `200 { data, nextCursor }`. `400 VALIDATION_FAILED`, `400 INVALID_CURSOR`, `401 UNAUTHENTICATED`, `403 FORBIDDEN` (not your event: the event is public, so this reveals nothing), `404 EVENT_NOT_FOUND`. Emails appear only here; the public event endpoints never include attendees |
| `GET /v1/me/events`    | Needs a token. Your events, cancelled and past ones included, newest start first (ties by id). Query `limit` (1 to 50, default 20), `cursor`. `200 { data, nextCursor }`. `400 VALIDATION_FAILED`, `400 INVALID_CURSOR`, `401 UNAUTHENTICATED` |
| `POST /v1/events/:id/bookings` | Needs a token and an `Idempotency-Key` header (see "Safe retries" below). Books one seat for you (no body; organizers may book their own events). `201` booking + `Location: /v1/bookings/:id`; a repeat of the same key returns the stored `201` and books nothing. `400 IDEMPOTENCY_KEY_REQUIRED` (header missing or empty), `400 VALIDATION_FAILED` (bad id, key over 255 characters or not visible ASCII, or a body with fields), `401 UNAUTHENTICATED`, `422 IDEMPOTENCY_KEY_REUSED` (same key, different request), `404 EVENT_NOT_FOUND`, `409 EVENT_FULL`, `409 EVENT_CANCELLED`, `409 EVENT_STARTED`, `409 ALREADY_BOOKED` (you already hold an active booking for it) |
| `GET /v1/bookings/:id` | Needs a token; your own bookings only. `200` booking. `401 UNAUTHENTICATED`; `404 BOOKING_NOT_FOUND` for a booking that doesn't exist *or* isn't yours (never 403, so nobody can learn who booked what) |
| `POST /v1/bookings/:id/cancel` | Needs a token; your own bookings only. No body. Cancels the booking and frees its seat (`seatsLeft` + 1, event `version` + 1). `200` the cancelled booking (`status: "cancelled"`, `cancelledAt` set). Idempotent: cancelling again is `200` with the same booking and frees nothing. You can book the event again afterwards (a new booking, new `Idempotency-Key`). `400 VALIDATION_FAILED`, `401 UNAUTHENTICATED`, `404 BOOKING_NOT_FOUND` (doesn't exist or isn't yours), `409 EVENT_CANCELLED`, `409 EVENT_STARTED` |
| `GET /v1/events/:id/bookings/mine` | Needs a token. `200 { "booking": <your active booking> }`, or `200 { "booking": null }` if you hold none. Lets the event page show "Cancel booking" after a reload. `400 VALIDATION_FAILED`, `401 UNAUTHENTICATED`, `404 EVENT_NOT_FOUND` |
| `GET /v1/me/bookings`  | Needs a token. Your bookings (active and cancelled), one tab at a time: `when=upcoming` (default; events not yet started, soonest first) or `when=past` (started events, most recent first); ties by booking id. Query `limit` (1 to 50, default 20), `cursor` (only valid for the same tab and user). Each item: `{ id, status, createdAt, cancelledAt, event: { id, title, startsAt, location, status }, eventCancelled, detailsChanged }`; `detailsChanged` is true when the event's time or location changed after you booked (title or description edits don't count). `200 { data, nextCursor }`. `400 VALIDATION_FAILED` (e.g. `when=all`), `400 INVALID_CURSOR`, `401 UNAUTHENTICATED` |

`user` is `{ id, email, displayName, emailVerified, isDemo, createdAt }`
(`isDemo`: the published demo account; `createdAt` is an ISO 8601 UTC string). Emails are trimmed and stored lowercased. Passwords are
8 characters to 72 bytes (bcrypt's limit) and not one of the most common
passwords (`api/src/auth/common-passwords.ts`, following NIST SP 800-63B: a
blocklist instead of composition rules); display names 1 to 50
characters. Access tokens are HS256 JWTs that expire after 15 minutes; the
web app keeps them in memory only.

An event is `{ id, organizer: { id, displayName }, title, description,
location, startsAt, totalSeats, seatsLeft, status, version,
detailsChangedAt, cancelledAt, createdAt, updatedAt }`. Limits: title 1 to
120 characters, description up to 5000, location 1 to 200 (all trimmed),
`totalSeats` a whole number from 1 to 10000. `startsAt` must be in the future
and must say its timezone: `2027-01-15T19:30:00Z` or
`2027-01-15T19:30:00+01:00`, never `2027-01-15T19:30` (the API doesn't guess).
Every timestamp comes back in UTC (`...Z`); the web app shows it in the
viewer's own timezone. `status` is `scheduled` or `cancelled`; `version`
goes up by one on every change to the event.

A booking is `{ id, eventId, status, createdAt, cancelledAt }`; `status` is
`active` or `cancelled`.

Try it with curl while `npm run dev -w api` is running:

```sh
curl -s -X POST localhost:3000/v1/auth/signup -H 'Content-Type: application/json' \
  -d '{"email":"you@example.com","password":"correct horse","displayName":"You"}'
curl -s localhost:3000/v1/me -H "Authorization: Bearer <accessToken from above>"
# The token is after the # of the link in the newest file in api/.emails/
curl -si -X POST localhost:3000/v1/auth/verify-email -H 'Content-Type: application/json' \
  -d '{"token":"<token from the email>"}'
curl -si -X POST localhost:3000/v1/events -H "Authorization: Bearer <accessToken>" \
  -H 'Content-Type: application/json' \
  -d '{"title":"Jazz night","location":"The Blue Room","startsAt":"2027-01-15T19:30:00+01:00","totalSeats":40}'
curl -s localhost:3000/v1/events/1
curl -s localhost:3000/v1/me/events -H "Authorization: Bearer <accessToken>"
curl -s -X PATCH localhost:3000/v1/events/1 -H "Authorization: Bearer <accessToken>" \
  -H 'Content-Type: application/json' -d '{"location":"The Green Room","totalSeats":60}'
curl -si -X POST localhost:3000/v1/events/1/bookings -H "Authorization: Bearer <accessToken>" \
  -H "Idempotency-Key: $(node -e 'console.log(crypto.randomUUID())')"
curl -s localhost:3000/v1/bookings/1 -H "Authorization: Bearer <accessToken>"
curl -s localhost:3000/v1/events/1/bookings/mine -H "Authorization: Bearer <accessToken>"
curl -s -X POST localhost:3000/v1/bookings/1/cancel -H "Authorization: Bearer <accessToken>"
curl -s "localhost:3000/v1/me/bookings?when=past" -H "Authorization: Bearer <accessToken>"
curl -s -X POST localhost:3000/v1/events/1/cancel -H "Authorization: Bearer <accessToken>"
```


## How it works

The ideas behind the main parts, with commands to see them. The trade-offs
are in [docs/design.md](docs/design.md).

### The booking gate (why overbooking is impossible)

Booking runs in one transaction (`api/src/bookings/service.ts`):

1. One conditional `UPDATE events SET seats_booked = seats_booked + 1,
   version = version + 1 WHERE id = $1 AND status = 'scheduled' AND
   starts_at > now() AND seats_booked < total_seats`. The check and the
   change are a single statement. Postgres locks the event row while
   changing it, so concurrent bookings of the same event queue up, and each
   one re-checks the `WHERE` against the row as the previous one left it.
   Zero rows updated means no seat: one lookup says why (404, or 409
   `EVENT_CANCELLED` / `EVENT_STARTED` / `ALREADY_BOOKED` / `EVENT_FULL`).
2. `INSERT INTO bookings`. A partial unique index allows one *active*
   booking per person per event; a second one fails with `23505`, which
   becomes `409 ALREADY_BOOKED`, and the rollback gives back the seat that
   step 1 took.

`seats_booked` is a counter kept next to the event so "seats left" is one
row read; tests check it always equals the number of active bookings. The
`CHECK (seats_booked <= total_seats)` is the last line of defence. Times
are compared with the database's clock (`now()`), never the server's. The
proof is `api/src/bookings/concurrency.test.ts`: 25 users race for 5 seats
through the real app and a 20-connection pool; exactly 5 win.

### Safe retries (Idempotency-Key)

A booking request can time out after the server booked the seat: the
client can't tell "never arrived" from "booked, answer lost". So
`POST /v1/events/:id/bookings` requires an `Idempotency-Key` header, a
string the client makes up for each booking attempt (the web app uses
`crypto.randomUUID()` per click) and sends again, unchanged, when it
retries that attempt.

- Keys are per user, up to 255 visible ASCII characters, kept 24 hours.
- First time: the key row is inserted *first*, in the same transaction as
  the booking, and the `201` response is stored on it before commit.
- Repeat with the same key and request: the stored `201` (same body, same
  `Location`), with no new booking, even if that booking was cancelled
  since. Two copies arriving at once: the second waits on the first's key
  row, then gets the same answer.
- Same key with a different request (another event, or a different body):
  `422 IDEMPOTENCY_KEY_REUSED`.
- A failed attempt (e.g. `409 EVENT_FULL`) stores nothing: the whole
  transaction, key row included, rolls back, so a retry simply runs again.
- After 24 hours a key counts as new. The nightly demo reset clears them all.

```bash
KEY=$(node -e 'console.log(crypto.randomUUID())')
curl -si -X POST localhost:3000/v1/events/1/bookings -H "Authorization: Bearer <accessToken>" -H "Idempotency-Key: $KEY"
# Same command again: the same 201 and booking id, no second booking.
curl -si -X POST localhost:3000/v1/events/1/bookings -H "Authorization: Bearer <accessToken>" -H "Idempotency-Key: $KEY"
```

### Lists and pagination

`GET /v1/events` lists events soonest first (ties broken by id), one page
at a time:

```sh
curl -s 'localhost:3000/v1/events?limit=2'
# { "data": [ ...2 events... ], "nextCursor": "eyJzY29wZSI6..." }
curl -s 'localhost:3000/v1/events?limit=2&cursor=eyJzY29wZSI6...'
# the next 2; "nextCursor": null on the last page
```

- **Cursor (keyset) pagination.** `nextCursor` is an opaque string: send
  it back unchanged as `?cursor=` with the same filter. Don't build or read
  it; its contents may change. A cursor that is malformed, or that came
  from a different filter, is `400 INVALID_CURSOR`.
- Pages don't shift when events are added: the next page starts *after*
  the last event you saw, not "after N rows", so there are no duplicates
  or gaps.
- `limit` is 1 to 50 (default 20); more than 50 is a 400. There is no
  total count.
- **Filters.** By default only upcoming events (`starts_at` after the
  database's current time). Give `from` and/or `to` (ISO 8601 with `Z` or
  an offset, e.g. `2027-03-01T00:00:00+01:00`) to list a range instead:
  `from` is inclusive, `to` is exclusive, either may be left out, and the
  range replaces the upcoming default (so it can include past events).
  `from` must be before `to`. Cancelled events are included, with
  `status: "cancelled"`.
- **Text search.** `?q=postgres library` lists the events that contain every
  word, ignoring case, each word anywhere in the title, description or
  location. It combines with everything above. At most 100 characters and 10
  words; `%` and `_` are ordinary characters; an empty `q` means no filter.

```sh
curl -s 'localhost:3000/v1/events?q=jazz&from=2027-03-01T00:00:00%2B01:00'
# %2B is a "+": in a URL, a bare + means a space
```

On the home page the same search is a form: text, a first day and a last day.
The filters are in the page's URL (`/?q=jazz&from=2027-01-10&to=2027-01-12`),
so a search can be shared, and reload and Back work. Days are the viewer's own,
from midnight to midnight, and past events never show.

### Sessions (refresh tokens)

- Sign-up and login also set a `refresh_token` cookie: `HttpOnly; Secure;
  SameSite=Strict; Path=/v1/auth`, 7 days. It is an opaque random token;
  the database stores only its SHA-256 hash.
- Every `POST /v1/auth/refresh` rotates it: the old token is revoked and a
  new one (same family) is set. A token rotated less than 10 seconds ago
  still gets an access token, but no new cookie (two tabs refreshing at
  once). Any later reuse of a revoked token revokes every token from that
  login (theft detection), and that device has to log in again.
- The web app calls refresh on page load to restore the session, and on a
  401 it refreshes once and retries once. Concurrent 401s share one
  refresh call. The **Log out** button calls `POST /v1/auth/logout`.
- Browsers accept `Secure` cookies on `http://localhost` (Chrome, Firefox,
  Edge), so local development works without HTTPS. Safari may not; use
  another browser locally.

### Forgotten password

- **Forgot password?** on the login form asks for an email address, and the
  link in the email opens `/reset-password#<token>`. The token works once, for
  30 minutes, and only the newest one counts. The database stores only its
  SHA-256 hash (table `email_tokens`).
- The API answers before it looks the address up, so neither the answer nor
  its timing says whether there is an account. The email is sent in the
  background (`api/src/background.ts`); a failure is logged without the
  address, and the user can ask again.
- A reset revokes all refresh tokens of the user. Access tokens already
  handed out keep working until they expire (at most 15 minutes).
- Locally, with `EMAIL_FILE_DIR=.emails`, open the newest file in
  `api/.emails/` and follow its link. The demo account can't be reset on the
  live site: we never send mail to `example.com`.

### Confirming an email address

- Sign-up emails a link, `/verify-email#<token>`: once, for 24 hours, only the
  newest one counts, stored as a hash in the same `email_tokens` table. A
  button on that page confirms; opening it is not enough, because mail
  scanners open links too.
- Until then a banner offers **Resend email**, and you can do everything
  except create events (`403 EMAIL_NOT_VERIFIED`). Why this split:
  [docs/design.md](docs/design.md#confirming-an-email-address).
- A password reset by email confirms the address as well.
- Accounts from before this feature and the seeded demo users count as
  confirmed.

### Emails when an event changes (transactional outbox)

- When an event is cancelled, or its time or place really changes, everyone
  with an active booking gets an email of their own. Not the organizer, and not
  people who haven't confirmed their address.
- The API doesn't send them. It writes one row per attendee to `email_outbox`,
  in the same transaction as the change, so the change and its emails happen
  together or not at all. After the commit it wakes a worker in the same
  process (`api/src/email/outbox.ts`), which sends them one by one.
- A "time or place changed" email waits a minute (`EMAIL_CHANGE_DELAY_SECONDS`),
  so several quick edits become one. A cancellation goes at once, and replaces
  a "changed" email that is still waiting.
- The text is written when it is sent, from the event as it is then. Times are
  in UTC, because we don't store people's timezones.
- A failed email is tried again after 1 minute, 10 minutes, 1 hour, 6 hours and
  24 hours, then marked failed (`failed_at`) and logged with ids only.
- A server that stops in between loses nothing: the next one sends what is
  waiting. In rare cases an email is sent twice, never zero times because of a
  crash. Why: [docs/design.md](docs/design.md#telling-attendees-about-changes).

### Deleting an account

- Your name in the header opens `/account`: change your name, change your
  password, delete your account.
- Deleting happens in one transaction (`api/src/auth/account.ts` and
  `erase-account.ts`):
  - your upcoming events are cancelled, and their attendees emailed;
  - your upcoming bookings are cancelled, and the seats are free again;
  - your sessions, idempotency keys and waiting emails are deleted;
  - your email, name and password hash are overwritten. The address can sign up
    again, as a new account.
- Events that have started, and bookings of them, stay: they are other people's
  history too. They show "Deleted user", and no email address.
- A booking or new event at the same moment can't slip through, proven by tests
  that make them overlap. An access token that is still valid (up to 15
  minutes) can't book, create or open `/v1/me` any more. Why it works:
  [docs/design.md](docs/design.md#your-account).

### Live seat count (Server-Sent Events)

`GET /v1/events/:id/stream` keeps the connection open and sends one message
after every committed change to the event (a booking, a cancelled booking,
the event being cancelled or edited):

```text
data: {"eventId":1,"version":7,"seatsLeft":38,"status":"scheduled","title":"Gig","location":"Hall","startsAt":"2030-01-01T19:00:00.000Z"}

: ping
```

- Messages carry absolute values plus the event's `version` (the same
  `version` as `GET /v1/events/:id`). A client keeps whichever copy has the
  higher version and ignores older ones.
- Each message has the seats, status, title, place and time as they are
  after the change, so a moved or renamed event updates live. The
  description is not sent; it comes with the next `GET /v1/events/:id`.
- Sent only after the change commits; a refused or rolled-back booking and
  an idempotent replay send nothing. Neither does a repeat cancel.
- `: ping` is a comment, sent every 25 seconds so proxies don't close the
  connection as idle. Browsers' `EventSource` ignores it.
- Redis pub/sub (channel `event-updates`) carries each message to every API
  instance, and each instance writes it to the streams it holds, so it works
  with more than one server. Messages are not stored: if a client was
  disconnected, it refetches the event when it reconnects (the web app does
  this on every connect).
- If Redis is down, changes still succeed; the lost message is logged
  (`live update not published`).

Watch it with curl (`-N` turns off curl's buffering) while you book in
another terminal or in the browser:

```sh
curl -N localhost:3000/v1/events/1/stream
```

### Event list cache

`GET /v1/events` pages are cached in Redis for 30 seconds (cache-aside,
`api/src/list-cache.ts`). Honest framing: Postgres is fast enough at this
scale; the cache is here to show the pattern.

- Keys: `events:list:v{ver}:{filter}:{cursor}`, e.g.
  `events:list:v3:{"limit":20,"from":null,"to":null}:-`. The filter is built
  from the parsed query, so `?limit=20` and no limit, or `from=...+01:00` and
  the same instant in `Z`, share one key.
- Creating, editing or cancelling an event bumps `events:list:ver` (one
  `INCR`), so the next request misses and shows the change.
- Text searches (`?q=`) skip the cache and always ask Postgres: nearly every
  search would be a key of its own.
- Bookings don't invalidate it: `seatsLeft` in the list can be up to 30 s
  old. The event page is live (SSE), and the booking transaction is what
  enforces the seat limit.
- If Redis is down the list comes straight from Postgres and the API logs
  `list cache bypassed: redis unavailable` at most once a minute.
- Look at it: `docker compose exec redis redis-cli keys 'events:list:*'`.

### Rate limits

Fixed windows counted in Redis (`api/src/rate-limit.ts`), so every API
instance shares the same counters.

| Endpoint                       | Counted per                    | Limit          |
| ------------------------------ | ------------------------------ | -------------- |
| `POST /v1/auth/login`          | client IP, every attempt       | 20 / minute    |
| `POST /v1/auth/login`          | email, failed attempts only    | 5 / 15 minutes |
| `POST /v1/auth/signup`         | client IP, every attempt       | 5 / hour       |
| `POST /v1/auth/refresh`        | client IP, every attempt       | 30 / minute    |
| `POST /v1/auth/forgot-password` | client IP, every attempt      | 10 / hour      |
| `POST /v1/auth/forgot-password` | email, with or without account | 3 / hour      |
| `POST /v1/auth/reset-password` | client IP, every attempt       | 20 / hour      |
| `POST /v1/auth/verify-email`   | client IP, every attempt       | 20 / hour      |
| `POST /v1/auth/resend-verification` | user (from the access token) | 3 / hour    |
| `POST /v1/auth/change-password` and `POST /v1/me/delete`, together | user, wrong passwords only | 5 / 15 minutes |
| `POST /v1/events/:id/bookings` | user (from the access token)   | 10 / minute    |
| `POST /v1/events`              | user (from the access token)   | 10 / hour      |

- Over a limit: `429 RATE_LIMITED` with a `Retry-After` header (seconds
  until the window ends). Windows are aligned to the clock (a 15-minute
  window is :00 to :15, :15 to :30, ...).
- The per-user limits run after the token check: a request without a valid
  token is a `401` and isn't counted. Except for wrong passwords, every authenticated request counts,
  whatever its outcome (`409`, `400`, `403`, and idempotent replays with the same
  `Idempotency-Key` too).
- The web app turns `RATE_LIMITED` into "Too many requests, try again in N
  seconds." using `Retry-After` (on the Book button, the create-event form
  and the login forms).
- A successful login or password reset clears that email's failure count. Accounts are
  throttled, never locked: the count starts again at zero in the next window.
- The client IP is `req.ip`, taken from `X-Forwarded-For` only as far as
  `TRUST_PROXY_HOPS` proxies (Render: `1`; locally: `0`, header ignored).
- If Redis is down the limits are skipped (fail open) and each limiter logs
  `rate limiter failing open: redis unavailable` at most once a minute.
- Hit a limit by hand: run this wrong-password login 6 times. The first 5
  are `401`, the 6th is `429` (5 failures for one email).

```sh
curl -si -X POST localhost:3000/v1/auth/login -H 'Content-Type: application/json' \
  -d '{"email":"nobody@example.com","password":"wrong password"}' | head -1
```

## Docs

- [docs/idea.md](docs/idea.md): what the app is for and why it was built.
- [docs/prd.md](docs/prd.md): scope, user stories, API contract and schema
  (the source of truth; edits made during the build are marked "changed
  during build").
- [docs/design.md](docs/design.md): every main module with its trade-offs,
  known limitations, what I'd change at 100x users, and the decisions that
  changed during the build.
- [docs/build-log.md](docs/build-log.md): one entry per issue: what was
  built file by file, the concepts with examples, interview lines and
  explain-back questions.
- [issues/done/](issues/done/): the task list, one file per issue.
