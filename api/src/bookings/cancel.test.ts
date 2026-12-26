import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useTestApp } from "../testing/app.js";
import { seatCountMismatches } from "../testing/invariants.js";

// poolMax 20: the concurrent tests fire several requests at once, and each
// transaction needs its own connection to really overlap in Postgres.
const { app, db, createUser, setNow } = useTestApp({ poolMax: 20 });

let organizer: { id: number; token: string };
let attendee: { id: number; token: string };

beforeEach(async () => {
  const org = await createUser({ displayName: "Org" });
  organizer = { id: org.user.id, token: org.accessToken };
  const att = await createUser({ displayName: "Ann" });
  attendee = { id: att.user.id, token: att.accessToken };
});

// The rule behind the counter, checked after every test in this file:
// seats_booked equals the number of active bookings, for every event.
afterEach(async () => {
  expect(await seatCountMismatches(db)).toEqual([]);
});

async function insertEvent(fields: { totalSeats?: number } = {}): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO events (organizer_id, title, location, starts_at, total_seats)
     VALUES ($1, 'Gig', 'Hall', '2030-01-01T19:00:00Z', $2) RETURNING id`,
    [organizer.id, fields.totalSeats ?? 10],
  );
  return rows[0]!.id;
}

const book = (eventId: number, token: string = attendee.token) =>
  request(app)
    .post(`/v1/events/${eventId}/bookings`)
    .set("Authorization", `Bearer ${token}`)
    .set("Idempotency-Key", randomUUID());

const cancel = (bookingId: number | string, token: string | null = attendee.token) => {
  const req = request(app).post(`/v1/bookings/${bookingId}/cancel`);
  return token === null ? req : req.set("Authorization", `Bearer ${token}`);
};

const mine = (eventId: number | string, token: string | null = attendee.token) => {
  const req = request(app).get(`/v1/events/${eventId}/bookings/mine`);
  return token === null ? req : req.set("Authorization", `Bearer ${token}`);
};

// Book through the real endpoint and return the booking id.
async function bookedSeat(eventId: number, token: string = attendee.token): Promise<number> {
  const res = await book(eventId, token);
  expect(res.status).toBe(201);
  return res.body.id;
}

async function eventRow(id: number) {
  const { rows } = await db.query<{ seats_booked: number; version: number }>(
    "SELECT seats_booked, version FROM events WHERE id = $1",
    [id],
  );
  return rows[0]!;
}

describe("POST /v1/bookings/:id/cancel", () => {
  it("cancels: 200 with the cancelled booking, frees the seat and bumps version", async () => {
    const eventId = await insertEvent();
    const bookingId = await bookedSeat(eventId);
    const before = await eventRow(eventId);

    const res = await cancel(bookingId);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      id: bookingId,
      eventId,
      status: "cancelled",
      createdAt: expect.stringMatching(/Z$/),
      cancelledAt: expect.stringMatching(/Z$/),
    });
    expect(await eventRow(eventId)).toEqual({ seats_booked: before.seats_booked - 1, version: before.version + 1 });
  });

  it("is idempotent: a second cancel is 200 with the same cancelled booking and changes no counter", async () => {
    const eventId = await insertEvent();
    const bookingId = await bookedSeat(eventId);
    const first = await cancel(bookingId);
    const after = await eventRow(eventId);

    const second = await cancel(bookingId);

    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
    expect(await eventRow(eventId)).toEqual(after);
  });

  it("5 cancels of the same booking at the same moment free exactly one seat", async () => {
    const eventId = await insertEvent();
    // Another attendee's seat, so a double decrement would show as 0 seats
    // booked with one active booking (instead of the CHECK stopping it at -1).
    const other = await createUser();
    await bookedSeat(eventId, other.accessToken);
    const bookingId = await bookedSeat(eventId);
    const before = await eventRow(eventId);

    const results = await Promise.all(Array.from({ length: 5 }, () => cancel(bookingId)));

    expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    expect(await eventRow(eventId)).toEqual({ seats_booked: before.seats_booked - 1, version: before.version + 1 });
  });

  it("401 without a token", async () => {
    const eventId = await insertEvent();
    const bookingId = await bookedSeat(eventId);

    const res = await cancel(bookingId, null);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHENTICATED");
  });

  it("404 BOOKING_NOT_FOUND for someone else's booking, exactly like an unknown one, and changes nothing", async () => {
    const eventId = await insertEvent();
    const bookingId = await bookedSeat(eventId);
    const before = await eventRow(eventId);

    const others = await cancel(bookingId, organizer.token);
    const unknown = await cancel(bookingId + 1000);

    expect(others.status).toBe(404);
    expect(others.body).toEqual({ error: { code: "BOOKING_NOT_FOUND", message: "Booking not found" } });
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual(others.body);
    expect(await eventRow(eventId)).toEqual(before);
    const { rows } = await db.query("SELECT status FROM bookings WHERE id = $1", [bookingId]);
    expect(rows).toEqual([{ status: "active" }]);
  });

  it("400 VALIDATION_FAILED for an id that can't be a booking id", async () => {
    const res = await cancel("abc");

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
  });

  it("409 EVENT_STARTED once the event has started, and the booking stays active", async () => {
    const eventId = await insertEvent();
    const bookingId = await bookedSeat(eventId);
    // Written straight into the row: the event started a minute ago.
    await db.query("UPDATE events SET starts_at = now() - interval '1 minute' WHERE id = $1", [eventId]);
    const before = await eventRow(eventId);

    const res = await cancel(bookingId);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("EVENT_STARTED");
    expect(await eventRow(eventId)).toEqual(before);
  });

  it("409 EVENT_CANCELLED when the organizer has cancelled the event", async () => {
    const eventId = await insertEvent();
    const bookingId = await bookedSeat(eventId);
    const cancelled = await request(app)
      .post(`/v1/events/${eventId}/cancel`)
      .set("Authorization", `Bearer ${organizer.token}`);
    expect(cancelled.status).toBe(200);
    const before = await eventRow(eventId);

    const res = await cancel(bookingId);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("EVENT_CANCELLED");
    expect(await eventRow(eventId)).toEqual(before);
  });

  it("an already-cancelled booking is still 200 after the event has started (idempotent first)", async () => {
    const eventId = await insertEvent();
    const bookingId = await bookedSeat(eventId);
    const first = await cancel(bookingId);
    await db.query("UPDATE events SET starts_at = now() - interval '1 minute' WHERE id = $1", [eventId]);

    const again = await cancel(bookingId);

    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
  });
});

describe("rebooking after a cancel", () => {
  it("the same user can book the same event again: a new active booking row", async () => {
    const eventId = await insertEvent();
    const firstId = await bookedSeat(eventId);
    expect((await cancel(firstId)).status).toBe(200);

    const again = await book(eventId);

    expect(again.status).toBe(201);
    expect(again.body.id).not.toBe(firstId);
    const { rows } = await db.query("SELECT id, status FROM bookings WHERE event_id = $1 ORDER BY id", [eventId]);
    expect(rows).toEqual([
      { id: firstId, status: "cancelled" },
      { id: again.body.id, status: "active" },
    ]);
    expect((await eventRow(eventId)).seats_booked).toBe(1);
  });

  it("frees the seat for someone else on a full event", async () => {
    const eventId = await insertEvent({ totalSeats: 1 });
    const bookingId = await bookedSeat(eventId);
    const other = await createUser();
    expect((await book(eventId, other.accessToken)).body.error.code).toBe("EVENT_FULL");

    await cancel(bookingId);

    expect((await book(eventId, other.accessToken)).status).toBe(201);
  });

  it("cancel and rebook at the same moment never deadlock or break the counter", async () => {
    // Both transactions touch the same event row and the same user's
    // booking rows. Cancel locks the event row FIRST, like booking does,
    // so they queue in one order and can't wait on each other in a cycle
    // (a deadlock would come back as a 500).
    const eventId = await insertEvent();
    const start = Date.now();
    for (let round = 0; round < 10; round += 1) {
      // Each round makes up to 2 booking requests, and the user may make 10
      // a minute (issue 017). Moving the app clock one minute per round puts
      // each round in a fresh rate-limit window, so the test stays about
      // locking, not the limit. (The access token lasts 15 minutes.)
      setNow(new Date(start + round * 60_000));
      const bookingId = await bookedSeat(eventId);

      const [cancelled, rebooked] = await Promise.all([cancel(bookingId), book(eventId)]);

      expect(cancelled.status).toBe(200);
      // Depending on who got the event lock first: the booking saw the old
      // active booking (409 ALREADY_BOOKED) or came after the cancel (201).
      expect([201, 409]).toContain(rebooked.status);
      if (rebooked.status === 201) expect((await cancel(rebooked.body.id)).status).toBe(200);
    }
  });
});

describe("GET /v1/events/:id/bookings/mine", () => {
  it("returns { booking: null } when the user holds no active booking for the event", async () => {
    const eventId = await insertEvent();

    const res = await mine(eventId);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ booking: null });
  });

  it("returns the user's active booking", async () => {
    const eventId = await insertEvent();
    const booked = await book(eventId);

    const res = await mine(eventId);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ booking: booked.body });
  });

  it("ignores cancelled bookings and other people's bookings", async () => {
    const eventId = await insertEvent();
    const bookingId = await bookedSeat(eventId);
    await cancel(bookingId);
    const other = await createUser();
    await bookedSeat(eventId, other.accessToken);

    const res = await mine(eventId);

    expect(res.body).toEqual({ booking: null });
  });

  it("401 without a token, 404 EVENT_NOT_FOUND for an unknown event, 400 for a bad id", async () => {
    const eventId = await insertEvent();

    expect((await mine(eventId, null)).status).toBe(401);
    const unknown = await mine(eventId + 1000);
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe("EVENT_NOT_FOUND");
    expect((await mine("abc")).status).toBe(400);
  });
});
