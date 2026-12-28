import type pg from "pg";
import type { Logger } from "../logger.js";
import { eventEmail, type EventEmailKind } from "./event-emails.js";
import type { EmailSender } from "./sender.js";

// A transactional outbox. Sending an email and committing a change can't be
// one atomic step: Brevo isn't part of our transaction. So the change commits
// together with rows that say "this still has to be sent", and a worker sends
// them afterwards. A crash in between loses nothing.
//
// Delivery is at-least-once: a crash after sending but before deleting the
// row sends that one email again.

// Queue an email about this event for everyone with an active booking, except
// its organizer. Call it INSIDE the transaction that changed the event, after
// the UPDATE: that holds the event's row lock, which every booking needs too,
// so nobody can join or leave the list meanwhile.
//
// Wake the worker after the commit, or the rows wait until something else does.
export async function queueEventEmails(
  client: pg.PoolClient,
  { eventId, kind, delaySeconds = 0 }: { eventId: number; kind: EventEmailKind; delaySeconds?: number },
): Promise<void> {
  // The newest change replaces what was still waiting: five quick edits are
  // one email, and a cancellation makes a "changed" email pointless. New rows
  // rather than updated ones: if the worker is sending an old row right now,
  // it will delete that row and not this newer message.
  await client.query("DELETE FROM email_outbox WHERE event_id = $1 AND failed_at IS NULL", [eventId]);
  // One statement, however many attendees there are.
  await client.query(
    `INSERT INTO email_outbox (event_id, user_id, kind, due_at)
     SELECT b.event_id, b.user_id, $2, now() + make_interval(secs => $3)
     FROM bookings b
     JOIN events e ON e.id = b.event_id
     WHERE b.event_id = $1 AND b.status = 'active' AND b.user_id <> e.organizer_id`,
    [eventId, kind, delaySeconds],
  );
}

// How long to wait after the 1st, 2nd, ... failure. After the last one we give
// up. A short problem is over after a minute; when Brevo's 300 emails a day are
// used up, only the next day helps, so together these last 31 hours.
const MINUTE = 60;
const HOUR = 60 * MINUTE;
export const RETRY_DELAYS_SECONDS = [MINUTE, 10 * MINUTE, HOUR, 6 * HOUR, 24 * HOUR];

// How long a row belongs to the worker that took it. Much longer than a send
// can take (the Brevo sender gives up after 10 s).
const LEASE_SECONDS = 60;

// After a database error: long enough not to hammer a database in trouble.
const ERROR_PAUSE_MS = 60_000;
// Never look again sooner than this, so no mistake can become a tight loop.
const MIN_PAUSE_MS = 1_000;

export type EmailOutbox = {
  // Send everything that is due, then set a timer for the next row, if there
  // is one. Call it at startup and after each commit that queued emails; don't
  // wait for it. It never rejects.
  wake(): Promise<void>;
  // Take no more rows, and wait for the email that is on its way.
  stop(): Promise<void>;
};

type EmailOutboxDeps = { db: pg.Pool; emailSender: EmailSender; appUrl: string; logger: Logger };

type ClaimedRow = { id: string; event_id: number; kind: EventEmailKind; attempts: number };

export function createEmailOutbox({ db, emailSender, appUrl, logger }: EmailOutboxDeps): EmailOutbox {
  // The run that is going on, if any. One at a time, one email at a time: this
  // is not urgent, and Brevo limits how fast we may call it.
  let running: Promise<void> | null = null;
  let wokenDuringRun = false;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  // Take the row that has been due longest, or null if none is due.
  // FOR UPDATE SKIP LOCKED: two workers asking at the same moment get
  // different rows instead of waiting for each other. This one statement is
  // the whole transaction, so nothing stays locked while we talk to Brevo;
  // the new due_at (the lease) keeps others away instead.
  async function claimNext(): Promise<ClaimedRow | null> {
    const { rows } = await db.query<ClaimedRow>(
      `UPDATE email_outbox
       SET attempts = attempts + 1, due_at = now() + make_interval(secs => $1)
       WHERE id = (SELECT id FROM email_outbox
                   WHERE failed_at IS NULL AND due_at <= now()
                   ORDER BY due_at
                   LIMIT 1
                   FOR UPDATE SKIP LOCKED)
       RETURNING id, event_id, kind, attempts`,
      [LEASE_SECONDS],
    );
    return rows[0] ?? null;
  }

  // The email as it should be now, or null if nobody should get it any more:
  // they cancelled their booking, never confirmed their address, or a newer
  // change replaced the row.
  async function writeEmail(row: ClaimedRow) {
    const { rows } = await db.query<{ email: string; title: string; location: string; starts_at: Date }>(
      `SELECT u.email, e.title, e.location, e.starts_at
       FROM email_outbox o
       JOIN events e ON e.id = o.event_id
       JOIN users u ON u.id = o.user_id AND u.email_verified_at IS NOT NULL
       JOIN bookings b ON b.event_id = o.event_id AND b.user_id = o.user_id AND b.status = 'active'
       WHERE o.id = $1`,
      [row.id],
    );
    const found = rows[0];
    if (!found) return null;
    const event = { id: row.event_id, title: found.title, location: found.location, startsAt: found.starts_at };
    return { to: found.email, ...eventEmail(row.kind, event, appUrl) };
  }

  // Try again later, or give up. The log has ids only, never an address.
  async function handleFailure(row: ClaimedRow, err: unknown): Promise<void> {
    const about = { outboxId: row.id, eventId: row.event_id, kind: row.kind, attempts: row.attempts, err };
    const delay = RETRY_DELAYS_SECONDS[row.attempts - 1];
    if (delay === undefined) {
      logger.error("event email failed, giving up", about);
      await db.query("UPDATE email_outbox SET failed_at = now() WHERE id = $1", [row.id]);
      return;
    }
    logger.warn("event email failed, will try again", { ...about, retryInSeconds: delay });
    await db.query("UPDATE email_outbox SET due_at = now() + make_interval(secs => $2) WHERE id = $1", [row.id, delay]);
  }

  // Deal with one row. Returns false if none was due.
  async function sendNext(): Promise<boolean> {
    const row = await claimNext();
    if (!row) return false;
    const email = await writeEmail(row);
    if (email) {
      try {
        await emailSender.send(email);
      } catch (err) {
        await handleFailure(row, err);
        return true;
      }
    }
    // Sent (or not needed): done. With email off, send() does nothing and
    // succeeds, so rows are cleared here too and never pile up.
    await db.query("DELETE FROM email_outbox WHERE id = $1", [row.id]);
    return true;
  }

  // Milliseconds until the next row is due, by the database's clock like every
  // other time here. null if nothing is waiting.
  async function msUntilNextDue(): Promise<number | null> {
    const { rows } = await db.query<{ ms: number | null }>(
      `SELECT (extract(epoch FROM min(due_at) - now()) * 1000)::float8 AS ms
       FROM email_outbox WHERE failed_at IS NULL`,
    );
    return rows[0]?.ms ?? null;
  }

  async function run(): Promise<void> {
    let pauseMs: number | null;
    do {
      wokenDuringRun = false;
      try {
        while (!stopped && (await sendNext()));
        pauseMs = stopped ? null : await msUntilNextDue();
      } catch (err) {
        // The database failed, e.g. it restarted. A row we had taken is due
        // again when its lease runs out.
        logger.error("email outbox failed, will try again", { err });
        pauseMs = ERROR_PAUSE_MS;
      }
      // Woken meanwhile: maybe for a row we just missed, so look again.
    } while (wokenDuringRun && !stopped);
    running = null;
    // Nothing waiting means no timer: polling an empty table would keep the
    // Neon database awake all month for nothing.
    if (pauseMs !== null && !stopped) {
      timer = setTimeout(() => void wake(), Math.max(pauseMs, MIN_PAUSE_MS));
    }
  }

  async function wake(): Promise<void> {
    if (stopped) return;
    if (running) {
      wokenDuringRun = true;
      return running;
    }
    clearTimeout(timer); // the run sets a new one if it is still needed
    running = run();
    return running;
  }

  return {
    wake,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await running;
    },
  };
}
