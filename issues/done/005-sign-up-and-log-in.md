## Parent PRD

`docs/prd.md`

## Type

HITL

## What to build

Users can sign up (email, password, display name) and log in, and the app shows who is logged in. Creates the `users` table, bcrypt hashing with a dummy-hash comparison for unknown emails, 15-minute JWT access tokens signed with `jose` (HS256 pinned), the authentication middleware, `GET /v1/me`, and the `/login` screen with both forms. The access token lives in memory only. Refresh tokens come in the next issue, so a page reload logs you out for now. See PRD "Auth and authorization" and "Deep modules" #2.

## Acceptance criteria

- [x] `POST /v1/auth/signup` returns 201 `{ user, accessToken }`; email stored lowercased; duplicate email returns 409 `EMAIL_TAKEN`; invalid input returns 400 `VALIDATION_FAILED`
- [x] `POST /v1/auth/login` returns 200 `{ user, accessToken }`; unknown email and wrong password both return 401 `INVALID_CREDENTIALS`; unknown email still runs `bcrypt.compare` against a dummy hash
- [x] Access tokens are HS256 with the algorithm pinned on verify; expiry is checked with an injectable clock (unit tested)
- [x] `GET /v1/me` returns the user with a valid token, 401 without one or with an invalid or expired one
- [x] Passwords and tokens never appear in logs
- [ ] `/login` screen signs up and logs in; the header shows the display name; the token is kept in memory only
- [x] Path matcher and `pushState` navigation exist for `/` and `/login`, with real `<a href>` links and back-button support (matcher unit tested)

## Blocked by

- Blocked by `issues/003-migration-runner.md`

## User stories addressed

- User story 12
- User story 13
- User story 14
- User story 15

## Notes

- Done: migration `0001_create_users.sql`; auth service (`api/src/auth/`),
  `requireAuth` middleware, the three endpoints, zod `parse` helper
  (`api/src/validation.ts`), `isUniqueViolation` (`api/src/pg-errors.ts`),
  shared test helper `useTestApp()` / `createUser()` in
  `api/src/testing/app.ts`; web router, `Link`, API client, auth calls,
  `/login` screen and header.
- The `/login` box is left unticked only because the screen was not clicked
  through in a real browser (the PRD checks UI by hand). The API was
  smoke-tested end to end with curl against the built app (signup 201, login,
  `/v1/me` 200, `/login` served). See `docs/todo-for-aly.md`.
- Decisions: passwords 8 characters to 72 bytes (over 72 is rejected, not
  truncated); login rejects a >72-byte password with 400 (it can never be a
  real password); login does not check the email's format (any odd email is
  just `INVALID_CREDENTIALS`); signup's 201 carries `Location: /v1/me`.
- Not in this issue: refresh cookie, logout, rate limits (issues 006, 007).
