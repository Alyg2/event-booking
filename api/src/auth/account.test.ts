import request from "supertest";
import { describe, expect, it } from "vitest";
import { DEMO_ATTENDEE } from "../demo-account.js";
import { resetDemo } from "../seed.js";
import { TEST_BCRYPT_COST, useTestApp } from "../testing/app.js";

// The account page's endpoints (issue 029): change your name, change your
// password. Deleting an account is in delete-account.test.ts.
const { app, db, createUser } = useTestApp();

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
