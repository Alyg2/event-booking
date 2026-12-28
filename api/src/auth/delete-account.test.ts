import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { DEMO_ATTENDEE } from "../demo-account.js";
import { LIVE_UPDATES_CHANNEL, type LiveUpdate } from "../live.js";
import { resetDemo, seedDemo } from "../seed.js";
import { TEST_BCRYPT_COST, TEST_PASSWORD, useTestApp } from "../testing/app.js";
import { TEST_REDIS_URL } from "../testing/config.js";
import { seatCountMismatches } from "../testing/invariants.js";
import { waitFor } from "../testing/sse.js";

// POST /v1/me/delete (issue 029): what goes and what stays. What happens when
// it races with something else is in account-races.test.ts.
const { app, db, emails, background, createUser, sendDueEmails } = useTestApp();

type Person = Awaited<ReturnType<typeof createUser>>;

const as = (person: Person) => ({ Authorization: `Bearer ${person.accessToken}` });

const deleteAccount = (person: Person, password = TEST_PASSWORD) =>
  request(app).post("/v1/me/delete").set(as(person)).send({ password });

async function createEvent(organizer: Person, title = "Gig"): Promise<number> {
  const res = await request(app)
    .post("/v1/events")
    .set(as(organizer))
    .send({ title, location: "Hall", startsAt: "2030-01-01T19:00:00Z", totalSeats: 5 })
    .expect(201);
  return res.body.id;
}

const tryToBook = (eventId: number, person: Person) =>
  request(app).post(`/v1/events/${eventId}/bookings`).set(as(person)).set("Idempotency-Key", randomUUID());
const book = (eventId: number, person: Person) => tryToBook(eventId, person).expect(201);

const getEvent = async (id: number) => (await request(app).get(`/v1/events/${id}`).expect(200)).body;
const attendeesOf = async (id: number, organizer: Person) =>
  (await request(app).get(`/v1/events/${id}/attendees`).set(as(organizer)).expect(200)).body.data;

// The event began an hour ago. It isn't over, but it counts as past.
const start = (eventId: number) =>
  db.query("UPDATE events SET starts_at = now() - interval '1 hour' WHERE id = $1", [eventId]);

const count = async (table: "email_tokens" | "refresh_tokens" | "idempotency_keys" | "email_outbox", userId: number) =>
  (await db.query(`SELECT 1 FROM ${table} WHERE user_id = $1`, [userId])).rowCount;

describe("POST /v1/me/delete: the account", () => {
  it("answers 204, clears the refresh cookie, and the login is gone", async () => {
    const person = await createUser();

    const res = await deleteAccount(person);

    expect(res.status).toBe(204);
    expect(String(res.headers["set-cookie"])).toMatch(/^refresh_token=; Path=\/v1\/auth; Expires=Thu, 01 Jan 1970/);
    const login = await request(app).post("/v1/auth/login").send({ email: person.user.email, password: TEST_PASSWORD });
    expect(login.status).toBe(401);
  });

  it("erases the personal data, tokens and stored answers", async () => {
    const organizer = await createUser();
    const person = await createUser({ emailVerified: false });
    const login = { email: person.user.email, password: TEST_PASSWORD };
    const session = String((await request(app).post("/v1/auth/login").send(login).expect(200)).headers["set-cookie"]);
    await request(app).post("/v1/auth/forgot-password").send({ email: person.user.email }).expect(202);
    await background.idle();
    await book(await createEvent(organizer), person);

    await deleteAccount(person).expect(204);

    const { rows } = await db.query(
      `SELECT email, display_name, password_hash, email_verified_at, deleted_at IS NOT NULL AS deleted
       FROM users WHERE id = $1`,
      [person.user.id],
    );
    expect(rows).toEqual([
      {
        email: `deleted-${person.user.id}`,
        display_name: "Deleted user",
        password_hash: "",
        email_verified_at: null,
        deleted: true,
      },
    ]);
    for (const table of ["email_tokens", "refresh_tokens", "idempotency_keys", "email_outbox"] as const) {
      expect(await count(table, person.user.id), table).toBe(0);
    }
    const refresh = await request(app).post("/v1/auth/refresh").set("Cookie", session.split(";")[0]!);
    expect(refresh.status).toBe(401);
  });

  it("an access token that is still valid no longer reads, changes, creates, books or deletes", async () => {
    const eventId = await createEvent(await createUser());
    const person = await createUser();
    await deleteAccount(person).expect(204);

    const answers = [
      await request(app).get("/v1/me").set(as(person)),
      await request(app).patch("/v1/me").set(as(person)).send({ displayName: "Back" }),
      await request(app)
        .post("/v1/auth/change-password")
        .set(as(person))
        .send({ currentPassword: TEST_PASSWORD, newPassword: "brand new password words" }),
      await deleteAccount(person),
      await tryToBook(eventId, person),
      await request(app)
        .post("/v1/events")
        .set(as(person))
        .send({ title: "Gig", location: "Hall", startsAt: "2030-01-01T19:00:00Z", totalSeats: 5 }),
    ];

    expect(answers.map((res) => res.status)).toEqual([401, 401, 401, 401, 401, 401]);
    expect((await getEvent(eventId)).seatsLeft).toBe(5);
  });

  it("the email can sign up again, as a new account", async () => {
    const person = await createUser();
    await deleteAccount(person).expect(204);

    const res = await request(app)
      .post("/v1/auth/signup")
      .send({ email: person.user.email, password: TEST_PASSWORD, displayName: "Again" });

    expect(res.status).toBe(201);
    expect(res.body.user.id).not.toBe(person.user.id);
    expect((await request(app).get("/v1/me/bookings").set("Authorization", `Bearer ${res.body.accessToken}`)).body.data).toEqual([]);
  });

  it("a wrong password is 403 and changes nothing; guesses share one limit with changing the password", async () => {
    const person = await createUser();
    const guess = { currentPassword: "a wrong guess", newPassword: "brand new password words" };

    for (let i = 0; i < 3; i++) {
      const res = await deleteAccount(person, "a wrong guess");
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe("WRONG_PASSWORD");
    }
    for (let i = 0; i < 2; i++) await request(app).post("/v1/auth/change-password").set(as(person)).send(guess).expect(403);

    expect((await deleteAccount(person)).status).toBe(429);
    expect((await request(app).get("/v1/me").set(as(person))).status).toBe(200);
  });

  it("needs a login and a password, and refuses the demo account", async () => {
    expect((await request(app).post("/v1/me/delete").send({ password: TEST_PASSWORD })).status).toBe(401);
    expect((await request(app).post("/v1/me/delete").set(as(await createUser())).send({})).status).toBe(400);

    await resetDemo(db, { bcryptCost: TEST_BCRYPT_COST });
    const demo = await request(app).post("/v1/auth/login").send(DEMO_ATTENDEE).expect(200);
    const res = await request(app)
      .post("/v1/me/delete")
      .set("Authorization", `Bearer ${demo.body.accessToken}`)
      .send({ password: DEMO_ATTENDEE.password });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("DEMO_ACCOUNT");
  });
});

describe("POST /v1/me/delete: events and bookings", () => {
  it("cancels the upcoming events and emails their attendees", async () => {
    const organizer = await createUser();
    const ada = await createUser();
    const first = await createEvent(organizer, "First");
    const second = await createEvent(organizer, "Second");
    await book(first, ada);
    await book(second, ada);
    await book(first, organizer); // their own event: no email about it
    const others = await createEvent(ada, "Someone else's");

    await deleteAccount(organizer).expect(204);

    expect(await getEvent(first)).toMatchObject({
      status: "cancelled",
      cancelledAt: expect.any(String),
      organizer: { displayName: "Deleted user" },
      seatsLeft: 4, // ada's booking stays, as with every cancelled event
    });
    expect((await getEvent(second)).status).toBe("cancelled");
    expect((await getEvent(others)).status).toBe("scheduled");
    expect(await seatCountMismatches(db)).toEqual([]);
    await sendDueEmails();
    expect(emails.sent.map((email) => [email.to, email.subject]).sort()).toEqual([
      [ada.user.email, "Cancelled: First"],
      [ada.user.email, "Cancelled: Second"],
    ]);
  });

  it("frees the seats of upcoming bookings", async () => {
    const organizer = await createUser();
    const person = await createUser();
    const eventId = await createEvent(organizer);
    await book(eventId, person);
    await book(eventId, await createUser());

    await deleteAccount(person).expect(204);

    expect((await getEvent(eventId)).seatsLeft).toBe(4);
    expect(await attendeesOf(eventId, organizer)).toHaveLength(1);
    expect(await seatCountMismatches(db)).toEqual([]);
  });

  it("keeps what has started: the events, and the bookings without the person's details", async () => {
    const organizer = await createUser();
    const person = await createUser();
    const theirEvent = await createEvent(person, "Their past event");
    const booked = await createEvent(organizer, "They were there");
    await book(booked, person);
    await start(theirEvent);
    await start(booked);

    await deleteAccount(person).expect(204);

    expect(await getEvent(theirEvent)).toMatchObject({
      status: "scheduled",
      organizer: { id: person.user.id, displayName: "Deleted user" },
    });
    expect((await getEvent(booked)).seatsLeft).toBe(4);
    expect(await attendeesOf(booked, organizer)).toEqual([
      { bookingId: expect.any(Number), displayName: "Deleted user", email: null, bookedAt: expect.any(String) },
    ]);
    expect(await seatCountMismatches(db)).toEqual([]);
  });

  it("a waiting email to them is never sent", async () => {
    const organizer = await createUser();
    const person = await createUser();
    const eventId = await createEvent(organizer);
    await book(eventId, person);
    await request(app).post(`/v1/events/${eventId}/cancel`).set(as(organizer)).expect(200);
    expect(await count("email_outbox", person.user.id)).toBe(1);

    await deleteAccount(person).expect(204);

    expect(await count("email_outbox", person.user.id)).toBe(0);
    await sendDueEmails();
    expect(emails.sent).toEqual([]);
  });

  it("the cached event list shows the change at once", async () => {
    const organizer = await createUser();
    await createEvent(organizer);
    const listed = async () => (await request(app).get("/v1/events")).body.data[0];
    expect((await listed()).status).toBe("scheduled"); // and now it is in the cache

    await deleteAccount(organizer).expect(204);

    expect(await listed()).toMatchObject({ status: "cancelled", organizer: { displayName: "Deleted user" } });
  });

  it("the demo data can still be seeded, with and without emptying the tables", async () => {
    await seedDemo(db, { bcryptCost: TEST_BCRYPT_COST });
    const person = await createUser();
    const { rows } = await db.query<{ id: number }>("SELECT id FROM events ORDER BY id LIMIT 1");
    await book(rows[0]!.id, person);
    await createEvent(person);
    await deleteAccount(person).expect(204);

    await seedDemo(db, { bcryptCost: TEST_BCRYPT_COST });
    expect(await seatCountMismatches(db)).toEqual([]);

    await resetDemo(db, { bcryptCost: TEST_BCRYPT_COST });
    expect((await request(app).post("/v1/auth/login").send(DEMO_ATTENDEE)).status).toBe(200);
  });
});

describe("live updates when an account is deleted", () => {
  const spy = new Redis(TEST_REDIS_URL);
  const updates: LiveUpdate[] = [];
  beforeAll(async () => {
    spy.on("message", (_channel, message) => updates.push(JSON.parse(message) as LiveUpdate));
    await spy.subscribe(LIVE_UPDATES_CHANNEL);
  });
  beforeEach(() => {
    updates.length = 0;
  });
  afterAll(() => spy.disconnect());

  it("goes out for every event whose status or seats changed, and no other", async () => {
    const organizer = await createUser();
    const person = await createUser();
    const booked = await createEvent(organizer, "Booked");
    const own = await createEvent(person, "Own");
    const unrelated = await createEvent(organizer, "Unrelated");
    await book(booked, person);
    await book(unrelated, organizer);
    await waitFor(() => updates.length === 2);
    updates.length = 0;

    await deleteAccount(person).expect(204);

    await waitFor(() => updates.length === 2);
    expect(updates.sort((a, b) => a.eventId - b.eventId)).toMatchObject([
      { eventId: booked, seatsLeft: 5, status: "scheduled", version: (await getEvent(booked)).version },
      { eventId: own, seatsLeft: 5, status: "cancelled", version: (await getEvent(own)).version },
    ]);
  });
});
