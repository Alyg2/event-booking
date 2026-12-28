# To do for Aly

Things only you can do (accounts, real secrets, GitHub settings), plus
decisions I made on my own that you should confirm. Grouped by issue.

## After merging `more-features`: do this first

Read the `more-features` entries at the end of `docs/build-log.md` before you
merge. 025 and 029 changed login, refresh and booking, which you must be able
to explain. After the deploy is live, in this order (your live address is
`https://<your-service>.onrender.com`):

1. **Render logs** say `email is on: Brevo` (024 step 7).
2. **Sign up on the live site** with a real inbox, open the email, confirm, and
   create an event (026). Then try **Forgot password?** (025). Look in spam.
   Until email works, new accounts can't create events. The nightly reset
   deletes this account again.
3. Open `/v1/health/live`, **then** change Render's **Health Check Path** to
   `/v1/health/live` (023 steps 1 and 2).
4. **Then** add the GitHub *variable* `APP_URL` and run the "Keep the site
   awake" workflow once (023 steps 3 and 4). Not before step 3: it would keep
   the Neon database awake and use up its free hours.
5. **On your computer**: add the two lines from 024 step 10 to `.env`, and run
   `npm run migrate -w api` once (four new migrations).
6. Read the "Decisions to confirm" lists of 024 to 029 and tell me what you
   want changed.

## Start here: top priorities

In this order. The details are in the issue sections below.

1. **Review `build-all`** before anything reaches `main`: read
   `docs/build-log.md` issue by issue and answer its explain-back questions.
   CLAUDE.md's rule still holds: a line you can't explain gets rewritten or
   explained before it's merged.
2. **Confirm (or overturn) the decisions** I made on my own: every
   "Decisions to confirm" list below. The short version is the table
   "Decisions that changed during the build" at the end of
   `docs/design.md`; each one is also marked "(changed during build: ...)"
   in `docs/prd.md`. Tell me any you want changed.
3. **Accounts and secrets for the deploy** (issue 004, steps 1 to 6): Neon,
   Upstash, a production `JWT_SECRET`, Render (auto-deploy off, health check
   `/v1/health/live`), and the four GitHub secrets. Do these *before* merging, or
   the `deploy` job on `main` fails.
4. **Merge `build-all` into `main`** through a PR (004 step 7), check the
   live site (004 step 8), then run the nightly reset once by hand and try
   the demo login on the live site (020).
5. **Fill in the live link** in `README.md` and take the **screenshots**
   (021 below).
6. **Hand checks in a browser** listed in 005, 006, 007, 008 and 018, and
   tick the remaining boxes in those issue files (`issues/done/`).
7. **The mock interview** (owed after the build), then tick "I can explain
   every section without notes" in `issues/done/021-readme-and-design-doc.md`.


## 004 Deploy pipeline

Everything in code is ready (Dockerfile, CI `deploy` job, polling script).
These steps need your accounts. Do them in this order, **before** merging to
`main`: until the four GitHub secrets exist, the `deploy` job on `main` fails
(at the migration step, with "DATABASE_URL is not set").

1. **Neon (Postgres).** Sign up at https://neon.tech, create a project
   (Postgres 17, pick the region closest to the Render region you'll use,
   e.g. Frankfurt for both). On the dashboard click **Connect**, turn
   **Connection pooling OFF** (we want the *direct* host, without `-pooler` in
   its name: the migration runner's advisory lock needs a real session), and
   copy the connection string. It must end with `?sslmode=require`. If it also
   has `&channel_binding=require` and the migration later fails with a channel
   binding error, delete that part. Keep it somewhere safe; don't paste it in
   any file in the repo.
2. **Upstash (Redis).** Sign up at https://upstash.com, create a Redis
   database (free, same region). Copy the **`rediss://`** URL (two s's = TLS)
   that includes the password, e.g. `rediss://default:<password>@<host>:6379`.
3. **JWT secret.** In a terminal run
   `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`.
   Use this value only in Render (a different one from your local `.env`).
4. **Render (the app).** Sign up at https://render.com with GitHub. **New →
   Web Service**, pick the `event-booking` repo, then:
   - Language/runtime: **Docker** (it finds the `Dockerfile` at the root).
   - Branch: `main`. Region: same as Neon. Instance type: **Free**.
   - Environment variables: `DATABASE_URL` = the Neon string, `REDIS_URL` =
     the Upstash URL, `JWT_SECRET` = the value from step 3,
     `TRUST_PROXY_HOPS` = `1`. Don't set `PORT` (Render sets it) or
     `WEB_DIST_DIR` (the image sets it).
   - Advanced → **Health Check Path**: `/v1/health/live`, not `/v1/health`
     (see 023 below for why). If the service already runs a version without
     that address, follow the order in 023 instead.
   - Advanced → **Auto-Deploy**: **Off**. Only CI deploys, so migrations
     always run first.
   - Create it. Render does one first deploy right away; that's fine.
5. **Render deploy hook and API key.**
   - In the service: **Settings → Deploy Hook**, copy the URL (it contains a
     secret key; treat it like a password).
   - The service id is in the dashboard URL: `https://dashboard.render.com/web/srv-…`
     → the `srv-…` part.
   - **Account Settings → API Keys → Create API Key**, copy it.
6. **GitHub secrets.** In the repo: **Settings → Secrets and variables →
   Actions → New repository secret**, four times:
   - `NEON_DATABASE_URL` = the Neon string (same as Render's `DATABASE_URL`)
   - `RENDER_DEPLOY_HOOK_URL` = the deploy hook URL
   - `RENDER_API_KEY` = the API key
   - `RENDER_SERVICE_ID` = `srv-…`
7. **Merge to `main`** (via a PR from `build-all`). In the Actions tab, the
   `deploy` job should show the migrations, then "deploy …: build_in_progress"
   lines, then "deploy is live".
8. **Check it:** open `https://<your-service>.onrender.com/` (the footer
   says "All systems normal") and
   `https://<your-service>.onrender.com/v1/health` (200). The first request
   after the service has been idle can take about a minute (free-tier cold
   start). Then tick the remaining boxes in `issues/done/004-deploy-pipeline.md`.

Decisions to confirm:
- `TRUST_PROXY_HOPS=1` for Render: Render's load balancer is the one proxy we
  count; it appends the real client address to `X-Forwarded-For`. If, once
  the rate limiter exists, all requests seem to share one IP (a Render proxy
  address), we'd raise it; that's worth one quick look in the logs after the
  first deploy with rate limiting.
- I added an `image` CI job that builds the Dockerfile on every push, so a
  broken Dockerfile shows up before `main`. Costs about a minute of CI.

## 005 Sign up and log in

1. **Two-minute check in a browser** (UI is checked by hand, per the PRD).
   Run `npm run migrate -w api` once (creates the `users` table in your
   local database), then `npm run dev -w api` and `npm run dev -w web`, open
   http://localhost:5173, click **Log in**, create an account, and check the
   header says "Logged in as <your name>". Reload: you are logged out again
   (expected until issue 006). Try logging in with a wrong password: "Email or
   password is incorrect". Use the browser's back button between `/` and
   `/login`. Then tick the `/login` box in `issues/done/005-sign-up-and-log-in.md`.

Decisions to confirm:
- Passwords: at least 8 characters, at most 72 **bytes** (rejected, not
  truncated). Login also rejects a password over 72 bytes with 400, since it
  can never be a real one.
- Login doesn't check the email's format, only that it's non-empty: a
  malformed email gets the same `INVALID_CREDENTIALS` as an unknown one.
- Signup's 201 includes `Location: /v1/me` (CLAUDE.md asks for a Location
  header on 201).
- The 401 code for a missing, invalid or expired access token is
  `UNAUTHENTICATED` ("Missing or invalid access token").

## 006 Refresh tokens

Nothing needs your accounts. Decisions to confirm:

1. **Sliding 7 days.** Each rotation gives the new token a fresh 7-day
   expiry, so a user who comes back at least once a week stays logged in
   (per device). The alternative is a fixed 7 days from login (copy the
   family's first `expires_at`). I went with sliding, which is what "7
   days" usually means for refresh tokens.
2. **Error code.** `POST /v1/auth/refresh` failures return `401
   UNAUTHENTICATED` with the message "Missing, invalid or expired refresh
   token" (same code as a bad access token; the PRD only says 401).
3. **Safari on localhost.** The cookie is `Secure`; Chrome, Edge and
   Firefox accept that on `http://localhost`, Safari may not. Use one of
   the others for local testing (production is HTTPS, so no problem there).
4. **Try it by hand** (`npm run dev`): log in, reload the page (still
   logged in), click Log out, reload (logged out). In DevTools →
   Application → Cookies you should see `refresh_token` with HttpOnly,
   Secure, SameSite Strict and Path `/v1/auth`.

## 007 Rate limiter on auth

Nothing needs your accounts. Decisions to confirm:

1. **A successful login resets the email's failure count.** 4 wrong
   passwords, then the right one, and the counter is back at 0. The
   alternative (successes just don't add to it) means the real user could
   log in, then mistype twice and be throttled for the rest of the window.
   The cost: an attacker guessing *your* password gets 5 fresh guesses each
   time you log in yourself, which at most a few times a window is noise.
2. **Count first, refund on success.** The per-email attempt is counted
   before bcrypt runs, so simultaneous guesses can't race past the limit.
3. **Anyone can throttle one email for up to 15 minutes** by sending 5 wrong
   passwords for it. That's the accepted cost of a per-email limit
   (throttle, not lock): it ends with the window and the user can use
   another device's existing session meanwhile. No change needed unless you
   disagree.
4. **Try it by hand** (`npm run dev`): log in with a wrong password 6 times;
   the 6th says "Too many requests, try again later". Then
   `docker compose stop redis`, try again: you get 401s (fail open) and one
   `rate limiter failing open` warning per minute in the API log.
   `docker compose start redis` afterwards.

## 008 Create and view event

Nothing needs your accounts. Decisions to confirm:

1. **Malformed event ids are 400, not 404.** `GET /v1/events/abc` (or `0`, or
   `99999999999`, too big for the id column) returns `400 VALIDATION_FAILED`,
   like every other schema failure; an unknown valid id is
   `404 EVENT_NOT_FOUND`. The web page shows "Event not found" for both. The
   alternative is 404 for both ("no such event"); say if you prefer it.
2. **The event includes `organizer: { id, displayName }`** so the page can
   say who organizes it. Never the email.
3. **The list indexes were created now**, in `0003_create_events.sql`,
   instead of in issues 009 and 010.
4. **`description` is trimmed** like title and location.
5. **Try it by hand** (`npm run dev`): log in, click **My events**, create an
   event, and you land on its page with the time in your timezone. Open
   `/events/999` for the not-found page. To see the badge:
   `docker compose exec postgres psql -U event_booking event_booking -c "UPDATE events SET status='cancelled', cancelled_at=now() WHERE id=1"`
   (a by-hand change to *data* for a demo; schema changes still only go
   through migrations).

## 009 Public event list

Nothing only you can do. Decisions to confirm:

1. **How `from` / `to` combine with "upcoming".** With neither, the list is
   upcoming events (`starts_at > now()`, the database's clock). If either
   is given, the range *replaces* upcoming: `from` is inclusive, `to` is
   exclusive, and either can be left open, so `?to=2027-01-01T00:00:00Z`
   alone also returns past events. `from` must be before `to` (else 400).
   The alternative was "upcoming AND the range"; say if you prefer it.
2. **Cursor scope check.** A cursor carries the filter that made it
   (`["events", from, to]`); using it with another filter is 400
   `INVALID_CURSOR` (PRD: "a cursor is valid only for the list and filter
   that produced it"). `from` is compared as the exact string sent, so the
   same instant written two ways (`...+01:00` vs `...Z`) counts as a
   different filter. Clients just echo the cursor with the same query, so
   this shouldn't matter in practice.
3. **Health status kept on the page.** The event list replaced the
   placeholder, but the API's health is still shown (now in the footer, "All
   systems normal"), because step 8 of the 004 checklist above uses it.

To try it locally (with `npm run dev -w api` running):
`curl -s 'localhost:3000/v1/events?limit=2'`, then repeat with
`&cursor=<nextCursor>`.

## 010 My events and cancel event

Nothing to set up. Decisions to confirm (say if you want any changed):

1. **My events order stays exactly the PRD's `(starts_at DESC, id)`**, id
   ascending as tiebreaker. The keyset condition is written out
   (`starts_at <= x AND (starts_at < x OR id > y)`) because a row comparison
   needs one direction for all columns. That fits the existing 0003 index
   `(organizer_id, starts_at DESC, id)`, so no new migration. The other
   option was `(starts_at DESC, id DESC)` plus a migration flipping the
   index; not needed.
2. **Cancel's check order when nothing was updated**: 404 unknown, 403
   `FORBIDDEN` not the owner, 200 already cancelled (no version bump), 409
   `EVENT_STARTED`. A stranger gets 403 even on an already-cancelled event.
   A cancelled event whose start time has since passed still returns 200.
3. **The 403 code is `FORBIDDEN`** (first use; 011 and 016 should reuse it).

To try it (with `npm run dev -w api` running and a token from login):
`curl -s localhost:3000/v1/me/events -H "Authorization: Bearer <token>"` and
`curl -s -X POST localhost:3000/v1/events/1/cancel -H "Authorization: Bearer <token>"`
(run the second one twice: same answer). Or open /my-events in the browser.

## 011 Edit event

Nothing for you to set up. Two decisions to confirm:

1. **Unknown fields in the edit body are a 400** (`{"seatsBooked": 0}` or
   `{"title":"x","status":"cancelled"}` → `400 VALIDATION_FAILED`). Create
   still silently drops unknown fields (issue 008). For an edit, silently
   ignoring `status` would make a client think it changed something; say if
   you'd rather both behave the same.
2. **An edit that changes nothing still counts as an edit**: sending the
   same title again returns 200 and bumps `version` (the issue says "every
   edit bumps version"). `detailsChangedAt` is stricter: it only moves when
   `startsAt` or `location` actually differ from the stored value.

## 012 Book a seat

Nothing for you to set up (the new migration runs with `npm run migrate`).
Decisions to confirm:

1. **Full event + you already hold a seat = `409 ALREADY_BOOKED`**, not
   `EVENT_FULL`. The PRD's order (seat UPDATE first, then INSERT) would
   otherwise tell someone who booked the last seat and clicks again that
   the event is full, as if they had no seat. Only the error lookup after a
   failed UPDATE changed; the gate itself is exactly the PRD's.
2. **No body on `POST /v1/events/:id/bookings`.** The user comes from the
   token and the event from the path. Issue 013 hashes the request for
   `IDEMPOTENCY_KEY_REUSED`; with no body, the event id is what gets hashed.
3. **"Do I hold a booking for this event?" is left to issue 014** (it needs
   it for the "Cancel booking" button). Two small options, pick one there:
   (a) `GET /v1/events/:id/bookings/mine` returning your active booking or
   `404 BOOKING_NOT_FOUND`; (b) an `eventId` filter on `GET /v1/me/bookings`
   (issue 015). (a) is the simplest and reuses the `bookings_one_active`
   index; neither is in the PRD's API table yet.
4. `useTestApp` gained a `poolMax` option (the concurrency test uses 20
   connections), and `createUser` was fixed to give each concurrent call
   its own email (it read the shared counter after an `await`).

## 013 Idempotency keys

Nothing for you to set up (migration `0005_create_idempotency_keys.sql` runs
with `npm run migrate`). Decisions to confirm:

1. **The booking POST still takes no body.** A body with any field is
   `400 VALIDATION_FAILED` (not silently ignored). So "same key, different
   body = 422" in practice means the same key reused for a *different
   event*. The fingerprint is SHA-256 of `POST /v1/events/:id/bookings` +
   the parsed body, so it would cover a field if one is added later. If
   you'd rather accept and ignore a body, say so.
2. **Key format: 1 to 255 visible ASCII characters** (no spaces).
   Missing or empty = `400 IDEMPOTENCY_KEY_REQUIRED`; too long or invalid
   characters = `400 VALIDATION_FAILED` (no new error code).
3. **401 before 400**: the token is checked before the key, because keys
   belong to a user.
4. **A replay returns the stored 201 exactly**, even if the booking was
   cancelled since (the issue's rule). There is no "this is a replay"
   response header (Stripe sends `Idempotent-Replayed: true`); not in the
   PRD, so not added. Easy to add if you want it for the demo.
5. **Web retry rule**: a new key per click, but if the last click for the
   same event ended in a network error or a 5xx (outcome unknown), the next
   click reuses that key. There is no automatic retry loop.
6. **Expired keys are only removed lazily** (when the same user reuses the
   same key after 24 h) plus the nightly reset. Fine for the demo; a real
   service would add a periodic `DELETE ... WHERE created_at < now() -
   interval '24 hours'` (and an index on `created_at`).

## 014 Cancel booking and rebook

Nothing for you to set up (no migration). Decisions to confirm:

1. **"Do I hold a booking?" = `GET /v1/events/:id/bookings/mine`**, option
   (a) from 012, but answering `200 { "booking": null }` when you hold none
   instead of a 404. "No booking" is a normal answer, and a 404 would be
   confused with "no such event" (which stays `404 EVENT_NOT_FOUND`). It's
   a separate authenticated endpoint so the public `GET /v1/events/:id`
   carries no per-user data (safe to cache later). Not in the PRD's API
   table yet: add it there if you agree.
2. **Already cancelled wins over the event's state.** Cancelling a booking
   that is already cancelled is `200`, even if the event has since started
   or been cancelled. Only an *active* booking gets `409 EVENT_STARTED` /
   `409 EVENT_CANCELLED`.
3. **Cancel locks the event row first**, then changes the booking, the same
   order as booking. The opposite order really deadlocks (Postgres
   `deadlock detected`, seen when I removed the lock) when you cancel and
   rebook the same event at the same moment.
4. **Confirm dialog**: the web page uses the browser's `window.confirm`
   ("Cancel your booking? Your seat may go to someone else."). Simple, no
   extra UI; say if you'd rather have an inline "Are you sure?" button.
5. No component test for the page (that would need @testing-library/react,
   not on the approved list); the decision logic is in `bookingAction`,
   which is unit-tested.

## 015 My bookings page

Nothing to set up. Decisions to confirm (say if you want any changed):

1. **Item shape**: booking fields at the top level (`id` is the booking id),
   the event summary nested under `event`, plus `eventCancelled` and
   `detailsChanged`. The other option was `{ booking: {...}, event: {...} }`;
   flat is simpler for the client (Load more de-duplicates by `item.id`).
2. **Past tab tiebreak is booking id ascending** (`starts_at DESC, b.id ASC`),
   the same reading of the PRD as My events in 010.
3. **No new index.** The sort column (`events.starts_at`) is in another
   table, so no index on `bookings` can return rows in order; Postgres
   finds the user's rows with `bookings_user_id_idx` and sorts them. Fine
   for one person's bookings. At 100x, copy `starts_at` onto `bookings`
   (kept in step by the event edit) and index `(user_id, starts_at, id)`.
4. **A cancelled booking shows a "Booking cancelled" badge** (the
   acceptance criteria only name "Event cancelled" and "Updated"; the
   coordinator's brief asked for the booking's cancelled status to show).

To try it: book something, then
`curl -s "localhost:3000/v1/me/bookings?when=upcoming" -H "Authorization: Bearer <token>"`,
or log in and open /my-bookings.

## 016 Attendee list

Nothing to set up. Decisions to confirm (say if you want any changed):

1. **Cancelled (and past) events keep their attendee list.** Cancelling an
   event leaves bookings active, and the organizer may need to contact
   those people, so `GET /v1/events/:id/attendees` still answers 200 for
   them.
2. **Item shape** is `{ bookingId, displayName, email, bookedAt }`: no user
   id and no status (the list is active bookings only).
3. **Checks run in this order:** 401 (token), 404 (event), 403 (not the
   organizer), then 400 for a bad query or cursor. So a non-organizer with
   a garbage cursor gets 403, not 400.
4. **The UI loads attendees on click** ("Show attendees" per event), not
   for every event when /my-events opens.

To try it: create an event, book it as another user, then
`curl -s localhost:3000/v1/events/<id>/attendees -H "Authorization: Bearer <organizer token>"`,
or open /my-events and click "Show attendees".

## 017 Rate limit booking and event creation

Nothing to set up. Decisions to confirm (say if you want any changed):

1. **Every authenticated request counts**, whatever the outcome: 400s,
   409s (e.g. ALREADY_BOOKED) and idempotent replays with the same
   `Idempotency-Key`. Requests without a valid token are a 401 and don't
   count (the limit is keyed by user id, so it runs after the token check).
2. **The web app rewrites every `RATE_LIMITED` message** in the fetch
   wrapper ("Too many requests, try again in 40 seconds.", or "in N
   minutes" over a minute), so login screens show it too, not only Book
   and the create-event form.
3. **One existing test changed**: "cancel and rebook at the same moment"
   (api/src/bookings/cancel.test.ts) moves the app clock one minute per
   round so its 20 booking requests don't hit the new limit. Its
   assertions are the same.

## 018 Live seat count (SSE)

Nothing to set up: it uses the same `REDIS_URL` (a second connection for
SUBSCRIBE; Upstash's free plan allows plenty). Decisions to confirm:

1. **What publishes:** a successful booking, a cancelled booking, a
   cancelled event and an edit. Nothing for a refused or rolled-back
   booking, an idempotent replay, a repeat cancel or a refused edit (they
   change nothing).
2. **Live messages extend the PRD's contract.** The PRD's endpoint table
   says `{ eventId, version, seatsLeft, status }`, but user story 7 says the
   page updates live when the time or location changes. So every message
   now also carries `title`, `location` and `startsAt` (absolute values, same
   version rule). The description is not sent (it can be long and goes to
   every watcher); it shows on the next fetch. To confirm: update the PRD's
   API table (`docs/prd.md`, `GET /events/:id/stream` row) to
   `{ eventId, version, seatsLeft, status, title, location, startsAt }`, or
   tell me to drop `title` if you want only story 7's time and place.
3. **No limit on open streams per IP.** Each stream costs one socket and a
   small timer; someone could open thousands. Not in the PRD, so not built.
   If you want it: a per-IP cap in `live.ts` (e.g. 20 open streams) answering
   `429`. Say if you'd like it as a follow-up issue.
4. **Check after deploying:** on Render, open an event page, leave it for 2
   minutes, then book from another browser. The count should still update
   (proves the 25 s `: ping` keeps Render's proxy from closing the stream).
   Or: `curl -N https://<your-app>.onrender.com/v1/events/1/stream` and see
   `: ping` every 25 s.

## 019 Event list cache

Nothing you have to do (it uses the Redis you already have). Decisions to
confirm:

1. **Cursor scope now uses the canonical from / to.** A list cursor made with
   `from=2030-01-01T01:00:00+01:00` is accepted with `from=2030-01-01T00:00:00Z`
   (same instant) and vice versa. Needed so a cached page's `nextCursor` works
   for every reader that shares the key.
2. **Invalidate is awaited** before create / edit / cancel respond, so the
   organizer's very next list request shows their change. During a Redis
   outage that adds at most the 1 s command timeout (usually nothing, as the
   offline queue is off and commands fail at once).
3. **No stampede protection and no key cap.** On a miss every concurrent
   reader queries Postgres; anyone can create extra cache entries with
   different (valid) filters or cursors, each living 30 s. Fine at portfolio
   scale; on Upstash's free tier watch memory if the list is ever hammered.

## 020 Demo seed and nightly reset

No new secret: the workflow uses `NEON_DATABASE_URL` from issue 004.

1. **After merging to `main`, run it once by hand:** GitHub → **Actions** →
   **Nightly demo reset** → **Run workflow** (branch `main`). Both steps
   should be green, then the live site shows the 8 demo events. Scheduled
   workflows only run from the default branch, so nothing happens at 03:00
   until this file is on `main`. (GitHub also turns off schedules in a repo
   with no activity for 60 days; re-enable it in the Actions tab if so.)
2. **Log in on the live site** as `demo@example.com` / `demo-password` and
   book a seat, to check the published login works.

Decisions to confirm:

1. **The demo password `demo-password` is public by design**, in the README
   and in `api/src/seed.ts`. It is not a secret and isn't in `.env`.
2. **Only the demo attendee can log in.** The two organizers and the 8
   seeded attendees get a random password that is never stored or printed,
   so visitors can't edit or cancel the demo events for everyone. If you'd
   like a published organizer login too (to show "My events" and the
   attendee list), it's a one-line change, at the cost of visitors being
   able to cancel the demo events until the next reset.
3. **Same concurrency group as the deploy (`deploy-main`).** A reset never
   runs while a deploy is migrating, and vice versa. Side effect: GitHub
   keeps at most one *waiting* run per group, so if a deploy is running at
   03:00 and another push to `main` arrives while the reset waits, the
   waiting reset is replaced and that night is skipped. Rare; run it by hand
   if it happens.
4. **The Redis list cache is not cleared by the reset**, so for up to 30 s
   after 03:00 UTC the home page can still list yesterday's events (opening
   one gives "not found"). Clearing it would need `REDIS_URL` as a new
   GitHub secret. Say if you want that.
5. **`npm run seed` on top of existing data** replaces only the demo
   organizers' events (and everyone's bookings of them). Bookings the demo
   attendee made on other users' events stay. Stored idempotent answers that
   point at a deleted demo booking are deleted too.

## 021 README and design doc

Docs only; no code changed. What's left is yours:

1. **Fill in the live link.** After the first successful deploy (004), open
   `README.md` and replace `https://<app>.onrender.com` (near the top, the
   "Live demo" line) with your Render URL, e.g.
   `https://event-booking-xxxx.onrender.com`. Check it opens the site.
2. **Take the five screenshots.** The README already links to these files;
   they show as broken images until you add them. Use your local copy, so no
   real people's data appears (or the live site right after the nightly
   reset).
   1. Start everything: `docker compose up -d --wait`,
      `npm run migrate -w api`, `npm run reset-demo -w api` (this empties
      your local data and seeds the demo; use `npm run seed -w api` instead
      to keep your data), then `npm run dev -w api` and `npm run dev -w web`.
   2. Use a browser window about 1280 x 800. Capture with Windows'
      Snipping Tool (`Win+Shift+S`, window mode) or Chrome DevTools
      (`Ctrl+Shift+P` → "Capture screenshot"). Save as PNG in
      `docs/screenshots/` (create the folder) with exactly these names:
   3. `event-list.png`: http://localhost:5173/ logged out, showing the demo
      banner, several events and **Load more** if visible.
   4. `login.png`: http://localhost:5173/login (both the Log in and Sign up
      forms). Leave the fields empty, or type a `@example.com` address.
   5. `event-page.png`: log in as `demo@example.com` / `demo-password`, open
      the event with 1 seat left from the list. Ideally book it, so the
      page shows "Cancel booking" and 0 seats left. (To show the live
      count, open the same event in a second window first, then book in
      the first: the second updates by itself.)
   6. `my-bookings.png`: still as the demo user, book one more event, then
      open **My bookings** (Upcoming tab).
   7. `my-events.png`: the demo organizers can't log in, so sign up a new
      local account (e.g. `organizer@example.com`), create two events on
      **My events**, log out, book one as the demo user, log back in as the
      organizer, open **My events** and click **Show attendees** on it.
   8. Check each image shows no real email or password, then commit:
      `git add docs/screenshots && git commit -m "docs: screenshots"`.
3. **Read `docs/design.md` and the new README top to bottom.** Especially the
   "What I'd change at 100x users" and "Decisions that changed during the
   build" sections, and the PRD edits marked "(changed during build: ...)".
   Say if any change of the PRD should be undone instead.
4. **"I can explain every section without notes"** in
   `issues/done/021-readme-and-design-doc.md` is yours to tick, after the mock
   interview. The build log's 021 entry has a 2-minute explanation script and
   the 10 most likely interview questions to practise with.
5. Issue 022 (nginx in front of two API instances) added its README section,
   "Load-balanced demo", after "Tests and type checks" (see 022 below).

## 022 Local load balancer

Nothing needs an account or a secret beyond the `JWT_SECRET` already in your
`.env`. To try it yourself:

1. `docker compose --profile lb up -d --build --wait`, then
   `npm run demo:lb`. Open http://localhost:8080 and reload a few times:
   the health line at the bottom says "Served by: api-1", then "api-2".
2. Stop only the demo containers when done:
   `docker compose --profile lb stop nginx api-1 api-2` then
   `docker compose --profile lb rm -f nginx api-1 api-2 migrate`
   (not `down`, which also removes the Postgres and Redis containers).

Decisions to confirm:

- The demo instances use your dev database and Redis db 0 (same as
  `npm run dev`), so each run adds one "LB demo ..." event and the
  `lb-demo@example.com` user to your dev data. Alternative: a separate
  database for the demo (needs an extra create-database step).
- Part 3 shows the shared counter with the per-email failure limit (6th
  wrong password = 429) rather than 21 logins against the per-IP limit, so
  it can be re-run at once without locking your IP out of login for a
  minute.
- `GET /v1/health` now includes `instance`, also in production (Render's
  container id there unless you set `INSTANCE_ID`). It reveals only an
  opaque container id; say if you'd rather hide it in production.

## 023 Keep-alive

Do these in this order, **after** `more-features` is merged and the deploy is
live. The order matters: Render would see a 404 and treat the server as
broken if you changed the path before the new version is running.

1. Open `https://<your-service>.onrender.com/v1/health/live`. It should show
   `{"status":"ok", ...}`.
2. **Render → your service → Settings → Health Check Path**: change
   `/v1/health` to `/v1/health/live` and save.
3. **GitHub → the repo → Settings → Secrets and variables → Actions →
   Variables tab → New repository variable**: name `APP_URL`, value
   `https://<your-service>.onrender.com`. A *variable*, not a secret: the
   address is public.
4. **Actions tab → Keep the site awake → Run workflow** (on `main`). The log
   should end with "The site is awake."

Why both settings matter: `APP_URL` keeps Render awake. The health check path
lets the Neon database sleep. Render polls that path every few seconds, and
`/v1/health` queries Neon, so setting only `APP_URL` would keep Neon awake all
month (about 182 CU-hours against 100 free) and Neon would suspend the
database part-way through.

Good to know:

- Render's 750 free hours cover one always-on service. A second free service
  in the same Render workspace shares those hours, and both would stop when
  they run out.
- GitHub Actions minutes are free without limit only for a **public**
  repository. In a private one each run counts as a whole minute, about 4,400 a month
  against 2,000 free, so don't set `APP_URL` while the repo is private.
- If GitHub emails that the schedule was disabled (60 days without activity in
  the repo), press **Enable workflow** in the Actions tab.
- To stop it, delete the `APP_URL` variable.

## 024 Sending email

**Steps 1 to 6 are done (28 Dec 2026):** the sender is verified, the IP
blocking is off, and the three variables are saved in Render. They take effect
with the next deploy, i.e. when `more-features` is merged. What's left: steps
7 to 9 after that deploy, and step 10 on your computer. The done steps stay
here in case you ever have to repeat them.

**In Brevo** (done)

1. ✅ **Sign up** at https://www.brevo.com, on the **Free** plan (300 emails a
   day). Confirm your address with the email they send. They may ask for a
   name, a postal address or a phone number, and may review a new account
   before it can send.
2. ✅ **Add the sender.** Open the account menu (top right) → **Settings** →
   **Senders** (it may be called "Senders, domains & dedicated IPs") → **Add a
   sender**. Name: `Event booking`. Email: `<an address you can read>`. People
   who get our emails may see it, so use one you don't mind showing.
3. ✅ **Verify it**: Brevo emails a code to that address; type it in. The sender
   should then show as **verified**. If you signed up with the same address, it
   may already be there and verified. Ignore any suggestion to "authenticate a
   domain": that needs a domain you own.
4. ✅ **Create the API key.** Account menu → **Settings** → **SMTP & API** →
   **API keys** → **Generate a new API key**, name it `event-booking`. Copy it
   now, because it's shown only once. Take the *API key*, not the *SMTP key*:
   they are different and the SMTP one won't work here.
5. ✅ **Turn off the blocking of unknown IP addresses.** Account menu →
   **Settings** → **Security** → **Authorized IPs** → deactivate the blocking
   for API keys. Why: Brevo can refuse calls from addresses it hasn't seen,
   and a free Render server has no fixed outgoing address, so email would work
   one day and fail the next. The cost: anyone who steals the key can use it
   from anywhere, so keep it only in Render.

**In Render** (done; not GitHub: only the running server sends email)

6. ✅ Your service → **Environment** → add these three together, then save and let
   Render deploy. Together, because the server refuses to start with a key but
   no `EMAIL_FROM` or `APP_URL` (the old version keeps running if that
   happens).
   - `BREVO_API_KEY` = the key from step 4
   - `EMAIL_FROM` = the address you verified in step 2, exactly
   - `APP_URL` = `https://<your-service>.onrender.com`

   Don't set `EMAIL_FILE_DIR` there. This `APP_URL` has the same value as the
   GitHub variable from 023, but GitHub and Render don't share settings, so it
   has to be in both.

**Check it works** (after the deploy)

7. Render → **Logs**: at startup it should say `email is on: Brevo`. If it says
   `email is off`, the key isn't set.
8. On the live site use **Forgot password?** (issue 025) with an account whose
   address is a real inbox of yours. The demo account never gets email: its
   address is at `example.com`, which nobody owns, so we skip it.
9. Nothing arrived? Look in **spam** first. Then look for `Email not sent` in
   Render's logs:
   - `Brevo answered 401`: wrong key, or the IP blocking of step 5 is still on.
   - `Brevo answered 400`: probably `EMAIL_FROM` isn't the verified sender.
   - `Brevo answered 403`: probably the account isn't allowed to send yet;
     look for a message in Brevo.
   - `could not reach Brevo`: a network problem or a timeout; try again.

   No such line? Then Brevo accepted it: open **Transactional** → **Logs** in
   Brevo to see what happened next.

**What to expect**

- Mail may land in **spam**, and if your sender is a gmail.com, hotmail.com or
  similar address, Brevo may replace the From address with one of its own.
  Mailbox providers want proof that the sender owns the domain, and you can't
  prove that for gmail.com. Only owning a domain fixes it.
- Check that a link in a received email starts with your own site's address.
  If it goes through another address first, Brevo's **click tracking** is
  rewriting it. Look for a tracking setting for transactional emails and turn
  it off: reset links are private.
- If the key ever leaks (e.g. pasted in a chat), delete it in Brevo and create
  a new one.

**On your computer**

10. Add these two lines to your own `.env`. Emails then become text files in
    `api/.emails/` instead of being sent. Without them the app still runs, with
    email off.

    ```
    APP_URL=http://localhost:5173
    EMAIL_FILE_DIR=.emails
    ```

Decisions to confirm:

- Only links to our own site are clickable in the HTML part. A web address
  typed into an event title stays plain text, so a stranger can't get us to
  send their link as ours. (Some mail apps make any address clickable by
  themselves; we can't stop that.)
- Setting both `BREVO_API_KEY` and `EMAIL_FILE_DIR` stops the server at
  startup, because only one can be meant.

## 025 Forgot password

Nothing to set up beyond 024. On the live site, **until Brevo is set up, the
page says a link is on its way but nothing is sent**.

1. **Try it** (`npm run migrate -w api` first, for the new table): log in page →
   **Forgot password?**, then open the newest file in `api/.emails/`. On the
   live site, after 024, use an account with a real inbox.

Decisions to confirm:

- After a reset, that email's failed-login count is cleared. Otherwise someone
  who typed five wrong passwords would be refused the new one for up to 15
  minutes.
- Logging in and refreshing now briefly lock the user's row, so that a reset
  can't miss a session that starts at the same moment. This touches your login
  and refresh code (`api/src/auth/service.ts`): read those comments first.
- The email doesn't greet people by display name: whoever signed up chose that
  name, and could use someone else's address to send them their own text.
- An access token handed out before the reset works for up to 15 more minutes.

## 026 Email verification

Nothing to set up beyond 024. From this version on, **a new account can create
events only after opening the link in its email**, so do the checks of 024
(steps 7 to 9) soon after the deploy.

1. **On your computer**: `npm run migrate -w api` (new column), and make sure
   step 10 of 024 is done. Without `EMAIL_FILE_DIR` there is no link to open,
   so an account you sign up locally can't create events. Accounts you already
   have keep working.
2. **On the live site**: sign up with a real inbox of yours, check the banner,
   open the email, press the button, and create an event.

Decisions to confirm:

- **Unconfirmed users can do everything except create events.** The reasons
  are in `docs/design.md`, "Confirming an email address". The stricter
  alternative (no login before confirming) would put an inbox between a
  visitor and their first booking.
- The demo account `demo@example.com` counts as confirmed, so visitors can
  still try creating events with it.
- `POST /v1/auth/verify-email` is limited to 20 an hour per IP, like the reset.
- `npm run demo:lb` confirms its own demo user directly in your local
  database, because it runs without email.

## 027 Search and filter

Nothing to set up.

Decisions to confirm:

- A search takes at most 10 words (and 100 characters).
- After a search the page scrolls the form to the top of the window and moves
  the focus to the heading above it. This closes a phone's keyboard, and tells
  screen readers where they are.
- Search isn't rate-limited. If the live site ever gets hammered, that is the
  first thing to add.

## 028 Emails to attendees

Nothing to set up beyond 024.

1. **On your computer**: `npm run migrate -w api` (new table `email_outbox`).
   Then book an event with a second, confirmed account, move the event, wait a
   minute and open the newest file in `api/.emails/`.
2. **On the live site**, after the deploy: the same with a real inbox of yours
   as the attendee. The demo account never gets email.

Decisions to confirm:

- **An attendee who hasn't confirmed their address gets no email** when an event
  changes. The banner now says so. Writing to an unconfirmed address could reach
  a stranger who never signed up.
- A failed email is tried again for about 31 hours, because Brevo's 300 a day
  may be used up. Above roughly 600 attendees some people would never get
  theirs. Brevo's documentation didn't tell me what its API answers above the
  limit; I assume a refusal, and any refusal is tried again.
- Sent rows are deleted, so there's no history of who was emailed; Brevo's own
  log has it.
- An organizer who edits again within the minute starts that minute anew.

## 029 Account page

Nothing to set up.

1. **On your computer**: `npm run migrate -w api` (new column
   `users.deleted_at`). Then sign up with a throwaway address, click your name in
   the header, and try all three forms.
2. **On the live site**, after the deploy: log in as the demo account and open
   `/account`. It should explain why there are no forms.

Decisions to confirm:

- The endpoint for a new password is `POST /v1/auth/change-password`, not
  `/v1/me/password` as the issue suggested. The refresh cookie is only sent to
  `/v1/auth`, and it says which session to keep.
- Bookings of an upcoming event that was already cancelled are cancelled too when
  you delete your account. Only what has started counts as history.
- An organizer sees a deleted attendee as "Deleted user" without an address
  (`email: null` in the API).
