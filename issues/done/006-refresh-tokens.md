## Parent PRD

`docs/prd.md`

## Type

HITL

## What to build

Stay logged in safely. Opaque refresh tokens in an HttpOnly cookie, stored hashed in `refresh_tokens`, rotated on every use and grouped into families, with a 10-second grace window for the previous token and theft detection after it. Logout revokes. The web app restores the session on load and refreshes on 401 with a single in-flight refresh. See PRD "Auth and authorization".

## Acceptance criteria

- [x] Sign-up and login set the refresh cookie: `HttpOnly; Secure; SameSite=Strict; Path=/v1/auth`, 7-day expiry; only the SHA-256 hash is stored
- [x] `POST /v1/auth/refresh` revokes the old token (`rotated`), issues a new one in the same family, and returns `{ accessToken }`
- [x] Reusing a token revoked by rotation less than 10 s ago returns a new access token only (no new refresh token); reuse after that revokes the whole family (`reuse_detected`) and returns 401 (tested by writing `revoked_at` in the past, no sleeping)
- [x] Expired or unknown refresh tokens return 401
- [x] `POST /v1/auth/logout` revokes the token, clears the cookie and returns 204
- [x] Web: on page load the app calls refresh; on a 401 it refreshes once and retries; two simultaneous 401s produce one refresh call (unit tested)
- [x] Logout button in the header

## Blocked by

- Blocked by `issues/005-sign-up-and-log-in.md`

## User stories addressed

- User story 16
- User story 17
- User story 18
- User story 19

## Notes

- Done: migration `0002_create_refresh_tokens.sql`; `refresh-tokens.ts`
  (random 256-bit token, SHA-256 hash); `cookies.ts` (set/clear the cookie,
  hand-written Cookie header parser, no cookie-parser); `transaction.ts`
  (`withTransaction`, reusable for bookings); `refresh` and `logOut` in the
  auth service; `POST /v1/auth/refresh` and `POST /v1/auth/logout`; web
  single-flight refresh, retry-once on 401, session restore on load, Log out
  button.
- Rotation is one conditional `UPDATE … WHERE revoked_at IS NULL AND
  expires_at > now() RETURNING`, inside a transaction, so two simultaneous
  refreshes can't both rotate (concurrency test; checked that it fails
  without the condition).
- Expiry and the 10 s grace window use the database clock (`now()`); tests
  write past timestamps instead of sleeping. Access tokens issued by
  refresh use the injected app clock, like login.
- Reuse of a token revoked by **logout** also triggers family revocation
  (it's "any other reuse" in the PRD). In practice the family has no live
  token left by then, so nothing visible changes.
- Not done here: rate limiting `/v1/auth/refresh` (30/min per IP) is issue
  007. Expired/revoked rows are not deleted yet; the nightly reset (issue
  020) truncates the table.
- If a refresh fails in the middle of using the app (session revoked
  elsewhere), the header still shows the user until the next page load;
  pages will see the 401 from the API. Good enough for v1.
