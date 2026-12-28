import request from "supertest";
import { describe, expect, it } from "vitest";
import { DEMO_ATTENDEE } from "../demo-account.js";
import { resetDemo } from "../seed.js";
import { TEST_BCRYPT_COST, TEST_JWT_SECRET, TEST_PASSWORD, useTestApp } from "../testing/app.js";
import { signAccessToken } from "./tokens.js";

// The account page's endpoints (issue 029): change your name, change your
// password. Deleting an account is in delete-account.test.ts.
const { app, db, createUser, setNow } = useTestApp();

type Person = Awaited<ReturnType<typeof createUser>>;

const as = (accessToken: string) => ({ Authorization: `Bearer ${accessToken}` });
const rename = (accessToken: string, body: object) =>
  request(app).patch("/v1/me").set(as(accessToken)).send(body);

async function logInToDemoAccount(): Promise<string> {
  await resetDemo(db, { bcryptCost: TEST_BCRYPT_COST });
  const res = await request(app).post("/v1/auth/login").send(DEMO_ATTENDEE).expect(200);
  return res.body.accessToken;
}

describe("PATCH /v1/me", () => {
  it("changes the display name and returns the user", async () => {
    const { user, accessToken } = await createUser({ displayName: "Old" });

    const res = await rename(accessToken, { displayName: "  New name " });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ...user, displayName: "New name" });
    const me = await request(app).get("/v1/me").set(as(accessToken));
    expect(me.body).toEqual(res.body);
  });

  it("shows the new organizer name on the event and in the cached list at once", async () => {
    const { accessToken } = await createUser({ displayName: "Old" });
    const event = await request(app)
      .post("/v1/events")
      .set(as(accessToken))
      .send({ title: "Gig", location: "Hall", startsAt: "2030-01-01T19:00:00Z", totalSeats: 5 })
      .expect(201);
    const listedName = async () => (await request(app).get("/v1/events")).body.data[0].organizer.displayName;
    expect(await listedName()).toBe("Old"); // and now it is in the cache

    await rename(accessToken, { displayName: "New" });

    expect(await listedName()).toBe("New");
    const one = await request(app).get(`/v1/events/${event.body.id}`);
    expect(one.body.organizer.displayName).toBe("New");
  });

  it("applies the sign-up rules for names", async () => {
    const { accessToken } = await createUser();

    for (const body of [{}, { displayName: "  " }, { displayName: "x".repeat(51) }, { displayName: 5 }]) {
      const res = await rename(accessToken, body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }
  });

  it("needs a login", async () => {
    expect((await request(app).patch("/v1/me").send({ displayName: "X" })).status).toBe(401);
  });

  it("refuses the published demo account, which says that it is one", async () => {
    const accessToken = await logInToDemoAccount();

    const res = await rename(accessToken, { displayName: "Mine now" });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("DEMO_ACCOUNT");
    const me = await request(app).get("/v1/me").set(as(accessToken));
    expect(me.body).toMatchObject({ displayName: "Demo Attendee", isDemo: true });
  });
});

const NEW_PASSWORD = "brand new password words";

const logIn = (email: string, password: string) => request(app).post("/v1/auth/login").send({ email, password });
const refresh = (session: string) => request(app).post("/v1/auth/refresh").set("Cookie", `refresh_token=${session}`);

// The refresh token a response set as a cookie.
function sessionOf(res: request.Response): string {
  const header: unknown = res.headers["set-cookie"];
  const token = /refresh_token=([^;]+)/.exec(String(header))?.[1];
  if (!token) throw new Error("the response set no refresh_token cookie");
  return token;
}

const newSession = async (person: Person) => sessionOf(await logIn(person.user.email, person.password).expect(200));

// session: the refresh cookie the browser sends along.
const changePassword = (accessToken: string, body: object, session = "") =>
  request(app)
    .post("/v1/auth/change-password")
    .set(as(accessToken))
    .set("Cookie", `refresh_token=${session}`)
    .send(body);
const rightBody = { currentPassword: TEST_PASSWORD, newPassword: NEW_PASSWORD };

describe("POST /v1/auth/change-password", () => {
  it("makes the new password work and the old one not", async () => {
    const { user, accessToken } = await createUser();

    const res = await changePassword(accessToken, rightBody);

    expect(res.status).toBe(204);
    expect((await logIn(user.email, TEST_PASSWORD)).status).toBe(401);
    expect((await logIn(user.email, NEW_PASSWORD)).status).toBe(200);
  });

  it("ends every other session and keeps this one", async () => {
    const person = await createUser();
    const other = await newSession(person);
    const mine = await newSession(person);

    await changePassword(person.accessToken, rightBody, mine).expect(204);

    expect((await refresh(other)).status).toBe(401);
    expect((await refresh(mine)).status).toBe(200);
  });

  // The 10-second grace window is for two tabs of one browser. Another
  // device's just-rotated token must not slip through it.
  it("a token another session has just rotated is dead too; one of this session still has its grace", async () => {
    const person = await createUser();
    const other = await newSession(person);
    await refresh(other).expect(200);
    const mine = await newSession(person);
    // Another tab refreshed while this request was on its way.
    const mineNow = sessionOf(await refresh(mine).expect(200));

    await changePassword(person.accessToken, rightBody, mine).expect(204);

    expect((await refresh(other)).status).toBe(401);
    expect((await refresh(mine)).status).toBe(200);
    expect((await refresh(mineNow)).status).toBe(200);
  });

  it("without a cookie, or with someone else's, ends all of your sessions and none of theirs", async () => {
    const person = await createUser();
    const stranger = await createUser();
    const mine = await newSession(person);
    const theirs = await newSession(stranger);

    await changePassword(person.accessToken, rightBody, theirs).expect(204);

    expect((await refresh(mine)).status).toBe(401);
    expect((await refresh(theirs)).status).toBe(200);
  });

  it("answers 403 WRONG_PASSWORD to a wrong current password, and changes nothing", async () => {
    const { user, accessToken } = await createUser();

    const res = await changePassword(accessToken, { ...rightBody, currentPassword: "not my password" });

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("WRONG_PASSWORD");
    expect((await logIn(user.email, TEST_PASSWORD)).status).toBe(200);
  });

  it("applies the sign-up rules, and the new password must differ", async () => {
    const { accessToken } = await createUser();

    for (const newPassword of ["short", "password123", "é".repeat(37), TEST_PASSWORD]) {
      const res = await changePassword(accessToken, { ...rightBody, newPassword });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toMatch(/^newPassword: Must be /);
    }
    expect((await changePassword(accessToken, { newPassword: NEW_PASSWORD })).status).toBe(400);
  });

  it("needs a login, and refuses the demo account", async () => {
    expect((await request(app).post("/v1/auth/change-password").send(rightBody)).status).toBe(401);

    const demo = await changePassword(await logInToDemoAccount(), {
      currentPassword: DEMO_ATTENDEE.password,
      newPassword: NEW_PASSWORD,
    });
    expect(demo.status).toBe(403);
    expect(demo.body.error.code).toBe("DEMO_ACCOUNT");
  });

  it("allows 5 wrong passwords per 15 minutes, also when they come at once", async () => {
    setNow(new Date("2030-01-01T12:00:00Z"));
    const { user, accessToken } = await createUser();
    const wrong = { ...rightBody, currentPassword: "a wrong guess" };

    const results = await Promise.all(Array.from({ length: 8 }, () => changePassword(accessToken, wrong)));

    expect(results.map((res) => res.status).sort()).toEqual([403, 403, 403, 403, 403, 429, 429, 429]);
    // Not even the right one now: that would tell a guesser they found it.
    const right = await changePassword(accessToken, rightBody);
    expect(right.status).toBe(429);
    expect(right.headers["retry-after"]).toBe("900");
    setNow(new Date("2030-01-01T12:15:00Z"));
    const later = await signAccessToken(TEST_JWT_SECRET, user.id, new Date("2030-01-01T12:15:00Z"));
    expect((await changePassword(later, rightBody)).status).toBe(204);
  });

  it("the right password clears the count", async () => {
    const { accessToken } = await createUser();
    const wrong = { ...rightBody, currentPassword: "a wrong guess" };
    for (let i = 0; i < 4; i++) await changePassword(accessToken, wrong).expect(403);

    await changePassword(accessToken, rightBody).expect(204);

    for (let i = 0; i < 5; i++) await changePassword(accessToken, wrong).expect(403);
    await changePassword(accessToken, wrong).expect(429);
  });
});
