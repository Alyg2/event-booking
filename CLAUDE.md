# CLAUDE.md — Event booking app

Read docs/idea.md for what we're building and why. Once they exist, docs/prd.md
is the source of truth for scope, and the GitHub issues are the task list.

## Who I am and how to work with me
- I'm building this as a portfolio project and must be able to explain every
  line in a job interview. After each change, explain in plain English:
  what you changed, why, and which system design concept it shows
  (e.g. "this is an ACID transaction", "this is cache-aside").
- Keep changes small: one issue or one behaviour at a time.
- If a requirement is unclear or a decision has real trade-offs, ask me before
  building. Don't invent features that aren't in the PRD or the issue.
- Prefer the simplest solution that meets the requirement. No extra libraries,
  layers or abstractions unless we agree on them. Ask before adding a dependency.

## Stack
- TypeScript everywhere, with "strict": true. No `any` unless explained.
- API: Node.js + Express. Front end: React (Vite).
- PostgreSQL for data, Redis for cache and rate limiting.
- Local Postgres and Redis run via docker-compose.yml.
- Tests: Vitest (+ Supertest for API endpoints).
- package.json must always have `npm run test` and `npm run typecheck`
  scripts: the Ralph loop (ralph/prompt.md) runs them before every commit.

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
- POST /v1/events/:id/bookings accepts an Idempotency-Key header; a repeat
  with the same key returns the original result.
- Store dates as UTC timestamps.

## Security rules
- Passwords hashed with bcrypt. Never log passwords, tokens or secrets.
- Short-lived JWT access tokens; refresh tokens in HttpOnly, Secure,
  SameSite cookies.
- Check authorization on the server for every protected route
  (role + ownership). Missing/invalid token = 401, not allowed = 403.
- Secrets only in environment variables. .env is git-ignored;
  keep .env.example up to date with every variable (no real values).
- Rate-limit login and booking endpoints.

## Definition of done for any task
1. Tests written and passing; type check passing.
2. Acceptance criteria in the issue are met.
3. README or docs updated if behaviour or setup changed.
4. Plain-English explanation given to me.
