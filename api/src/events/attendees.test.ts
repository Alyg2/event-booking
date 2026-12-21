import type pg from "pg";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeCursor } from "../pagination.js";
import { useTestApp } from "../testing/app.js";
import { seatCountMismatches } from "../testing/invariants.js";
import { attendeesPageQuery, myEventsScope } from "./service.js";

const { app, db, createUser } = useTestApp();

let organizer: { id: number; token: string };

beforeEach(async () => {
  const org = await createUser({ displayName: "Org" });
  organizer = { id: org.user.id, token: org.accessToken };
});

// The direct inserts below keep seats_booked in step with active bookings.
afterEach(async () => {
  expect(await seatCountMismatches(db)).toEqual([]);
});

async function insertEvent(fields: { organizerId?: number; cancelled?: boolean } = {}): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO events (organizer_id, title, location, starts_at, total_seats, status, cancelled_at)
     VALUES ($1, 'Gig', 'Hall', '2030-01-01T19:00:00Z', 100, $2, $3) RETURNING id`,
    [fields.organizerId ?? organizer.id, fields.cancelled ? "cancelled" : "scheduled", fields.cancelled ? new Date() : null],
  );
  return rows[0]!.id;
}

// Insert a booking directly, so tests can write any created_at (down to the
// microsecond) and any status. Keeps seats_booked right for active ones.
async function insertBooking(
  eventId: number,
  userId: number,
  fields: { createdAt?: string; cancelled?: boolean } = {},
): Promise<number> {
  const cancelled = fields.cancelled ?? false;
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO bookings (event_id, user_id, status, cancelled_at, created_at)
     VALUES ($1, $2, $3, $4, COALESCE($5::timestamptz, now())) RETURNING id`,
    [eventId, userId, cancelled ? "cancelled" : "active", cancelled ? new Date() : null, fields.createdAt ?? null],
  );
  if (!cancelled) await db.query("UPDATE events SET seats_booked = seats_booked + 1 WHERE id = $1", [eventId]);
  return rows[0]!.id;
}

// The same insert on a given client (for the EXPLAIN test's transaction).
async function insertEventWith(client: pg.PoolClient): Promise<number> {
  const { rows } = await client.query<{ id: number }>(
    `INSERT INTO events (organizer_id, title, location, starts_at, total_seats)
     VALUES ($1, 'Gig', 'Hall', '2030-01-01T19:00:00Z', 100) RETURNING id`,
    [organizer.id],
  );
  return rows[0]!.id;
}

const list = (eventId: number | string, query: Record<string, string> = {}, token: string | null = organizer.token) => {
  const req = request(app).get(`/v1/events/${eventId}/attendees`).query(query);
  return token === null ? req : req.set("Authorization", `Bearer ${token}`);
};

// Follow nextCursor to the end; returns every booking id in order.
async function allIds(eventId: number, query: Record<string, string> = {}): Promise<number[]> {
  const ids: number[] = [];
  let cursor: string | null = null;
  do {
    const res = await list(eventId, cursor ? { ...query, cursor } : query);
    expect(res.status).toBe(200);
    ids.push(...res.body.data.map((item: { bookingId: number }) => item.bookingId));
    cursor = res.body.nextCursor;
  } while (cursor);
  return ids;
}

describe("GET /v1/events/:id/attendees", () => {
  it("returns 401 without a valid token", async () => {
    const eventId = await insertEvent();

    const noToken = await list(eventId, {}, null);
    const badToken = await list(eventId, {}, "not-a-token");

    expect(noToken.status).toBe(401);
    expect(noToken.body.error.code).toBe("UNAUTHENTICATED");
    expect(badToken.status).toBe(401);
  });

  it("returns 404 EVENT_NOT_FOUND for an unknown event, and 400 for a malformed id", async () => {
    const unknown = await list(999999);
    const malformed = await list("abc");

    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe("EVENT_NOT_FOUND");
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe("VALIDATION_FAILED");
  });

  it("returns 403 FORBIDDEN to anyone but the organizer, even someone who booked", async () => {
    const eventId = await insertEvent();
    const attendee = await createUser();
    await insertBooking(eventId, attendee.user.id);

    const res = await list(eventId, {}, attendee.accessToken);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
    expect(JSON.stringify(res.body)).not.toContain(attendee.user.email);
  });

  it("returns { data, nextCursor } with booking id, display name, email and booked-at only", async () => {
    const eventId = await insertEvent();
    const ann = await createUser({ displayName: "Ann", email: "ann@example.com" });
    const bookingId = await insertBooking(eventId, ann.user.id, { createdAt: "2029-06-01T10:00:00.123456Z" });

    const res = await list(eventId);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [{ bookingId, displayName: "Ann", email: "ann@example.com", bookedAt: "2029-06-01T10:00:00.123Z" }],
      nextCursor: null,
    });
  });

  it("lists active bookings only, in booking order (created_at, then booking id)", async () => {
    const eventId = await insertEvent();
    const [a, b, c, d] = await Promise.all([createUser(), createUser(), createUser(), createUser()]);
    const late = await insertBooking(eventId, a!.user.id, { createdAt: "2029-06-03T10:00:00Z" });
    const tieA = await insertBooking(eventId, b!.user.id, { createdAt: "2029-06-02T10:00:00Z" });
    const tieB = await insertBooking(eventId, c!.user.id, { createdAt: "2029-06-02T10:00:00Z" });
    await insertBooking(eventId, d!.user.id, { createdAt: "2029-06-01T10:00:00Z", cancelled: true });
    // Another event's attendee never shows up here.
    const otherEvent = await insertEvent();
    await insertBooking(otherEvent, d!.user.id);

    expect(await allIds(eventId)).toEqual([tieA, tieB, late]);
  });

  it("pages through every attendee exactly once, across ties and microseconds", async () => {
    const eventId = await insertEvent();
    // created_at values that differ only in microseconds (a JS Date would
    // merge them), with ties, inserted out of order.
    const times = [
      "2029-06-01T10:00:00.000002Z",
      "2029-06-01T10:00:00.000001Z",
      "2029-06-01T10:00:00.000002Z",
      "2029-07-01T10:00:00Z",
      "2029-05-01T10:00:00Z",
      "2029-06-01T10:00:00.000001Z",
      "2029-07-01T10:00:00Z",
    ];
    const inserted: { time: string; id: number }[] = [];
    for (const time of times) {
      const user = await createUser();
      inserted.push({ time, id: await insertBooking(eventId, user.user.id, { createdAt: time }) });
    }
    inserted.sort((x, y) => (x.time === y.time ? x.id - y.id : x.time < y.time ? -1 : 1));
    const expected = inserted.map((row) => row.id);

    for (const limit of ["1", "2", "3"]) {
      expect(await allIds(eventId, { limit }), `limit ${limit}`).toEqual(expected);
    }
  });

  it("keeps paging stable when someone books or cancels between pages", async () => {
    const eventId = await insertEvent();
    const users = await Promise.all([createUser(), createUser(), createUser(), createUser()]);
    const first = await insertBooking(eventId, users[0]!.user.id, { createdAt: "2029-06-01T10:00:00Z" });
    const second = await insertBooking(eventId, users[1]!.user.id, { createdAt: "2029-06-02T10:00:00Z" });
    const third = await insertBooking(eventId, users[2]!.user.id, { createdAt: "2029-06-03T10:00:00Z" });

    const page1 = await list(eventId, { limit: "2" });
    // The first attendee cancels and a new one books after page 1 was read.
    await db.query("UPDATE bookings SET status = 'cancelled', cancelled_at = now() WHERE id = $1", [first]);
    await db.query("UPDATE events SET seats_booked = seats_booked - 1 WHERE id = $1", [eventId]);
    const newest = await insertBooking(eventId, users[3]!.user.id, { createdAt: "2029-06-04T10:00:00Z" });
    const page2 = await list(eventId, { limit: "2", cursor: page1.body.nextCursor });

    // Nothing skipped, nothing repeated: the cursor is a position, not an offset.
    expect(page1.body.data.map((item: { bookingId: number }) => item.bookingId)).toEqual([first, second]);
    expect(page2.body.data.map((item: { bookingId: number }) => item.bookingId)).toEqual([third, newest]);
  });

  it("defaults to 20 per page and caps the page size at 50", async () => {
    const eventId = await insertEvent();
    for (let n = 0; n < 21; n += 1) {
      const user = await createUser();
      await insertBooking(eventId, user.user.id);
    }

    const first = await list(eventId);
    const tooBig = await list(eventId, { limit: "51" });

    expect(first.body.data).toHaveLength(20);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    expect(tooBig.status).toBe(400);
    expect(tooBig.body.error.code).toBe("VALIDATION_FAILED");
  });

  it("refuses a cursor from another event's attendee list, another list, or garbage", async () => {
    const eventA = await insertEvent();
    const eventB = await insertEvent();
    for (const eventId of [eventA, eventB]) {
      for (let n = 0; n < 2; n += 1) {
        const user = await createUser();
        await insertBooking(eventId, user.user.id);
      }
    }
    const fromA = (await list(eventA, { limit: "1" })).body.nextCursor;
    const myEventsCursor = encodeCursor(myEventsScope(organizer.id), { startsAt: "2030-01-01T10:00:00.000000Z", id: 1 });

    for (const cursor of [fromA, myEventsCursor, "nonsense"]) {
      const res = await list(eventB, { cursor });
      expect(res.status, cursor).toBe(400);
      expect(res.body.error.code).toBe("INVALID_CURSOR");
    }
  });

  it("still shows the attendees of a cancelled event to its organizer", async () => {
    // Cancelling an event leaves bookings active (issue 010), and the
    // organizer may need to contact those people, so the list stays open.
    const eventId = await insertEvent({ cancelled: true });
    const ann = await createUser();
    const bookingId = await insertBooking(eventId, ann.user.id);

    expect(await allIds(eventId)).toEqual([bookingId]);
  });

  it("never puts attendee data on the public event endpoints", async () => {
    const eventId = await insertEvent();
    const ann = await createUser({ email: "secret-ann@example.com", displayName: "Secret Ann" });
    await insertBooking(eventId, ann.user.id);

    const one = await request(app).get(`/v1/events/${eventId}`);
    const page = await request(app).get("/v1/events").query({ to: "2031-01-01T00:00:00Z" });

    expect(page.body.data.map((event: { id: number }) => event.id)).toContain(eventId);
    for (const body of [one.body, page.body]) {
      expect(JSON.stringify(body)).not.toContain("secret-ann@example.com");
      expect(JSON.stringify(body)).not.toContain("Secret Ann");
    }
  });

  it("answers the page query with the (event_id, created_at, id) index", async () => {
    // On an empty table the planner can't tell indexes apart and may pick
    // bookings_one_active (event_id, user_id) and then sort. So this check
    // runs against a realistic shape instead: one event with 2,000 attendees,
    // fresh statistics (ANALYZE), all inside a transaction that is rolled
    // back. Then reading 21 rows in order from the matching index clearly
    // beats finding all 2,000 and sorting them.
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const eventId = await insertEventWith(client);
      await client.query(
        `INSERT INTO users (email, password_hash, display_name)
         SELECT 'plan' || n || '@example.com', 'x', 'Plan ' || n FROM generate_series(1, 2000) AS n`,
      );
      await client.query(
        `INSERT INTO bookings (event_id, user_id, created_at)
         SELECT $1, u.id, '2029-01-01T00:00:00Z'::timestamptz + u.id * interval '1 second'
         FROM users u WHERE u.email LIKE 'plan%'`,
        [eventId],
      );
      await client.query("UPDATE events SET seats_booked = 2000, total_seats = 2000 WHERE id = $1", [eventId]);
      await client.query("ANALYZE users");
      await client.query("ANALYZE bookings");
      const query = attendeesPageQuery(eventId, { bookedAt: "2029-01-01T00:10:00.000000Z", id: 5 }, 20);
      const { rows } = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN ${query.text}`, query.values);
      const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
      expect(plan).toContain("bookings_event_created_at_id_idx");
      expect(plan).not.toContain("Sort");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
