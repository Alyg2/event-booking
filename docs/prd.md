# PRD: Event booking app (v1)

Source of truth for v1 scope. Background in `docs/idea.md`; trade-offs and
"why" in `docs/design.md`.

Edits made during the build, where the implementation filled a gap or
differs from what was first written here, are marked **(changed during
build: ...)** for review. The full list, with reasons, is the "Decisions
that changed during the build" table in `docs/design.md`.

## Problem Statement

People who run small events (a workshop, a meetup, a football match, a class)
need a simple way to publish an event with a limited number of seats and let
others claim them. The hard part isn't the form: it's that seats are limited.
When two people try to take the last seat at the same moment, exactly one
must get it, and a booking request that times out and is retried must not
leave someone with a booking they didn't ask for. Attendees want to see
honestly how many seats are left, right now, and to manage their own
bookings; organizers want to manage their events and see who is coming.

For me, the builder, the app also has to prove that I can design, build,
test and deploy a production-quality system and explain every part of it in
a job interview. Reliability and clearly demonstrated concepts matter more
than the number of features.

## Solution

A deployed web app (single origin, HTTPS) with a REST API under `/v1` and a
minimal React front end of five screens.

- Anyone can browse upcoming events and open an event page whose seat count
  updates live.
- Anyone can sign up with email, password and display name. Every logged-in
  user can both organize events and book seats; there are no roles in v1.
  **(changed after the build, issue 026: creating events needs a confirmed
  email address.)**
- Organizers create, edit and cancel their own events and see their attendee
  list. Cancelled events stay visible with a "Cancelled" badge; nothing is
  ever hard-deleted. **(added after the build: issue 029: deleting your account overwrites your personal
  data, but the row stays, so other people keep their history.)**
- Attendees book one seat per event and can cancel and rebook. Booking runs
  in a single database transaction that makes overbooking impossible, and an
  Idempotency-Key makes retries safe.
- The public demo has realistic seed data, a published demo login, and
  resets every night.

## User Stories

### Visitor (not logged in)

1. As a visitor, I want to see a list of upcoming events, soonest first, so that I can find something to attend.
2. As a visitor, I want to load more events with a "Load more" button, so that I can browse past the first page without the list jumping or repeating events.
3. As a visitor, I want to filter events by a date range in my own timezone, so that I can find events on the days I'm free (API only in v1). **(changed after the build: issue 027 adds a search form to the home page.)**
4. As a visitor, I want to see cancelled events marked "Cancelled", so that I don't plan around an event that won't happen.
5. As a visitor, I want to open an event page with its title, description, date/time, location and seats left, so that I can decide whether to book.
6. As a visitor, I want the seats-left number on the event page to update live as others book and cancel, so that I see the real availability without refreshing.
7. As a visitor, I want the event page to update live if the event is cancelled or its time or location changes, so that I'm never looking at stale details.
8. As a visitor, I want every screen to have its own URL, so that I can share an event link and use the back button.
9. As a visitor, I want a clear banner saying the demo resets nightly, so that I know my test data is temporary.
10. As a visitor, I want the README to give me a demo login, so that I can try booking without signing up.
11. As a visitor, I want a 404 page for events that don't exist, so that broken links fail clearly.

### Account

12. As a new user, I want to sign up with email, password and display name, so that I can book seats and create events.
13. As a new user, I want to be told if my email is already registered, so that I log in instead.
14. As a user, I want to log in with email and password, so that I can access my bookings and events.
15. As a user, I want a failed login to say only that the email or password is incorrect, so that attackers can't learn which emails have accounts.
16. As a user, I want to stay logged in across page reloads and for up to 7 days, so that I don't log in every visit.
17. As a user, I want to stay logged in when I have the app open in several tabs, so that refreshing my session in one tab doesn't log me out in another.
18. As a user, I want to log out, so that nobody else on this device can use my account.
19. As a user, I want a stolen refresh token to be detected and my session on that device revoked, so that a thief can't stay logged in as me.
20. As a user, I want repeated failed logins against my account to be slowed down rather than locking my account, so that attackers can neither guess my password nor lock me out.

### Attendee

21. As an attendee, I want to book a seat with one click, so that I can secure my place.
22. As an attendee, I want to see before booking that the organizer will see my name and email, so that I consent to sharing them.
23. As an attendee, I want a retried booking request (after a timeout) to return my original booking, so that I never end up with a booking I didn't ask for.
24. As an attendee, I want a clear message when the event is full, so that I know why I couldn't book.
25. As an attendee, I want a clear message when I've already booked this event, so that I don't wonder whether it worked.
26. As an attendee, I want to be prevented from booking an event that has already started or was cancelled, so that my bookings are always meaningful.
27. As an attendee, I want to cancel my booking before the event starts, so that my seat goes to someone else.
28. As an attendee, I want a double-click on "Cancel booking" to cancel only once, so that the seat count stays correct.
29. As an attendee, I want to rebook an event after cancelling, so that I can change my mind.
30. As an attendee, I want a "My bookings" page with Upcoming (next first) and Past (most recent first) tabs, so that I can see what's coming and what I attended.
31. As an attendee, I want bookings for cancelled events labelled "Event cancelled" in My bookings, so that I know not to go.
32. As an attendee, I want a booking marked "Updated" when its event's time or location changed after I booked, so that I notice changes that matter (but not typo fixes).
33. As an attendee, I want nobody but the organizer to see that I booked, so that my attendance stays private.

### Organizer

34. As an organizer, I want to create an event with title, description, date/time, location and total seats, so that people can book it.
35. As an organizer, I want invalid input (past date, zero or absurd seat count, missing title) rejected with a clear message, so that I don't publish broken events.
36. As an organizer, I want to edit my event's details, so that I can fix mistakes or move it.
37. As an organizer, I want lowering the seat count below the number already booked to be rejected, so that nobody loses a seat they booked.
38. As an organizer, I want to cancel my event, with cancelling twice being harmless, so that attendees see it won't happen.
39. As an organizer, I want to be unable to edit or cancel an event after it has started, so that history stays truthful.
40. As an organizer, I want a "My events" page listing my events (newest date first), including cancelled ones, so that I can manage them.
41. As an organizer, I want to see the name and email of everyone booked on my event, in booking order, so that I can contact them if something changes.
42. As an organizer, I want other users to be refused (403) when they try to edit or cancel my event or view its attendees, so that only I control it.

### Operator (me) and reviewers

43. As the operator, I want booking to be impossible to overbook even under concurrent requests, proven by an automated concurrency test, so that I can demonstrate correctness.
44. As the operator, I want login, sign-up, refresh, booking and event creation rate-limited, returning 429 with Retry-After, so that the app resists abuse.
45. As the operator, I want the rate limiter and cache to keep working (fail open, with a warning log) when Redis is down, so that a Redis outage doesn't take the site down.
46. As the operator, I want `/v1/health` to fail only when the database is down and to report Redis as degraded, so that the platform doesn't pull a healthy server. **(changed after the build: the platform now checks `/v1/health/live`, which only says the server is running; `/v1/health` itself is unchanged.)**
47. As the operator, I want every error response in one JSON format, so that clients handle errors consistently.
48. As the operator, I want passwords, tokens and authorization headers never written to logs, so that logs are safe to read and share.
49. As the operator, I want CI to run typecheck and tests on every push and to deploy main only after migrations succeed, so that broken code never reaches production.
50. As the operator, I want a failed deploy to fail the CI workflow loudly while the old version keeps serving, so that I notice and users don't.
51. As the operator, I want the demo data wiped and reseeded every night, so that spam never survives longer than a day.
52. As a reviewer (recruiter or interviewer), I want a README with screenshots, an architecture diagram and a demo login, so that I can understand and try the app in minutes.
53. As a reviewer, I want a design doc explaining the trade-offs and what would change at 100x users, so that I can judge the engineering reasoning.
54. **(added after the build: issue 023)** As a visitor, I want the site to open quickly even if nobody has used it for a while.
55. **(added after the build: issue 025)** As a user who forgot my password, I want a reset link by email, so that I can get back in.
56. **(added after the build: issue 026)** As a visitor, I want events to come from people with a confirmed address, so that the list isn't full of spam.
57. **(added after the build: issue 028)** As an attendee, I want an email when an event I booked is cancelled or moves, so that I don't turn up at the wrong time or place.
57. **(added after the build: issue 027)** As a visitor, I want to search events by text, so that I can find something I'm interested in.
58. **(added after the build: issue 029)** As a user, I want to change my name and password and delete my account, so that I control my own data.

## Implementation Decisions

### Architecture

- npm workspaces: `api` (Node + Express, TypeScript strict) and `web` (React + Vite). Single origin in production: Express serves the built React app and `/v1/*`, so there is no CORS.
- Express has an SPA fallback: any GET that isn't `/v1/*` or a static file returns `index.html`. Unknown `/v1/*` paths still return the JSON 404 error.
- PostgreSQL holds all data. Redis holds the list cache, rate-limit counters and the pub/sub channel. Redis is never the source of truth.
- Approved dependencies are listed in `CLAUDE.md`. Raw `pg` with parameterised SQL; no ORM.

### Deep modules (each with a small interface, tested in isolation)

1. **Migration runner.** Interface: "migrate this database from this folder". Runs numbered `.sql` files in order, each in its own transaction, records them in `schema_migrations`, and holds `pg_advisory_lock` on one dedicated connection for the whole run. Forward-only. Used by CI, by tests to build the test schema, and by deploy.
2. **Auth service.** Interface: sign up, log in, refresh, log out, verify access token; takes a clock for expiry logic. Owns bcrypt hashing (with a dummy-hash comparison when the user doesn't exist), JWT access tokens (`jose`, HS256 pinned, 15 minutes, claims: user id), and opaque refresh tokens (random 256-bit, stored as SHA-256 hash, 7 days, rotated on every use, grouped in families). **(added after the build: issue 025, password reset, with single-use email tokens; issue 026, email confirmation with the same tokens; issue 029, changing your name and password and deleting your account, in an account service of its own.)**
3. **Booking service.** Interface: book (user, event, idempotency key, request body) and cancel booking (user, booking). Owns the transaction: idempotency-key insert first, then the conditional seat `UPDATE`, then the booking insert; maps database errors to domain errors. **(changed during build: there is no request-body parameter, because the booking POST takes no body; cancel locks the event row first, then updates the booking, the same lock order as booking, to avoid a deadlock between cancel and rebook.)**
4. **Events service.** Interface: create, edit, cancel, get one, list (public, mine), list attendees. All public reads go through one place so visibility rules can't be forgotten. Every change to an event row increments `version` in the same `UPDATE`.
5. **Cursor pagination.** Interface: encode cursor, decode cursor (validated; malformed = `INVALID_CURSOR`), build a page of `{ data, nextCursor }` by fetching `limit + 1`.
6. **Rate limiter.** Interface: a middleware factory taking a name, a key function, a limit and a window. Fixed window with `INCR` + `EXPIRE`; returns 429 with `Retry-After`; fails open with a warning log throttled to once a minute. **(changed during build: the middleware is built on a `createLimiter(rule)` with `hit(key)` and `reset(key)`, which login uses directly for the per-email failure count.)**
7. **List cache.** Interface: get-or-load (canonical filter key, loader) and invalidate. Cache-aside with keys namespaced by a version counter; invalidate is one `INCR`; reader reads the version before querying; 30-second TTL; fails open.
8. **Live updates.** Interface: publish an event update after commit; open an SSE stream for an event. Redis pub/sub fans messages out to every instance; each instance writes to its local SSE connections; `: ping` heartbeat every ~25 s.
9. **HTTP plumbing.** Config loader that validates every environment variable with zod at startup and exits with a clear message naming any missing or invalid variable (fail fast; never prints secret values). Error mapper (domain and Postgres errors to status + code), zod validation middleware for body, query and params, authentication middleware, a JSON-lines logger that redacts `password`, `token` and `authorization`, `/v1/health`. **(changed during build: validation is a `parse(schema, input)` helper called in each handler, because Express 5's `req.query` is read-only; the logger also redacts any key containing `secret`.)**
10. **Web logic.** Path matcher and `pushState` navigation (no router library); API client with in-memory access token and single-flight refresh; live-seat hook that opens the stream, fetches the event, and ignores any message older than the version it holds. **(changed during build: a plain `watchEvent` function rather than a React hook, so it is unit-tested with a fake EventSource and fetch; the event page calls it from an effect.)**
11. **Email. (added after the build: issue 024)** Interface: `send({ to, subject, text })`. Sends through Brevo's HTTPS API, writes files in development, or does nothing when not configured; tests pass a fake. Owns the HTML version, escaping, reserved domains and the timeout.
12. **Email outbox. (added after the build: issue 028)** Interface: `queueEventEmails(client, { eventId, kind, delaySeconds })`, called inside the transaction that changes the event, and a worker with `wake()` and `stop()`. Owns who is told, claiming, retries and giving up.

### Schema

- All ids are `integer GENERATED ALWAYS AS IDENTITY`. **(changed during build: `integer`, not bigint, because `pg` returns bigint as a string.)**
- `users`: id, email (unique, stored lowercased), password_hash, display_name (1–50 chars), created_at. No role column. **(added after the build: issue 026)** `email_verified_at`, null until the address is confirmed. **(added after the build: issue 029)** `deleted_at`; a deleted user has the email `deleted-<id>`, the name "Deleted user" and an empty password hash.
- `events`: id, organizer_id, title, description, location, starts_at (UTC timestamptz), total_seats, seats_booked (default 0), status (`scheduled` | `cancelled`), version (bigint; **changed during build: `integer`**, for the same reason as the ids; 2 billion changes per event is plenty), details_changed_at, cancelled_at, created_at, updated_at.
  - `CHECK (total_seats BETWEEN 1 AND 10000)`, `CHECK (seats_booked >= 0 AND seats_booked <= total_seats)`.
  - Indexes matching each list order: `(starts_at, id)` for the public list; `(organizer_id, starts_at DESC, id)` for My events.
- `bookings`: id, event_id, user_id, status (`active` | `cancelled`), created_at, cancelled_at.
  - Partial unique index on `(event_id, user_id) WHERE status = 'active'` (one active booking per person per event; rebooking allowed).
  - Indexes for My bookings (by user) and the attendee list (`(event_id, created_at, id)`). **(changed during build: My bookings uses a plain `(user_id)` index; its sort column is on `events`, so Postgres sorts one user's rows. At scale, copy `starts_at` onto bookings; see design doc.)**
- `idempotency_keys`: user_id, key, request_hash, response_status, response_body, created_at; primary key `(user_id, key)`.
- `refresh_tokens`: id, user_id, family_id, token_hash (unique), expires_at, revoked_at, revoked_reason (`rotated` | `logout` | `reuse_detected`; **added after the build: `password_reset`, `password_changed`**), created_at.
- `email_tokens` **(added after the build: issue 025)**: user_id, purpose (`password_reset` | `email_verification`), token_hash (unique), expires_at, used_at, created_at; primary key `(user_id, purpose)`, so a new token replaces the old one.
- `email_outbox` **(added after the build: issue 028)**: id (uuid), event_id, user_id, kind (`event_changed` | `event_cancelled`), attempts, due_at, failed_at, created_at; at most one waiting row per event and person (partial unique index). Sent rows are deleted.
- `seats_booked` is a deliberate denormalized counter: it is changed only inside the booking and cancel-booking transactions, and tests assert it always equals the number of active bookings.

### Booking correctness

- Booking transaction: (1) insert the idempotency key; a conflict means a repeat, so return the stored response, or 422 if the request hash differs; (2) `UPDATE events SET seats_booked = seats_booked + 1, version = version + 1 WHERE id = $1 AND status = 'scheduled' AND starts_at > now() AND seats_booked < total_seats RETURNING …`; zero rows means the transaction rolls back and the reason is looked up (missing = 404, cancelled = 409 `EVENT_CANCELLED`, started = 409 `EVENT_STARTED`, full = 409 `EVENT_FULL`; **changed during build: if you already hold an active booking, 409 `ALREADY_BOOKED` is reported before `EVENT_FULL`**, so whoever took the last seat isn't told the event is full); (3) insert the booking; a unique violation is 409 `ALREADY_BOOKED`; (4) store the 201 response on the key row; commit; then publish the live update.
- The `UPDATE` takes the event's row lock, so concurrent bookings, edits and cancels of the same event are serialized, and `WHERE` is re-checked against the committed row. The database clock (`now()`) is used for all time comparisons.
- Idempotency: `Idempotency-Key` header required (400 `IDEMPOTENCY_KEY_REQUIRED`); keys are per user; only successful results are stored (a failed attempt rolled back and simply re-runs); keys are kept 24 hours. **(changed during build: keys are 1–255 visible ASCII characters, else 400 `VALIDATION_FAILED`; the token is checked before the key (401 before 400); the request hash is SHA-256 of method, path and parsed body, and since the POST takes no body (a body with fields is 400), 422 `IDEMPOTENCY_KEY_REUSED` in practice means the same key for a different event; a replay returns the stored 201 even if the booking was cancelled since.)**
- Cancel booking: one transaction; `UPDATE bookings SET status = 'cancelled' … WHERE id = $1 AND user_id = $2 AND status = 'active' RETURNING …`; only if a row returns, decrement `seats_booked` and bump `version`. A second cancel changes nothing and returns 200 with the cancelled booking. Cancelling after the event started, or on a cancelled event, is 409. **(changed during build: the event row is locked first (`SELECT ... FOR UPDATE`), then the booking is updated; the opposite order deadlocked under cancel + rebook. An already-cancelled booking returns 200 even if the event has since started or been cancelled.)**

### Event lifecycle

- Soft delete only. Cancel is final, idempotent (repeat returns 200 with the same state), owner-only, and never touches bookings.
- Edit (owner only): allowed fields are title, description, location, starts_at, total_seats. Lowering total_seats below seats_booked fails the `CHECK`; Postgres error 23514 maps to 409 `SEATS_BELOW_BOOKED`. Changing starts_at or location bumps `details_changed_at`; any edit bumps `version`. Editing a cancelled event or one that has started is 409. **(changed during build: unknown fields in the edit body are 400 `VALIDATION_FAILED`; an edit that changes nothing still bumps `version`. Cancel's checks, when nothing was updated: 404 unknown, 403 not the owner, 200 already cancelled, 409 started.)**
- Create, edit and cancel invalidate the list cache and publish a live update after commit. Bookings don't invalidate the cache; list `seatsLeft` may be up to 30 s stale. **(changed during build: the invalidation is awaited before the response, so the organizer's next list request shows the change.)**
- **(added after the build: issue 028)** Cancelling an event, or really changing its time or place, emails everyone with an active booking except the organizer. The emails are queued in the same transaction (outbox) and sent by a worker in the API process, at least once. "Changed" emails wait a minute, so quick edits become one; a cancellation goes at once and replaces them. Booking and confirmed address are checked again when sending. Retries after 1 min, 10 min, 1 h, 6 h and 24 h, then marked failed.

### Auth and authorization

- Access token: 15 minutes, held in memory in the browser, sent as `Authorization: Bearer`. The front end restores it on page load by calling refresh.
- Refresh cookie: `HttpOnly; Secure; SameSite=Strict; Path=/v1/auth`. Logout revokes the token and clears the cookie.
- Rotation: each refresh revokes the old token (`rotated`) and issues a new one in the same family. Reuse of a token revoked by rotation within 10 seconds returns a new access token only (no new refresh token, no new rotation). Any other reuse of a revoked token revokes the whole family (`reuse_detected`).
- Sign-up logs the user in (returns an access token and sets the refresh cookie). **(changed during build: its 201 also has `Location: /v1/me`.)**
- **(changed during build:)** Passwords are 8 characters to 72 bytes (bcrypt's limit), rejected rather than truncated; login also rejects a password over 72 bytes with 400. Sign-up also refuses the most common passwords (a small built-in list, case ignored, no composition rules, following NIST SP 800-63B); login doesn't check the list, so existing accounts keep working. Login only checks the email is non-empty, so a malformed email gets the same `INVALID_CREDENTIALS`. Refresh tokens live 7 days, **sliding**: each rotation gets a fresh 7-day expiry.
- Authorization is authentication plus ownership. Missing or invalid token = 401. Not allowed = 403, except return 404 when a 403 would reveal that something exists (someone else's booking). **(changed during build: the codes are `UNAUTHENTICATED` for every 401 from a missing, invalid or expired access or refresh token, and `FORBIDDEN` for 403.)**
- Login: one generic 401 `INVALID_CREDENTIALS`; bcrypt compare against a dummy hash for unknown emails. Sign-up: 409 `EMAIL_TAKEN` (accepted limitation).
- **(added after the build: issue 025)** Forgotten password: a link by email with a single-use token (256 random bits, stored as SHA-256, 30 minutes, after the `#` of the link). Same answer and timing whether or not the email exists. The new password follows the sign-up rules. A reset revokes every refresh token of the user, including ones in the 10-second grace window, clears the email's failed-login count, and doesn't log in. The demo account can't be reset (no mail to reserved domains).
- **(added after the build: issue 026)** Email confirmation: sign-up sends a link after responding, so it neither waits for the email nor fails with it. Token as for a reset, but 24 hours. Until it's used you can browse, log in, book and cancel, but not create events (403 `EMAIL_NOT_VERIFIED`, checked in the database, not from the token). A password reset by email also confirms the address. Accounts from before the change and the demo users count as confirmed.
- **(added after the build: issue 029)** Your account: changing the password or deleting the account asks for the current password (a wrong one is 403 `WRONG_PASSWORD`, because the web app takes a 401 as "session over"). A new password follows the sign-up rules, must differ from the old one, and ends every other session. Deleting cancels your upcoming events (attendees are emailed) and your upcoming bookings (the seats are freed), deletes your tokens, idempotency keys and waiting emails, and overwrites your email, name and password hash; the email can sign up again. Past events and bookings stay, as "Deleted user". Nothing that races with a deletion survives it: booking, creating an event, login and refresh lock the user's row first. The published demo account can't be changed or deleted (403 `DEMO_ACCOUNT`).

### API contract (all under `/v1`)

| Method and path | Auth | Success | Notable errors |
| --- | --- | --- | --- |
| `POST /auth/signup` | – | 201 `{ user, accessToken }` + cookie + `Location: /v1/me` (changed during build: Location added) | 400, 409 `EMAIL_TAKEN`, 429 |
| `POST /auth/login` | – | 200 `{ user, accessToken }` + cookie | 400, 401 `INVALID_CREDENTIALS`, 429 |
| `POST /auth/refresh` | cookie | 200 `{ accessToken }` (+ rotated cookie) | 401 `UNAUTHENTICATED`, 429 |
| `POST /auth/logout` | cookie | 204 | – |
| `POST /auth/forgot-password` (added after the build: issue 025) | – | 202, always the same body | 400, 429 |
| `POST /auth/reset-password` (added after the build: issue 025) | reset token | 204 | 400 `INVALID_RESET_TOKEN`, 429 |
| `POST /auth/verify-email` (added after the build: issue 026) | confirmation token | 204 | 400 `INVALID_VERIFICATION_TOKEN`, 429 |
| `POST /auth/resend-verification` (added after the build: issue 026) | yes | 202, also if already confirmed | 401, 429 |
| `GET /me` | yes | 200 user (added after the build: `emailVerified`, issue 026, and `isDemo`, issue 029, also in sign-up and login) | 401 `UNAUTHENTICATED` |
| `PATCH /me` (added after the build: issue 029) | yes | 200 user | 400, 401, 403 `DEMO_ACCOUNT` |
| `POST /auth/change-password` (added after the build: issue 029) | yes, and the refresh cookie says which session to keep | 204 | 400, 401, 403 `WRONG_PASSWORD` / `DEMO_ACCOUNT`, 429 |
| `POST /me/delete` (added after the build: issue 029) | yes | 204, refresh cookie cleared | 400, 401, 403 `WRONG_PASSWORD` / `DEMO_ACCOUNT`, 429 |
| `GET /events` | – | 200 `{ data, nextCursor }` | 400 `INVALID_CURSOR`, 400 validation |
| `POST /events` | yes | 201 + `Location` | 400, 401, 403 `EMAIL_NOT_VERIFIED` (added after the build: issue 026), 429 |
| `GET /events/:id` | – | 200 (includes `version`, `seatsLeft`, `status`) | 404 `EVENT_NOT_FOUND`; 400 for a malformed id (changed during build) |
| `PATCH /events/:id` | owner | 200 | 400 (also for unknown fields; changed during build), 401, 403 `FORBIDDEN`, 404, 409 `EVENT_CANCELLED` / `EVENT_STARTED` / `SEATS_BELOW_BOOKED` |
| `POST /events/:id/cancel` | owner | 200 | 401, 403 `FORBIDDEN`, 404, 409 `EVENT_STARTED` |
| `GET /events/:id/attendees` | owner | 200 `{ data, nextCursor }` (display name, email, booked at; changed during build: items are `{ bookingId, displayName, email, bookedAt }`, active bookings only, also for cancelled and past events; added after the build: issue 029: `email` is null for a deleted account) | 400 `INVALID_CURSOR`, 401, 403 `FORBIDDEN`, 404 |
| `GET /events/:id/stream` | – | SSE stream of `{ eventId, version, seatsLeft, status, title, location, startsAt }` (changed during build: title, location and startsAt added so time and place update live, user story 7) | 404, 400 |
| `POST /events/:id/bookings` | yes | 201 + `Location: /v1/bookings/:id` (changed during build: no request body) | 400 `IDEMPOTENCY_KEY_REQUIRED`, 401, 404, 409 `EVENT_FULL` / `EVENT_CANCELLED` / `EVENT_STARTED` / `ALREADY_BOOKED`, 422 `IDEMPOTENCY_KEY_REUSED`, 429 |
| `GET /bookings/:id` | owner | 200 | 401, 404 `BOOKING_NOT_FOUND` |
| `POST /bookings/:id/cancel` | owner | 200 | 401, 404, 409 `EVENT_STARTED` / `EVENT_CANCELLED` |
| `GET /events/:id/bookings/mine` (added during build) | yes | 200 `{ booking }` (your active booking) or `{ booking: null }`; lets the event page show "Cancel booking" after a reload without putting per-user data in the public event | 400, 401, 404 `EVENT_NOT_FOUND` |
| `GET /me/bookings?when=upcoming\|past` | yes | 200 `{ data, nextCursor }` (changed during build: items are the booking's fields with the event nested, plus `eventCancelled` and `detailsChanged`) | 400, 401 |
| `GET /me/events` | yes | 200 `{ data, nextCursor }` | 400, 401 |
| `GET /health` | – | 200 `{ db: "ok", redis: "ok" \| "degraded" }` **(changed during build: also `instance`, the server that answered, for issue 022's load-balanced demo)** | 503 if the database is down |

- Error format everywhere: `{ "error": { "code": "SNAKE_CASE_CODE", "message": "Human readable" } }`. Malformed input that fails a zod schema is 400 `VALIDATION_FAILED`.
- Pagination: opaque base64url cursor of the sort key; default 20, max 50, `limit > 50` is 400. No total counts. **(changed during build: the cursor is base64url JSON of `{ scope, key }`; timestamp keys keep Postgres's microseconds, produced as text by Postgres.)**
- List orders: public `(starts_at ASC, id)`; My bookings upcoming `(starts_at ASC, booking id)` and past `(starts_at DESC, booking id)`; My events `(starts_at DESC, id)`; attendees `(created_at ASC, booking id)`. A cursor is valid only for the list and filter that produced it. **(changed during build: ties are broken by id / booking id ascending in every list, including the descending ones. Scopes: public list + canonical from/to (the same instant written with `Z` or an offset is one filter); My events + user; My bookings + user + tab; attendees + event.)**
- Public list filters: `upcoming` (default, `starts_at > now()`), or `from` / `to` as ISO 8601 instants with offset. The API never guesses timezones. Cancelled events are included, with their status. **(changed during build: `from` is inclusive and `to` exclusive, either may be omitted, a range replaces the upcoming default (so it can include past events), and `from` must be before `to`.)** **(added after the build: issue 027)** `q`, at most 100 characters and 10 words: every word must appear, in any case, in the title, description or location. It narrows the upcoming list or the range, is part of the cursor's scope, and skips the list cache.
- Validation: title 1–120 chars; description up to 5000 chars; location 1–200 chars; starts_at an ISO 8601 instant in the future; total_seats integer 1–10000.

### Live updates

- SSE, not WebSockets: data flows only from server to browser. Publish only after commit. Messages carry absolute values plus `version` **(changed during build: including title, location and startsAt; the description is not sent)**. Nothing is published for a refused or rolled-back booking, an idempotent replay, a repeat cancel or a refused edit. The client opens the stream, fetches the event, and keeps whichever has the higher version; it refetches on every reconnect.

### Rate limits (fixed window, Redis)

- Login per IP 20/min; login per email (failures only) 5/15 min; sign-up per IP 5/hour; refresh per IP 30/min; booking per user 10/min; event creation per user 10/hour. **(added after the build: issue 025)** Forgot password per IP 10/hour and per email 3/hour (unknown emails count too); reset password per IP 20/hour. **(added after the build: issue 026)** Confirming an address per IP 20/hour; a new confirmation link per user 3/hour. **(added after the build: issue 029)** Wrong passwords on the account page per user 5/15 min, one count for changing the password and deleting the account.
- Client IP via Express `trust proxy` set to `TRUST_PROXY_HOPS`, never `true`.
- **(changed during build:)** Windows are aligned to the clock. Per-user limits run after the token check: unauthenticated requests are 401 and not counted, and every authenticated request counts whatever its outcome, idempotent replays included. The per-email login attempt is counted before bcrypt runs, and a successful login resets that email's failure count.

### Front end (minimal, plain CSS)

- Five screens, each with its own URL: event list (`/`), event page (`/events/:id`), log in / sign up (`/login`), My bookings (`/my-bookings`), My events (`/my-events`, with create form, cancel button and attendee list).
- The date-range filter is API-only in v1. **(changed after the build: issue 027. The home page has a search form: text, from day, to day. The filters are in the URL, `/?q=jazz&from=2027-01-10&to=2027-01-12`; days are the viewer's own.)** **(changed after the build: editing has a screen, `/events/:id/edit`, with the create form pre-filled. It sends only the fields that changed.)**
- **(added after the build: issue 025)** `/forgot-password` and `/reset-password`, reached from the login form and from the email.
- **(added after the build: issue 026)** `/verify-email`, reached from the email, and a "Confirm your email address" banner with **Resend email** until it's done.
- **(added after the build: issue 029)** `/account`, reached by clicking your name in the header: name, password, delete account. For the demo account it explains why there are no forms.
- Demo banner on every page.

### Deployment and operations

- One Docker image (`node:22-slim`) on Render's free tier; Neon Postgres (direct connection); Upstash Redis. One production instance.
- GitHub Actions on `main`: typecheck, tests (Postgres and Redis service containers), migrations against Neon, Render deploy hook, poll deploy status and fail the workflow on failure. `concurrency: deploy-main`.
- Every migration must work with the code already running (expand/contract for renames and drops).
- Nightly GitHub Action at 03:00 UTC truncates data tables and reseeds; this also clears expired idempotency keys and refresh tokens. **(changed during build: it runs migrations first, truncates and seeds in one transaction, and shares the deploy's `deploy-main` concurrency group. The list cache is not cleared, so for up to 30 s the old list may show.)**
- **(added after the build: issue 023)** A GitHub Action calls `GET /v1/health/live` every 10 minutes so Render's free server doesn't sleep. The endpoint touches neither Postgres nor Redis, so Neon can still sleep. The address is the repository variable `APP_URL`.
- Seed script (idempotent): about 8 realistic upcoming events from two demo organizers, some bookings, one event with 1 seat left, and a demo attendee login. **(changed during build: 8 events dated 2 to 21 days after the run; only the demo attendee `demo@example.com` / `demo-password` can log in, since organizers and seeded attendees get a random, never-stored password; re-running replaces only the demo organizers' events and their bookings.)**
- **(changed during build:)** CI also builds the Docker image on every push (`image` job), so a broken Dockerfile shows before `main`.
- Environment variables (all in `.env.example`): `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `TRUST_PROXY_HOPS`, `PORT` **(changed during build: plus optional `WEB_DIST_DIR`, set by the Docker image)** **(added after the build: plus optional `BREVO_API_KEY`, `EMAIL_FROM`, `EMAIL_FILE_DIR` and `APP_URL` for email, issue 024, and `EMAIL_CHANGE_DELAY_SECONDS`, issue 028)**. CI-only secrets: Render deploy hook URL, Render API key and service id **(changed during build: plus `NEON_DATABASE_URL` for migrations and the nightly reset)**.

## Testing Decisions

- A good test checks external behaviour through the public interface (HTTP endpoint or module interface), not implementation details, so it survives refactoring. Tests are written first (TDD).
- Real Postgres and Redis everywhere, no database mocks: docker-compose locally, service containers in CI. Tests use a separate test database (schema built by the real migration runner) and Redis database index 1.
- Isolation: `TRUNCATE … RESTART IDENTITY CASCADE` and `FLUSHDB` before each test; test files run one at a time.
- Time: never sleep and never fake Postgres's clock. Put the time in the data (helpers write past `starts_at` or past `revoked_at` directly). JWT expiry uses an injected clock.
- Integration tests (concept proofs):
  - Concurrency: many users book the last seats at once through a connection pool; exactly `total_seats` get 201, the rest 409 `EVENT_FULL`; afterwards `seats_booked` equals the number of active bookings.
  - Booking gate errors (full, cancelled, started, already booked, missing); cancel-and-rebook; double cancel of a booking decrements once.
  - Idempotency: replay returns the original 201; concurrent duplicates create one booking; different body returns 422; missing key returns 400.
  - Auth: sign-up, login, generic login error, refresh rotation, grace-window reuse, reuse after the window revokes the family, logout.
  - Authorization: 401, 403 and 404 cases for every protected route.
  - Event lifecycle: idempotent cancel, edit rules, `SEATS_BELOW_BOOKED`, `details_changed_at` only on time or location change.
  - Pagination: stable pages across inserts, invalid cursor 400, limit cap.
  - Rate limits return 429 with `Retry-After`; fail open when Redis is unavailable.
  - Cache: invalidated on create, edit and cancel; serves Postgres when Redis is down.
  - SSE fan-out: two app instances on one Redis; a booking on one reaches a stream on the other.
  - SPA fallback serves `index.html`; unknown `/v1/*` returns the JSON 404.
  - Migration runner: applies pending files once; a failing file rolls back.
- Unit tests: cursor encode/decode, zod schemas, error mapper (23505, 23514), log redaction, config loader (missing or invalid variable is reported by name, without its value).
- Front end: logic only (path matcher, single-flight refresh, ignore-older-version rule). The UI is checked by hand, as a deliberate scope decision. **(changed after the build: plus Playwright tests of the main flows.)**
- Prior art: none yet (empty repo). The first issues establish the test helpers that later tests reuse.

## Out of Scope

- Paid tickets (Stripe), waitlists, Google login, image uploads, mobile app.
- Admin role and moderation (designed; listed as a next step in the design doc).
- **(The date-range filter's screen was here; added after the build: issue 027.)**
- Optimistic locking for concurrent edits (last write wins).
- **(Password reset and email verification were here; added after the build: issues 025 and 026. So were email notifications: issue 028 emails attendees about a cancelled or moved event, nothing else.)**
- Restoring a cancelled event.
- Monitoring and alerting beyond logs.
- Custom domain.
- Component tests. **(changed after the build: the main flows have end-to-end tests, `e2e/`, run in CI.)**

## Further Notes

- Schedule: 7 build days from Mon 14 Dec 2026, 8 focused hours a day, then 2 review days. Deploy a walking skeleton on day 1. Checkpoint at the end of day 4: if booking isn't solid, cut the cache immediately.
- Cut order if behind: the list cache first, then SSE (fall back to refetching on focus; describe SSE as designed but not built). Tests are never cut.
- The concept core is built hands-on (HITL issues), never AFK: migration runner, refresh rotation, booking gate and concurrency test, idempotency, rate limiter, SSE fan-out, cache. AFK runs only on `ralph/<date>` branches. **(changed during build: at my request, issues 003 onward were built by an agent on the `build-all` branch; `docs/build-log.md` explains each one for review before merging to `main`.)**
- Defaults agreed while writing this PRD: sign-up logs you in; organizers may book their own events; field length limits above; 400 for schema failures and 422 only for idempotency-key reuse; cancelling a booking twice returns 200; the public list includes cancelled events.
- A no-notes mock interview on these decisions happens before building starts. **(changed during build: moved to after the build.)**
