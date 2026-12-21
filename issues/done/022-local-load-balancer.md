## Parent PRD

`docs/prd.md`

## Type

AFK (added by Aly on 2026-12-21, after the PRD was written)

## What to build

A local, load-balanced setup that demonstrates the app is stateless and works
with more than one server. In `docker-compose.yml`, run nginx in front of two
API instances (built from the project's Dockerfile) using round robin. Add a
demo script and a short README section showing four things:

1. Requests alternate between the two instances (the health response gains an
   instance id).
2. An SSE client connected to one instance receives a booking made through
   the other (Redis pub/sub fan-out).
3. The rate limit counts across both instances (shared Redis counters).
4. Stopping one instance while nginx keeps serving from the other.

The default `docker compose up` for development keeps starting only Postgres
and Redis; the load-balanced services are opt-in (e.g. a compose profile).

## Acceptance criteria

- [x] `GET /v1/health` includes an `instance` id (from an `INSTANCE_ID`
      environment variable, falling back to the hostname); documented in
      `.env.example`; tested
- [x] docker-compose has nginx and two API instances behind it (opt-in
      profile), round robin, with `TRUST_PROXY_HOPS=1` on the instances and
      nginx setting `X-Forwarded-For`
- [x] nginx config is commented: upstream, round robin, passive health checks
      (`max_fails` / `fail_timeout`, retry on the next server), SSE settings
      (buffering off, long read timeout)
- [x] A demo script runs the four demonstrations and prints what it sees
- [x] README section "Load-balanced demo" explains how to run it and what to
      look for
- [x] Build log explains load balancing, stateless servers, health checks and
      `X-Forwarded-For`

## Notes

- Done: `instance` in `/v1/health` (`INSTANCE_ID`, else `os.hostname()`),
  tested in `api/src/health.test.ts` and `api/src/config.test.ts`; the web
  home page shows "Served by: ...". Compose profile `lb`: a one-off
  `migrate` job, `api-1` (:8081), `api-2` (:8082), `nginx` (:8080), all from
  one image. Commented `nginx/nginx.conf`. `npm run demo:lb`
  (`scripts/lb-demo.mjs`). README "Load-balanced demo", build log entry.
- Ran end to end three times on Docker Desktop (Windows): all four parts
  behaved as described; the sample output in the README is from a real run.
  The demo containers were stopped and removed afterwards; Postgres, Redis
  and the dev volume were untouched.
- Decision: the instances use the dev database and Redis db 0 (the list
  cache must share a Redis with the code that invalidates it for the same
  Postgres data). Each demo run adds one event to the dev data.
- Rate-limit part uses the per-email failure limit (5 per 15 minutes) with a
  fresh email each run, rather than 21 logins against the per-IP limit, so
  the demo can be re-run straight away and doesn't lock the IP out of
  logging in for a minute.
- The demo script itself has no automated test (it needs Docker); it was
  verified by running it.

## Blocked by

- Blocked by `issues/004-deploy-pipeline.md` (Dockerfile)
- Blocked by `issues/017-rate-limit-booking-and-event-creation.md`
- Blocked by `issues/018-live-seat-count-sse.md`

## User stories addressed

- User story 44
- User story 45 (operator: works with more than one server)
