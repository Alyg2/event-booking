import type pg from "pg";
import { lockActiveUser } from "../auth/active-user.js";
import { AppError } from "../errors.js";
import { queueEventEmails } from "../email/outbox.js";
import type { ListCache } from "../list-cache.js";
import type { LiveUpdate } from "../live.js";
import { isCheckViolation } from "../pg-errors.js";
import { buildPage, decodeCursor, type Page } from "../pagination.js";
import { withTransaction } from "../transaction.js";
import {
  attendeeCursorKeySchema,
  canonicalListQuery,
  cursorKeySchema,
  listCacheFilter,
  searchWords,
  type AttendeeCursorKey,
  type CreateEventInput,
  type ListAttendeesQuery,
  type CursorKey,
  type EditEventInput,
  type ListEventsQuery,
  type ListMyEventsQuery,
} from "./schemas.js";

// What anyone (logged in or not) sees of an event. Timestamps are ISO 8601
// UTC strings; the browser shows them in the viewer's timezone.
export type PublicEvent = {
  id: number;
  // The organizer's public face only: never their email.
  organizer: { id: number; displayName: string };
  title: string;
  description: string;
  location: string;
  startsAt: string;
  totalSeats: number;
  // total_seats - seats_booked. Clients never see the raw counter.
  seatsLeft: number;
  status: "scheduled" | "cancelled";
  // Goes up by one on every change to the event (see the migration).
  version: number;
  detailsChangedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type PublicEventRow = {
  id: number;
  organizer_id: number;
  organizer_display_name: string;
  title: string;
  description: string;
  location: string;
  starts_at: Date;
  total_seats: number;
  seats_booked: number;
  status: "scheduled" | "cancelled";
  version: number;
  details_changed_at: Date | null;
  cancelled_at: Date | null;
  created_at: Date;
  updated_at: Date;
  // starts_at as text, for keyset cursors only (see PUBLIC_EVENT_SELECT).
  starts_at_key: string;
};

// THE public read path. Every query that shows events to the public (one
// event now; the public list in issue 009) starts with this SELECT and maps
// rows with toPublicEvent. So a future visibility rule, e.g. "hide events
// whose organizer was banned", is written once, here, and can't be forgotten
// by one endpoint. Callers only add WHERE / ORDER BY / LIMIT with $n params.
//
// starts_at_key is starts_at as text in UTC with all six microsecond digits,
// e.g. "2030-01-01T19:00:00.123456Z". List cursors use it instead of a JS
// Date, which keeps only milliseconds: two events at .123001 and .123002
// would both become .123 and the next page would skip or repeat one.
// Clients never see it (toPublicEvent leaves it out).
export const PUBLIC_EVENT_SELECT = `
  SELECT e.id, e.organizer_id, u.display_name AS organizer_display_name,
         e.title, e.description, e.location, e.starts_at, e.total_seats,
         e.seats_booked, e.status, e.version, e.details_changed_at,
         e.cancelled_at, e.created_at, e.updated_at,
         to_char(e.starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS starts_at_key
  FROM events e
  JOIN users u ON u.id = e.organizer_id`;

const iso = (date: Date | null) => (date ? date.toISOString() : null);

export function toPublicEvent(row: PublicEventRow): PublicEvent {
  return {
    id: row.id,
    organizer: { id: row.organizer_id, displayName: row.organizer_display_name },
    title: row.title,
    description: row.description,
    location: row.location,
    startsAt: row.starts_at.toISOString(),
    totalSeats: row.total_seats,
    seatsLeft: row.total_seats - row.seats_booked,
    status: row.status,
    version: row.version,
    detailsChangedAt: iso(row.details_changed_at),
    cancelledAt: iso(row.cancelled_at),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

// Which list and filter a public-list cursor belongs to: "events" plus the
// range, e.g. ["events","2030-03-01T00:00:00Z",null]. A cursor only works
// with the same filter that made it (PRD); otherwise it's INVALID_CURSOR.
// A search adds its text at the end: ["events",null,null,"jazz"]. Without one
// the scope is what it was before search existed, so cursors that browsers
// were holding during that deploy kept working.
export function publicListScope({ q, from, to }: Pick<ListEventsQuery, "q" | "from" | "to">): string {
  const scope = ["events", from ?? null, to ?? null];
  return JSON.stringify(q === undefined ? scope : [...scope, q]);
}

// "contains this word", as a pattern for ILIKE. In a pattern % means "any
// text" and _ "any one character"; a backslash in front makes them ordinary
// characters again, and so does one in front of a backslash itself. This is
// about meaning, not safety: the pattern still travels as a $n parameter.
function containsPattern(word: string): string {
  return `%${word.replace(/[\\%_]/g, "\\$&")}%`;
}

// A My events cursor belongs to one user's list: ["me/events", 7]. So a
// cursor from someone else's list (or the public list) is INVALID_CURSOR.
export function myEventsScope(organizerId: number): string {
  return JSON.stringify(["me/events", organizerId]);
}

// One page of My events: the organizer's events, newest start first, ties
// broken by id ascending (PRD: "(starts_at DESC, id)"). Exported so a test
// can EXPLAIN the exact SQL and check it uses the organizer index.
//
// Keyset with mixed directions: a row comparison like (starts_at, id) <
// (x, y) only works when every column sorts the same way, and here
// starts_at goes down while id goes up. So "after the cursor" is spelled
// out: an earlier start, or the same start and a bigger id. The extra
// "starts_at <= x" says the same thing in a form the index can use as a
// start point: jump to (organizer, x) in the index and read on from there.
export function myEventsPageQuery(
  organizerId: number,
  after: CursorKey | null,
  limit: number,
): { text: string; values: unknown[] } {
  const values: unknown[] = [organizerId];
  let keyset = "";
  if (after) {
    values.push(after.startsAt, after.id);
    keyset = `AND e.starts_at <= $2::timestamptz
              AND (e.starts_at < $2::timestamptz OR e.id > $3)`;
  }
  values.push(limit + 1);
  return {
    text: `${PUBLIC_EVENT_SELECT}
           WHERE e.organizer_id = $1 ${keyset}
           ORDER BY e.starts_at DESC, e.id
           LIMIT $${values.length}`,
    values,
  };
}

// One person on an event's attendee list, as only its organizer sees it.
// Data minimization: just what an organizer needs to know who is coming and
// to contact them. No user id, no booking status (the list is active
// bookings only), nothing about the attendee's other bookings.
export type Attendee = {
  bookingId: number;
  displayName: string;
  // null if they deleted their account (their name is "Deleted user" then).
  email: string | null;
  // When the booking was made, ISO 8601 UTC.
  bookedAt: string;
};

type AttendeeRow = {
  id: number;
  display_name: string;
  email: string | null;
  created_at: Date;
  // created_at as text with all six microsecond digits, cursor only.
  created_at_key: string;
};

// An attendee-list cursor belongs to one event's list:
// ["events/attendees", 12]. A cursor from event 11's list is INVALID_CURSOR.
export function attendeesScope(eventId: number): string {
  return JSON.stringify(["events/attendees", eventId]);
}

// One page of an event's attendees: ACTIVE bookings, oldest first, ties
// broken by booking id (PRD: "(created_at ASC, booking id)"). Exported so a
// test can EXPLAIN the exact SQL.
//
// Both columns sort the same way, so "after the cursor" is one row-value
// comparison, as in the public list. The WHERE (event_id = $1) and the
// ORDER BY (created_at, id) match the index bookings_event_created_at_id_idx
// column for column: Postgres jumps to (event, cursor) in the index and
// reads rows already in order, no sort, however deep the page. Cancelled
// rows are skipped as they are read (a filter, not part of the index).
export function attendeesPageQuery(
  eventId: number,
  after: AttendeeCursorKey | null,
  limit: number,
): { text: string; values: unknown[] } {
  const values: unknown[] = [eventId];
  let keyset = "";
  if (after) {
    values.push(after.bookedAt, after.id);
    keyset = "AND (b.created_at, b.id) > ($2::timestamptz, $3)";
  }
  values.push(limit + 1);
  return {
    // A deleted account has a made-up email (auth/erase-account.ts): don't show
    // it. CASE without ELSE gives NULL.
    text: `SELECT b.id, u.display_name, CASE WHEN u.deleted_at IS NULL THEN u.email END AS email, b.created_at,
                  to_char(b.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at_key
           FROM bookings b
           JOIN users u ON u.id = b.user_id
           WHERE b.event_id = $1 AND b.status = 'active' ${keyset}
           ORDER BY b.created_at, b.id
           LIMIT $${values.length}`,
    values,
  };
}

// The one 404 for events, shared with the routes so GET and cancel match.
export const eventNotFound = () => new AppError(404, "EVENT_NOT_FOUND", "Event not found");

export type EventsService = {
  // Create an event owned by organizerId. The input is already validated.
  create(organizerId: number, input: CreateEventInput): Promise<PublicEvent>;
  // One event as the public sees it, or null if there is none.
  getOne(id: number): Promise<PublicEvent | null>;
  // The public list, (starts_at, id) ascending, one page at a time.
  listPublic(query: ListEventsQuery): Promise<Page<PublicEvent>>;
  // The organizer's own events, any status or date, newest start first.
  listMine(organizerId: number, query: ListMyEventsQuery): Promise<Page<PublicEvent>>;
  // Cancel an event as userId. Idempotent: an already-cancelled event is
  // returned as it is. Throws AppError 404 / 403 / 409 EVENT_STARTED.
  cancel(id: number, userId: number): Promise<PublicEvent>;
  // Edit an event as userId: only the fields given change. Throws AppError
  // 404 / 403 / 409 EVENT_CANCELLED / EVENT_STARTED / SEATS_BELOW_BOOKED.
  edit(id: number, userId: number, input: EditEventInput): Promise<PublicEvent>;
  // The event's attendees (active bookings), for its organizer only.
  // Throws AppError 404 (no such event) / 403 (not the organizer).
  listAttendees(eventId: number, userId: number, query: ListAttendeesQuery): Promise<Page<Attendee>>;
};

// One edit as one conditional UPDATE. The SQL text is fixed: every column
// name is written here, and every value travels as a $n parameter, so
// nothing a client sends can become SQL. A field the client left out is
// sent as NULL, and COALESCE($n, column) keeps the column's current value.
// That's safe because none of these columns can be NULL (the schema also
// refuses null), so NULL can only ever mean "not sent". The ::text,
// ::timestamptz, ::integer casts tell Postgres each parameter's type, which
// it can't infer from a bare NULL.
//
// On the right of SET, a column name means the row's OLD value. So
// details_changed_at compares new against old with IS DISTINCT FROM (a
// NULL-safe "!="): sending the location it already has, or the same instant
// in another timezone, is not a change and leaves the label alone.
//
// The WHERE holds the rules (mine, scheduled, not started), checked under
// the row lock, exactly like cancel. If total_seats would drop below
// seats_booked, the events_seats_booked_within_total CHECK fails (23514)
// and the whole statement changes nothing.
//
// "moved" tells the caller whether the time or place really changed (then
// attendees get an email). RETURNING only sees the new row, but now() is the
// same value for a whole transaction: details_changed_at equals now() exactly
// when this statement set it. COALESCE turns NULL (never changed) into false.
export const EDIT_EVENT_SQL = `UPDATE events
SET title = COALESCE($3::text, title),
    description = COALESCE($4::text, description),
    location = COALESCE($5::text, location),
    starts_at = COALESCE($6::timestamptz, starts_at),
    total_seats = COALESCE($7::integer, total_seats),
    details_changed_at = CASE
      WHEN COALESCE($5::text, location) IS DISTINCT FROM location
        OR COALESCE($6::timestamptz, starts_at) IS DISTINCT FROM starts_at
      THEN now()
      ELSE details_changed_at
    END,
    version = version + 1,
    updated_at = now()
WHERE id = $1 AND organizer_id = $2 AND status = 'scheduled' AND starts_at > now()
RETURNING COALESCE(details_changed_at = now(), false) AS moved`;

// The live update (issue 018) that describes an event as it is now.
export function liveUpdateOf(event: PublicEvent): LiveUpdate {
  return {
    eventId: event.id,
    version: event.version,
    seatsLeft: event.seatsLeft,
    status: event.status,
    title: event.title,
    location: event.location,
    startsAt: event.startsAt,
  };
}

export function createEventsService({
  db,
  publish,
  listCache,
  wakeEmailOutbox,
  emailChangeDelaySeconds,
}: {
  db: pg.Pool;
  // Announce a committed change (live.ts). Never throws.
  publish: (update: LiveUpdate) => Promise<void>;
  // The public list cache (list-cache.ts). Its invalidate never throws.
  listCache: ListCache;
  // Tells the outbox worker that emails were committed. Returns at once.
  wakeEmailOutbox: () => void;
  // How long a "time or place changed" email waits before it is sent.
  emailChangeDelaySeconds: number;
}): EventsService {
  async function getOne(id: number): Promise<PublicEvent | null> {
    const { rows } = await db.query<PublicEventRow>(`${PUBLIC_EVENT_SELECT} WHERE e.id = $1`, [id]);
    return rows[0] ? toPublicEvent(rows[0]) : null;
  }

  // One page of the public list straight from Postgres: the cache's loader.
  async function loadPublicPage(query: ListEventsQuery): Promise<Page<PublicEvent>> {
    const scope = publicListScope(query);
    const after = query.cursor === undefined ? null : decodeCursor(query.cursor, scope, cursorKeySchema);

    // Each condition is fixed SQL text with a $n placeholder; only the
    // values vary, and they travel separately as parameters.
    const values: unknown[] = [];
    const param = (value: unknown) => {
      values.push(value);
      return `$${values.length}`;
    };
    const conditions: string[] = [];
    if (query.from === undefined && query.to === undefined) {
      // "Upcoming", judged by the database's clock.
      conditions.push("e.starts_at > now()");
    } else {
      if (query.from !== undefined) conditions.push(`e.starts_at >= ${param(query.from)}::timestamptz`);
      if (query.to !== undefined) conditions.push(`e.starts_at < ${param(query.to)}::timestamptz`);
    }
    // Text search: every word must be somewhere in the title, description or
    // location, in any order. ILIKE ignores case. '%word%' can't use a normal
    // index (it isn't sorted by what's in the middle), so Postgres reads the
    // rows the date conditions leave and checks each one.
    for (const word of query.q === undefined ? [] : searchWords(query.q)) {
      const pattern = param(containsPattern(word));
      conditions.push(`(e.title ILIKE ${pattern} OR e.description ILIKE ${pattern} OR e.location ILIKE ${pattern})`);
    }
    // Keyset: "everything after the last row of the previous page". The
    // row-value comparison (a, b) > (x, y) means a > x, or a = x and b > y:
    // exactly the ORDER BY, so the (starts_at, id) index can jump straight
    // to the spot, however deep the page.
    if (after) {
      conditions.push(`(e.starts_at, e.id) > (${param(after.startsAt)}::timestamptz, ${param(after.id)})`);
    }

    // Fetch one extra row to learn whether there's another page.
    const { rows } = await db.query<PublicEventRow>(
      `${PUBLIC_EVENT_SELECT}
       WHERE ${conditions.join(" AND ")}
       ORDER BY e.starts_at, e.id
       LIMIT ${param(query.limit + 1)}`,
      values,
    );
    return buildPage({
      rows,
      limit: query.limit,
      scope,
      toItem: toPublicEvent,
      keyOf: (row): CursorKey => ({ startsAt: row.starts_at_key, id: row.id }),
    });
  }

  return {
    async create(organizerId, input) {
      // starts_at is sent as the client's string ("...+01:00"), not a JS
      // Date: Postgres parses the offset itself and keeps microseconds.
      // seats_booked, status and version take their defaults.
      const id = await withTransaction(db, async (client) => {
        await lockActiveUser(client, organizerId);
        const { rows } = await client.query<{ id: number }>(
          `INSERT INTO events (organizer_id, title, description, location, starts_at, total_seats)
           VALUES ($1, $2, $3, $4, $5, $6)
           RETURNING id`,
          [organizerId, input.title, input.description, input.location, input.startsAt, input.totalSeats],
        );
        const row = rows[0];
        if (!row) throw new Error("insert returned no row");
        return row.id;
      });
      // Read it back through the one public read path, so the response is
      // exactly what GET /v1/events/:id returns (organizer name included).
      // AFTER COMMIT (withTransaction returns after it): a new event is
      // a real change to the public list, so make every cached page miss.
      // Awaited, so the organizer's next list request already sees it.
      await listCache.invalidate();
      const event = await getOne(id);
      if (!event) throw new Error(`event ${id} vanished right after insert`);
      return event;
    },
    getOne,

    async listPublic(parsed) {
      // One spelling of from / to (UTC), so equivalent queries share a cache
      // key and a cursor scope. Cache-aside (issue 019): Redis first, this
      // query only on a miss. The page holds public data only, the same for
      // every reader, so one cached copy can serve everyone.
      const query = canonicalListQuery(parsed);
      // A search skips the cache. Every spelling would be a key of its own, so
      // it would hardly ever be asked for twice, and anyone could fill Redis
      // by searching for random words.
      if (query.q !== undefined) return loadPublicPage(query);
      return listCache.getOrLoad(listCacheFilter(query), query.cursor, () => loadPublicPage(query));
    },

    async listMine(organizerId, query) {
      const scope = myEventsScope(organizerId);
      const after = query.cursor === undefined ? null : decodeCursor(query.cursor, scope, cursorKeySchema);
      const { text, values } = myEventsPageQuery(organizerId, after, query.limit);
      const { rows } = await db.query<PublicEventRow>(text, values);
      return buildPage({
        rows,
        limit: query.limit,
        scope,
        toItem: toPublicEvent,
        keyOf: (row): CursorKey => ({ startsAt: row.starts_at_key, id: row.id }),
      });
    },

    async cancel(id, userId) {
      // Two tries at most: see the end of the loop.
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        // One conditional UPDATE: the check ("mine, scheduled, not started")
        // and the change happen in a single statement, under the row lock.
        // Two cancels at the same moment queue on that lock; the second one
        // re-checks WHERE against the committed row, sees 'cancelled' and
        // updates nothing. No read-then-write gap for a race to slip into.
        // status, cancelled_at and version change together, so the CHECK
        // "cancelled iff cancelled_at is set" always holds. Bookings are
        // never touched: cancel is a soft delete (a status), not a DELETE.
        //
        // The emails to attendees are queued in the same transaction (a
        // transactional outbox, email/outbox.ts): the event is cancelled and
        // everyone will be told, or neither. Only if the UPDATE changed the
        // row, so a repeated cancel emails nobody again.
        const cancelled = await withTransaction(db, async (client) => {
          const { rowCount } = await client.query(
            `UPDATE events
             SET status = 'cancelled', cancelled_at = now(), version = version + 1, updated_at = now()
             WHERE id = $1 AND organizer_id = $2 AND status = 'scheduled' AND starts_at > now()`,
            [id, userId],
          );
          if (rowCount !== 1) return false;
          await queueEventEmails(client, { eventId: id, kind: "event_cancelled" });
          return true;
        });
        if (cancelled) {
          // AFTER COMMIT (withTransaction returns after it), only on a real
          // change (not on the idempotent repeat below).
          wakeEmailOutbox();
          // Invalidate the public list cache (issue 019), awaited so the
          // organizer's next list request sees the change, then publish the
          // live update (issue 018).
          await listCache.invalidate();
          const event = await getOne(id);
          if (!event) throw new Error(`event ${id} vanished right after cancel`);
          // Not awaited: the answer to the organizer doesn't wait for Redis,
          // and publish never throws (a failure is logged).
          void publish(liveUpdateOf(event));
          return event;
        }

        // Zero rows: work out which condition failed. The order matters:
        // existence, then ownership, then state. Ownership comes before
        // "already cancelled = success", so a stranger never gets a 200.
        const { rows } = await db.query<{ organizer_id: number; status: string; started: boolean }>(
          "SELECT organizer_id, status, starts_at <= now() AS started FROM events WHERE id = $1",
          [id],
        );
        const row = rows[0];
        if (!row) throw eventNotFound();
        // 403, not 404: every event is public, so saying "not yours" reveals
        // nothing the stranger couldn't see on the event page.
        if (row.organizer_id !== userId) {
          throw new AppError(403, "FORBIDDEN", "Only the organizer can cancel this event");
        }
        // Idempotent: cancelling a cancelled event is a success with the
        // current state, and changes nothing (version stays the same).
        if (row.status === "cancelled") {
          const event = await getOne(id);
          if (!event) throw eventNotFound();
          return event;
        }
        if (row.started) throw new AppError(409, "EVENT_STARTED", "The event has already started");
        // Mine, scheduled and upcoming, yet the UPDATE matched nothing: the
        // row changed between the two statements (e.g. an edit moved
        // starts_at, issue 011). Try once more.
      }
      throw new Error(`cancel of event ${id} kept racing with other changes`);
    },

    async edit(id, userId, input) {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        // One transaction, as in cancel: the change and the emails about it.
        // edited is undefined when the UPDATE matched no row.
        let edited: { moved: boolean } | undefined;
        try {
          edited = await withTransaction(db, async (client) => {
            const { rows } = await client.query<{ moved: boolean }>(EDIT_EVENT_SQL, [
              id,
              userId,
              input.title ?? null,
              input.description ?? null,
              input.location ?? null,
              input.startsAt ?? null,
              input.totalSeats ?? null,
            ]);
            if (rows[0]?.moved) {
              await queueEventEmails(client, {
                eventId: id,
                kind: "event_changed",
                delaySeconds: emailChangeDelaySeconds,
              });
            }
            return rows[0];
          });
        } catch (err) {
          // The database, not a SELECT-then-check in JavaScript, decides
          // whether there are enough seats: it checks the row as it is at
          // the moment of the write, after any booking that got the lock first.
          if (isCheckViolation(err, "events_seats_booked_within_total")) {
            throw new AppError(409, "SEATS_BELOW_BOOKED", "Total seats can't be lower than the seats already booked");
          }
          throw err;
        }
        if (edited) {
          // AFTER COMMIT, as in cancel.
          if (edited.moved) wakeEmailOutbox();
          // Invalidate the public list cache (issue 019), then publish the
          // live update (issue 018).
          await listCache.invalidate();
          const event = await getOne(id);
          if (!event) throw new Error(`event ${id} vanished right after edit`);
          void publish(liveUpdateOf(event));
          return event;
        }

        // Zero rows: work out which condition failed, in the same order as
        // cancel: existence, ownership, then state.
        const { rows } = await db.query<{ organizer_id: number; status: string; started: boolean }>(
          "SELECT organizer_id, status, starts_at <= now() AS started FROM events WHERE id = $1",
          [id],
        );
        const row = rows[0];
        if (!row) throw eventNotFound();
        if (row.organizer_id !== userId) {
          throw new AppError(403, "FORBIDDEN", "Only the organizer can edit this event");
        }
        if (row.status === "cancelled") throw new AppError(409, "EVENT_CANCELLED", "The event has been cancelled");
        if (row.started) throw new AppError(409, "EVENT_STARTED", "The event has already started");
        // Looked editable on lookup, yet the UPDATE matched nothing: the row
        // changed between the two statements. Try once more.
      }
      throw new Error(`edit of event ${id} kept racing with other changes`);
    },

    async listAttendees(eventId, userId, query) {
      // Authorization first, before decoding the cursor or reading a single
      // attendee: existence (404), then ownership (403). 403 and not 404,
      // because the event itself is public: saying "not yours" reveals
      // nothing a stranger couldn't see on the event page. The organizer of
      // an event never changes, so this check can't go stale before the
      // page query below.
      const { rows: events } = await db.query<{ organizer_id: number }>(
        "SELECT organizer_id FROM events WHERE id = $1",
        [eventId],
      );
      const event = events[0];
      if (!event) throw eventNotFound();
      if (event.organizer_id !== userId) {
        throw new AppError(403, "FORBIDDEN", "Only the organizer can see who has booked this event");
      }

      const scope = attendeesScope(eventId);
      const after = query.cursor === undefined ? null : decodeCursor(query.cursor, scope, attendeeCursorKeySchema);
      const { text, values } = attendeesPageQuery(eventId, after, query.limit);
      const { rows } = await db.query<AttendeeRow>(text, values);
      return buildPage({
        rows,
        limit: query.limit,
        scope,
        toItem: (row): Attendee => ({
          bookingId: row.id,
          displayName: row.display_name,
          email: row.email,
          bookedAt: row.created_at.toISOString(),
        }),
        keyOf: (row): AttendeeCursorKey => ({ bookedAt: row.created_at_key, id: row.id }),
      });
    },
  };
}
