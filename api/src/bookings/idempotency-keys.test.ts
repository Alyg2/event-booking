import { randomUUID } from "node:crypto";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestApp } from "../testing/app.js";
import { seatCountMismatches } from "../testing/invariants.js";
import { bookingFingerprint } from "./idempotency.js";

// Idempotency keys on POST /v1/events/:id/bookings (issue 013). Real app,
// real Postgres; poolMax 20 so concurrent requests really overlap.
const { app, db, createUser } = useTestApp({ poolMax: 20 });

let organizerId: number;
let ann: { id: number; token: string };

beforeEach(async () => {
  const org = await createUser({ displayName: "Org" });
  organizerId = org.user.id;
  const att = await createUser({ displayName: "Ann" });
  ann = { id: att.user.id, token: att.accessToken };
});

async function insertEvent(totalSeats = 10): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO events (organizer_id, title, location, starts_at, total_seats)
     VALUES ($1, 'Gig', 'Hall', '2030-01-01T19:00:00Z', $2) RETURNING id`,
    [organizerId, totalSeats],
  );
  return rows[0]!.id;
}

function book(eventId: number, key: string | null, token: string | null = ann.token) {
  let req = request(app).post(`/v1/events/${eventId}/bookings`);
  if (token !== null) req = req.set("Authorization", `Bearer ${token}`);
  if (key !== null) req = req.set("Idempotency-Key", key);
  return req;
}

async function bookingCount(): Promise<number> {
  const { rows } = await db.query<{ n: number }>("SELECT count(*)::integer AS n FROM bookings");
  return rows[0]!.n;
}

async function keyRows() {
  const { rows } = await db.query(
    "SELECT user_id, key, request_hash, response_status, response_body FROM idempotency_keys ORDER BY user_id, key",
  );
  return rows;
}

async function seatsBooked(eventId: number): Promise<number> {
  const { rows } = await db.query<{ seats_booked: number }>("SELECT seats_booked FROM events WHERE id = $1", [eventId]);
  return rows[0]!.seats_booked;
}

// Cancel a booking straight in the database (the endpoint is issue 014),
// keeping seats_booked in step with the active bookings.
async function cancelBookingDirectly(bookingId: number): Promise<void> {
  await db.query(
    `WITH cancelled AS (
       UPDATE bookings SET status = 'cancelled', cancelled_at = now() WHERE id = $1 RETURNING event_id
     )
     UPDATE events SET seats_booked = seats_booked - 1 WHERE id = (SELECT event_id FROM cancelled)`,
    [bookingId],
  );
}

// Make the key row look older than it is: "time in the data", no clock.
async function ageKey(key: string, hours: number): Promise<void> {
  await db.query(
    "UPDATE idempotency_keys SET created_at = now() - make_interval(hours => $2) WHERE key = $1",
    [key, hours],
  );
}

// Wait until Postgres reports our request's key INSERT as blocked on a lock.
async function keyInsertIsWaiting(): Promise<void> {
  for (let tries = 0; ; tries += 1) {
    if (tries > 2000) throw new Error("the key INSERT never waited");
    const { rows } = await db.query<{ waiting: number }>(
      `SELECT count(*)::int AS waiting FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'
         AND query LIKE 'INSERT INTO idempotency_keys%'`,
    );
    if (rows[0]!.waiting > 0) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("idempotency_keys table", () => {
  it("has the primary key (user_id, key)", async () => {
    const { rows } = await db.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
       WHERE conrelid = 'idempotency_keys'::regclass AND contype = 'p'`,
    );

    expect(rows).toEqual([{ def: "PRIMARY KEY (user_id, key)" }]);
  });

  it("refuses an empty key or one longer than 255 characters", async () => {
    for (const key of ["", "k".repeat(256)]) {
      await expect(
        db.query("INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES ($1, $2, 'h')", [ann.id, key]),
      ).rejects.toMatchObject({ code: "23514", constraint: "idempotency_keys_key_length" });
    }
  });
});

describe("Idempotency-Key header", () => {
  it("is required: 400 IDEMPOTENCY_KEY_REQUIRED, and nothing is booked or stored", async () => {
    const eventId = await insertEvent();

    for (const res of [await book(eventId, null), await book(eventId, "")]) {
      expect(res.status).toBe(400);
      expect(res.body.error).toEqual({ code: "IDEMPOTENCY_KEY_REQUIRED", message: expect.any(String) });
    }
    expect(await bookingCount()).toBe(0);
    expect(await keyRows()).toEqual([]);
  });

  it("checks the token first: no token and no key is 401", async () => {
    const eventId = await insertEvent();

    const res = await book(eventId, null, null);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("UNAUTHENTICATED");
  });

  it("is 400 VALIDATION_FAILED for a key that is too long or has invalid characters", async () => {
    const eventId = await insertEvent();

    for (const key of ["k".repeat(256), "has spaces"]) {
      const res = await book(eventId, key);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }
    expect(await bookingCount()).toBe(0);
  });

  it("still takes no body: a body with fields is 400 VALIDATION_FAILED", async () => {
    const eventId = await insertEvent();

    const res = await book(eventId, randomUUID()).send({ seats: 2 });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
    expect(await bookingCount()).toBe(0);
  });
});

describe("replaying a key", () => {
  it("returns the original 201, Location and body, and books nothing new", async () => {
    const eventId = await insertEvent();
    const key = randomUUID();

    const first = await book(eventId, key);
    const second = await book(eventId, key);

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body).toEqual(first.body);
    expect(second.headers.location).toBe(first.headers.location);
    expect(await bookingCount()).toBe(1);
    expect(await seatsBooked(eventId)).toBe(1);
  });

  it("stores the 201 response on the key row, in the same transaction as the booking", async () => {
    const eventId = await insertEvent();
    const key = randomUUID();

    const res = await book(eventId, key);

    expect(await keyRows()).toEqual([
      {
        user_id: ann.id,
        key,
        request_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
        response_status: 201,
        response_body: res.body,
      },
    ]);
  });

  it("returns the original 201 even after the booking was cancelled in between", async () => {
    const eventId = await insertEvent();
    const key = randomUUID();
    const first = await book(eventId, key);
    await cancelBookingDirectly(first.body.id);

    const replay = await book(eventId, key);

    // The stored answer to *that* request, not a new booking. (The current
    // state is one GET /v1/bookings/:id away.)
    expect(replay.status).toBe(201);
    expect(replay.body).toEqual(first.body);
    expect(await bookingCount()).toBe(1);
    expect(await seatsBooked(eventId)).toBe(0);
    expect(await seatCountMismatches(db)).toEqual([]);
  });

  it("is 422 IDEMPOTENCY_KEY_REUSED when the same key comes with a different request (another event)", async () => {
    const eventA = await insertEvent();
    const eventB = await insertEvent();
    const key = randomUUID();
    await book(eventA, key);

    const res = await book(eventB, key);

    expect(res.status).toBe(422);
    expect(res.body.error).toEqual({ code: "IDEMPOTENCY_KEY_REUSED", message: expect.any(String) });
    expect(await seatsBooked(eventB)).toBe(0);
    expect(await bookingCount()).toBe(1);
  });

  it("stores nothing for a failed attempt (409 EVENT_FULL), so a retry with the same key runs again", async () => {
    const eventId = await insertEvent(1);
    const other = await createUser();
    const taken = await book(eventId, randomUUID(), other.accessToken);
    const key = randomUUID();

    const failed = await book(eventId, key);
    expect(failed.status).toBe(409);
    expect(failed.body.error.code).toBe("EVENT_FULL");
    expect((await keyRows()).filter((row) => row.key === key)).toEqual([]);

    // A seat frees up; the retry with the same key is a fresh attempt.
    await cancelBookingDirectly(taken.body.id);
    const retry = await book(eventId, key);
    expect(retry.status).toBe(201);
    expect(await seatCountMismatches(db)).toEqual([]);
  });

  it("is scoped per user: another user's identical key is independent", async () => {
    const eventId = await insertEvent();
    const ben = await createUser({ displayName: "Ben" });
    const key = "same-key-for-both";

    const annRes = await book(eventId, key);
    const benRes = await book(eventId, key, ben.accessToken);

    expect(annRes.status).toBe(201);
    expect(benRes.status).toBe(201);
    expect(benRes.body.id).not.toBe(annRes.body.id);
    expect(await seatsBooked(eventId)).toBe(2);
    expect((await keyRows()).map((row) => row.user_id)).toEqual([ann.id, ben.user.id]);
  });

  it("a key Ann used for one event is not 'reused' when Ben sends it for another", async () => {
    const eventA = await insertEvent();
    const eventB = await insertEvent();
    const ben = await createUser({ displayName: "Ben" });
    await book(eventA, "shared");

    expect((await book(eventB, "shared", ben.accessToken)).status).toBe(201);
  });
});

describe("keys are kept for 24 hours", () => {
  it("still replays a key that is 23 hours old", async () => {
    const eventA = await insertEvent();
    const eventB = await insertEvent();
    const key = randomUUID();
    const first = await book(eventA, key);
    await ageKey(key, 23);

    expect((await book(eventA, key)).body).toEqual(first.body);
    expect((await book(eventB, key)).status).toBe(422);
  });

  it("treats a key older than 24 hours as new", async () => {
    const eventA = await insertEvent();
    const eventB = await insertEvent();
    const key = randomUUID();
    await book(eventA, key);
    await ageKey(key, 25);

    // Same key, different event: no longer a reuse, just a new request.
    const res = await book(eventB, key);

    expect(res.status).toBe(201);
    expect(res.body.eventId).toBe(eventB);
    expect(await keyRows()).toEqual([expect.objectContaining({ key, response_body: res.body })]);
  });
});

describe("the same key at the same moment", () => {
  it("10 concurrent requests with one key: exactly one booking, and all get the same 201", async () => {
    const eventId = await insertEvent();
    const key = randomUUID();

    const results = await Promise.all(Array.from({ length: 10 }, () => book(eventId, key)));

    for (const res of results) {
      expect(res.status).toBe(201);
      expect(res.body).toEqual(results[0]!.body);
      expect(res.headers.location).toBe(results[0]!.headers.location);
    }
    expect(await bookingCount()).toBe(1);
    expect(await seatsBooked(eventId)).toBe(1);
    expect(await seatCountMismatches(db)).toEqual([]);
  });

  it("a repeat waits on the first attempt's uncommitted key row, then returns its stored response", async () => {
    // Another transaction stands in for the first attempt: it has inserted
    // the key row and not committed yet. Our request's INSERT must wait.
    const eventId = await insertEvent();
    const key = randomUUID();
    const stored = { id: 999, eventId, status: "active", createdAt: "2029-01-01T00:00:00.000Z", cancelledAt: null };
    const first = await db.connect();
    try {
      await first.query("BEGIN");
      await first.query("INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES ($1, $2, $3)", [
        ann.id,
        key,
        bookingFingerprint(eventId, {}),
      ]);
      const pending = book(eventId, key).then((res) => res);
      await keyInsertIsWaiting();
      await first.query(
        "UPDATE idempotency_keys SET response_status = 201, response_body = $3 WHERE user_id = $1 AND key = $2",
        [ann.id, key, JSON.stringify(stored)],
      );
      await first.query("COMMIT");

      const res = await pending;
      expect(res.status).toBe(201);
      expect(res.body).toEqual(stored);
      expect(res.headers.location).toBe("/v1/bookings/999");
    } finally {
      first.release();
    }
    // Ours booked nothing.
    expect(await bookingCount()).toBe(0);
  });

  it("if the first attempt rolls back, the waiting repeat goes ahead and books", async () => {
    const eventId = await insertEvent();
    const key = randomUUID();
    const first = await db.connect();
    try {
      await first.query("BEGIN");
      await first.query("INSERT INTO idempotency_keys (user_id, key, request_hash) VALUES ($1, $2, 'x')", [
        ann.id,
        key,
      ]);
      const pending = book(eventId, key).then((res) => res);
      await keyInsertIsWaiting();
      await first.query("ROLLBACK");

      const res = await pending;
      expect(res.status).toBe(201);
    } finally {
      first.release();
    }
    expect(await bookingCount()).toBe(1);
    expect(await seatCountMismatches(db)).toEqual([]);
  });
});
