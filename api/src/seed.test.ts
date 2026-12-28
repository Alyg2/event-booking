import request from "supertest";
import { describe, expect, it } from "vitest";
import { DEMO_ATTENDEE } from "./demo-account.js";
import { DEMO_EVENT_COUNT, resetDemo, seedDemo } from "./seed.js";
import { TEST_BCRYPT_COST, useTestApp } from "./testing/app.js";
import { seatCountMismatches } from "./testing/invariants.js";

const { app, db, createUser } = useTestApp();
const options = { bcryptCost: TEST_BCRYPT_COST };
const DAY_MS = 24 * 60 * 60 * 1000;

// Everything the seed made, without ids or timestamps that change on every
// run, so two runs can be compared.
async function snapshot() {
  const users = await db.query(`SELECT email, display_name FROM users ORDER BY email`);
  const events = await db.query(
    `SELECT u.email AS organizer, e.title, e.location, e.description <> '' AS has_description,
            e.starts_at, e.total_seats, e.seats_booked, e.status
     FROM events e JOIN users u ON u.id = e.organizer_id
     ORDER BY e.starts_at, e.title`,
  );
  const bookings = await db.query(
    `SELECT e.title, u.email, b.status
     FROM bookings b JOIN events e ON e.id = b.event_id JOIN users u ON u.id = b.user_id
     ORDER BY e.title, u.email`,
  );
  return { users: users.rows, events: events.rows, bookings: bookings.rows };
}

describe("seedDemo", () => {
  it("creates about 8 upcoming events from two organizers, with bookings and exactly one event with 1 seat left", async () => {
    await seedDemo(db, options);

    const { events, bookings } = await snapshot();
    expect(events).toHaveLength(DEMO_EVENT_COUNT);
    expect(DEMO_EVENT_COUNT).toBeGreaterThanOrEqual(6);
    expect(new Set(events.map((e) => e.organizer)).size).toBe(2);
    expect(events.every((e) => e.status === "scheduled" && e.has_description)).toBe(true);
    expect(events.filter((e) => e.total_seats - e.seats_booked === 1)).toHaveLength(1);
    expect(bookings.length).toBeGreaterThan(10);
    expect(bookings.some((b) => b.email === DEMO_ATTENDEE.email)).toBe(true);
    // The derived counter matches the bookings table for every event.
    expect(await seatCountMismatches(db)).toEqual([]);
  });

  it("dates every event relative to the time it runs, so they're always upcoming", async () => {
    const now = new Date("2031-03-10T15:45:00Z");

    await seedDemo(db, { ...options, now });

    const { events } = await snapshot();
    for (const event of events) {
      const startsAt = (event.starts_at as Date).getTime();
      expect(startsAt).toBeGreaterThan(now.getTime() + DAY_MS);
      expect(startsAt).toBeLessThan(now.getTime() + 60 * DAY_MS);
    }
  });

  it("with the real clock, every seeded event shows in the public upcoming list", async () => {
    await seedDemo(db, options);

    const res = await request(app).get("/v1/events?limit=50");

    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(DEMO_EVENT_COUNT);
    expect(res.body.data.filter((e: { seatsLeft: number }) => e.seatsLeft === 1)).toHaveLength(1);
  });

  it("gives the same result when run twice: no duplicate users, events or bookings", async () => {
    const now = new Date();
    await seedDemo(db, { ...options, now });
    const first = await snapshot();

    await seedDemo(db, { ...options, now });

    expect(await snapshot()).toEqual(first);
    expect(await seatCountMismatches(db)).toEqual([]);
  });

  it("creates a demo attendee who can log in with the published password", async () => {
    await seedDemo(db, options);

    const res = await request(app).post("/v1/auth/login").send(DEMO_ATTENDEE);

    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe(DEMO_ATTENDEE.email);
  });

  it("leaves every demo user with a verified email, also one that already existed", async () => {
    await createUser({ email: DEMO_ATTENDEE.email, emailVerified: false });

    await seedDemo(db, options);

    const { rows } = await db.query("SELECT email FROM users WHERE email_verified_at IS NULL");
    expect(rows).toEqual([]);
  });

  it("restores the demo attendee's published password if the account already existed", async () => {
    await createUser({ email: DEMO_ATTENDEE.email, password: "someone else's password" });

    await seedDemo(db, options);

    const res = await request(app).post("/v1/auth/login").send(DEMO_ATTENDEE);
    expect(res.status).toBe(200);
  });

  it("replaces the demo events (and everyone's bookings of them) but leaves other users' events alone", async () => {
    await seedDemo(db, options);
    const visitor = await createUser();
    const ownEvent = await request(app)
      .post("/v1/events")
      .set("Authorization", `Bearer ${visitor.accessToken}`)
      .send({ title: "Visitor's event", location: "Home", startsAt: new Date(Date.now() + 5 * DAY_MS).toISOString(), totalSeats: 5 });
    expect(ownEvent.status).toBe(201);
    const { rows } = await db.query<{ id: number }>(
      `SELECT e.id FROM events e WHERE e.total_seats - e.seats_booked > 1 AND e.title <> 'Visitor''s event' ORDER BY e.id LIMIT 1`,
    );
    const demoEventId = rows[0]!.id;
    const booked = await request(app)
      .post(`/v1/events/${demoEventId}/bookings`)
      .set("Authorization", `Bearer ${visitor.accessToken}`)
      .set("Idempotency-Key", "visitor-key-1")
      .send({});
    expect(booked.status).toBe(201);

    await seedDemo(db, options);

    const after = await snapshot();
    expect(after.events.filter((e) => e.title === "Visitor's event")).toHaveLength(1);
    expect(after.events).toHaveLength(DEMO_EVENT_COUNT + 1);
    expect(after.bookings.some((b) => b.email === visitor.user.email)).toBe(false);
    // The stored answer pointed at a booking that no longer exists, so it's gone too.
    const keys = await db.query("SELECT key FROM idempotency_keys");
    expect(keys.rows).toEqual([]);
    expect(await seatCountMismatches(db)).toEqual([]);
  });
});

describe("resetDemo", () => {
  it("empties every data table, then seeds", async () => {
    const visitor = await createUser();
    await request(app)
      .post("/v1/events")
      .set("Authorization", `Bearer ${visitor.accessToken}`)
      .send({ title: "Spam", location: "Nowhere", startsAt: new Date(Date.now() + 5 * DAY_MS).toISOString(), totalSeats: 5 })
      .expect(201);
    await request(app).post("/v1/auth/login").send({ email: visitor.user.email, password: visitor.password }).expect(200);

    await resetDemo(db, options);

    const after = await snapshot();
    expect(after.events).toHaveLength(DEMO_EVENT_COUNT);
    expect(after.users.some((u) => u.email === visitor.user.email)).toBe(false);
    expect((await db.query("SELECT 1 FROM refresh_tokens")).rows).toEqual([]);
    expect(await seatCountMismatches(db)).toEqual([]);
  });

  it("matches a plain seed of an empty database", async () => {
    const now = new Date();
    await seedDemo(db, { ...options, now });
    const seeded = await snapshot();

    await resetDemo(db, { ...options, now });

    expect(await snapshot()).toEqual(seeded);
  });
});
