# CLAUDE.md — Event booking app

Read docs/idea.md for what we're building and why. Once they exist, docs/prd.md
is the source of truth for scope, and the local issue files in issues/ are the
task list (done issues move to issues/done/).

## Who I am and how to work with me
- I'm building this as a portfolio project and must be able to explain every
  line in a job interview. After each change, explain in plain English:
  what you changed, why, and which system design concept it shows
  (e.g. "this is an ACID transaction", "this is cache-aside").
- Keep changes small: one issue or one behaviour at a time.
- If I can't explain a line, it doesn't get merged until I understand it or
  it's rewritten more simply.
- The concept core is built hands-on with me (HITL issues), never AFK:
  migration runner, sign-up/login, refresh-token rotation, booking gate +
  concurrency test, cancel booking, deploy pipeline,
  idempotency keys, rate limiter, SSE fan-out, cache. AFK (ralph/afk.sh) only
  does plumbing, only on a ralph/<date> branch; I review and merge to main,
  and only main deploys.
- If a requirement is unclear or a decision has real trade-offs, ask me before
  building. Don't invent features that aren't in the PRD or the issue.
- Prefer the simplest solution that meets the requirement. No extra libraries,
  layers or abstractions unless we agree on them. Ask before adding a dependency.

## Stack
- TypeScript everywhere, with "strict": true. No `any` unless explained.
- API: Node.js + Express. Front end: React (Vite).
- PostgreSQL for data, Redis for cache and rate limiting.
- Local Postgres and Redis run via docker-compose.yml.
- Tests: Vitest (+ Supertest for API endpoints); Playwright for the main
  flows end to end (`npm run test:e2e`, in `e2e/`).
- package.json must always have `npm run test` and `npm run typecheck`
  scripts: the Ralph loop (ralph/prompt.md) runs them before every commit.
- npm workspaces: `api/` and `web/`. The root `test` and `typecheck` scripts
  run both.
- Approved dependencies (anything else needs my approval first):
  - api: express, pg (raw parameterised SQL, no ORM), ioredis, zod, bcrypt,
    jose (HS256 pinned), helmet.
  - web: react, react-dom, vite, @vitejs/plugin-react.
  - dev: typescript, tsx, vitest, supertest, @playwright/test, @types/*.
  - Deliberately not used: an ORM or query builder, cookie-parser, a logger
    library, express-rate-limit, socket.io, a migration library, dotenv
    (use `node --env-file`), React Router. Write the small versions by hand.
- Docker base image: node:22-slim (not Alpine, so bcrypt builds cleanly).

## Development workflow
- Test first (TDD): write a failing test, make it pass, then tidy up.
- Never weaken, skip or delete a test just to make it pass. If a test seems
  wrong, tell me why first.
- Run the full test suite and the type checker before saying a task is done.
- Commit after each passing step, with short messages in the style
  "feat: book a seat", "fix: ...", "test: ...", "docs: ...".

## API conventions
- All endpoints under /v1. Plural nouns for resources; HTTP methods for actions.
- Correct status codes: 200, 201 (+ Location header), 204, 400, 401, 403, 404,
  409, 422, 429, 500, 503.
- One error format everywhere:
  { "error": { "code": "SNAKE_CASE_CODE", "message": "Human readable" } }
- Cursor pagination on every list endpoint, with a capped page size.
- Validate every request body, query and param with a schema (zod).

## Data and correctness rules
- All SQL uses parameterised queries. Never build SQL with string concatenation.
- Database changes only through migration files, never by hand.
- Booking a seat must happen inside a transaction that makes overbooking
  impossible, even when two requests arrive at the same moment. Cover this
  with a concurrency test.
- POST /v1/events/:id/bookings requires an Idempotency-Key header (400
  IDEMPOTENCY_KEY_REQUIRED if missing). Keys are scoped per user and stored in
  Postgres in the same transaction as the booking. A repeat with the same key
  returns the original result for successful bookings; failed attempts are
  simply re-run. Same key with a different body = 422 IDEMPOTENCY_KEY_REUSED.
  Keys are kept for 24 hours.
- Store dates as UTC timestamps.

## Security rules
- Passwords hashed with bcrypt. Never log passwords, tokens or secrets.
- Short-lived JWT access tokens; refresh tokens in HttpOnly, Secure,
  SameSite cookies.
- Check authorization on the server for every protected route
  (authentication + ownership; there are no roles in v1). Missing/invalid
  token = 401, not allowed = 403.
  Exception: return 404 instead of 403 when a 403 would reveal that something
  exists (e.g. someone else's booking). 403 is for
  resources whose existence is already public (e.g. editing someone else's
  event, or viewing its attendee list).
- Login returns one generic 401 INVALID_CREDENTIALS for unknown email or wrong
  password, and runs bcrypt.compare against a dummy hash when the user doesn't
  exist so both paths take the same time.
- Secrets only in environment variables. .env is git-ignored;
  keep .env.example up to date with every variable (no real values).
- Rate-limit login and booking endpoints.

## Definition of done for any task
1. Tests written and passing; type check passing.
2. Acceptance criteria in the issue are met.
3. README or docs updated if behaviour or setup changed.
4. Checked in a browser at desktop and phone width (any change to the UI).
5. Plain-English explanation given to me.
