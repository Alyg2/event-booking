## Parent PRD

`docs/prd.md`

## Type

AFK

## What to build

Everyone with an active booking gets an email when the event is cancelled, or when its start time or place changes.

## Decisions

- **Transactional outbox.** The rows saying "tell this person about this event" are inserted in the same transaction as the cancel or edit. Sending after commit without it would lose the emails if the server stopped in between (Render's free servers can restart at any time); sending before commit could announce a change that then rolls back.
- An in-process worker sends them: woken after each commit, on startup, and by a timer only while something is waiting. It must **not** poll an empty table, which would keep Neon awake (issue 023). Rows are claimed with `FOR UPDATE SKIP LOCKED`, so two instances don't send the same row together, and no database transaction stays open during the HTTP call (a lease that expires).
- Delivery is at-least-once: a crash between sending and marking as sent repeats one email. Exactly-once isn't possible across two systems; a rare duplicate beats a missing "it's cancelled".
- Failures retry with growing delays, a few times, then are marked failed and logged (no addresses).
- Rows hold ids and the kind, not addresses or text: the email is written at send time from the current event. A "changed" email waits a minute first, and an event has at most one waiting "changed" row per person, so five quick edits are one email. A cancellation goes at once and replaces a waiting "changed" one.
- Checked again at send time: still booked (for "changed"), address verified, account exists. The organizer isn't told about their own event. Attendees never see each other: one email per person.
- Auth emails (025, 026) do **not** go through the outbox: their text contains a token, and storing it would defeat keeping only hashes. If one is lost, the user asks again.
- Only a real change of time or place counts, the same rule as `details_changed_at`. Title, description or seat edits send nothing. Repeating a cancel sends nothing.
- The time in the email is in UTC and says so: we don't store people's time zones. The link shows their own.
- Brevo allows 300 a day: write down what happens above that.
- The edit and cancel confirmations tell the organizer that attendees will be emailed.

## Acceptance criteria

- [x] Migration; the nightly reset clears the outbox too
- [x] API tests for each rule, including rollback leaves no rows, two workers send once, retry then give up, lease expiry, restart picks up waiting rows, clean shutdown
- [x] The existing cancel and edit guarantees (one conditional `UPDATE`, live update after commit, cache invalidation) still hold and are still tested
- [x] Playwright: book, organizer moves the event, attendee's email arrives; organizer cancels, email arrives (make the one-minute wait configurable)
- [x] README, PRD and design doc updated

## Blocked by

- `issues/026-email-verification.md`

## User stories addressed

New: "As an attendee, I want an email when an event I booked is cancelled or moves, so that I don't turn up at the wrong time or place."

## Notes

- For 029: `queueEventEmails(client, { eventId, kind: "event_cancelled" })`
  (`api/src/email/outbox.ts`) runs inside the caller's transaction, after the
  `UPDATE` of the event. Call `wakeEmailOutbox()` after the commit. Waiting
  emails to a person: `DELETE FROM email_outbox WHERE user_id = $1`.
- Lock order for 029: inserting outbox rows (like inserting bookings) takes a
  weak lock on each attendee's user row, after the event's lock. So lock the
  events first and the deleted user's row last.
- A lease is a later `due_at`; there is no separate column. A newer change
  deletes the waiting rows and inserts new ones, so a worker finishing an old
  row can't remove a newer message.
- "Really changed" comes from `RETURNING details_changed_at = now()`: `now()` is
  the same for the whole transaction.
- Tests: `useTestApp().sendDueEmails()` sends what is due; make rows due with
  `UPDATE email_outbox SET due_at = now()`. `runEmailOutbox: true` runs the real
  worker. In the end-to-end tests the one-minute wait is one second.
- Added beyond the decisions: the banner for unconfirmed addresses says that we
  can't email them about changes.
