import { randomUUID } from "node:crypto";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { useTestApp } from "./testing/app.js";
import { unavailableRedis } from "./testing/redis.js";

// The per-user limits from the PRD: booking 10 a minute, event creation 10
// an hour. The app's clock (setNow) decides the rate-limit window, so "the
// next minute" is one setNow call, not a wait. 12:00:00 UTC starts both a
// minute and an hour. START is in the future so events created "now" by the
// app clock can still start later; Postgres keeps its real clock, and every
// event below starts after START and after today.
const START = new Date("2030-01-01T12:00:00.000Z");
const at = (ms: number) => new Date(START.getTime() + ms);
const MINUTE = 60_000;
const EVENT_STARTS_AT = "2031-06-15T18:30:00.000Z";

function expectRateLimited(res: request.Response, retryAfterSeconds: number) {
  expect(res.status).toBe(429);
  expect(res.headers["retry-after"]).toBe(String(retryAfterSeconds));
  expect(res.body).toEqual({ error: { code: "RATE_LIMITED", message: "Too many requests, try again later" } });
}

const eventBody = (n: number) => ({
  title: `Event ${n}`,
  description: "",
  location: "Hall",
  startsAt: EVENT_STARTS_AT,
  totalSeats: 10,
});

describe("per-user rate limits", () => {
  const { app, db, createUser, setNow, logs } = useTestApp();

  // Straight into the database: creating events through the API would use
  // up the event-creation limit, which isn't what these tests count.
  async function insertEvents(count: number): Promise<number[]> {
    const { user } = await createUser();
    const ids: number[] = [];
    for (let n = 0; n < count; n += 1) {
      const { rows } = await db.query<{ id: number }>(
        `INSERT INTO events (organizer_id, title, location, starts_at, total_seats)
         VALUES ($1, 'Gig', 'Hall', $2, 10) RETURNING id`,
        [user.id, EVENT_STARTS_AT],
      );
      ids.push(rows[0]!.id);
    }
    return ids;
  }

  const book = (eventId: number, accessToken: string, key: string = randomUUID()) =>
    request(app)
      .post(`/v1/events/${eventId}/bookings`)
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", key);

  const createEvent = (accessToken: string, n: number) =>
    request(app).post("/v1/events").set("Authorization", `Bearer ${accessToken}`).send(eventBody(n));

  describe("POST /v1/events/:id/bookings: 10 per user per minute", () => {
    it("allows 10 booking requests, then returns 429 with Retry-After until the next minute", async () => {
      setNow(START);
      const { accessToken } = await createUser();
      const events = await insertEvents(11);
      for (const eventId of events.slice(0, 10)) expect((await book(eventId, accessToken)).status).toBe(201);

      setNow(at(20_000));
      // Refused before the booking runs: no seat is taken.
      expectRateLimited(await book(events[10]!, accessToken), 40);
      const { rows } = await db.query("SELECT seats_booked FROM events WHERE id = $1", [events[10]]);
      expect(rows).toEqual([{ seats_booked: 0 }]);

      setNow(at(MINUTE));
      expect((await book(events[10]!, accessToken)).status).toBe(201);
    });

    it("counts every request, including failures and idempotent replays", async () => {
      setNow(START);
      const { accessToken } = await createUser();
      const [eventId] = await insertEvents(1);
      const key = randomUUID();
      // 1 booking, 4 replays of it (same key), 5 ALREADY_BOOKED (new keys).
      expect((await book(eventId!, accessToken, key)).status).toBe(201);
      for (let i = 0; i < 4; i += 1) expect((await book(eventId!, accessToken, key)).status).toBe(201);
      for (let i = 0; i < 5; i += 1) expect((await book(eventId!, accessToken)).status).toBe(409);

      expectRateLimited(await book(eventId!, accessToken, key), 60);
    });

    it("gives each user their own bucket", async () => {
      setNow(START);
      const busy = await createUser();
      const other = await createUser();
      const events = await insertEvents(11);
      for (const eventId of events.slice(0, 10)) await book(eventId, busy.accessToken);
      expectRateLimited(await book(events[10]!, busy.accessToken), 60);

      expect((await book(events[10]!, other.accessToken)).status).toBe(201);
    });

    it("doesn't count requests without a valid token (401 comes first)", async () => {
      setNow(START);
      const { accessToken } = await createUser();
      const events = await insertEvents(10);
      for (let i = 0; i < 15; i += 1) expect((await book(events[0]!, "not-a-token")).status).toBe(401);

      for (const eventId of events) expect((await book(eventId, accessToken)).status).toBe(201);
    });
  });

  describe("POST /v1/events: 10 per user per hour", () => {
    it("allows 10 events, then returns 429 with Retry-After until the next hour", async () => {
      setNow(START);
      const { accessToken } = await createUser();
      for (let n = 0; n < 10; n += 1) expect((await createEvent(accessToken, n)).status).toBe(201);

      // Still inside the access token's 15 minutes.
      setNow(at(10 * MINUTE));
      expectRateLimited(await createEvent(accessToken, 10), 50 * 60);
      const { rows } = await db.query("SELECT count(*)::int AS count FROM events");
      expect(rows).toEqual([{ count: 10 }]);

      // A new token: the first one (15 minutes) has expired by now.
      setNow(at(60 * MINUTE));
      const again = await createUser();
      expect((await createEvent(again.accessToken, 11)).status).toBe(201);
    });

    it("gives each user their own bucket", async () => {
      setNow(START);
      const busy = await createUser();
      const other = await createUser();
      for (let n = 0; n < 10; n += 1) await createEvent(busy.accessToken, n);
      expectRateLimited(await createEvent(busy.accessToken, 10), 60 * 60);

      expect((await createEvent(other.accessToken, 11)).status).toBe(201);
    });

    it("counts invalid requests too (a 400 is still a request)", async () => {
      setNow(START);
      const { accessToken } = await createUser();
      for (let n = 0; n < 10; n += 1) {
        const res = await request(app).post("/v1/events").set("Authorization", `Bearer ${accessToken}`).send({});
        expect(res.status).toBe(400);
      }

      expectRateLimited(await createEvent(accessToken, 10), 60 * 60);
    });

    it("counts requests refused because the email isn't confirmed (403)", async () => {
      setNow(START);
      const { accessToken } = await createUser({ emailVerified: false });
      for (let n = 0; n < 10; n += 1) expect((await createEvent(accessToken, n)).status).toBe(403);

      expectRateLimited(await createEvent(accessToken, 10), 60 * 60);
    });
  });

  it("logs no warning while Redis is up", async () => {
    const { accessToken } = await createUser();
    await createEvent(accessToken, 0);

    expect(logs.join("\n")).not.toContain("failing open");
  });
});

describe("per-user limits when Redis is down (fail open)", () => {
  const { app, db, createUser, logs } = useTestApp({ appRedis: unavailableRedis() });

  it("still lets people book and create events, and logs one warning per limiter", async () => {
    const { accessToken } = await createUser();

    const created = [];
    for (let n = 0; n < 12; n += 1) {
      created.push(await request(app).post("/v1/events").set("Authorization", `Bearer ${accessToken}`).send(eventBody(n)));
    }
    const booked = [];
    for (const res of created) {
      booked.push(
        await request(app)
          .post(`/v1/events/${res.body.id}/bookings`)
          .set("Authorization", `Bearer ${accessToken}`)
          .set("Idempotency-Key", randomUUID()),
      );
    }

    expect(created.map((res) => res.status)).toEqual(Array(12).fill(201));
    expect(booked.map((res) => res.status)).toEqual(Array(12).fill(201));
    const { rows } = await db.query("SELECT count(*)::int AS count FROM bookings");
    expect(rows).toEqual([{ count: 12 }]);
    const warnings = logs.map((line) => JSON.parse(line)).filter((entry) => entry.msg === "rate limiter failing open: redis unavailable");
    expect(warnings.map((w) => w.limiter).sort()).toEqual(["booking-user", "event-create-user"]);
  });
});
