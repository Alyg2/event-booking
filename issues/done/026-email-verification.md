## Parent PRD

`docs/prd.md`

## Type

AFK (built by an agent at Aly's explicit request)

## What to build

Sign-up sends a verification link. Until it's used, a banner says so and offers "Resend email". The link opens `/verify-email`, where a button confirms.

- `POST /v1/auth/verify-email` `{ token }` → 204, or 400 `INVALID_VERIFICATION_TOKEN`.
- `POST /v1/auth/resend-verification` (logged in) → 202; does nothing if already verified; rate-limited per user (3/hour).
- `GET /v1/me`, sign-up and log-in return `emailVerified`.

## Decisions

**What unverified users can do:** browse, log in, book and cancel, manage their account. **What they can't:** create an event (403 `EMAIL_NOT_VERIFIED`), and they get no attendee emails (028).

Why: publishing puts content in front of everyone and makes the app send email to other people, so it needs a real, reachable address. Booking is the core of the app and hurts only the booker if the address is wrong; blocking it would put an inbox round-trip (and a possible spam folder) between a visitor and the one thing they came to do. Seat hoarding by fake accounts is already limited by the sign-up and booking rate limits.

- Check on the server, from the database (not a claim in the token, which would stay stale for 15 minutes after verifying).
- Existing users are marked verified in the migration (they joined under the old rules). Seeded demo users are verified.
- Same `email_tokens` table; 24 hours; single use; a new one replaces older ones. Never logged. Token after `#`.
- The page confirms on a button click, not on load, because mail scanners open links and would use the token up. It works logged out or in another browser. If you're logged in, the banner goes away without a reload.
- A successful password reset also proves the address: mark it verified.
- Sign-up must not fail or wait because email is slow or down.
- The create-event screen explains the rule instead of letting you fill in the form and then refusing.

## Acceptance criteria

- [x] Migration, backward compatible; seed updated
- [x] API tests for each rule above, including sign-up when the sender fails
- [x] Banner, resend, verify page, create-event explanation
- [x] Playwright: sign up → banner → can't create → open the email → confirm → create an event; resend makes the first link useless. Existing tests that create events use a verified account made through the real flow
- [x] README, PRD and design doc updated

## Blocked by

- `issues/025-forgot-password.md`

## User stories addressed

New: "As a visitor, I want events to come from people with a confirmed address, so that the list isn't full of spam."

## Notes

- `requireVerifiedEmail(auth)` (`api/src/auth/middleware.ts`) runs after
  `requireAuth` and the rate limit, before the body is checked. For 028:
  "address verified" is `users.email_verified_at IS NOT NULL`.
- `useTestApp().createUser()` makes verified users; pass
  `emailVerified: false` for the other kind.
- `e2e/accounts.ts` has `createVerifiedAccount` (uses the real email) and
  `linkInEmail(address, path, previous?)`.
- `web/src/useLinkToken.ts` is shared by the reset and confirmation pages.
- `api.ts` refreshes an expired access token for `/v1/auth/resend-verification`
  too; it skips the other `/v1/auth/*` paths.
- Added beyond the decisions: `verify-email` is limited to 20 an hour per IP;
  a tab you come back to asks again whether the address is confirmed;
  `scripts/lb-demo.mjs` confirms its demo user in the local database.
