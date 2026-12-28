## Parent PRD

`docs/prd.md`

## Type

AFK (built by an agent at Aly's explicit request)

## What to build

`/account`, linked from the header: change display name, change password, delete account.

- `PATCH /v1/me` `{ displayName }` → 200 user
- `POST /v1/me/password` `{ currentPassword, newPassword }` → 204
- `POST /v1/me/delete` `{ password }` → 204 (a POST because a DELETE with a body isn't reliably supported)

## Decisions

**What deleting an account does,** in one transaction:

- The person's **upcoming events are cancelled**, and attendees are emailed through the outbox. Nobody would be left to run them.
- Their **past events stay**, shown as by "Deleted user": they're part of other people's booking history.
- Their **upcoming active bookings are cancelled** and the seats freed. Past bookings stay, for the organizer's history, without the person's details.
- Their **personal data is erased**: email, name and password hash are overwritten and `deleted_at` is set; all their tokens, idempotency keys and waiting emails to them are deleted. The email can sign up again as a new account.

Why not delete the row: events and bookings point at it. A cascade would silently delete other people's bookings. Anonymising keeps the history and removes the person.

- Lock events in the same order as booking and cancelling do (event row first, by id), and keep `seats_booked` equal to the active bookings. A booking or a new event racing with the deletion must not survive it (concurrency test). An access token that hasn't expired must not let a deleted user book, create or read `/v1/me`.
- Wrong current password: 403 `WRONG_PASSWORD`, not 401 (the web app treats 401 as "session over"). Limit guesses: 5 per 15 minutes per user, shared by both endpoints.
- Changing the password revokes every other session and keeps this one. The sign-up password rules apply; the new one must differ from the old one.
- The published demo account can't change its name or password, or be deleted (403 `DEMO_ACCOUNT`): one visitor would lock everyone out until the nightly reset. The page says so instead of showing forms that fail.
- Deleting asks for the password and spells out what will happen first. Afterwards: home page, logged out, a short confirmation.

## Acceptance criteria

- [ ] Migration, backward compatible
- [ ] API tests for every rule above
- [ ] The header name updates at once after a name change; organizer names on events follow (the list cache too)
- [ ] Playwright: change name; change password then log in with it and not the old one; delete, then can't log in, the event is cancelled and the seat is free
- [ ] README, PRD and design doc updated

## Blocked by

- `issues/028-attendee-emails.md` (deleting cancels events, which must email attendees)

## User stories addressed

New: "As a user, I want to change my name and password and delete my account, so that I control my own data."
