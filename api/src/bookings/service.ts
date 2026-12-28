import type pg from "pg";
import { lockActiveUser } from "../auth/active-user.js";
import { AppError } from "../errors.js";
import { cursorKeySchema, type CursorKey } from "../events/schemas.js";
import { eventNotFound } from "../events/service.js";
import { buildPage, decodeCursor, type Page } from "../pagination.js";
import { isUniqueViolation } from "../pg-errors.js";
import type { LiveUpdate } from "../live.js";
import { withTransaction } from "../transaction.js";
import type { BookingsWhen, ListMyBookingsQuery } from "./schemas.js";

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

// One row of My bookings: the booking, a short summary of its event, and
// two labels worked out when the list is read (never stored):
// - eventCancelled: the organizer cancelled the event.
// - detailsChanged: the event's time or location changed AFTER this
//   booking was made (details_changed_at > the booking's created_at). A
//   title or description edit doesn't set details_changed_at (issue 011),
//   so a typo fix never shows "Updated".
export type MyBooking = {
  id: number;
  status: "active" | "cancelled";
  createdAt: string;
  cancelledAt: string | null;
  event: { id: number; title: string; startsAt: string; location: string; status: "scheduled" | "cancelled" };
  eventCancelled: boolean;
  detailsChanged: boolean;
};

type MyBookingRow = {
  id: number;
  status: "active" | "cancelled";
  created_at: Date;
  cancelled_at: Date | null;
  event_id: number;
  title: string;
  starts_at: Date;
  location: string;
  event_status: "scheduled" | "cancelled";
  details_changed: boolean;
  // The event's starts_at as text with all six microsecond digits, for the
  // cursor only (the same pattern as PUBLIC_EVENT_SELECT's starts_at_key).
  starts_at_key: string;
};

function toMyBooking(row: MyBookingRow): MyBooking {
  return {
    id: row.id,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    cancelledAt: row.cancelled_at ? row.cancelled_at.toISOString() : null,
    event: {
      id: row.event_id,
      title: row.title,
      startsAt: row.starts_at.toISOString(),
      location: row.location,
      status: row.event_status,
    },
    eventCancelled: row.event_status === "cancelled",
    detailsChanged: row.details_changed,
  };
}

// A My bookings cursor belongs to one user AND one tab:
// ["me/bookings", 7, "past"]. The two tabs sort in opposite directions and
// cover different rows, so an upcoming cursor used on the past tab would
// start from a meaningless spot; it's refused with INVALID_CURSOR instead.
export function myBookingsScope(userId: number, when: BookingsWhen): string {
  return JSON.stringify(["me/bookings", userId, when]);
}

// One page of My bookings. Exported so a test can EXPLAIN the exact SQL.
//
// Authorization is in the WHERE: b.user_id = $1, the id from the token.
// There is no way to ask for someone else's list.
//
// - upcoming: starts_at > now(), ORDER BY starts_at ASC, booking id ASC.
//   Both columns go the same way, so "after the cursor" is one row-value
//   comparison: (e.starts_at, b.id) > (x, y).
// - past: starts_at <= now(), ORDER BY starts_at DESC, booking id ASC
//   (the PRD's "(starts_at DESC, booking id)"; ties go up, as in My
//   events). Mixed directions can't use a row comparison, so it is spelled
//   out as in 010: an earlier start, or the same start and a bigger id.
//
// "Now" is the database's clock, read once per statement, so one page
// never disagrees with itself about what has started.
//
// Indexes: bookings_user_id_idx finds this user's bookings; each one joins
// to its event by primary key. The sort column, starts_at, lives in
// events, so no single index can hand rows back already in order: Postgres
// sorts this user's rows (a handful, or a few hundred) on every page. Fine
// at this scale; see the build log for what to do at 100x.
export function myBookingsPageQuery(
  userId: number,
  when: BookingsWhen,
  after: CursorKey | null,
  limit: number,
): { text: string; values: unknown[] } {
  const values: unknown[] = [userId];
  let keyset = "";
  if (after) {
    values.push(after.startsAt, after.id);
    keyset =
      when === "upcoming"
        ? "AND (e.starts_at, b.id) > ($2::timestamptz, $3)"
        : `AND e.starts_at <= $2::timestamptz
           AND (e.starts_at < $2::timestamptz OR b.id > $3)`;
  }
  values.push(limit + 1);
  // Fixed SQL text chosen by `when` (already checked by zod to be one of
  // two values); every value still travels as a $n parameter.
  const range = when === "upcoming" ? "e.starts_at > now()" : "e.starts_at <= now()";
  const order = when === "upcoming" ? "e.starts_at ASC, b.id ASC" : "e.starts_at DESC, b.id ASC";
  return {
    // details_changed_at is NULL until the first time/location edit, and
    // NULL > x is NULL, so COALESCE turns "never changed" into false.
    text: `SELECT b.id, b.status, b.created_at, b.cancelled_at,
                  e.id AS event_id, e.title, e.starts_at, e.location, e.status AS event_status,
                  COALESCE(e.details_changed_at > b.created_at, false) AS details_changed,
                  to_char(e.starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS starts_at_key
           FROM bookings b
           JOIN events e ON e.id = b.event_id
           WHERE b.user_id = $1 AND ${range} ${keyset}
           ORDER BY ${order}
           LIMIT $${values.length}`,
    values,
  };
}

// The booking INSERT can fail on the partial unique index "one active
// booking per person per event": that's the user booking twice, a 409. Any
// other database error is a bug and stays as it is (a logged 500).
export function mapBookingInsertError(err: unknown): unknown {
  if (isUniqueViolation(err, "bookings_one_active")) {
    return new AppError(409, "ALREADY_BOOKED", "You have already booked this event");
  }
  return err;
}

// The event columns a live update (issue 018) carries, as the UPDATE that
// changed the row RETURNs them: the values right after this change.
const LIVE_COLUMNS = `id, version, total_seats - seats_booked AS seats_left, status, title, location, starts_at`;
type LiveRow = {
  id: number;
  version: number;
  seats_left: number;
  status: "scheduled" | "cancelled";
  title: string;
  location: string;
  starts_at: Date;
};
function liveUpdateOfRow(row: LiveRow): LiveUpdate {
  return {
    eventId: row.id,
    version: row.version,
    seatsLeft: row.seats_left,
    status: row.status,
    title: row.title,
    location: row.location,
    startsAt: row.starts_at.toISOString(),
  };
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
RETURNING ${LIVE_COLUMNS}`;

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
  // Throws AppError 401 (account deleted), 404 EVENT_NOT_FOUND, 409 EVENT_CANCELLED /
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
  // userId's bookings (active and cancelled) for upcoming or past events,
  // one page at a time. Throws AppError 400 INVALID_CURSOR.
  listMine(userId: number, query: ListMyBookingsQuery): Promise<Page<MyBooking>>;
};

export function createBookingsService({
  db,
  publish,
}: {
  db: pg.Pool;
  // Announce a committed change (live.ts). Never throws.
  publish: (update: LiveUpdate) => Promise<void>;
}): BookingsService {
  // Step 1 of a booking: take a seat, or throw the reason there isn't one.
  // Returns the event as it is after the seat was taken: what the live
  // update publishes after commit.
  async function takeSeat(client: pg.PoolClient, userId: number, eventId: number): Promise<LiveUpdate> {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const taken = await client.query<LiveRow>(TAKE_SEAT_SQL, [eventId]);
      const row = taken.rows[0];
      if (row) return liveUpdateOfRow(row);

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
      // Set inside the transaction when a seat is taken; read after commit.
      // ("as": TypeScript doesn't see the assignment inside the callback and
      // would otherwise decide seat is always null.)
      let seat = null as LiveUpdate | null;
      const result = await withTransaction(db, async (client): Promise<BookResult> => {
        // Before anything else: 401 if the account has been deleted, and it
        // can't be deleted until we are done.
        await lockActiveUser(client, userId);

        // Step 0: the key before the seat, so a concurrent repeat waits on it.
        const replay = await claimKey(client, userId, idempotency);
        // A repeat: answer as the first time, book nothing. Even if that
        // booking has been cancelled since: the stored answer is the answer
        // to THAT request.
        if (replay) return replay;

        seat = await takeSeat(client, userId, eventId);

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
      // Committed (withTransaction only returns after COMMIT; if anything
      // threw, it rolled back and we never get here). Only now announce
      // the new seat count. Never before commit: a booking that then rolled
      // back would have been announced. Not for a replay: it changed
      // nothing, and seat stays null.
      // (No list cache invalidation: bookings don't invalidate it, PRD.)
      if (seat && !result.replayed) void publish(seat);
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
      // Set only by the request that actually freed the seat.
      let freed = null as LiveUpdate | null;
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
          const updated = await client.query<LiveRow>(
            `UPDATE events SET seats_booked = seats_booked - 1, version = version + 1, updated_at = now()
             WHERE id = $1
             RETURNING ${LIVE_COLUMNS}`,
            [row.event_id],
          );
          const after = updated.rows[0];
          if (!after) throw new Error(`event ${row.event_id} vanished while locked`);
          freed = liveUpdateOfRow(after);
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
      // Committed. Announce the freed seat, only if this request changed the
      // row (a repeat leaves freed null).
      if (freed) void publish(freed);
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

    async listMine(userId, query) {
      const scope = myBookingsScope(userId, query.when);
      const after = query.cursor === undefined ? null : decodeCursor(query.cursor, scope, cursorKeySchema);
      const { text, values } = myBookingsPageQuery(userId, query.when, after, query.limit);
      const { rows } = await db.query<MyBookingRow>(text, values);
      return buildPage({
        rows,
        limit: query.limit,
        scope,
        toItem: toMyBooking,
        keyOf: (row): CursorKey => ({ startsAt: row.starts_at_key, id: row.id }),
      });
    },
  };
}
