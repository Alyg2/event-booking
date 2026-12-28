import request from "supertest";
import { describe, expect, it } from "vitest";
import { signAccessToken } from "./tokens.js";
import { TEST_JWT_SECRET, useTestApp } from "../testing/app.js";

const { app, db, logs, createUser, setNow } = useTestApp();

const aly = { email: "Aly@Example.com", password: "correct horse", displayName: "Aly" };

describe("POST /v1/auth/signup", () => {
  it("returns 201 with the user and an access token, storing the email lowercased", async () => {
    const res = await request(app).post("/v1/auth/signup").send(aly);

    expect(res.status).toBe(201);
    expect(res.headers.location).toBe("/v1/me");
    expect(res.body).toEqual({
      user: {
        id: expect.any(Number),
        email: "aly@example.com",
        displayName: "Aly",
        emailVerified: false,
        isDemo: false,
        createdAt: expect.any(String),
      },
      accessToken: expect.any(String),
    });
    expect(new Date(res.body.user.createdAt).toISOString()).toBe(res.body.user.createdAt);
    const { rows } = await db.query("SELECT email FROM users");
    expect(rows).toEqual([{ email: "aly@example.com" }]);
  });

  it("never returns the password hash", async () => {
    const res = await request(app).post("/v1/auth/signup").send(aly);

    expect(JSON.stringify(res.body)).not.toMatch(/password|\$2b\$/i);
  });

  it("returns 409 EMAIL_TAKEN for an email that is already registered, in any case", async () => {
    await request(app).post("/v1/auth/signup").send(aly);

    const res = await request(app)
      .post("/v1/auth/signup")
      .send({ ...aly, email: "  ALY@example.com " });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: { code: "EMAIL_TAKEN", message: "An account with this email already exists" },
    });
  });

  it("returns 400 VALIDATION_FAILED for invalid input", async () => {
    for (const body of [
      { ...aly, email: "nope" },
      { ...aly, password: "short" },
      { ...aly, displayName: "" },
      {},
    ]) {
      const res = await request(app).post("/v1/auth/signup").send(body);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }
    expect((await db.query("SELECT 1 FROM users")).rowCount).toBe(0);
  });
});

describe("POST /v1/auth/login", () => {
  it("returns 200 with the user and an access token, whatever the email's case", async () => {
    const { user, password } = await createUser({ email: "sam@example.com" });

    const res = await request(app).post("/v1/auth/login").send({ email: " SAM@example.com", password });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ user, accessToken: expect.any(String) });
  });

  it("returns one generic 401 INVALID_CREDENTIALS for a wrong password and an unknown email", async () => {
    const { user } = await createUser();
    const expected = { error: { code: "INVALID_CREDENTIALS", message: "Email or password is incorrect" } };

    const wrongPassword = await request(app).post("/v1/auth/login").send({ email: user.email, password: "wrong one" });
    const unknownEmail = await request(app)
      .post("/v1/auth/login")
      .send({ email: "nobody@example.com", password: "wrong one" });

    expect(wrongPassword.status).toBe(401);
    expect(wrongPassword.body).toEqual(expected);
    expect(unknownEmail.status).toBe(401);
    expect(unknownEmail.body).toEqual(expected);
  });

  it("returns 400 VALIDATION_FAILED for a missing field", async () => {
    const res = await request(app).post("/v1/auth/login").send({ email: "sam@example.com" });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
  });

  it("issues a token that works on GET /v1/me", async () => {
    const { user, password } = await createUser();
    const login = await request(app).post("/v1/auth/login").send({ email: user.email, password });

    const me = await request(app).get("/v1/me").set("Authorization", `Bearer ${login.body.accessToken}`);

    expect(me.status).toBe(200);
    expect(me.body).toEqual(user);
  });
});

describe("GET /v1/me", () => {
  const unauthenticated = { error: { code: "UNAUTHENTICATED", message: "Missing or invalid access token" } };

  it("returns the logged-in user", async () => {
    const { user, accessToken } = await createUser({ displayName: "Sam" });

    const res = await request(app).get("/v1/me").set("Authorization", `Bearer ${accessToken}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: user.id, email: user.email, displayName: "Sam", emailVerified: true, isDemo: false, createdAt: user.createdAt });
  });

  it("returns 401 without a token", async () => {
    const res = await request(app).get("/v1/me");

    expect(res.status).toBe(401);
    expect(res.body).toEqual(unauthenticated);
  });

  it("returns 401 for a malformed header or an invalid token", async () => {
    const { accessToken } = await createUser();

    for (const header of [accessToken, `Basic ${accessToken}`, "Bearer ", "Bearer not.a.token", `Bearer ${accessToken}x`]) {
      const res = await request(app).get("/v1/me").set("Authorization", header);

      expect(res.status).toBe(401);
      expect(res.body).toEqual(unauthenticated);
    }
  });

  it("returns 401 for an expired token", async () => {
    const { accessToken } = await createUser();

    setNow(new Date(Date.now() + 16 * 60 * 1000));
    const res = await request(app).get("/v1/me").set("Authorization", `Bearer ${accessToken}`);

    expect(res.status).toBe(401);
    expect(res.body).toEqual(unauthenticated);
  });

  it("returns 401 for a valid token whose user no longer exists", async () => {
    const token = await signAccessToken(TEST_JWT_SECRET, 999, new Date());

    const res = await request(app).get("/v1/me").set("Authorization", `Bearer ${token}`);

    expect(res.status).toBe(401);
  });
});

describe("logs", () => {
  it("never contain the password or the access token of a signup, login or /me request", async () => {
    const signup = await request(app).post("/v1/auth/signup").send(aly);
    const login = await request(app).post("/v1/auth/login").send({ email: aly.email, password: aly.password });
    await request(app).post("/v1/auth/login").send({ email: aly.email, password: "wrong password" });
    await request(app).get("/v1/me").set("Authorization", `Bearer ${login.body.accessToken}`);

    const text = logs.join("\n");
    for (const secret of [aly.password, "wrong password", signup.body.accessToken, login.body.accessToken]) {
      expect(text).not.toContain(secret);
    }
  });
});
