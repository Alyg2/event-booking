import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestApp } from "../testing/app.js";

const { app, db, createUser } = useTestApp();

let owner: { id: number; token: string };

beforeEach(async () => {
  const { user, accessToken } = await createUser({ displayName: "Org" });
  owner = { id: user.id, token: accessToken };
});

// Insert straight into the table, so a test can write a start time in the
// past (an event that has started) without moving any clock.
async function insertEvent(fields: { startsAt?: string; seatsBooked?: number } = {}): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO events (organizer_id, title, location, starts_at, total_seats, seats_booked)
     VALUES ($1, 'Gig', 'Hall', $2, 10, $3) RETURNING id`,
    [owner.id, fields.startsAt ?? "2030-01-01T19:00:00Z", fields.seatsBooked ?? 0],
  );
  return rows[0]!.id;
}

const cancel = (id: number | string, token: string | null = owner.token) => {
  const req = request(app).post(`/v1/events/${id}/cancel`);
  return token === null ? req : req.set("Authorization", `Bearer ${token}`);
};

async function eventRow(id: number) {
  const { rows } = await db.query(
    "SELECT status, cancelled_at, version, seats_booked, updated_at FROM events WHERE id = $1",
    [id],
  );
  return rows[0];
}

describe("POST /v1/events/:id/cancel", () => {
  it("returns 200 with the cancelled event, as GET /v1/events/:id shows it", async () => {
    const id = await insertEvent();

    const res = await cancel(id);
    const one = await request(app).get(`/v1/events/${id}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(one.body);
    expect(res.body).toMatchObject({ id, status: "cancelled", version: 2, cancelledAt: expect.any(String) });
  });

  it("sets status, cancelled_at, version and updated_at together, and leaves seats_booked alone", async () => {
    const id = await insertEvent({ seatsBooked: 3 });
    const before = await eventRow(id);

    await cancel(id);
    const after = await eventRow(id);

    expect(after.status).toBe("cancelled");
    expect(after.cancelled_at).toBeInstanceOf(Date);
    expect(after.version).toBe(before.version + 1);
    expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
    // Cancel never touches bookings (PRD): attendees keep their seats, the
    // event just shows "Cancelled".
    expect(after.seats_booked).toBe(3);
  });

  it("is idempotent: a repeat returns 200 with the same state and doesn't bump version again", async () => {
    const id = await insertEvent();

    const first = await cancel(id);
    const second = await cancel(id);

    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect((await eventRow(id)).version).toBe(2);
  });

  it("cancels exactly once when two cancels arrive at the same moment", async () => {
    const id = await insertEvent();

    const results = await Promise.all([cancel(id), cancel(id), cancel(id)]);

    expect(results.map((res) => res.status)).toEqual([200, 200, 200]);
    expect(results.map((res) => res.body.version)).toEqual([2, 2, 2]);
    expect((await eventRow(id)).version).toBe(2);
  });

  it("returns 401 without a valid token, and changes nothing", async () => {
    const id = await insertEvent();

    const noToken = await cancel(id, null);
    const badToken = await cancel(id, "not-a-token");

    expect(noToken.status).toBe(401);
    expect(noToken.body.error.code).toBe("UNAUTHENTICATED");
    expect(badToken.status).toBe(401);
    expect((await eventRow(id)).status).toBe("scheduled");
  });

  it("returns 403 FORBIDDEN for someone else's event, and changes nothing", async () => {
    const id = await insertEvent();
    const stranger = await createUser();

    const res = await cancel(id, stranger.accessToken);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
    expect(await eventRow(id)).toMatchObject({ status: "scheduled", version: 1 });
  });

  it("returns 403, not 200, to a non-owner even when the event is already cancelled", async () => {
    // The ownership check comes before "already cancelled = success", so a
    // stranger never gets a 200 for cancelling an event that isn't theirs.
    const id = await insertEvent();
    await cancel(id);
    const stranger = await createUser();

    const res = await cancel(id, stranger.accessToken);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
  });

  it("returns 403 to a non-owner for an event that has started", async () => {
    const id = await insertEvent({ startsAt: "2001-01-01T10:00:00Z" });
    const stranger = await createUser();

    expect((await cancel(id, stranger.accessToken)).status).toBe(403);
  });

  it("returns 404 EVENT_NOT_FOUND for an unknown event, like GET", async () => {
    const res = await cancel(999999);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe("EVENT_NOT_FOUND");
  });

  it("returns 400 VALIDATION_FAILED for an id that can't be an event id", async () => {
    const res = await cancel("abc");

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
  });

  it("returns 409 EVENT_STARTED once the event has started, and changes nothing", async () => {
    const id = await insertEvent({ startsAt: "2001-01-01T10:00:00Z" });

    const res = await cancel(id);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("EVENT_STARTED");
    expect(await eventRow(id)).toMatchObject({ status: "scheduled", cancelled_at: null, version: 1 });
  });

  it("still returns 200 for an event that was cancelled and has since started", async () => {
    // Cancelled is final and the repeat is a no-op, so it stays a success
    // whatever the clock says.
    const id = await insertEvent();
    await cancel(id);
    await db.query("UPDATE events SET starts_at = '2001-01-01T10:00:00Z' WHERE id = $1", [id]);

    const res = await cancel(id);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("cancelled");
  });
});
