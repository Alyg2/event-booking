import { randomUUID } from "node:crypto";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestApp } from "../testing/app.js";
import { seatCountMismatches } from "../testing/invariants.js";

const { app, db, createUser } = useTestApp();

let organizer: { id: number; token: string };
let attendee: { id: number; token: string };

beforeEach(async () => {
  const org = await createUser({ displayName: "Org" });
  organizer = { id: org.user.id, token: org.accessToken };
  const att = await createUser({ displayName: "Ann" });
  attendee = { id: att.user.id, token: att.accessToken };
});

// Straight into the table, so a test can write a start time in the past
// (an event that has started) or a cancelled event, without any clock.
async function insertEvent(
  fields: { startsAt?: string; totalSeats?: number; seatsBooked?: number; cancelled?: boolean } = {},
): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO events (organizer_id, title, location, starts_at, total_seats, seats_booked, status, cancelled_at)
     VALUES ($1, 'Gig', 'Hall', $2, $3, $4, $5, $6) RETURNING id`,
    [
      organizer.id,
      fields.startsAt ?? "2030-01-01T19:00:00Z",
      fields.totalSeats ?? 10,
      fields.seatsBooked ?? 0,
      fields.cancelled ? "cancelled" : "scheduled",
      fields.cancelled ? "2029-01-01T00:00:00Z" : null,
    ],
  );
  return rows[0]!.id;
}

// Each call is a new booking attempt, so each gets a fresh Idempotency-Key
// (issue 013; replays are tested in idempotency-keys.test.ts).
const book = (eventId: number | string, token: string | null = attendee.token) => {
  const req = request(app).post(`/v1/events/${eventId}/bookings`).set("Idempotency-Key", randomUUID());
  return token === null ? req : req.set("Authorization", `Bearer ${token}`);
};

const getBooking = (id: number | string, token: string | null = attendee.token) => {
  const req = request(app).get(`/v1/bookings/${id}`);
  return token === null ? req : req.set("Authorization", `Bearer ${token}`);
};

async function eventRow(id: number) {
  const { rows } = await db.query("SELECT seats_booked, version, updated_at FROM events WHERE id = $1", [id]);
  return rows[0];
}

async function bookingCount(): Promise<number> {
  const { rows } = await db.query<{ n: number }>("SELECT count(*)::integer AS n FROM bookings");
  return rows[0]!.n;
}

describe("POST /v1/events/:id/bookings", () => {
  it("books a seat: 201, Location of the new booking, and the booking in the body", async () => {
    const eventId = await insertEvent();

    const res = await book(eventId);

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: expect.any(Number),
      eventId,
      status: "active",
      createdAt: expect.stringMatching(/Z$/),
      cancelledAt: null,
    });
    expect(res.headers.location).toBe(`/v1/bookings/${res.body.id}`);
    const { rows } = await db.query("SELECT event_id, user_id, status FROM bookings");
    expect(rows).toEqual([{ event_id: eventId, user_id: attendee.id, status: "active" }]);
  });

  // Only publishing needs a confirmed address (issue 026).
  it("works, and so does cancelling, before the email address is confirmed", async () => {
    const { accessToken } = await createUser({ emailVerified: false });

    const booked = await book(await insertEvent(), accessToken);
    expect(booked.status).toBe(201);
    const cancelled = await request(app)
      .post(`/v1/bookings/${booked.body.id}/cancel`)
      .set("Authorization", `Bearer ${accessToken}`);

    expect(cancelled.status).toBe(200);
  });

  it("takes the seat and bumps version in the same change", async () => {
    const eventId = await insertEvent({ seatsBooked: 3 });
    const before = await eventRow(eventId);

    await book(eventId);
    const after = await eventRow(eventId);

    expect(after.seats_booked).toBe(4);
    expect(after.version).toBe(before.version + 1);
    expect(after.updated_at.getTime()).toBeGreaterThan(before.updated_at.getTime());
    const event = await request(app).get(`/v1/events/${eventId}`);
    expect(event.body).toMatchObject({ seatsLeft: 6, version: before.version + 1 });
  });

  it("lets the organizer book their own event", async () => {
    const eventId = await insertEvent();

    expect((await book(eventId, organizer.token)).status).toBe(201);
  });

  it("books the very last seat", async () => {
    const eventId = await insertEvent({ totalSeats: 1 });

    expect((await book(eventId)).status).toBe(201);
    expect((await eventRow(eventId)).seats_booked).toBe(1);
  });

  it("is 401 without a valid token, and books nothing", async () => {
    const eventId = await insertEvent();

    for (const res of [await book(eventId, null), await book(eventId, "not-a-token")]) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe("UNAUTHENTICATED");
    }
    expect(await bookingCount()).toBe(0);
  });

  it("is 404 EVENT_NOT_FOUND for an unknown event, and 400 for an id that can't be one", async () => {
    const missing = await book(999);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe("EVENT_NOT_FOUND");

    const bad = await book("abc");
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("VALIDATION_FAILED");
  });

  it("is 409 EVENT_FULL when every seat is taken, and changes nothing", async () => {
    const eventId = await insertEvent({ totalSeats: 2, seatsBooked: 2 });
    const before = await eventRow(eventId);

    const res = await book(eventId);

    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({ code: "EVENT_FULL", message: expect.any(String) });
    expect(await eventRow(eventId)).toEqual(before);
    expect(await bookingCount()).toBe(0);
  });

  it("is 409 EVENT_CANCELLED for a cancelled event, even one with free seats", async () => {
    const eventId = await insertEvent({ cancelled: true });

    const res = await book(eventId);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("EVENT_CANCELLED");
    expect((await eventRow(eventId)).seats_booked).toBe(0);
  });

  it("is 409 EVENT_STARTED once the start time has passed (judged by the database clock)", async () => {
    const eventId = await insertEvent({ startsAt: "2020-01-01T19:00:00Z" });

    const res = await book(eventId);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("EVENT_STARTED");
    expect(await bookingCount()).toBe(0);
  });

  it("says cancelled rather than started for a cancelled event in the past", async () => {
    const eventId = await insertEvent({ startsAt: "2020-01-01T19:00:00Z", cancelled: true });

    expect((await book(eventId)).body.error.code).toBe("EVENT_CANCELLED");
  });

  it("is 409 ALREADY_BOOKED for a second booking, and the seat taken by the failed attempt is given back", async () => {
    const eventId = await insertEvent();
    await book(eventId);
    const before = await eventRow(eventId);

    const res = await book(eventId);

    expect(res.status).toBe(409);
    expect(res.body.error).toEqual({ code: "ALREADY_BOOKED", message: expect.any(String) });
    // The UPDATE ran (seat + 1, version + 1) before the INSERT failed; the
    // rollback undid both.
    expect(await eventRow(eventId)).toEqual(before);
    expect(await bookingCount()).toBe(1);
  });

  it("says ALREADY_BOOKED, not EVENT_FULL, when you hold one of the seats of a full event", async () => {
    const eventId = await insertEvent({ totalSeats: 1 });
    await book(eventId);

    const res = await book(eventId);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("ALREADY_BOOKED");
  });

  it("lets two different users each book", async () => {
    const eventId = await insertEvent();

    expect((await book(eventId)).status).toBe(201);
    expect((await book(eventId, organizer.token)).status).toBe(201);
    expect((await eventRow(eventId)).seats_booked).toBe(2);
  });

  it("keeps seats_booked equal to the number of active bookings", async () => {
    const eventId = await insertEvent({ totalSeats: 2 });
    const other = await createUser();
    const third = await createUser();
    await book(eventId);
    await book(eventId);
    await book(eventId, other.accessToken);
    await book(eventId, third.accessToken);

    expect(await seatCountMismatches(db)).toEqual([]);
  });
});

describe("GET /v1/bookings/:id", () => {
  it("returns the booking to its owner, exactly as the POST returned it", async () => {
    const eventId = await insertEvent();
    const created = await book(eventId);

    const res = await getBooking(created.body.id);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(created.body);
  });

  it("is 404 BOOKING_NOT_FOUND for someone else's booking, the same as for one that doesn't exist", async () => {
    const eventId = await insertEvent();
    const created = await book(eventId);

    // Even the organizer of the event: they see attendees on the attendee
    // list (issue 016), not through this endpoint.
    const someoneElse = await getBooking(created.body.id, organizer.token);
    const missing = await getBooking(created.body.id + 1000);

    expect(someoneElse.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(someoneElse.body).toEqual(missing.body);
    expect(missing.body.error.code).toBe("BOOKING_NOT_FOUND");
  });

  it("is 401 without a token and 400 for an id that can't be one", async () => {
    const eventId = await insertEvent();
    const created = await book(eventId);

    expect((await getBooking(created.body.id, null)).status).toBe(401);
    expect((await getBooking("abc")).status).toBe(400);
  });
});
