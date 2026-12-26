import { randomUUID } from "node:crypto";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { useTestApp } from "../testing/app.js";
import { seatCountMismatches } from "../testing/invariants.js";

// The proof that overbooking is impossible. Everything is real: the HTTP
// app, a pool of 20 Postgres connections, and requests fired at the same
// moment with Promise.all, so many booking transactions overlap inside
// Postgres and compete for the same event row.
//
// Without the "seats_booked < total_seats" guard in the booking UPDATE, the
// first test fails: the extra requests push seats_booked past total_seats,
// the events_seats_booked_within_total CHECK refuses that, and they come
// back as 500s instead of 409 EVENT_FULL (tried by hand, see the build log).
const { app, db, createUser } = useTestApp({ poolMax: 20 });

async function insertEvent(totalSeats: number): Promise<number> {
  const { user } = await createUser({ displayName: "Org" });
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO events (organizer_id, title, location, starts_at, total_seats)
     VALUES ($1, 'Gig', 'Hall', '2030-01-01T19:00:00Z', $2) RETURNING id`,
    [user.id, totalSeats],
  );
  return rows[0]!.id;
}

// Each request is a separate attempt with its own Idempotency-Key; the
// same key at the same moment is tested in idempotency-keys.test.ts.
const book = (eventId: number, token: string) =>
  request(app)
    .post(`/v1/events/${eventId}/bookings`)
    .set("Authorization", `Bearer ${token}`)
    .set("Idempotency-Key", randomUUID());

async function seatsBooked(eventId: number): Promise<number> {
  const { rows } = await db.query<{ seats_booked: number }>("SELECT seats_booked FROM events WHERE id = $1", [eventId]);
  return rows[0]!.seats_booked;
}

// Wait until Postgres reports the booking's UPDATE as blocked on a lock, so
// the test knows the booking really is queued behind the open transaction.
async function bookingIsWaitingOnTheRowLock(): Promise<void> {
  for (let tries = 0; ; tries += 1) {
    if (tries > 2000) throw new Error("the booking never waited on the row lock");
    const { rows } = await db.query<{ waiting: number }>(
      `SELECT count(*)::int AS waiting FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'UPDATE events%'`,
    );
    if (rows[0]!.waiting > 0) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("booking under concurrency", () => {
  it("25 users racing for 5 seats: exactly 5 get 201, the other 20 get 409 EVENT_FULL", async () => {
    const eventId = await insertEvent(5);
    const users = await Promise.all(Array.from({ length: 25 }, () => createUser()));

    const results = await Promise.all(users.map(({ accessToken }) => book(eventId, accessToken)));

    const statuses = results.map((res) => res.status);
    expect(statuses.filter((status) => status === 201)).toHaveLength(5);
    expect(statuses.filter((status) => status === 409)).toHaveLength(20);
    for (const res of results.filter((r) => r.status === 409)) {
      expect(res.body.error.code).toBe("EVENT_FULL");
    }
    // Five different people hold the five seats.
    const winners = new Set(results.filter((r) => r.status === 201).map((r) => r.body.id));
    expect(winners.size).toBe(5);
    expect(await seatsBooked(eventId)).toBe(5);
    expect(await seatCountMismatches(db)).toEqual([]);
  });

  it("the same user booking twice at the same moment gets one 201 and one 409 ALREADY_BOOKED", async () => {
    const eventId = await insertEvent(10);
    const { accessToken } = await createUser();

    const results = await Promise.all([book(eventId, accessToken), book(eventId, accessToken)]);

    expect(results.map((res) => res.status).sort()).toEqual([201, 409]);
    expect(results.find((res) => res.status === 409)!.body.error.code).toBe("ALREADY_BOOKED");
    // The loser's seat increment was rolled back with its transaction.
    expect(await seatsBooked(eventId)).toBe(1);
    expect(await seatCountMismatches(db)).toEqual([]);
  });

  it("a booking that waits on the row lock re-checks the seats against the committed row", async () => {
    // One seat left. Another transaction (standing in for a booking that got
    // there first) takes it and holds the row lock. Our booking's UPDATE
    // queues on the lock; when the other one commits, Postgres re-evaluates
    // our WHERE against the new row, finds no free seat, and updates nothing.
    const eventId = await insertEvent(3);
    await db.query("UPDATE events SET seats_booked = 2 WHERE id = $1", [eventId]);
    const { accessToken } = await createUser();
    const first = await db.connect();
    try {
      await first.query("BEGIN");
      await first.query("UPDATE events SET seats_booked = 3 WHERE id = $1", [eventId]);
      const pending = book(eventId, accessToken).then((res) => res);
      await bookingIsWaitingOnTheRowLock();
      await first.query("COMMIT");

      const res = await pending;
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe("EVENT_FULL");
    } finally {
      first.release();
    }
    expect(await seatsBooked(eventId)).toBe(3);
  });

  it("a booking that waits on the row lock goes ahead if the other transaction rolls back", async () => {
    const eventId = await insertEvent(1);
    const { accessToken } = await createUser();
    const first = await db.connect();
    try {
      await first.query("BEGIN");
      await first.query("UPDATE events SET seats_booked = 1 WHERE id = $1", [eventId]);
      const pending = book(eventId, accessToken).then((res) => res);
      await bookingIsWaitingOnTheRowLock();
      await first.query("ROLLBACK");

      expect((await pending).status).toBe(201);
    } finally {
      first.release();
    }
    expect(await seatsBooked(eventId)).toBe(1);
    expect(await seatCountMismatches(db)).toEqual([]);
  });
});
