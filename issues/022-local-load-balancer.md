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

- [ ] `GET /v1/health` includes an `instance` id (from an `INSTANCE_ID`
      environment variable, falling back to the hostname); documented in
      `.env.example`; tested
- [ ] docker-compose has nginx and two API instances behind it (opt-in
      profile), round robin, with `TRUST_PROXY_HOPS=1` on the instances and
      nginx setting `X-Forwarded-For`
- [ ] nginx config is commented: upstream, round robin, passive health checks
      (`max_fails` / `fail_timeout`, retry on the next server), SSE settings
      (buffering off, long read timeout)
- [ ] A demo script runs the four demonstrations and prints what it sees
- [ ] README section "Load-balanced demo" explains how to run it and what to
      look for
- [ ] Build log explains load balancing, stateless servers, health checks and
      `X-Forwarded-For`

## Blocked by

- Blocked by `issues/004-deploy-pipeline.md` (Dockerfile)
- Blocked by `issues/017-rate-limit-booking-and-event-creation.md`
- Blocked by `issues/018-live-seat-count-sse.md`

## User stories addressed

- User story 44
- User story 45 (operator: works with more than one server)
