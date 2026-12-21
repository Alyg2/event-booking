import { randomUUID } from "node:crypto";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestApp } from "../testing/app.js";
import { unavailableRedis } from "../testing/redis.js";

// The public event list cache (issue 019), end to end: real app, real
// Postgres, real Redis. The trick used throughout: an INSERT or UPDATE
// written straight in SQL skips the app, so it never invalidates the cache.
// If the next list response doesn't show it, that response came from Redis.

const { app, db, redis, createUser } = useTestApp();

let organizer: { id: number; token: string };

beforeEach(async () => {
  const org = await createUser({ displayName: "Org" });
  organizer = { id: org.user.id, token: org.accessToken };
});

const year = new Date().getUTCFullYear() + 1;

async function insertEvent(title: string, startsAt = `${year}-03-01T12:00:00Z`): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO events (organizer_id, title, location, starts_at, total_seats)
     VALUES ($1, $2, 'Hall', $3, 10) RETURNING id`,
    [organizer.id, title, startsAt],
  );
  return rows[0]!.id;
}

const list = (query: Record<string, string> = {}) => request(app).get("/v1/events").query(query);
const titles = (res: request.Response) => res.body.data.map((event: { title: string }) => event.title);

describe("GET /v1/events cache", () => {
  it("serves a second identical request from Redis", async () => {
    await insertEvent("First");
    const first = await list();

    // Bypasses the app, so no invalidation: a fresh query would show it.
    await insertEvent("Sneaked in by SQL");
    const second = await list();

    expect(titles(first)).toEqual(["First"]);
    expect(second.status).toBe(200);
    expect(second.body).toEqual(first.body);
  });

  it("shares one cache entry between equivalent query strings", async () => {
    await insertEvent("First");
    await list({ from: `${year}-01-01T01:00:00+01:00` });
    await insertEvent("Sneaked in by SQL");

    const equivalent = await list({ from: `${year}-01-01T00:00:00Z`, limit: "20" });

    expect(titles(equivalent)).toEqual(["First"]);
  });

  it("stores pages under events:list:v{ver}:{filter}:{cursor} with a TTL of at most 30 s", async () => {
    await insertEvent("First");
    await list({ from: `${year}-01-01T01:00:00+01:00`, limit: "5" });

    const keys = await redis.keys("events:list:v*");
    expect(keys).toEqual([`events:list:v0:{"limit":5,"from":"${year}-01-01T00:00:00.000Z","to":null}:-`]);
    const ttl = await redis.ttl(keys[0]!);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(30);
  });

  it("caches later pages too, and a cursor works with any spelling of the same filter", async () => {
    await insertEvent("A", `${year}-03-01T12:00:00Z`);
    await insertEvent("B", `${year}-03-02T12:00:00Z`);
    const page1 = await list({ from: `${year}-01-01T01:00:00+01:00`, limit: "1" });

    const page2 = await list({ from: `${year}-01-01T00:00:00Z`, limit: "1", cursor: page1.body.nextCursor });

    expect(page2.status).toBe(200);
    expect(titles(page2)).toEqual(["B"]);
    const filter = `{"limit":1,"from":"${year}-01-01T00:00:00.000Z","to":null}`;
    expect(await redis.exists(`events:list:v0:${filter}:${page1.body.nextCursor}`)).toBe(1);
  });

  it("does not cache an INVALID_CURSOR answer", async () => {
    const res = await list({ cursor: "not-a-cursor" });

    expect(res.status).toBe(400);
    expect(await redis.keys("events:list:v*")).toEqual([]);
  });

  it("returns the same body to anonymous and logged-in readers: no per-user data", async () => {
    await insertEvent("First");
    const anonymous = await list();
    const viewer = await createUser();

    const loggedIn = await request(app).get("/v1/events").set("Authorization", `Bearer ${viewer.accessToken}`);

    expect(loggedIn.body).toEqual(anonymous.body);
    const [key] = await redis.keys("events:list:v*");
    expect(await redis.get(key!)).not.toMatch(/email|password|token/i);
  });

  describe("invalidation after commit", () => {
    it("create makes the next request miss", async () => {
      await list();

      const created = await request(app)
        .post("/v1/events")
        .set("Authorization", `Bearer ${organizer.token}`)
        .send({ title: "New", location: "Hall", startsAt: `${year}-03-01T12:00:00Z`, totalSeats: 5 });

      expect(created.status).toBe(201);
      expect(titles(await list())).toEqual(["New"]);
    });

    it("edit makes the next request miss", async () => {
      const id = await insertEvent("Old title");
      await list();

      const edited = await request(app)
        .patch(`/v1/events/${id}`)
        .set("Authorization", `Bearer ${organizer.token}`)
        .send({ title: "New title" });

      expect(edited.status).toBe(200);
      expect(titles(await list())).toEqual(["New title"]);
    });

    it("cancel makes the next request miss", async () => {
      const id = await insertEvent("Gig");
      await list();

      const cancelled = await request(app)
        .post(`/v1/events/${id}/cancel`)
        .set("Authorization", `Bearer ${organizer.token}`);

      expect(cancelled.status).toBe(200);
      expect((await list()).body.data[0].status).toBe("cancelled");
    });

    it("invalidates every filter at once", async () => {
      const id = await insertEvent("Old title");
      await list();
      await list({ from: `${year}-01-01T00:00:00Z` });

      await request(app)
        .patch(`/v1/events/${id}`)
        .set("Authorization", `Bearer ${organizer.token}`)
        .send({ title: "New" });

      expect(titles(await list())).toEqual(["New"]);
      expect(titles(await list({ from: `${year}-01-01T00:00:00Z` }))).toEqual(["New"]);
    });

    it("a failed edit or a repeated cancel does not invalidate", async () => {
      const id = await insertEvent("Gig");
      await request(app).post(`/v1/events/${id}/cancel`).set("Authorization", `Bearer ${organizer.token}`);
      expect(await redis.get("events:list:ver")).toBe("1");

      // Repeat cancel (idempotent, no change) and an edit refused with 409.
      await request(app).post(`/v1/events/${id}/cancel`).set("Authorization", `Bearer ${organizer.token}`);
      const refused = await request(app)
        .patch(`/v1/events/${id}`)
        .set("Authorization", `Bearer ${organizer.token}`)
        .send({ title: "Nope" });

      expect(refused.status).toBe(409);
      expect(await redis.get("events:list:ver")).toBe("1");
    });

    it("a booking does NOT invalidate: the list keeps the old seatsLeft until the TTL, the event page is current", async () => {
      const id = await insertEvent("Gig");
      const before = await list();
      const attendee = await createUser();

      const booked = await request(app)
        .post(`/v1/events/${id}/bookings`)
        .set("Authorization", `Bearer ${attendee.accessToken}`)
        .set("Idempotency-Key", randomUUID());
      expect(booked.status).toBe(201);

      const after = await list();
      const page = await request(app).get(`/v1/events/${id}`);

      expect(before.body.data[0].seatsLeft).toBe(10);
      expect(after.body.data[0].seatsLeft).toBe(10);
      expect(page.body.seatsLeft).toBe(9);
      expect(await redis.get("events:list:ver")).toBeNull();
    });
  });
});

describe("GET /v1/events with Redis down", () => {
  const down = useTestApp({ appRedis: unavailableRedis() });

  it("is served from Postgres and logs a warning", async () => {
    const org = await down.createUser();
    await down.db.query(
      `INSERT INTO events (organizer_id, title, location, starts_at, total_seats)
       VALUES ($1, 'From Postgres', 'Hall', $2, 10)`,
      [org.user.id, `${year}-03-01T12:00:00Z`],
    );

    const res = await request(down.app).get("/v1/events");

    expect(res.status).toBe(200);
    expect(titles(res)).toEqual(["From Postgres"]);
    const warnings = down.logs.map((line) => JSON.parse(line)).filter((entry) => entry.level === "warn");
    expect(warnings.map((entry) => entry.msg)).toContain("list cache bypassed: redis unavailable");
  });

  it("still lets an organizer create an event (invalidate fails quietly)", async () => {
    const org = await down.createUser();

    const created = await request(down.app)
      .post("/v1/events")
      .set("Authorization", `Bearer ${org.accessToken}`)
      .send({ title: "New", location: "Hall", startsAt: `${year}-03-01T12:00:00Z`, totalSeats: 5 });

    expect(created.status).toBe(201);
    expect(titles(await request(down.app).get("/v1/events"))).toEqual(["New"]);
  });
});
