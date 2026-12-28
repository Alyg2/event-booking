## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

A scheduled GitHub Actions job that calls the live site every 10 minutes, so Render's free server (asleep after 15 idle minutes, about a minute to wake) stays awake.

**The trap this issue must avoid.** `GET /v1/health` runs `SELECT 1` on Neon. Neon's free plan allows 100 CU-hours a month (400 hours at 0.25 CU) and only sleeps after 5 idle minutes. Render also polls its Health Check Path every few seconds while the server is awake. So keeping Render awake with a health check that touches the database keeps Neon awake all month (about 182 CU-hours), and Neon suspends the database part-way through. Therefore:

- `GET /v1/health/live` (liveness): 200 `{ "status": "ok", "instance": ... }`, touching neither Postgres nor Redis. Used by the keep-alive job and by Render's Health Check Path.
- `GET /v1/health` (readiness) stays exactly as it is: the footer, the load balancer demo and people use it.

## Acceptance criteria

- [x] `/v1/health/live` answers 200 even when the database is down (tested); `/v1/health` behaviour unchanged
- [x] `.github/workflows/keep-alive.yml`: every 10 minutes, not on the busy :00 minute, plus `workflow_dispatch`; no repo permissions; short timeout; retries long enough for a cold start; fails if the site doesn't answer 200
- [x] The site's address comes from the repository *variable* `APP_URL` (not a secret). While it isn't set, the job succeeds with a notice instead of sending a failure email every 10 minutes
- [x] The URL is passed through `env`, never pasted into the script
- [x] `docs/todo-for-aly.md`: set `APP_URL`; change Render's Health Check Path to `/v1/health/live` (and update issue 004's instructions there); why both matter
- [x] `docs/design.md`: liveness vs readiness, the Neon and Render arithmetic (750 free instance hours covers one always-on service), and that GitHub disables schedules after 60 days without repo activity, runs them only from `main`, and may run them late

## Blocked by

None.

## User stories addressed

New: "As a visitor, I want the site to open quickly even if nobody has used it for a while."

## Notes

- `/v1/health/live` is tested with Postgres and Redis both down, and a second
  test proves it opens no database connection and sends no Redis command.
- The workflow's script was run locally against a small server: 200; 503 then
  200; always 503; 404; a redirect; nothing listening; `APP_URL` unset. Not
  yet run on GitHub: schedules and the "Run workflow" button need the file on
  `main`.
- Only an exact 200 counts. Timeouts and 5xx are retried (up to 4.5 minutes);
  a 404 fails at once, since waiting can't fix a wrong address.
- Aly still has to change Render's Health Check Path and set `APP_URL`, in
  that order, after the merge (`docs/todo-for-aly.md`, 023).
