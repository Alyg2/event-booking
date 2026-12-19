## Parent PRD

`docs/prd.md`

## Type

HITL

## What to build

Users can sign up (email, password, display name) and log in, and the app shows who is logged in. Creates the `users` table, bcrypt hashing with a dummy-hash comparison for unknown emails, 15-minute JWT access tokens signed with `jose` (HS256 pinned), the authentication middleware, `GET /v1/me`, and the `/login` screen with both forms. The access token lives in memory only. Refresh tokens come in the next issue, so a page reload logs you out for now. See PRD "Auth and authorization" and "Deep modules" #2.

## Acceptance criteria

- [ ] `POST /v1/auth/signup` returns 201 `{ user, accessToken }`; email stored lowercased; duplicate email returns 409 `EMAIL_TAKEN`; invalid input returns 400 `VALIDATION_FAILED`
- [ ] `POST /v1/auth/login` returns 200 `{ user, accessToken }`; unknown email and wrong password both return 401 `INVALID_CREDENTIALS`; unknown email still runs `bcrypt.compare` against a dummy hash
- [ ] Access tokens are HS256 with the algorithm pinned on verify; expiry is checked with an injectable clock (unit tested)
- [ ] `GET /v1/me` returns the user with a valid token, 401 without one or with an invalid or expired one
- [ ] Passwords and tokens never appear in logs
- [ ] `/login` screen signs up and logs in; the header shows the display name; the token is kept in memory only
- [ ] Path matcher and `pushState` navigation exist for `/` and `/login`, with real `<a href>` links and back-button support (matcher unit tested)

## Blocked by

- Blocked by `issues/003-migration-runner.md`

## User stories addressed

- User story 12
- User story 13
- User story 14
- User story 15
