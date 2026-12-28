import request from "supertest";
import { describe, expect, it } from "vitest";
import { useTestApp } from "../testing/app.js";

const { app, db, createUser, setNow } = useTestApp();

// A start time safely in the future, whatever the real clock says.
const nextYear = () => `${new Date().getUTCFullYear() + 1}-06-15T18:30:00.000Z`;

const validBody = () => ({
  title: "Jazz night",
  description: "Live trio, doors at 7.",
  location: "The Blue Room",
  startsAt: nextYear(),
  totalSeats: 40,
});

async function createEvent(accessToken: string, body: Record<string, unknown> = validBody()) {
  return request(app).post("/v1/events").set("Authorization", `Bearer ${accessToken}`).send(body);
}

describe("POST /v1/events", () => {
  it("returns 201 with a Location header and the public event", async () => {
    const { user, accessToken } = await createUser({ displayName: "Aly" });

    const res = await createEvent(accessToken);

    expect(res.status).toBe(201);
    expect(res.headers.location).toBe(`/v1/events/${res.body.id}`);
    expect(res.body).toEqual({
      id: expect.any(Number),
      organizer: { id: user.id, displayName: "Aly" },
      title: "Jazz night",
      description: "Live trio, doors at 7.",
      location: "The Blue Room",
      startsAt: nextYear(),
      totalSeats: 40,
      seatsLeft: 40,
      status: "scheduled",
      version: 1,
      detailsChangedAt: null,
      cancelledAt: null,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    });
  });

  it("stores the event with the logged-in user as organizer, whatever the body says", async () => {
    const { user, accessToken } = await createUser();
    const other = await createUser();

    const res = await createEvent(accessToken, { ...validBody(), organizerId: other.user.id, seatsBooked: 40 });

    expect(res.status).toBe(201);
    const { rows } = await db.query("SELECT organizer_id, seats_booked FROM events WHERE id = $1", [res.body.id]);
    expect(rows).toEqual([{ organizer_id: user.id, seats_booked: 0 }]);
  });

  it("stores startsAt as the same instant, returned in UTC", async () => {
    const { accessToken } = await createUser();
    const year = new Date().getUTCFullYear() + 1;

    const res = await createEvent(accessToken, { ...validBody(), startsAt: `${year}-06-15T20:30:00+02:00` });

    expect(res.body.startsAt).toBe(`${year}-06-15T18:30:00.000Z`);
  });

  it("returns 401 without a valid access token, and stores nothing", async () => {
    const noToken = await request(app).post("/v1/events").send(validBody());
    const badToken = await createEvent("not-a-token");

    expect(noToken.status).toBe(401);
    expect(noToken.body.error.code).toBe("UNAUTHENTICATED");
    expect(badToken.status).toBe(401);
    expect((await db.query("SELECT 1 FROM events")).rowCount).toBe(0);
  });

  it("returns 400 VALIDATION_FAILED for invalid input, and stores nothing", async () => {
    const { accessToken } = await createUser();
    const year = new Date().getUTCFullYear();
    const invalid = [
      { ...validBody(), startsAt: `${year - 1}-01-01T00:00:00Z` },
      { ...validBody(), startsAt: "2030-01-01T19:00:00" },
      { ...validBody(), totalSeats: 0 },
      { ...validBody(), totalSeats: 10001 },
      { ...validBody(), title: "" },
      { ...validBody(), title: "a".repeat(121) },
      { ...validBody(), description: "a".repeat(5001) },
      { ...validBody(), location: "" },
      { ...validBody(), location: "a".repeat(201) },
      {},
    ];

    for (const body of invalid) {
      const res = await createEvent(accessToken, body);

      expect(res.status, JSON.stringify(body).slice(0, 80)).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }
    expect((await db.query("SELECT 1 FROM events")).rowCount).toBe(0);
  });

  it("names the bad field in the message", async () => {
    const { accessToken } = await createUser();

    const res = await createEvent(accessToken, { ...validBody(), totalSeats: 0 });

    expect(res.body.error.message).toMatch(/totalSeats/);
  });

  it("judges 'in the future' by the app's clock", async () => {
    // Move the clock first, so the access token is signed at that time too.
    setNow(new Date("2040-01-01T00:00:00Z"));
    const { accessToken } = await createUser();

    const res = await createEvent(accessToken, { ...validBody(), startsAt: "2039-12-31T23:59:59Z" });

    expect(res.status).toBe(400);
  });

  it("returns 403 EMAIL_NOT_VERIFIED until the address is confirmed, whatever the body", async () => {
    const { user, accessToken } = await createUser({ emailVerified: false });

    // Before the body is checked: no point in correcting a form you can't send.
    for (const body of [validBody(), {}]) {
      const res = await createEvent(accessToken, body);

      expect(res.status).toBe(403);
      expect(res.body).toEqual({
        error: { code: "EMAIL_NOT_VERIFIED", message: "Confirm your email address before you create an event" },
      });
    }
    expect((await db.query("SELECT 1 FROM events")).rows).toEqual([]);

    // The same access token works right after confirming: the answer comes
    // from the database, not from the token.
    await db.query("UPDATE users SET email_verified_at = now() WHERE id = $1", [user.id]);
    expect((await createEvent(accessToken)).status).toBe(201);
  });

  it("returns 401 for a valid token whose user no longer exists", async () => {
    const { user, accessToken } = await createUser();
    await db.query("DELETE FROM users WHERE id = $1", [user.id]);

    expect((await createEvent(accessToken)).status).toBe(401);
  });
});

describe("GET /v1/events/:id", () => {
  it("returns the event to anyone, without a token, including seatsLeft, status and version", async () => {
    const { accessToken } = await createUser();
    const created = await createEvent(accessToken);

    const res = await request(app).get(`/v1/events/${created.body.id}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(created.body);
  });

  it("works out seatsLeft from total_seats and seats_booked, and shows a cancelled event", async () => {
    const { accessToken } = await createUser();
    const created = await createEvent(accessToken);
    await db.query(
      "UPDATE events SET seats_booked = 15, status = 'cancelled', cancelled_at = now(), version = 3 WHERE id = $1",
      [created.body.id],
    );

    const res = await request(app).get(`/v1/events/${created.body.id}`);

    expect(res.body).toMatchObject({ seatsLeft: 25, status: "cancelled", version: 3, cancelledAt: expect.any(String) });
  });

  it("never exposes the organizer's email", async () => {
    const { accessToken } = await createUser({ email: "secret-organizer@example.com" });
    const created = await createEvent(accessToken);

    const res = await request(app).get(`/v1/events/${created.body.id}`);

    expect(JSON.stringify(res.body)).not.toContain("secret-organizer");
  });

  it("returns 404 EVENT_NOT_FOUND for an id that doesn't exist", async () => {
    const res = await request(app).get("/v1/events/12345");

    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: { code: "EVENT_NOT_FOUND", message: "Event not found" } });
  });

  it("returns 400 VALIDATION_FAILED for an id that can't be an event id, never a 500", async () => {
    for (const id of ["abc", "0", "-3", "1.5", "99999999999"]) {
      const res = await request(app).get(`/v1/events/${id}`);

      expect(res.status, id).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }
  });
});
