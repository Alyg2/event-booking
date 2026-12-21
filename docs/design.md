# Design doc

Trade-offs behind the main decisions, and what I'd change at 100x users.

## Live seat count: SSE instead of WebSockets

Seat updates only flow one way, from server to browser. Server-Sent Events fit
that exactly: built into browsers (`EventSource`), plain HTTP, automatic
reconnect, and no extra dependency. WebSockets would only be worth it if the
browser had to send messages on this channel, which it doesn't.

- Messages are published only after the booking transaction commits, so a
  rolled-back booking is never announced.
- Messages carry absolute values (`{ eventId, version, seatsLeft, status,
  title, location, startsAt }`), not deltas, so a lost or duplicate message
  is corrected by the next one. Title, place and time are included so the
  page updates live when they change (PRD user story 7); the description is
  left out (it can be long and goes to every watcher) and comes with the
  next fetch.
- Absolute values alone don't survive reordering: with two API instances, an
  older message can arrive after a newer one. `events.version` is incremented
  in the same `UPDATE` as every change to the event, and is sent in every SSE
  message and in `GET /v1/events/:id`. The client ignores anything with a
  version lower than the one it already has.
- On every (re)connect the client refetches the event over REST. The database
  is the source of truth; the stream is only a hint.
- Redis pub/sub fans messages out to every API instance, so it works with more
  than one server. Pub/sub is fire-and-forget; the refetch covers missed messages.

## Event list cache: cache-aside with a 30-second TTL

Public event list pages are cached in Redis (cache-aside). Honest framing: at
this scale Postgres is fast enough; the cache is here to demonstrate the
pattern and its invalidation trade-offs, and I'd load-test before relying on it.

- Keys are namespaced by a version counter: `events:list:v{ver}:{filter}:{cursor}`.
  Invalidating every page and filter is one `INCR events:list:ver` after
  commit, with no `KEYS`/`SCAN`. Old keys expire through their TTL.
- A reader reads `ver` before querying Postgres and writes under that `ver`, so
  a stale result computed during an invalidation lands in a namespace nobody
  reads anymore.
- Invalidated on create, edit and cancel, **not on bookings**.
  `seatsLeft` in the list may be up to 30 s stale. This is deliberate: the
  event page is live via SSE, and the booking transaction is what enforces
  seat limits.
- Changes show up on the next request (version bump after commit); the TTL is
  the backstop if the bump fails.
- The cache is optional: on any Redis error, log it and query Postgres. The
  list never fails because of the cache.

## Rate limiting: fixed window in Redis, fails open

Hand-written middleware (`INCR` + `EXPIRE`), shared across API instances.

| Endpoint | Key | Limit |
| --- | --- | --- |
| `POST /v1/auth/login` | per IP | 20 / minute |
| `POST /v1/auth/login` | per email, failed attempts only | 5 / 15 minutes |
| `POST /v1/auth/signup` | per IP | 5 / hour |
| `POST /v1/auth/refresh` | per IP | 30 / minute |
| `POST /v1/events/:id/bookings` | per user | 10 / minute |
| `POST /v1/events` | per user | 10 / hour |

- Over the limit: 429 with `Retry-After`. Accounts are throttled, never
  locked, so an attacker can't lock a victim out on purpose.
- Booking and event creation are keyed by user id, so the limiter runs
  after the token check (unauthenticated requests are a 401 and not
  counted). Every authenticated request counts, including idempotent
  replays: a replay still costs a request, and a client retrying more than
  10 times a minute is misbehaving whether or not it reuses its key.
- Fixed windows allow a 2x burst at the window boundary. Accepted at these
  numbers; a token bucket is the upgrade at 100x.
- Client IP comes from Express `trust proxy` set to the exact number of
  proxies (`TRUST_PROXY_HOPS`), never `true`, so `X-Forwarded-For` can't be
  spoofed.
- **Fails open when Redis is down.** Per-IP and per-email limits stop
  brute-forcing one account, but barely slow distributed credential stuffing
  (one attempt per account from many IPs) even when Redis is healthy; that
  needs MFA and breached-password checks. So failing open barely changes the
  risk, while failing closed would make Redis a single point of failure for
  login and give attackers a way to take login down by attacking Redis.
  Accepted risk: during the outage, a single IP can make the server spend
  ~100 ms of bcrypt CPU per request without limit.
- During an outage the limiter logs a warning at most once a minute, and
  `/health` reports Redis as degraded but still returns 200; only a database
  failure makes `/health` fail.

## Deployment and migrations

- $0 hosting: one Docker container on Render's free tier (single origin:
  Express serves the built React app and `/v1`), Neon Postgres (direct
  connection), Upstash Redis. Free tiers sleep when idle, so the first request
  can take about a minute. Production runs one instance; Redis pub/sub fan-out
  is proven by a test that runs two instances against one Redis.
- Pipeline on `main`: GitHub Actions runs typecheck and tests, runs migrations
  against Neon, triggers the Render deploy hook, then polls the deploy status
  and fails the workflow if the deploy fails. `concurrency: deploy-main` stops
  pipelines from overlapping.
- Hand-written, forward-only migration runner: numbered `.sql` files, each in
  its own transaction, tracked in `schema_migrations`, under
  `pg_advisory_lock` held on one dedicated connection.
- **Rule: every migration must work with the code that is already running.**
  Migrations run before the new code is live, and a failed deploy leaves the
  old code on the new schema. Renames and drops take two releases
  (expand/contract). This turns a failed deploy into "stale", not "broken".
  It doesn't guarantee zero downtime: a migration that takes a heavy table
  lock can still block queries while it runs.

## Public demo without moderation

v1 has no admin role, so nobody can remove an event. Spam on the public demo
is bounded instead:

- An idempotent seed script creates about 8 realistic upcoming events, some
  bookings, and one event with 1 seat left; the README publishes a demo
  attendee login.
- A scheduled GitHub Action truncates the data tables and reseeds every night
  at 03:00 UTC. Every page shows a banner saying the demo resets nightly.
- Event creation is rate-limited to 10 per hour per user.
- Next step: an admin role with soft removal (`status = 'removed'`, hidden
  from public reads, `removed_by` / `removed_at` kept). It was designed and
  then cut from v1 because no other feature needed a role.

## Known limitations

- **Sign-up reveals registered emails.** `409 EMAIL_TAKEN` confirms an account
  exists. Accepted for v1 because the alternative needs email verification
  (out of scope); rate limiting slows bulk probing. Login does not leak this:
  it returns one generic error and equalizes timing with a dummy bcrypt check.
