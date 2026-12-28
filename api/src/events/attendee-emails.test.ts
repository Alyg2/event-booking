import { randomUUID } from "node:crypto";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { resetDemo, seedDemo } from "../seed.js";
import { TEST_BCRYPT_COST, useTestApp } from "../testing/app.js";

// Cancelling or moving an event tells everyone who booked it (issue 028).
// These tests are about WHO gets an email WHEN; how the worker sends, retries
// and gives up is in email/outbox.test.ts.
const { app, db, emails, createUser, sendDueEmails } = useTestApp({ poolMax: 20 });

type Person = Awaited<ReturnType<typeof createUser>>;

async function createEvent(organizer: Person, totalSeats = 50): Promise<number> {
  const res = await request(app)
    .post("/v1/events")
    .set("Authorization", `Bearer ${organizer.accessToken}`)
    .send({ title: "Gig", location: "Hall", startsAt: "2030-01-01T19:00:00Z", totalSeats });
  expect(res.status).toBe(201);
  return res.body.id;
}

async function book(eventId: number, person: Person): Promise<number> {
  const res = await tryToBook(eventId, person);
  expect(res.status).toBe(201);
  return res.body.id;
}

const tryToBook = (eventId: number, person: Person) =>
  request(app)
    .post(`/v1/events/${eventId}/bookings`)
    .set("Authorization", `Bearer ${person.accessToken}`)
    .set("Idempotency-Key", randomUUID());

const cancelBooking = (bookingId: number, person: Person) =>
  request(app).post(`/v1/bookings/${bookingId}/cancel`).set("Authorization", `Bearer ${person.accessToken}`).expect(200);

const cancel = (eventId: number, person: Person) =>
  request(app).post(`/v1/events/${eventId}/cancel`).set("Authorization", `Bearer ${person.accessToken}`);

const edit = (eventId: number, person: Person, body: object) =>
  request(app).patch(`/v1/events/${eventId}`).set("Authorization", `Bearer ${person.accessToken}`).send(body);

// An organizer, their event, and two people who booked it.
async function setup() {
  // One after another, so ada's id is lower than ben's.
  const organizer = await createUser();
  const ada = await createUser();
  const ben = await createUser();
  const eventId = await createEvent(organizer);
  await book(eventId, ada);
  await book(eventId, ben);
  return { organizer, ada, ben, eventId };
}

type Row = { user_id: number; kind: string; seconds: number };

// What is waiting to be sent, and in how many seconds.
async function waiting(): Promise<Row[]> {
  const { rows } = await db.query<Row>(
    `SELECT user_id, kind, round(extract(epoch FROM due_at - created_at))::int AS seconds
     FROM email_outbox ORDER BY user_id`,
  );
  return rows;
}

// Time is in the data: instead of waiting a minute, make the rows due.
const aMinuteLater = () => db.query("UPDATE email_outbox SET due_at = now()");

const recipients = () => emails.sent.map((email) => email.to).sort();

describe("cancelling an event", () => {
  it("queues one email per attendee, due at once", async () => {
    const { organizer, ada, ben, eventId } = await setup();

    await cancel(eventId, organizer).expect(200);

    expect(await waiting()).toEqual([
      { user_id: ada.user.id, kind: "event_cancelled", seconds: 0 },
      { user_id: ben.user.id, kind: "event_cancelled", seconds: 0 },
    ]);
  });

  it("emails each attendee separately, and only them", async () => {
    const { organizer, ada, ben, eventId } = await setup();

    await cancel(eventId, organizer).expect(200);
    await sendDueEmails();

    // `to` is one address, so attendees never see each other's.
    expect(recipients()).toEqual([ada.user.email, ben.user.email].sort());
    expect(emails.sent[0]?.subject).toBe("Cancelled: Gig");
    expect(await waiting()).toEqual([]);
  });

  it("queues nothing when repeated", async () => {
    const { organizer, eventId } = await setup();
    await cancel(eventId, organizer).expect(200);
    await sendDueEmails();

    await cancel(eventId, organizer).expect(200);

    expect(await waiting()).toEqual([]);
  });

  it("queues each email once when two cancels arrive at the same moment", async () => {
    const { organizer, eventId } = await setup();

    await Promise.all([cancel(eventId, organizer), cancel(eventId, organizer)]);

    expect(await waiting()).toHaveLength(2);
  });

  it("queues nothing when it is refused", async () => {
    const { ada, eventId } = await setup();

    await cancel(eventId, ada).expect(403);

    expect(await waiting()).toEqual([]);
  });

  it("doesn't email the organizer about their own event, even if they booked it", async () => {
    const { organizer, ada, ben, eventId } = await setup();
    await book(eventId, organizer);

    await cancel(eventId, organizer).expect(200);

    expect((await waiting()).map((row) => row.user_id)).toEqual([ada.user.id, ben.user.id]);
  });

  it("doesn't email people who cancelled their booking, or booked another event", async () => {
    const { organizer, ada, ben, eventId } = await setup();
    await cancelBooking(await activeBookingId(eventId, ada), ada);
    await book(await createEvent(organizer), await createUser());

    await cancel(eventId, organizer).expect(200);

    expect((await waiting()).map((row) => row.user_id)).toEqual([ben.user.id]);
  });

  it("replaces a waiting 'changed' email: only the cancellation is sent", async () => {
    const { organizer, eventId } = await setup();
    await edit(eventId, organizer, { location: "Park" }).expect(200);

    await cancel(eventId, organizer).expect(200);

    expect((await waiting()).map((row) => row.kind)).toEqual(["event_cancelled", "event_cancelled"]);
  });
});

// The id of this person's active booking.
async function activeBookingId(eventId: number, person: Person): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    "SELECT id FROM bookings WHERE event_id = $1 AND user_id = $2 AND status = 'active'",
    [eventId, person.user.id],
  );
  return rows[0]!.id;
}

describe("editing an event", () => {
  it.each([
    ["time", { startsAt: "2030-02-02T20:00:00Z" }],
    ["place", { location: "Park" }],
  ])("queues one email per attendee, a minute later, when the %s changes", async (_what, change) => {
    const { organizer, ada, ben, eventId } = await setup();

    await edit(eventId, organizer, change).expect(200);

    expect(await waiting()).toEqual([
      { user_id: ada.user.id, kind: "event_changed", seconds: 60 },
      { user_id: ben.user.id, kind: "event_changed", seconds: 60 },
    ]);
    await sendDueEmails();
    expect(emails.sent).toEqual([]);
  });

  it("queues nothing for other edits, or for the same time and place sent again", async () => {
    const { organizer, eventId } = await setup();

    await edit(eventId, organizer, { title: "Big gig", description: "Wow", totalSeats: 60 }).expect(200);
    // 20:00+01:00 is the 19:00Z it already has.
    await edit(eventId, organizer, { location: "Hall", startsAt: "2030-01-01T20:00:00+01:00" }).expect(200);

    expect(await waiting()).toEqual([]);
  });

  it("queues nothing for a title edit after an earlier move was announced", async () => {
    const { organizer, eventId } = await setup();
    await edit(eventId, organizer, { location: "Park" }).expect(200);
    await aMinuteLater();
    await sendDueEmails();

    await edit(eventId, organizer, { title: "Big gig" }).expect(200);

    expect(await waiting()).toEqual([]);
  });

  it("turns five quick edits into one email, with the details of the last", async () => {
    const { organizer, eventId } = await setup();

    for (const n of [1, 2, 3, 4, 5]) await edit(eventId, organizer, { location: `Room ${n}` }).expect(200);
    await aMinuteLater();
    await sendDueEmails();

    expect(emails.sent).toHaveLength(2);
    expect(emails.sent[0]?.text).toContain("Room 5");
  });

  it("queues nothing when the edit is refused and rolls back", async () => {
    const { organizer, eventId } = await setup();

    const res = await edit(eventId, organizer, { location: "Park", totalSeats: 1 });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("SEATS_BELOW_BOOKED");
    expect(await waiting()).toEqual([]);
  });
});

describe("the change and its emails are one transaction", () => {
  const changes = [
    ["cancel", (eventId: number, organizer: Person) => cancel(eventId, organizer)],
    ["edit", (eventId: number, organizer: Person) => edit(eventId, organizer, { location: "Park" })],
  ] as const;

  it.each(changes)("%s: if the change can't be committed, no email is left behind", async (_name, change) => {
    const { organizer, eventId } = await setup();
    // DEFERRED: it runs at COMMIT, when the emails have already been queued.
    await db.query(`
      CREATE FUNCTION refuse_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE 'refused'; END $$;
      CREATE CONSTRAINT TRIGGER refuse_commit AFTER UPDATE ON events
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_commit()`);
    try {
      const res = await change(eventId, organizer);

      expect(res.status).toBe(500);
      expect(await waiting()).toEqual([]);
    } finally {
      await db.query("DROP FUNCTION refuse_commit() CASCADE");
    }
  });

  // Make the outbox INSERT fail, after the UPDATE has already succeeded.
  it.each(changes)("%s: if the emails can't be queued, the event doesn't change either", async (_name, change) => {
    const { organizer, eventId } = await setup();
    await db.query("ALTER TABLE email_outbox ADD CONSTRAINT refuse_everything CHECK (false) NOT VALID");
    try {
      const res = await change(eventId, organizer);

      expect(res.status).toBe(500);
      const event = await request(app).get(`/v1/events/${eventId}`);
      expect(event.body).toMatchObject({ status: "scheduled", location: "Hall", version: 3 });
      expect(await waiting()).toEqual([]);
    } finally {
      await db.query("ALTER TABLE email_outbox DROP CONSTRAINT refuse_everything");
    }
  });
});

describe("racing with bookings", () => {
  const usersWithARow = async () => (await waiting()).map((row) => row.user_id);
  async function bookers(): Promise<number[]> {
    const { rows } = await db.query<{ user_id: number }>(
      "SELECT user_id FROM bookings WHERE status = 'active' ORDER BY user_id",
    );
    return rows.map((row) => row.user_id);
  }

  it("cancel: everyone who got a seat gets an email, nobody else does", async () => {
    const organizer = await createUser();
    const people = await Promise.all(Array.from({ length: 16 }, () => createUser()));
    const eventId = await createEvent(organizer);

    const [cancelled, ...booked] = await Promise.all([
      cancel(eventId, organizer),
      ...people.map((person) => tryToBook(eventId, person)),
    ]);

    expect(cancelled.status).toBe(200);
    expect(booked.every((res) => res.status === 201 || res.body.error.code === "EVENT_CANCELLED")).toBe(true);
    expect(await usersWithARow()).toEqual(await bookers());
  });

  it("edit: a booking that commits first is told, one that waits for the edit isn't", async () => {
    const { organizer, ada, ben, eventId } = await setup();
    const [early, late] = await Promise.all([createUser(), createUser()]);

    // Hold the event's row, so that the three requests queue up behind us in
    // the order we send them. Postgres serves a row lock's queue in order.
    const blocker = await db.connect();
    let results: request.Response[];
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT 1 FROM events WHERE id = $1 FOR UPDATE", [eventId]);
      const requests: Promise<request.Response>[] = [];
      for (const send of [
        () => tryToBook(eventId, early),
        () => edit(eventId, organizer, { location: "Park" }),
        () => tryToBook(eventId, late),
      ]) {
        requests.push(send().then((res) => res));
        await untilWaiting(requests.length);
      }
      await blocker.query("COMMIT");
      results = await Promise.all(requests);
    } finally {
      blocker.release();
    }

    expect(results.map((res) => res.status)).toEqual([201, 200, 201]);
    expect(await usersWithARow()).toEqual([ada.user.id, ben.user.id, early.user.id].sort((a, b) => a - b));
  });

  // Resolves once this many connections wait for a lock.
  async function untilWaiting(count: number): Promise<void> {
    for (;;) {
      const { rows } = await db.query<{ waiting: number }>(
        `SELECT count(*)::int AS waiting FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'`,
      );
      if (rows[0]!.waiting >= count) return;
    }
  }
});

describe("checked again when the email is sent", () => {
  it("someone who cancelled their booking meanwhile gets nothing", async () => {
    const { organizer, ada, ben, eventId } = await setup();
    await edit(eventId, organizer, { location: "Park" }).expect(200);
    await cancelBooking(await activeBookingId(eventId, ada), ada);

    await aMinuteLater();
    await sendDueEmails();

    expect(recipients()).toEqual([ben.user.email]);
    expect(await waiting()).toEqual([]);
  });

  it("someone who never confirmed their address gets nothing", async () => {
    const { organizer, eventId, ada, ben } = await setup();
    await book(eventId, await createUser({ emailVerified: false }));

    await cancel(eventId, organizer).expect(200);
    await sendDueEmails();

    expect(recipients()).toEqual([ada.user.email, ben.user.email].sort());
    expect(await waiting()).toEqual([]);
  });
});

describe("the demo data", () => {
  const options = { bcryptCost: TEST_BCRYPT_COST };

  it("the seed queues nothing, and removes what waited for the events it replaces", async () => {
    await seedDemo(db, options);
    expect(await waiting()).toEqual([]);
    await db.query(
      `INSERT INTO email_outbox (event_id, user_id, kind, due_at)
       SELECT event_id, user_id, 'event_changed', now() FROM bookings`,
    );

    await seedDemo(db, options);

    expect(await waiting()).toEqual([]);
  });

  it("the nightly reset clears the outbox", async () => {
    const { organizer, eventId } = await setup();
    await cancel(eventId, organizer).expect(200);

    await resetDemo(db, options);

    expect(await waiting()).toEqual([]);
  });
});

describe("with the worker running, as in production", () => {
  const live = useTestApp({ runEmailOutbox: true });

  it("a cancel wakes it after the commit: the email goes out by itself", async () => {
    const [organizer, ada] = await Promise.all([live.createUser(), live.createUser()]);
    const eventId = await createEvent(organizer);
    await book(eventId, ada);

    await request(live.app)
      .post(`/v1/events/${eventId}/cancel`)
      .set("Authorization", `Bearer ${organizer.accessToken}`)
      .expect(200);

    await vi.waitFor(() => expect(live.emails.sent.map((email) => email.to)).toEqual([ada.user.email]));
  });
});
