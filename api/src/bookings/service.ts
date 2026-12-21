import type pg from "pg";
import { AppError } from "../errors.js";
import { eventNotFound } from "../events/service.js";
import { isUniqueViolation } from "../pg-errors.js";
import { withTransaction } from "../transaction.js";

// What the owner of a booking sees. Timestamps are ISO 8601 UTC strings.
export type Booking = {
  id: number;
  eventId: number;
  status: "active" | "cancelled";
  createdAt: string;
  cancelledAt: string | null;
};

type BookingRow = {
  id: number;
  event_id: number;
  status: "active" | "cancelled";
  created_at: Date;
  cancelled_at: Date | null;
};

const BOOKING_COLUMNS = "id, event_id, status, created_at, cancelled_at";

function toBooking(row: BookingRow): Booking {
  return {
    id: row.id,
    eventId: row.event_id,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    cancelledAt: row.cancelled_at ? row.cancelled_at.toISOString() : null,
  };
}

// The one 404 for bookings. Used for "doesn't exist" AND "not yours", so a
// stranger can't tell the two apart (a 403 would confirm the booking exists).
export const bookingNotFound = () => new AppError(404, "BOOKING_NOT_FOUND", "Booking not found");

// The booking INSERT can fail on the partial unique index "one active
// booking per person per event": that's the user booking twice, a 409. Any
// other database error is a bug and stays as it is (a logged 500).
export function mapBookingInsertError(err: unknown): unknown {
  if (isUniqueViolation(err, "bookings_one_active")) {
    return new AppError(409, "ALREADY_BOOKED", "You have already booked this event");
  }
  return err;
}

// THE booking gate: one conditional UPDATE that checks and takes a seat in
// a single statement. The WHERE holds every rule (exists, scheduled, not
// started by the DATABASE clock, a seat free). Postgres locks the row
// before changing it; a concurrent booking of the same event waits for that
// lock, then re-checks the WHERE against the row as the first one left it
// (READ COMMITTED). So two requests can never both take the last seat:
// there is no gap between "is there a seat?" and "take it". version goes up
// in the same UPDATE, as on every change to an event (live updates, 018).
export const TAKE_SEAT_SQL = `UPDATE events
SET seats_booked = seats_booked + 1, version = version + 1, updated_at = now()
WHERE id = $1 AND status = 'scheduled' AND starts_at > now() AND seats_booked < total_seats
RETURNING version, total_seats - seats_booked AS seats_left`;

// What the event looks like after the seat was taken; what the live update
// (issue 018) will publish after commit.
type SeatTaken = { version: number; seatsLeft: number };

// The Idempotency-Key of a booking request, and the fingerprint of the
// request it came with (see idempotency.ts).
export type IdempotencyKey = { key: string; requestHash: string };

// What a booking request gets back: the HTTP status and body. For a repeat
// of an earlier key, both are the ones stored the first time (replayed).
export type BookResult = { status: number; booking: Booking; replayed: boolean };

// Keys are honoured this long (PRD: 24 hours). Older rows count as new.
export const IDEMPOTENCY_KEY_TTL_HOURS = 24;

export type BookingsService = {
  // Book one seat of eventId for userId, at most once per idempotency key.
  // Throws AppError 404 EVENT_NOT_FOUND, 409 EVENT_CANCELLED /
  // EVENT_STARTED / ALREADY_BOOKED / EVENT_FULL, 422 IDEMPOTENCY_KEY_REUSED.
  book(userId: number, eventId: number, idempotency: IdempotencyKey): Promise<BookResult>;
  // The booking if it exists AND belongs to userId; otherwise null.
  getOwn(userId: number, bookingId: number): Promise<Booking | null>;
  // Cancel userId's booking and free its seat. Idempotent: an already
  // cancelled booking is returned as it is, with no counter change.
  // Throws AppError 404 BOOKING_NOT_FOUND (unknown or not yours), 409
  // EVENT_CANCELLED / EVENT_STARTED.
  cancel(userId: number, bookingId: number): Promise<Booking>;
  // userId's ACTIVE booking for eventId, or null if they hold none.
  // Throws AppError 404 EVENT_NOT_FOUND if the event doesn't exist.
  activeForEvent(userId: number, eventId: number): Promise<Booking | null>;
};

export function createBookingsService({ db }: { db: pg.Pool }): BookingsService {
  // Step 1 of a booking: take a seat, or throw the reason there isn't one.
  async function takeSeat(client: pg.PoolClient, userId: number, eventId: number): Promise<SeatTaken> {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const taken = await client.query<{ version: number; seats_left: number }>(TAKE_SEAT_SQL, [eventId]);
      const row = taken.rows[0];
      if (row) return { version: row.version, seatsLeft: row.seats_left };

      // Zero rows: no seat was taken and nothing is locked. Look up why, so
      // the user gets a precise message. Under READ COMMITTED this SELECT
      // sees everything committed up to now.
      const { rows } = await client.query<{
        status: string;
        started: boolean;
        full: boolean;
        already_booked: boolean;
      }>(
        `SELECT e.status, e.starts_at <= now() AS started, e.seats_booked >= e.total_seats AS full,
                EXISTS (SELECT 1 FROM bookings b
                        WHERE b.event_id = e.id AND b.user_id = $2 AND b.status = 'active') AS already_booked
         FROM events e WHERE e.id = $1`,
        [eventId, userId],
      );
      const event = rows[0];
      if (!event) throw eventNotFound();
      if (event.status === "cancelled") throw new AppError(409, "EVENT_CANCELLED", "The event has been cancelled");
      if (event.started) throw new AppError(409, "EVENT_STARTED", "The event has already started");
      // Before "full": if you hold one of the seats, "already booked" is the
      // true answer. "Full" would make you think you have no seat.
      if (event.already_booked) throw new AppError(409, "ALREADY_BOOKED", "You have already booked this event");
      if (event.full) throw new AppError(409, "EVENT_FULL", "The event is full");
      // Bookable now, yet the UPDATE matched nothing: the row changed between
      // the two statements (e.g. a cancelled booking freed a seat, issue
      // 014). Try the gate once more.
    }
    throw new Error(`booking event ${eventId} kept racing with other changes`);
  }

  // Step 0 of a booking: claim the idempotency key. Returns null if the key
  // is new (the caller goes on to book), or the stored result of the first
  // request with this key.
  async function claimKey(
    client: pg.PoolClient,
    userId: number,
    { key, requestHash }: IdempotencyKey,
  ): Promise<BookResult | null> {
    // An expired key is treated as new: remove the old row so the INSERT
    // below can take its place. Only this user's row for this key, so it is
    // one primary-key lookup. (The nightly reset, issue 020, clears the rest.)
    await client.query(
      `DELETE FROM idempotency_keys
       WHERE user_id = $1 AND key = $2 AND created_at <= now() - make_interval(hours => $3)`,
      [userId, key, IDEMPOTENCY_KEY_TTL_HOURS],
    );
    // Insert first, as a lock. If another transaction has inserted the same
    // (user_id, key) and not committed yet, Postgres makes this INSERT WAIT
    // for it (the primary key's unique index can't decide yet). When that
    // one commits we get the conflict (DO NOTHING, zero rows); if it rolls
    // back, our row goes in and we book. So two copies of a request can
    // never both book.
    const inserted = await client.query(
      `INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, key) DO NOTHING
       RETURNING key`,
      [userId, key, requestHash],
    );
    if (inserted.rowCount === 1) return null;

    // A repeat. The row is committed (we only see committed rows), so it
    // holds the stored response.
    const { rows } = await client.query<{
      request_hash: string;
      response_status: number | null;
      response_body: Booking | null;
    }>("SELECT request_hash, response_status, response_body FROM idempotency_keys WHERE user_id = $1 AND key = $2", [
      userId,
      key,
    ]);
    const stored = rows[0];
    if (!stored) throw new Error("idempotency key conflicted but the row is gone");
    if (stored.request_hash !== requestHash) {
      throw new AppError(
        422,
        "IDEMPOTENCY_KEY_REUSED",
        "This Idempotency-Key was already used for a different request; use a new key",
      );
    }
    if (stored.response_status === null || stored.response_body === null) {
      throw new Error("committed idempotency key has no stored response");
    }
    return { status: stored.response_status, booking: stored.response_body, replayed: true };
  }

  return {
    async book(userId, eventId, idempotency) {
      // One transaction (PRD "Booking correctness"). If anything throws,
      // everything rolls back: a failed booking INSERT gives the seat back,
      // and the key row goes too, so a failed attempt stores nothing and a
      // retry with the same key simply runs again.
      const result = await withTransaction(db, async (client): Promise<BookResult> => {
        // Step 0: the key first, so a concurrent repeat waits on it.
        const replay = await claimKey(client, userId, idempotency);
        // A repeat: answer as the first time, book nothing. Even if that
        // booking has been cancelled since: the stored answer is the answer
        // to THAT request.
        if (replay) return replay;

        await takeSeat(client, userId, eventId);

        let inserted: pg.QueryResult<BookingRow>;
        try {
          inserted = await client.query<BookingRow>(
            `INSERT INTO bookings (event_id, user_id) VALUES ($1, $2) RETURNING ${BOOKING_COLUMNS}`,
            [eventId, userId],
          );
        } catch (err) {
          throw mapBookingInsertError(err);
        }
        const row = inserted.rows[0];
        if (!row) throw new Error("insert returned no row");
        const booking = toBooking(row);
        // Last step: store the response on the key row, still inside the
        // transaction, so the booking and its stored response commit
        // together.
        await client.query(
          `UPDATE idempotency_keys SET response_status = 201, response_body = $3
           WHERE user_id = $1 AND key = $2`,
          [userId, idempotency.key, JSON.stringify(booking)],
        );
        return { status: 201, booking, replayed: false };
      });
      // Committed. AFTER COMMIT hooks go here: publish the live update
      // { eventId, version, seatsLeft } from takeSeat's result (issue 018).
      // Never before commit: a rolled-back booking must never be announced.
      // Not for a replay either: it changed nothing.
      // (No list cache invalidation: bookings don't invalidate it, PRD.)
      return result;
    },

    async getOwn(userId, bookingId) {
      // Ownership is part of the WHERE, so "not yours" and "doesn't exist"
      // are the same query result: no row.
      const { rows } = await db.query<BookingRow>(
        `SELECT ${BOOKING_COLUMNS} FROM bookings WHERE id = $1 AND user_id = $2`,
        [bookingId, userId],
      );
      return rows[0] ? toBooking(rows[0]) : null;
    },

    async cancel(userId, bookingId) {
      const booking = await withTransaction(db, async (client): Promise<Booking> => {
        // Step 1: lock the booking's EVENT row first. Booking (book above)
        // also locks the event row first (the gate UPDATE) and only then
        // inserts a booking row. Taking locks in the same order everywhere
        // means two transactions can queue behind each other but never wait
        // on each other in a circle (a deadlock). It also means an organizer
        // cancelling the event right now (which locks the same row) is
        // either fully before us (we see 'cancelled' below) or after us.
        // Ownership is in the subquery, so "not yours" finds no row, just
        // like "doesn't exist": both are a 404.
        const locked = await client.query<{ status: string; started: boolean }>(
          `SELECT e.status, e.starts_at <= now() AS started FROM events e
           WHERE e.id = (SELECT b.event_id FROM bookings b WHERE b.id = $1 AND b.user_id = $2)
           FOR UPDATE`,
          [bookingId, userId],
        );
        const event = locked.rows[0];
        if (!event) throw bookingNotFound();

        // Step 2: the conditional UPDATE. "AND status = 'active'" is what
        // makes a double click harmless: only the request that actually
        // flips active -> cancelled gets a row back, so only it frees the
        // seat. The event rules are in the WHERE too (scheduled, not started
        // by the database clock); the event row is locked, so they can't
        // change under us.
        const changed = await client.query<BookingRow>(
          `UPDATE bookings SET status = 'cancelled', cancelled_at = now()
           WHERE id = $1 AND user_id = $2 AND status = 'active'
             AND EXISTS (SELECT 1 FROM events e
                         WHERE e.id = bookings.event_id AND e.status = 'scheduled' AND e.starts_at > now())
           RETURNING ${BOOKING_COLUMNS}`,
          [bookingId, userId],
        );
        const row = changed.rows[0];
        if (row) {
          // Step 3: only now, and only for the request that changed the row,
          // give the seat back. version goes up as on every event change.
          await client.query(
            `UPDATE events SET seats_booked = seats_booked - 1, version = version + 1, updated_at = now()
             WHERE id = $1`,
            [row.event_id],
          );
          return toBooking(row);
        }

        // Zero rows: say why. Already cancelled comes FIRST, so a repeat
        // is a success even if the event has since started or been
        // cancelled: the user asked for "cancelled" and it is.
        const current = await client.query<BookingRow>(
          `SELECT ${BOOKING_COLUMNS} FROM bookings WHERE id = $1 AND user_id = $2`,
          [bookingId, userId],
        );
        const existing = current.rows[0];
        if (!existing) throw new Error(`booking ${bookingId} vanished while its event was locked`);
        if (existing.status === "cancelled") return toBooking(existing);
        if (event.status === "cancelled") throw new AppError(409, "EVENT_CANCELLED", "The event has been cancelled");
        if (event.started) throw new AppError(409, "EVENT_STARTED", "The event has already started");
        throw new Error(`booking ${bookingId} is active and cancellable, yet the UPDATE matched nothing`);
      });
      // Committed. AFTER COMMIT hook goes here: publish the live update
      // { eventId, version, seatsLeft } for the freed seat (issue 018), only
      // when this request changed the row (not for a repeat).
      return booking;
    },

    async activeForEvent(userId, eventId) {
      // One query: the LEFT JOIN keeps the event row even when there is no
      // booking, so "event missing" (no row) and "no booking" (a row with
      // NULL booking columns) are told apart. The partial unique index
      // bookings_one_active serves the join.
      const { rows } = await db.query<{
        id: number | null;
        event_id: number | null;
        status: "active" | "cancelled" | null;
        created_at: Date | null;
        cancelled_at: Date | null;
      }>(
        `SELECT b.id, b.event_id, b.status, b.created_at, b.cancelled_at
         FROM events e
         LEFT JOIN bookings b ON b.event_id = e.id AND b.user_id = $2 AND b.status = 'active'
         WHERE e.id = $1`,
        [eventId, userId],
      );
      const row = rows[0];
      if (!row) throw eventNotFound();
      if (row.id === null || row.event_id === null || row.status === null || row.created_at === null) return null;
      return toBooking({ ...row, id: row.id, event_id: row.event_id, status: row.status, created_at: row.created_at });
    },
  };
}
