## Parent PRD

`docs/prd.md`

## Type

AFK (HITL by the PRD's rule for auth; built by an agent at Aly's explicit request, 28 Dec 2026)

## What to build

"Forgot password?" on the login form → `/forgot-password` (enter email) → an email with a link → `/reset-password` (choose a new password) → log in.

- `POST /v1/auth/forgot-password` `{ email }` → always 202 with the same body.
- `POST /v1/auth/reset-password` `{ token, password }` → 204, or 400 `INVALID_RESET_TOKEN` for unknown, expired and used alike.

## Decisions

- Token: 256 random bits, stored only as SHA-256, 30 minutes, single use. One table, `email_tokens`, with a `purpose` (`password_reset`, `email_verification`), because issue 026 needs the same thing. Asking again makes older reset tokens for that user useless.
- Single use is one conditional `UPDATE ... WHERE used_at IS NULL AND expires_at > now() RETURNING`, in the same transaction as the password change, so two requests with one link can't both win (concurrency test).
- Same response *and same timing* whether or not the email exists: answer first, then look up and send in the background. Background errors are logged without the address or token. Rate limits count unknown emails too, so a 429 reveals nothing.
- Rate limits: per IP 10/hour and per email 3/hour (hashed key) for asking; per IP 20/hour for resetting.
- The link carries the token after `#`: browsers never send that part to a server, so it can't land in access logs or a Referer header. The page takes it out of the address bar.
- Resetting revokes every refresh token of the user (new `revoked_reason`), because the reason for a reset may be a stolen password. Access tokens already issued live up to 15 more minutes: the known cost of stateless tokens.
- The new password follows the sign-up rules (length, bytes, common list), using one shared schema. The strength hint is reused. Resetting doesn't log you in.
- The published demo account can't be reset (its address is a reserved domain, so no mail is sent). `demo@example.com` must keep working for everybody.

## Acceptance criteria

- [x] Migration, backward compatible with running code
- [x] API tests: happy path, unknown email identical response, expired, used, superseded, two at once, common password refused without burning the token, sessions revoked, rate limits, no token in the logs, only the hash stored
- [x] Screens with friendly text, including a link with a missing/expired token that offers a new one
- [x] Playwright: the whole journey, reading the email from the folder sender; and an already-used link
- [x] README, PRD and design doc updated

## Blocked by

- `issues/024-email-module.md`

## User stories addressed

New: "As a user who forgot my password, I want a reset link by email, so that I can get back in."

## Notes

- `email_tokens` has one row per user and purpose (primary key). A new token
  overwrites the old one, so "older tokens are useless" can't be broken by two
  requests at once. For 026: `createEmailToken(db, { userId, purpose,
  ttlSeconds })` and `redeemEmailToken(db, token, purpose)` in
  `api/src/auth/email-tokens.ts` already work for `email_verification`.
- `background.run(name, work)` (`api/src/background.ts`) runs work after the
  response; tests call `await background.idle()`. Shutdown waits for it.
- Found while building: a login or refresh overlapping the reset could leave a
  session alive. Fixed with a lock on the user's row; tests in
  `password-reset-races.test.ts`.
- Added beyond the decisions: a reset clears the email's failed-login count.
- `App.tsx` has `NEVER_RETURN_TO`: add 026's `/verify-email` there.
