## Parent PRD

`docs/prd.md`

## Type

HITL

## What to build

Stay logged in safely. Opaque refresh tokens in an HttpOnly cookie, stored hashed in `refresh_tokens`, rotated on every use and grouped into families, with a 10-second grace window for the previous token and theft detection after it. Logout revokes. The web app restores the session on load and refreshes on 401 with a single in-flight refresh. See PRD "Auth and authorization".

## Acceptance criteria

- [ ] Sign-up and login set the refresh cookie: `HttpOnly; Secure; SameSite=Strict; Path=/v1/auth`, 7-day expiry; only the SHA-256 hash is stored
- [ ] `POST /v1/auth/refresh` revokes the old token (`rotated`), issues a new one in the same family, and returns `{ accessToken }`
- [ ] Reusing a token revoked by rotation less than 10 s ago returns a new access token only (no new refresh token); reuse after that revokes the whole family (`reuse_detected`) and returns 401 (tested by writing `revoked_at` in the past, no sleeping)
- [ ] Expired or unknown refresh tokens return 401
- [ ] `POST /v1/auth/logout` revokes the token, clears the cookie and returns 204
- [ ] Web: on page load the app calls refresh; on a 401 it refreshes once and retries; two simultaneous 401s produce one refresh call (unit tested)
- [ ] Logout button in the header

## Blocked by

- Blocked by `issues/005-sign-up-and-log-in.md`

## User stories addressed

- User story 16
- User story 17
- User story 18
- User story 19
