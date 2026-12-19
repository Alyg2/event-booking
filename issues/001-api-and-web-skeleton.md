## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

The thinnest app that runs end to end locally: an npm-workspaces repo with `api` (Express, TypeScript strict) and `web` (React + Vite), Postgres and Redis in docker-compose, and a web page that calls `/v1/health` and shows the result. Includes the HTTP plumbing every later issue relies on (PRD "Deep modules" #9): the zod config loader (fail fast), the single JSON error format with a JSON 404 for unknown `/v1/*` routes, the redacting JSON-lines logger, helmet, and the SPA fallback. See PRD "Architecture" and "Deployment and operations".

## Acceptance criteria

- [ ] Root `npm run test` and `npm run typecheck` run both workspaces (Vitest + Supertest set up in `api`, Vitest in `web`); `"strict": true` everywhere
- [ ] `docker compose up` starts Postgres and Redis; `.env.example` lists `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `TRUST_PROXY_HOPS`, `PORT` with no real values
- [ ] Config loader validates env vars with zod at startup; a missing or invalid variable exits with a message naming it, never printing secret values (unit tested)
- [ ] `GET /v1/health` returns 200 `{ db: "ok", redis: "ok" | "degraded" }` and 503 when the database query fails; Redis status comes from the client's connection state, not a command
- [ ] Unknown `/v1/*` returns 404 in the PRD error format; unknown non-API GET paths return `index.html` (SPA fallback); both tested
- [ ] Logger writes JSON lines and redacts `password`, `token` and `authorization` fields (unit tested)
- [ ] `helmet` is enabled
- [ ] In development, Vite proxies `/v1` to the API so the app is single-origin locally too
- [ ] README has the local setup steps

## Blocked by

None - can start immediately

## User stories addressed

- User story 8 (SPA fallback part)
- User story 46
- User story 47
- User story 48
