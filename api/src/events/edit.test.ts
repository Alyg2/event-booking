import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestApp } from "../testing/app.js";

const { app, db, createUser } = useTestApp();

let owner: { id: number; token: string };

beforeEach(async () => {
  const { user, accessToken } = await createUser({ displayName: "Org" });
  owner = { id: user.id, token: accessToken };
});

// Insert straight into the table, so a test can write a past start time or a
// number of booked seats (bookings arrive in issue 012) without any endpoint.
async function insertEvent(fields: { startsAt?: string; seatsBooked?: number; status?: "cancelled" } = {}) {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO events (organizer_id, title, location, starts_at, total_seats, seats_booked, status, cancelled_at)
     VALUES ($1, 'Gig', 'Hall', $2, 10, $3, $4, CASE WHEN $4 = 'cancelled' THEN now() END) RETURNING id`,
    [owner.id, fields.startsAt ?? "2030-01-01T19:00:00Z", fields.seatsBooked ?? 0, fields.status ?? "scheduled"],
  );
  return rows[0]!.id;
}

const edit = (id: number | string, body: unknown, token: string | null = owner.token) => {
  const req = request(app).patch(`/v1/events/${id}`).send(body as object);
  return token === null ? req : req.set("Authorization", `Bearer ${token}`);
};

async function eventRow(id: number) {
  const { rows } = await db.query(
    `SELECT title, description, location, starts_at, total_seats, seats_booked, status,
            version, details_changed_at, updated_at
     FROM events WHERE id = $1`,
    [id],
  );
  return rows[0];
}

describe("PATCH /v1/events/:id", () => {
  it("returns 200 with the updated event, exactly as GET /v1/events/:id shows it", async () => {
    const id = await insertEvent();

    const res = await edit(id, { title: "Big gig", totalSeats: 20 });
    const one = await request(app).get(`/v1/events/${id}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(one.body);
    expect(res.body).toMatchObject({ id, title: "Big gig", totalSeats: 20, seatsLeft: 20, location: "Hall" });
  });

  it("changes only the fields that were sent", async () => {
    const id = await insertEvent();
    const before = await eventRow(id);

    await edit(id, { description: "Bring a friend" });
    const after = await eventRow(id);

    expect(after).toMatchObject({
      title: before.title,
      description: "Bring a friend",
      location: before.location,
      starts_at: before.starts_at,
      total_seats: before.total_seats,
    });
  });

  it("can set every editable field at once, and stores startsAt as the same instant in UTC", async () => {
    const id = await insertEvent();

    const res = await edit(id, {
      title: "New",
      description: "Desc",
      location: "Room 2",
      startsAt: "2031-06-01T20:00:00+02:00",
      totalSeats: 50,
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      title: "New",
      description: "Desc",
      location: "Room 2",
      startsAt: "2031-06-01T18:00:00.000Z",
      totalSeats: 50,
    });
  });

  it("bumps version and updated_at on every edit", async () => {
    const id = await insertEvent();
    const before = await eventRow(id);

    const first = await edit(id, { title: "One" });
    const second = await edit(id, { title: "One" });
    const after = await eventRow(id);

    expect(first.body.version).toBe(before.version + 1);
    expect(second.body.version).toBe(before.version + 2);
    expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
  });

  it("leaves details_changed_at alone when neither starts_at nor location changes", async () => {
    const id = await insertEvent();

    const res = await edit(id, { title: "Renamed", description: "x", totalSeats: 12 });

    expect(res.body.detailsChangedAt).toBeNull();
    expect((await eventRow(id)).details_changed_at).toBeNull();
  });

  it("sets details_changed_at when the location changes", async () => {
    const id = await insertEvent();

    const res = await edit(id, { location: "Other hall" });

    expect(res.body.detailsChangedAt).toEqual(expect.any(String));
    expect((await eventRow(id)).details_changed_at).toBeInstanceOf(Date);
  });

  it("sets details_changed_at when starts_at changes", async () => {
    const id = await insertEvent();

    const res = await edit(id, { startsAt: "2030-01-02T19:00:00Z" });

    expect(res.body.detailsChangedAt).toEqual(expect.any(String));
  });

  it("does not count sending the same location or the same instant as a change", async () => {
    // Same instant written in another timezone: 20:00+01:00 is 19:00Z.
    const id = await insertEvent();

    const res = await edit(id, { location: "Hall", startsAt: "2030-01-01T20:00:00+01:00" });

    expect(res.status).toBe(200);
    expect(res.body.detailsChangedAt).toBeNull();
    // Still an edit, so version moves.
    expect(res.body.version).toBe(2);
  });

  it("keeps the earlier details_changed_at when a later edit doesn't touch time or place", async () => {
    const id = await insertEvent();
    const moved = await edit(id, { location: "Other hall" });

    const renamed = await edit(id, { title: "Renamed" });

    expect(renamed.body.detailsChangedAt).toBe(moved.body.detailsChangedAt);
  });

  it("allows lowering totalSeats down to seats_booked", async () => {
    const id = await insertEvent({ seatsBooked: 4 });

    const res = await edit(id, { totalSeats: 4 });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ totalSeats: 4, seatsLeft: 0 });
  });

  it("returns 409 SEATS_BELOW_BOOKED when totalSeats would go below seats_booked, and changes nothing", async () => {
    const id = await insertEvent({ seatsBooked: 4 });

    const res = await edit(id, { totalSeats: 3, title: "Smaller" });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("SEATS_BELOW_BOOKED");
    expect(await eventRow(id)).toMatchObject({ total_seats: 10, title: "Gig", version: 1 });
  });

  it("returns 400 VALIDATION_FAILED for an empty body, an unknown field or a bad value, and changes nothing", async () => {
    const id = await insertEvent();

    for (const body of [{}, { seatsBooked: 0 }, { status: "cancelled" }, { totalSeats: 0 }, { title: "" }]) {
      const res = await edit(id, body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }
    expect((await eventRow(id)).version).toBe(1);
  });

  it("returns 400 when the new startsAt is not in the future", async () => {
    const id = await insertEvent();

    const res = await edit(id, { startsAt: "2001-01-01T10:00:00Z" });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
  });

  it("returns 400 VALIDATION_FAILED for an id that can't be an event id", async () => {
    const res = await edit("abc", { title: "x" });

    expect(res.status).toBe(400);
  });

  it("returns 401 without a valid token, and changes nothing", async () => {
    const id = await insertEvent();

    const noToken = await edit(id, { title: "x" }, null);
    const badToken = await edit(id, { title: "x" }, "not-a-token");

    expect(noToken.status).toBe(401);
    expect(noToken.body.error.code).toBe("UNAUTHENTICATED");
    expect(badToken.status).toBe(401);
    expect((await eventRow(id)).title).toBe("Gig");
  });

  it("returns 403 FORBIDDEN for someone else's event, and changes nothing", async () => {
    const id = await insertEvent();
    const stranger = await createUser();

    const res = await edit(id, { title: "Mine now" }, stranger.accessToken);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
    expect(await eventRow(id)).toMatchObject({ title: "Gig", version: 1 });
  });

  it("returns 403 to a non-owner even for a cancelled or started event", async () => {
    const cancelled = await insertEvent({ status: "cancelled" });
    const started = await insertEvent({ startsAt: "2001-01-01T10:00:00Z" });
    const stranger = await createUser();

    expect((await edit(cancelled, { title: "x" }, stranger.accessToken)).status).toBe(403);
    expect((await edit(started, { title: "x" }, stranger.accessToken)).status).toBe(403);
  });

  it("returns 404 EVENT_NOT_FOUND for an unknown event", async () => {
    const res = await edit(999999, { title: "x" });

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("EVENT_NOT_FOUND");
  });

  it("returns 409 EVENT_CANCELLED for a cancelled event, and changes nothing", async () => {
    const id = await insertEvent({ status: "cancelled" });

    const res = await edit(id, { title: "x" });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("EVENT_CANCELLED");
    expect(await eventRow(id)).toMatchObject({ title: "Gig", version: 1 });
  });

  it("returns 409 EVENT_STARTED once the event has started, and changes nothing", async () => {
    const id = await insertEvent({ startsAt: "2001-01-01T10:00:00Z" });

    const res = await edit(id, { startsAt: "2030-01-01T10:00:00Z" });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("EVENT_STARTED");
    expect((await eventRow(id)).version).toBe(1);
  });

  it("returns 409 SEATS_BELOW_BOOKED when a booking lands first, even though the edit was valid when sent", async () => {
    // Stands in for the booking/edit race of issue 012: the booking
    // transaction holds the row lock and raises seats_booked; the edit waits
    // on the lock, then its CHECK runs against the committed row.
    const id = await insertEvent({ seatsBooked: 3 });
    const booking = await db.connect();
    try {
      await booking.query("BEGIN");
      await booking.query("UPDATE events SET seats_booked = 5 WHERE id = $1", [id]);
      const pending = edit(id, { totalSeats: 4 }).then((res) => res);
      // Wait until the edit's UPDATE is really queued on the row lock
      // (Postgres reports it as waiting on a Lock), then commit the booking.
      for (let tries = 0; ; tries += 1) {
        if (tries > 2000) throw new Error("the edit never waited on the row lock");
        const { rows } = await db.query<{ waiting: number }>(
          `SELECT count(*)::int AS waiting FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'UPDATE events%'`,
        );
        if (rows[0]!.waiting > 0) break;
        await new Promise((resolve) => setImmediate(resolve));
      }
      await booking.query("COMMIT");

      const res = await pending;
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("SEATS_BELOW_BOOKED");
    } finally {
      booking.release();
    }
    expect(await eventRow(id)).toMatchObject({ total_seats: 10, seats_booked: 5 });
  });
});
