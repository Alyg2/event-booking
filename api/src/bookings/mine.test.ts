import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { encodeCursor } from "../pagination.js";
import { myEventsScope } from "../events/service.js";
import { useTestApp } from "../testing/app.js";
import { seatCountMismatches } from "../testing/invariants.js";
import { myBookingsPageQuery } from "./service.js";

const { app, db, createUser } = useTestApp();

let me: { id: number; token: string };
let organizer: { id: number; token: string };

beforeEach(async () => {
  const attendee = await createUser({ displayName: "Ann" });
  me = { id: attendee.user.id, token: attendee.accessToken };
  const org = await createUser({ displayName: "Org" });
  organizer = { id: org.user.id, token: org.accessToken };
});

// The direct inserts below keep seats_booked in step with active bookings.
afterEach(async () => {
  expect(await seatCountMismatches(db)).toEqual([]);
});

// Insert straight into the table, so tests can write any starts_at (past,
// future, with microseconds). Returns the new id.
async function insertEvent(startsAt: string, fields: { cancelled?: boolean } = {}): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO events (organizer_id, title, location, starts_at, total_seats, status, cancelled_at)
     VALUES ($1, 'Gig', 'Hall', $2, 10, $3, $4) RETURNING id`,
    [organizer.id, startsAt, fields.cancelled ? "cancelled" : "scheduled", fields.cancelled ? new Date() : null],
  );
  return rows[0]!.id;
}

// Insert a booking directly (any user, any status), keeping the event's
// seats_booked counter right for active ones. Returns the booking id.
async function insertBooking(
  eventId: number,
  fields: { userId?: number; cancelled?: boolean } = {},
): Promise<number> {
  const cancelled = fields.cancelled ?? false;
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO bookings (event_id, user_id, status, cancelled_at) VALUES ($1, $2, $3, $4) RETURNING id`,
    [eventId, fields.userId ?? me.id, cancelled ? "cancelled" : "active", cancelled ? new Date() : null],
  );
  if (!cancelled) await db.query("UPDATE events SET seats_booked = seats_booked + 1 WHERE id = $1", [eventId]);
  return rows[0]!.id;
}

const list = (query: Record<string, string> = {}, token = me.token) =>
  request(app).get("/v1/me/bookings").set("Authorization", `Bearer ${token}`).query(query);

// Follow nextCursor until the last page; returns every booking id in order.
async function allIds(query: Record<string, string> = {}): Promise<number[]> {
  const ids: number[] = [];
  let cursor: string | null = null;
  do {
    const res = await list(cursor ? { ...query, cursor } : query);
    expect(res.status).toBe(200);
    ids.push(...res.body.data.map((item: { id: number }) => item.id));
    cursor = res.body.nextCursor;
  } while (cursor);
  return ids;
}

// Through the real endpoints, so created_at and details_changed_at come
// from the database clock in the order things really happened.
async function bookViaApi(eventId: number): Promise<number> {
  const res = await request(app)
    .post(`/v1/events/${eventId}/bookings`)
    .set("Authorization", `Bearer ${me.token}`)
    .set("Idempotency-Key", `key-${eventId}-${Math.random()}`);
  expect(res.status).toBe(201);
  return res.body.id;
}

async function editViaApi(eventId: number, body: Record<string, unknown>): Promise<void> {
  const res = await request(app)
    .patch(`/v1/events/${eventId}`)
    .set("Authorization", `Bearer ${organizer.token}`)
    .send(body);
  expect(res.status).toBe(200);
}

describe("GET /v1/me/bookings", () => {
  it("returns 401 without a valid token", async () => {
    const noToken = await request(app).get("/v1/me/bookings");
    const badToken = await list({}, "not-a-token");

    expect(noToken.status).toBe(401);
    expect(noToken.body.error.code).toBe("UNAUTHENTICATED");
    expect(badToken.status).toBe(401);
  });

  it("returns each booking with its event summary and labels", async () => {
    const eventId = await insertEvent("2030-01-01T19:00:00Z");
    const bookingId = await insertBooking(eventId);
    const own = await request(app).get(`/v1/bookings/${bookingId}`).set("Authorization", `Bearer ${me.token}`);

    const res = await list();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [
        {
          id: bookingId,
          status: "active",
          createdAt: own.body.createdAt,
          cancelledAt: null,
          event: { id: eventId, title: "Gig", startsAt: "2030-01-01T19:00:00.000Z", location: "Hall", status: "scheduled" },
          eventCancelled: false,
          detailsChanged: false,
        },
      ],
      nextCursor: null,
    });
  });

  it("defaults to upcoming: future events only, active and cancelled bookings, soonest first", async () => {
    const later = await insertBooking(await insertEvent("2031-01-01T10:00:00Z"));
    const soon = await insertBooking(await insertEvent("2030-01-01T10:00:00Z"), { cancelled: true });
    await insertBooking(await insertEvent("2001-01-01T10:00:00Z"));

    const res = await list();
    const explicit = await list({ when: "upcoming" });

    expect(res.body.data.map((item: { id: number }) => item.id)).toEqual([soon, later]);
    expect(res.body.data[0]).toMatchObject({ status: "cancelled", cancelledAt: expect.any(String) });
    expect(explicit.body).toEqual(res.body);
  });

  it("past: events that have started, most recent first", async () => {
    const old = await insertBooking(await insertEvent("2001-01-01T10:00:00Z"));
    const recent = await insertBooking(await insertEvent("2020-01-01T10:00:00Z"), { cancelled: true });
    await insertBooking(await insertEvent("2030-01-01T10:00:00Z"));

    expect(await allIds({ when: "past" })).toEqual([recent, old]);
  });

  it("refuses any other when with 400 VALIDATION_FAILED", async () => {
    for (const when of ["all", "UPCOMING", ""]) {
      const res = await list({ when });
      expect(res.status, when).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }
  });

  it("breaks starts_at ties by booking id ascending, in both directions", async () => {
    // Same event, booked, cancelled, booked again: two bookings with the
    // same starts_at. And two events at the same instant.
    const sameTime = "2030-06-01T10:00:00Z";
    const a = await insertBooking(await insertEvent(sameTime), { cancelled: true });
    const tieEvent = await insertEvent(sameTime);
    const b = await insertBooking(tieEvent, { cancelled: true });
    const c = await insertBooking(tieEvent);
    const early = await insertBooking(await insertEvent("2030-01-01T10:00:00Z"));

    const pastTime = "2020-06-01T10:00:00Z";
    const p1 = await insertBooking(await insertEvent(pastTime));
    const p2 = await insertBooking(await insertEvent(pastTime));
    const pOld = await insertBooking(await insertEvent("2019-01-01T10:00:00Z"));

    for (const limit of ["1", "2", "20"]) {
      expect(await allIds({ limit }), `upcoming limit ${limit}`).toEqual([early, a, b, c]);
      expect(await allIds({ when: "past", limit }), `past limit ${limit}`).toEqual([p1, p2, pOld]);
    }
  });

  it("pages through every booking exactly once, across ties and microseconds", async () => {
    const upcomingTimes = [
      "2030-01-01T10:00:00.000002Z",
      "2030-01-01T10:00:00.000001Z",
      "2030-01-01T10:00:00.000002Z",
      "2031-05-05T10:00:00Z",
      "2029-05-05T10:00:00Z",
      "2030-01-01T10:00:00.000001Z",
    ];
    const pastTimes = [
      "2010-01-01T10:00:00.000002Z",
      "2010-01-01T10:00:00.000001Z",
      "2010-01-01T10:00:00.000002Z",
      "2005-05-05T10:00:00Z",
      "2015-05-05T10:00:00Z",
    ];
    const upcoming = [];
    for (const time of upcomingTimes) upcoming.push({ time, id: await insertBooking(await insertEvent(time)) });
    const past = [];
    for (const time of pastTimes) past.push({ time, id: await insertBooking(await insertEvent(time)) });
    // The ISO strings all have the same shape, so string order is time order.
    upcoming.sort((x, y) => (x.time === y.time ? x.id - y.id : x.time < y.time ? -1 : 1));
    past.sort((x, y) => (x.time === y.time ? x.id - y.id : x.time < y.time ? 1 : -1));

    for (const limit of ["1", "2", "3"]) {
      expect(await allIds({ limit }), `upcoming limit ${limit}`).toEqual(upcoming.map((row) => row.id));
      expect(await allIds({ when: "past", limit }), `past limit ${limit}`).toEqual(past.map((row) => row.id));
    }
  });

  it("defaults to 20 per page and caps the page size at 50", async () => {
    for (let day = 1; day <= 21; day += 1) {
      await insertBooking(await insertEvent(`2030-01-${String(day).padStart(2, "0")}T10:00:00Z`));
    }

    const first = await list();
    const tooBig = await list({ limit: "51" });

    expect(first.body.data).toHaveLength(20);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    expect(tooBig.status).toBe(400);
    expect(tooBig.body.error.code).toBe("VALIDATION_FAILED");
  });

  it("only ever shows the caller's own bookings", async () => {
    const other = await createUser();
    const future = await insertEvent("2030-01-01T10:00:00Z");
    const past = await insertEvent("2001-01-01T10:00:00Z");
    const mine = await insertBooking(future);
    await insertBooking(future, { userId: other.user.id });
    await insertBooking(past, { userId: other.user.id });
    await insertBooking(await insertEvent("2030-02-01T10:00:00Z"), { userId: other.user.id, cancelled: true });

    expect(await allIds()).toEqual([mine]);
    expect(await allIds({ when: "past" })).toEqual([]);
    // And the other user sees theirs, not mine.
    const theirs = await list({}, other.accessToken);
    expect(theirs.body.data).toHaveLength(2);
    expect(theirs.body.data.map((item: { id: number }) => item.id)).not.toContain(mine);
  });

  it("a cursor only works for the filter and the user that made it", async () => {
    for (const day of ["01", "02"]) {
      await insertBooking(await insertEvent(`2030-01-${day}T10:00:00Z`));
      await insertBooking(await insertEvent(`2001-01-${day}T10:00:00Z`));
    }
    const upcomingCursor = (await list({ limit: "1" })).body.nextCursor;
    const pastCursor = (await list({ when: "past", limit: "1" })).body.nextCursor;
    const other = await createUser();
    const myEventsCursor = encodeCursor(myEventsScope(me.id), { startsAt: "2030-01-01T10:00:00.000000Z", id: 1 });

    const attempts = [
      list({ when: "past", cursor: upcomingCursor }),
      list({ when: "upcoming", cursor: pastCursor }),
      list({ cursor: upcomingCursor }, other.accessToken),
      list({ cursor: myEventsCursor }),
      list({ cursor: "nonsense" }),
    ];
    for (const res of await Promise.all(attempts)) {
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("INVALID_CURSOR");
    }
    // The right filter still accepts it.
    expect((await list({ when: "past", cursor: pastCursor })).status).toBe(200);
  });

  it("labels bookings of cancelled events", async () => {
    const cancelledEvent = await insertEvent("2030-01-01T10:00:00Z", { cancelled: true });
    const booking = await insertBooking(cancelledEvent);
    await insertBooking(await insertEvent("2030-02-01T10:00:00Z"));

    const res = await list();

    expect(res.body.data.map((item: { id: number; eventCancelled: boolean }) => [item.id, item.eventCancelled])).toEqual([
      [booking, true],
      [expect.any(Number), false],
    ]);
    expect(res.body.data[0].event.status).toBe("cancelled");
  });

  it("detailsChanged: true when the location or time changed after I booked", async () => {
    const moved = await insertEvent("2030-01-01T10:00:00Z");
    const retimed = await insertEvent("2030-02-01T10:00:00Z");
    await bookViaApi(moved);
    await bookViaApi(retimed);
    await editViaApi(moved, { location: "Another hall" });
    await editViaApi(retimed, { startsAt: "2030-02-02T10:00:00Z" });

    const res = await list();

    expect(res.body.data.map((item: { detailsChanged: boolean }) => item.detailsChanged)).toEqual([true, true]);
    expect(res.body.data[0].event.location).toBe("Another hall");
  });

  it("detailsChanged: false when the change happened before I booked, or was only the title", async () => {
    const changedBefore = await insertEvent("2030-01-01T10:00:00Z");
    const typoFix = await insertEvent("2030-02-01T10:00:00Z");
    await editViaApi(changedBefore, { location: "Another hall" });
    await bookViaApi(changedBefore);
    await bookViaApi(typoFix);
    await editViaApi(typoFix, { title: "Gig (fixed typo)", description: "Now with a description" });

    const res = await list();

    expect(res.body.data.map((item: { detailsChanged: boolean }) => item.detailsChanged)).toEqual([false, false]);
    expect(res.body.data[1].event.title).toBe("Gig (fixed typo)");
  });

  it("finds the user's bookings through the user_id index", async () => {
    // On a near-empty table the planner can't tell plans apart (a full scan
    // of 3 rows is as cheap as anything) and its choice flips with
    // statistics noise. So this check runs against a realistic shape
    // instead, like the attendee-list EXPLAIN test: 200 events (half past,
    // half upcoming), 2,000 other users with 5 bookings each, and me with
    // about 6, with fresh statistics (ANALYZE), all inside a transaction that is
    // rolled back. Then finding my few rows through bookings_user_id_idx
    // clearly beats reading all 10,000 bookings. The join + ORDER BY
    // e.starts_at can't come from one index (the sort column lives in
    // events), so a Sort over my few rows is expected; a full scan of
    // bookings is not.
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO events (organizer_id, title, location, starts_at, total_seats)
         SELECT $1, 'Plan ' || n, 'Hall', now() + (n - 100) * interval '1 day', 1000
         FROM generate_series(1, 200) AS n`,
        [organizer.id],
      );
      await client.query(
        `INSERT INTO users (email, password_hash, display_name)
         SELECT 'plan' || n || '@example.com', 'x', 'Plan ' || n FROM generate_series(1, 2000) AS n`,
      );
      // Each other user books every 40th event (5 each); I book every 33rd (about 6).
      await client.query(
        `INSERT INTO bookings (event_id, user_id)
         SELECT e.id, u.id FROM users u JOIN events e ON (u.id + e.id) % 40 = 0
         WHERE u.email LIKE 'plan%' AND e.title LIKE 'Plan %'`,
      );
      await client.query(
        `INSERT INTO bookings (event_id, user_id)
         SELECT id, $1 FROM events WHERE title LIKE 'Plan %' AND id % 33 = 0`,
        [me.id],
      );
      await client.query("ANALYZE users");
      await client.query("ANALYZE events");
      await client.query("ANALYZE bookings");
      for (const when of ["upcoming", "past"] as const) {
        const query = myBookingsPageQuery(me.id, when, { startsAt: "2030-01-01T10:00:00.000000Z", id: 5 }, 20);
        const { rows } = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN ${query.text}`, query.values);
        const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
        expect(plan, when).toContain("bookings_user_id_idx");
        expect(plan, when).not.toMatch(/Seq Scan on bookings/);
      }
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
