import type pg from "pg";
import { queueEventEmails } from "../email/outbox.js";
import { liveUpdateOf, PUBLIC_EVENT_SELECT, toPublicEvent, type PublicEventRow } from "../events/service.js";
import type { LiveUpdate } from "../live.js";

// Deleting an account, inside the caller's transaction (account.ts), which has
// locked the user's row. Returns a live update for every event that changed;
// publish them after the commit.
//
// The row in users stays: events and bookings point at it, and deleting those
// too would take away other people's bookings. It is anonymised instead: the
// history stays, the person is gone.
export async function eraseAccount(client: pg.PoolClient, userId: number): Promise<LiveUpdate[]> {
  // 1. Lock every event this touches, in the order of their ids. Two accounts
  // deleted at the same moment can share events; in one order, one of them
  // waits. In different orders, each could wait for the other.
  // "Upcoming" is up to the database's clock, and now() stays the same for the
  // whole transaction. An event that has started is history, and stays.
  // The events with an email waiting for this user are only locked because
  // we delete those rows below, and whoever cancels such an event does too.
  const { rows: locked } = await client.query<{ id: number }>(
    `SELECT id FROM events
     WHERE (starts_at > now()
            AND (organizer_id = $1
                 OR id IN (SELECT event_id FROM bookings WHERE user_id = $1 AND status = 'active')))
        OR id IN (SELECT event_id FROM email_outbox WHERE user_id = $1)
     ORDER BY id
     FOR UPDATE`,
    [userId],
  );
  const lockedIds = locked.map((row) => row.id);

  // 2. Give up their seats. At most one active booking per person and event,
  // so it is one seat for each event that comes back.
  const { rows: cancelledBookings } = await client.query<{ event_id: number }>(
    `UPDATE bookings b SET status = 'cancelled', cancelled_at = now()
     FROM events e
     WHERE e.id = b.event_id AND e.id = ANY($2::integer[]) AND e.starts_at > now()
       AND b.user_id = $1 AND b.status = 'active'
     RETURNING b.event_id`,
    [userId, lockedIds],
  );
  const freedIds = cancelledBookings.map((row) => row.event_id);
  await client.query(
    `UPDATE events SET seats_booked = seats_booked - 1, version = version + 1, updated_at = now()
     WHERE id = ANY($1::integer[])`,
    [freedIds],
  );

  // 3. Cancel their events, as the Cancel button would (events/service.ts):
  // the other people's bookings stay, and they get an email.
  const { rows: cancelledEvents } = await client.query<{ id: number }>(
    `UPDATE events
     SET status = 'cancelled', cancelled_at = now(), version = version + 1, updated_at = now()
     WHERE id = ANY($2::integer[]) AND organizer_id = $1 AND status = 'scheduled' AND starts_at > now()
     RETURNING id`,
    [userId, lockedIds],
  );
  const cancelledIds = cancelledEvents.map((row) => row.id);
  for (const eventId of cancelledIds) await queueEventEmails(client, { eventId, kind: "event_cancelled" });

  // 4. What else we keep about them.
  await client.query("DELETE FROM email_outbox WHERE user_id = $1", [userId]);
  await client.query("DELETE FROM refresh_tokens WHERE user_id = $1", [userId]);
  await client.query("DELETE FROM idempotency_keys WHERE user_id = $1", [userId]);

  // 5. The person. Emails are unique, so everyone needs a different one, and
  // this frees the real one for a new sign-up. Without an "@" nobody can sign
  // up with it, and "" is not a hash that any password matches.
  await client.query(
    `UPDATE users
     SET email = 'deleted-' || id, display_name = 'Deleted user', password_hash = '',
         email_verified_at = NULL, deleted_at = now()
     WHERE id = $1`,
    [userId],
  );

  const { rows: changed } = await client.query<PublicEventRow>(
    `${PUBLIC_EVENT_SELECT} WHERE e.id = ANY($1::integer[])`,
    [[...freedIds, ...cancelledIds]],
  );
  return changed.map((row) => liveUpdateOf(toPublicEvent(row)));
}
