## Parent PRD

`docs/prd.md`

## Type

HITL (needs my Render, Neon and Upstash accounts and secrets)

## What to build

Deploy the skeleton to production with HTTPS. One Docker image (`node:22-slim`) that builds `web` and serves it from Express. On `main`, CI runs typecheck and tests, runs migrations against Neon, triggers the Render deploy hook, then polls the deploy status and fails the workflow if the deploy fails. See PRD "Deployment and operations".

## Acceptance criteria

- [ ] Dockerfile builds `web`, copies its build into the API image, and runs the API; the image runs locally against docker-compose's Postgres and Redis
- [ ] Render web service (free), Neon Postgres (direct connection) and Upstash Redis are set up; secrets live in Render and GitHub settings, matching `.env.example`
- [ ] On `main` only: typecheck, tests, migrations against Neon, deploy hook, poll deploy status; a failed migration or deploy fails the workflow
- [ ] `concurrency: deploy-main` stops overlapping deploys
- [ ] `TRUST_PROXY_HOPS` is set correctly for Render
- [ ] `https://<app>.onrender.com/` shows the web page and `/v1/health` returns 200
- [ ] README notes the free-tier cold start (first load can take about a minute)

## Blocked by

- Blocked by `issues/003-migration-runner.md`

## User stories addressed

- User story 49
- User story 50
