# Event booking

A web app where anyone can create an event with a limited number of seats and
other people can book them, built to be production quality: no overbooking
under concurrent requests, safe retries, live seat counts.

- What and why: [docs/idea.md](docs/idea.md)
- Scope (source of truth): [docs/prd.md](docs/prd.md)
- Design decisions and trade-offs: [docs/design.md](docs/design.md)

## Stack

TypeScript (strict) everywhere. API: Node.js + Express. Web: React + Vite.
PostgreSQL for data, Redis for caching, rate limiting and pub/sub.
Tests: Vitest + Supertest, against real Postgres and Redis.

## Project layout

```
api/     Express API (npm workspace)
web/     React app (npm workspace)
docs/    idea, PRD and design doc
issues/  task list, one file per issue (done ones in issues/done/)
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
   already match `docker-compose.yml`. `.env` is git-ignored: never commit it,
   and use a different secret in production.

4. Start the API and the web app, each in its own terminal:

   ```
   npm run dev -w api
   npm run dev -w web
   ```

5. Open http://localhost:5173. The page shows the API's health, e.g.
   "API is up. Database: ok. Redis: ok."

In development the page is served by Vite on port 5173, and Vite forwards
every `/v1/*` request to the API on port 3000, so the browser talks to one
origin, as in production.

If the API refuses to start, it prints which environment variables are missing
or invalid (never their values).

## Tests and type checks

Postgres and Redis must be running (`docker compose up -d --wait`).

```
npm run test        # all tests, both workspaces
npm run typecheck   # TypeScript, both workspaces
```

Tests never touch your development data. They use a separate Postgres
database, `event_booking_test`, and Redis database 1. The test database is
created automatically on the first run, and the test run refuses any target
whose database name doesn't end in `_test`. Test files run one at a time
because they share that database. To point tests elsewhere, set
`TEST_DATABASE_URL` and `TEST_REDIS_URL`.

GitHub Actions runs `npm run typecheck` and `npm run test` on every push, with
Postgres 17 and Redis 7 service containers (`.github/workflows/ci.yml`).

## API so far

| Method and path  | What it does                                                                                          |
| ---------------- | ----------------------------------------------------------------------------------------------------- |
| `GET /v1/health` | `200 { "db": "ok", "redis": "ok" \| "degraded" }`, or `503 DATABASE_UNAVAILABLE` if Postgres is down |

Every error uses one format:

```json
{ "error": { "code": "SNAKE_CASE_CODE", "message": "Human readable" } }
```
