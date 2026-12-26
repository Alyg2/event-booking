## Parent PRD

`docs/prd.md`

## Type

HITL (needs my Render, Neon and Upstash accounts and secrets)

## What to build

Deploy the skeleton to production with HTTPS. One Docker image (`node:22-slim`) that builds `web` and serves it from Express. On `main`, CI runs typecheck and tests, runs migrations against Neon, triggers the Render deploy hook, then polls the deploy status and fails the workflow if the deploy fails. See PRD "Deployment and operations".

## Acceptance criteria

- [x] Dockerfile builds `web`, copies its build into the API image, and runs the API; the image runs locally against docker-compose's Postgres and Redis
- [ ] Render web service (free), Neon Postgres (direct connection) and Upstash Redis are set up; secrets live in Render and GitHub settings, matching `.env.example`
- [x] On `main` only: typecheck, tests, migrations against Neon, deploy hook, poll deploy status; a failed migration or deploy fails the workflow (built and linted; its first real run waits on the secrets below)
- [x] `concurrency: deploy-main` stops overlapping deploys
- [x] `TRUST_PROXY_HOPS` is set correctly for Render
- [ ] `https://<app>.onrender.com/` shows the web page and `/v1/health` returns 200
- [x] README notes the free-tier cold start (first load can take about a minute)

## Blocked by

- Blocked by `issues/003-migration-runner.md`

## User stories addressed

- User story 49
- User story 50

## Notes

Done (verified):
- `Dockerfile` (two stages on `node:22-slim`) builds `web` and the API, and
  the runtime stage has only production dependencies, compiled JS, the
  migrations and `web/dist`, running as user `node`. Built locally with
  `docker build`, migrated the compose database with
  `node dist/cli/migrate.js` inside the image, then ran it against
  docker-compose's Postgres/Redis: `/` served the web page, `/events/42` the
  SPA fallback, `/v1/health` 200 `{"db":"ok","redis":"ok"}`, unknown `/v1`
  route a JSON 404, and `docker stop` shut it down gracefully (SIGTERM).
- CI: new `image` job builds the Dockerfile on every push; new `deploy` job
  runs only on pushes to `main`, needs `check` and `image`, uses
  `concurrency: { group: deploy-main, cancel-in-progress: false }`, runs the
  migrations against `NEON_DATABASE_URL`, triggers the deploy hook (fails
  clearly if the answer has no `deploy.id`), then
  `scripts/wait-for-render-deploy.sh` polls Render until `live` (fails on
  `build_failed`, `update_failed`, `canceled`, `deactivated`,
  `pre_deploy_failed`, or after 15 minutes). The script was tried against a
  fake Render API (live, failed, timeout, transient 500, missing env).
  actionlint and shellcheck pass on the workflow and the script.
- `TRUST_PROXY_HOPS` was read by config but never given to Express. Now
  `createApp` sets `trust proxy` to it (default 0), with tests: no header is
  trusted by default, and with 1 hop `req.ip` is the address the proxy
  appended, not one the client sent. Render gets `TRUST_PROXY_HOPS=1`.

Waiting on Aly (unticked): the Render, Neon and Upstash accounts, the
secrets in Render and GitHub, and the live `https://<app>.onrender.com/`
check. Exact steps in `docs/todo-for-aly.md` under "004 Deploy pipeline".
The deploy job can't run until those secrets exist and the branch is merged
to `main`.
