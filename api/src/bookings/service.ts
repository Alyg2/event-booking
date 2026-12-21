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

export type BookingsService = {
  // Book one seat of eventId for userId. Throws AppError 404 EVENT_NOT_FOUND,
  // 409 EVENT_CANCELLED / EVENT_STARTED / ALREADY_BOOKED / EVENT_FULL.
  book(userId: number, eventId: number): Promise<Booking>;
  // The booking if it exists AND belongs to userId; otherwise null.
  getOwn(userId: number, bookingId: number): Promise<Booking | null>;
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

  return {
    async book(userId, eventId) {
      // One transaction (PRD "Booking correctness"). If anything throws,
      // everything rolls back: a failed booking INSERT gives the seat back.
      const booking = await withTransaction(db, async (client) => {
        // (issue 013) Step 0: insert the idempotency key here, first, so a
        // concurrent repeat with the same key waits on it.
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
        // (issue 013) Last step: store the 201 response on the key row here,
        // still inside the transaction.
        return toBooking(row);
      });
      // Committed. AFTER COMMIT hooks go here: publish the live update
      // { eventId, version, seatsLeft } from takeSeat's result (issue 018).
      // Never before commit: a rolled-back booking must never be announced.
      // (No list cache invalidation: bookings don't invalidate it, PRD.)
      return booking;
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
  };
}
