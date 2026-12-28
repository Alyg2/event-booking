import { randomUUID } from "node:crypto";
import bcrypt from "bcrypt";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { TEST_APP_URL, TEST_BCRYPT_COST, TEST_PASSWORD, useTestApp } from "../testing/app.js";
import { seatCountMismatches } from "../testing/invariants.js";
import { untilWaiting, whileLocked } from "../testing/locks.js";
import { createAccountService } from "./account.js";
import { createEmailToken } from "./email-tokens.js";
import { createEmailVerification } from "./email-verification.js";
import type { PasswordHasher } from "./service.js";

// Deleting an account while something else is going on (issue 029): nothing
// new may survive it, and nobody may end up in a deadlock (that would be a
// 500). Most tests hold one row, so that two requests get stuck halfway at the
// worst moment, and then let go.
const { app, db, emails, createUser } = useTestApp({ poolMax: 20 });

type Person = Awaited<ReturnType<typeof createUser>>;

const NEW_PASSWORD = "brand new password words";
const LOCK_EVENT = "SELECT 1 FROM events WHERE id = $1 FOR UPDATE";
const as = (person: Person) => ({ Authorization: `Bearer ${person.accessToken}` });

// Supertest only sends a request when someone waits for it. then() does that,
// so these start at once.
const start = (req: request.Test): Promise<request.Response> => req.then((res) => res);

const deleteAccount = (person: Person) =>
  start(request(app).post("/v1/me/delete").set(as(person)).send({ password: TEST_PASSWORD }));
const book = (eventId: number, person: Person) =>
  start(request(app).post(`/v1/events/${eventId}/bookings`).set(as(person)).set("Idempotency-Key", randomUUID()));
const create = (organizer: Person) =>
  start(
    request(app)
      .post("/v1/events")
      .set(as(organizer))
      .send({ title: "Gig", location: "Hall", startsAt: "2030-01-01T19:00:00Z", totalSeats: 50 }),
  );
const cancelEvent = (eventId: number, organizer: Person) =>
  start(request(app).post(`/v1/events/${eventId}/cancel`).set(as(organizer)));
const logIn = (person: Person, password = TEST_PASSWORD) =>
  start(request(app).post("/v1/auth/login").send({ email: person.user.email, password }));

async function createEvent(organizer: Person): Promise<number> {
  const res = await create(organizer);
  expect(res.status).toBe(201);
  return res.body.id;
}

// What must not exist after any deletion, however the requests overlapped.
async function leftovers() {
  const { rows } = await db.query(
    `SELECT 'event' AS what, e.id FROM events e JOIN users u ON u.id = e.organizer_id
     WHERE u.deleted_at IS NOT NULL AND e.status = 'scheduled' AND e.starts_at > now()
     UNION ALL
     SELECT 'booking', b.id FROM bookings b JOIN users u ON u.id = b.user_id JOIN events e ON e.id = b.event_id
     WHERE u.deleted_at IS NOT NULL AND b.status = 'active' AND e.starts_at > now()
     UNION ALL
     SELECT 'session', t.id FROM refresh_tokens t JOIN users u ON u.id = t.user_id WHERE u.deleted_at IS NOT NULL`,
  );
  return [...rows, ...(await seatCountMismatches(db))];
}

describe("deleting an account at the same moment as", () => {
  it("a booking that came first: the booking is made, then cancelled again", async () => {
    const eventId = await createEvent(await createUser());
    const person = await createUser();
    let booking!: Promise<request.Response>;
    let deleting!: Promise<request.Response>;

    await whileLocked(db, LOCK_EVENT, [eventId], async () => {
      booking = book(eventId, person);
      await untilWaiting(db, 1);
      deleting = deleteAccount(person);
      await untilWaiting(db, 2);
    });

    expect((await booking).status).toBe(201);
    expect((await deleting).status).toBe(204);
    expect(await leftovers()).toEqual([]);
  });

  it("a booking and a new event that came second: both are 401", async () => {
    const organizer = await createUser();
    const person = await createUser();
    const booked = await createEvent(organizer);
    const other = await createEvent(organizer);
    await book(booked, person);
    let deleting!: Promise<request.Response>;
    let late!: Promise<request.Response[]>;

    // The deletion stops at the event they booked. It has the user by then.
    await whileLocked(db, LOCK_EVENT, [booked], async () => {
      deleting = deleteAccount(person);
      await untilWaiting(db, 1);
      late = Promise.all([book(other, person), create(person)]);
      await untilWaiting(db, 3);
    });

    expect((await deleting).status).toBe(204);
    expect((await late).map((res) => res.status)).toEqual([401, 401]);
    expect(await leftovers()).toEqual([]);
  });

  it("a login: no session survives", async () => {
    const booked = await createEvent(await createUser());
    const person = await createUser();
    await book(booked, person);
    let requests!: Promise<request.Response[]>;

    await whileLocked(db, LOCK_EVENT, [booked], async () => {
      const deleting = deleteAccount(person);
      await untilWaiting(db, 1);
      requests = Promise.all([deleting, logIn(person)]);
      await untilWaiting(db, 2);
    });

    expect((await requests).map((res) => res.status)).toEqual([204, 401]);
    expect(await leftovers()).toEqual([]);
  });

  // The organizer has the event and wants to queue an email to our user. The
  // deletion has the user and wants the event. With a plain FOR UPDATE on the
  // user this is a deadlock.
  it("the organizer cancelling an event they booked: both succeed", async () => {
    const organizer = await createUser();
    const person = await createUser();
    const eventId = await createEvent(organizer);
    await book(eventId, person);
    // An email that is waiting already. Cancelling replaces it, so holding it
    // stops the organizer between those two steps.
    await db.query(
      "INSERT INTO email_outbox (event_id, user_id, kind, due_at) VALUES ($1, $2, 'event_changed', now())",
      [eventId, person.user.id],
    );
    let requests!: Promise<request.Response[]>;

    await whileLocked(db, "SELECT 1 FROM email_outbox WHERE event_id = $1 FOR UPDATE", [eventId], async () => {
      const cancelling = cancelEvent(eventId, organizer);
      await untilWaiting(db, 1);
      requests = Promise.all([cancelling, deleteAccount(person)]);
      await untilWaiting(db, 2);
    });

    expect((await requests).map((res) => res.status)).toEqual([200, 204]);
    expect(await leftovers()).toEqual([]);
    expect((await db.query("SELECT 1 FROM email_outbox")).rowCount).toBe(0);
  });

  it("a password reset that came first: the password is no longer the one we checked", async () => {
    const person = await createUser();
    const token = await createEmailToken(db, { userId: person.user.id, purpose: "password_reset", ttlSeconds: 60 });
    let requests!: Promise<request.Response[]>;

    await whileLocked(db, "SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [person.user.id], async () => {
      const resetting = start(
        request(app).post("/v1/auth/reset-password").send({ token, password: NEW_PASSWORD }),
      );
      await untilWaiting(db, 1);
      requests = Promise.all([resetting, deleteAccount(person)]);
      await untilWaiting(db, 2);
    });

    const [reset, deleted] = await requests;
    expect(reset!.status).toBe(204);
    expect(deleted!.body.error.code).toBe("WRONG_PASSWORD");
    expect((await logIn(person, NEW_PASSWORD)).status).toBe(200);
  });

  // If the deletion locked the user before the tokens, the reset could have the
  // token and want the user meanwhile: a deadlock.
  it("a password reset that came second: the link no longer works", async () => {
    const person = await createUser();
    const token = await createEmailToken(db, { userId: person.user.id, purpose: "password_reset", ttlSeconds: 60 });
    let requests!: Promise<request.Response[]>;

    await whileLocked(db, "SELECT 1 FROM users WHERE id = $1 FOR UPDATE", [person.user.id], async () => {
      const deleting = deleteAccount(person);
      await untilWaiting(db, 1);
      const resetting = start(
        request(app).post("/v1/auth/reset-password").send({ token, password: NEW_PASSWORD }),
      );
      requests = Promise.all([deleting, resetting]);
      await untilWaiting(db, 2);
    });

    const [deleted, reset] = await requests;
    expect(deleted!.status).toBe(204);
    expect(reset!.body.error.code).toBe("INVALID_RESET_TOKEN");
  });

  it("a second click: the account is deleted once", async () => {
    const person = await createUser();

    const results = await Promise.all([deleteAccount(person), deleteAccount(person)]);

    expect(results.map((res) => res.status).sort()).toEqual([204, 401]);
  });

  it("another account that shares events with it, in both directions", async () => {
    for (let round = 0; round < 10; round++) {
      const [ada, ben] = [await createUser(), await createUser()];
      const [adasEvent, bensEvent] = [await createEvent(ada), await createEvent(ben)];
      await book(adasEvent, ben);
      await book(bensEvent, ada);

      const results = await Promise.all([deleteAccount(ada), deleteAccount(ben)]);

      expect(results.map((res) => res.status)).toEqual([204, 204]);
    }
    expect(await leftovers()).toEqual([]);
  });

  it("everything at once: bookings, new events, cancelled events, logins, other deletions", async () => {
    const people = await Promise.all(Array.from({ length: 12 }, () => createUser()));
    const eventIds: number[] = [];
    for (const organizer of people.slice(0, 6)) eventIds.push(await createEvent(organizer));
    await Promise.all(people.flatMap((person) => eventIds.slice(0, 3).map((id) => book(id, person))));

    const results = await Promise.all(
      people.flatMap((person, i) => [
        ...eventIds.slice(3).map((id) => book(id, person)),
        create(person),
        logIn(person),
        // Of the organizers, the even ones delete their account; the odd ones
        // cancel their event, which emails the people who are leaving.
        ...(i % 2 === 0 ? [deleteAccount(person)] : i < 6 ? [cancelEvent(eventIds[i]!, person)] : []),
      ]),
    );

    // Whoever came too late got a clear answer. A deadlock would be a 500.
    expect(results.filter((res) => res.status >= 500)).toEqual([]);
    const { rows } = await db.query("SELECT count(*)::int AS deleted FROM users WHERE deleted_at IS NOT NULL");
    expect(rows).toEqual([{ deleted: 6 }]);
    expect(await leftovers()).toEqual([]);
  });
});

describe("a link from an email that arrives after the deletion", () => {
  // An email that was just being written can store its token after the deletion
  // removed the others.
  it("changes nothing", async () => {
    const person = await createUser({ emailVerified: false });
    const userId = person.user.id;
    expect((await deleteAccount(person)).status).toBe(204);
    const reset = await createEmailToken(db, { userId, purpose: "password_reset", ttlSeconds: 60 });
    const verify = await createEmailToken(db, { userId, purpose: "email_verification", ttlSeconds: 60 });

    const answers = [
      await request(app).post("/v1/auth/reset-password").send({ token: reset, password: NEW_PASSWORD }),
      await request(app).post("/v1/auth/verify-email").send({ token: verify }),
    ];

    expect(answers.map((res) => res.body.error.code)).toEqual(["INVALID_RESET_TOKEN", "INVALID_VERIFICATION_TOKEN"]);
    const { rows } = await db.query("SELECT password_hash, email_verified_at FROM users WHERE id = $1", [userId]);
    expect(rows).toEqual([{ password_hash: "", email_verified_at: null }]);
  });

  it("asking for a new confirmation link sends nothing", async () => {
    const person = await createUser({ emailVerified: false });
    await deleteAccount(person);

    await createEmailVerification({ db, emailSender: emails, appUrl: TEST_APP_URL }).sendLink(person.user.id);

    expect(emails.sent).toEqual([]);
  });
});

describe("the password changes while bcrypt is checking the old one", () => {
  // The other change finishes just after the old password was found right.
  const accountWhere = (meanwhile: () => Promise<unknown>) => {
    const hasher: PasswordHasher = {
      hash: bcrypt.hash,
      async compare(password, hash) {
        const matches = await bcrypt.compare(password, hash);
        await meanwhile();
        return matches;
      },
    };
    return createAccountService({
      db,
      hasher,
      bcryptCost: TEST_BCRYPT_COST,
      listCache: { getOrLoad: (_filter, _cursor, load) => load(), invalidate: async () => {} },
      publish: async () => {},
      wakeEmailOutbox: () => {},
    });
  };

  it("then the old one no longer changes the password or deletes the account", async () => {
    const person = await createUser();
    const changeElsewhere = () =>
      db.query("UPDATE users SET password_hash = 'changed elsewhere' WHERE id = $1", [person.user.id]);
    const account = accountWhere(changeElsewhere);
    const reset = () =>
      db.query("UPDATE users SET password_hash = $2 WHERE id = $1", [
        person.user.id,
        bcrypt.hashSync(TEST_PASSWORD, TEST_BCRYPT_COST),
      ]);

    const input = { currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD };
    await expect(account.changePassword(person.user.id, input, undefined)).rejects.toMatchObject({
      code: "WRONG_PASSWORD",
    });
    await reset();
    await expect(account.deleteAccount(person.user.id, { password: TEST_PASSWORD })).rejects.toMatchObject({
      code: "WRONG_PASSWORD",
    });

    const { rows } = await db.query("SELECT password_hash, deleted_at FROM users WHERE id = $1", [person.user.id]);
    expect(rows).toEqual([{ password_hash: "changed elsewhere", deleted_at: null }]);
  });
});
