import { createHash } from "node:crypto";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { TEST_APP_URL, TEST_PASSWORD, useTestApp } from "../testing/app.js";

const { app, db, logs, emails, background, createUser, setNow } = useTestApp();

const NEW_PASSWORD = "brand new password words";
// 12:00:00 UTC starts an hour, and so a rate-limit window.
const START = new Date("2026-01-01T12:00:00.000Z");
const at = (ms: number) => new Date(START.getTime() + ms);
const MINUTE = 60_000;

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

const logIn = (email: string, password: string) => request(app).post("/v1/auth/login").send({ email, password });
const reset = (token: string, password = NEW_PASSWORD) =>
  request(app).post("/v1/auth/reset-password").send({ token, password });
const refresh = (token: string) => request(app).post("/v1/auth/refresh").set("Cookie", `refresh_token=${token}`);

// Ask for a link, then wait for the work that goes on after the response.
async function forgot(email: string) {
  const res = await request(app).post("/v1/auth/forgot-password").send({ email });
  await background.idle();
  return res;
}

function lastToken(): string {
  const token = /\/reset-password#(\S+)/.exec(emails.sent.at(-1)?.text ?? "")?.[1];
  if (!token) throw new Error("no reset link was sent");
  return token;
}

async function userWithResetToken() {
  const { user, password } = await createUser();
  await forgot(user.email);
  return { user, password, token: lastToken() };
}

function refreshTokenOf(res: request.Response): string {
  const token = /refresh_token=([^;]+)/.exec(String(res.headers["set-cookie"]))?.[1];
  if (!token) throw new Error("response did not set a refresh_token cookie");
  return token;
}

function expectInvalidToken(res: request.Response) {
  expect(res.status).toBe(400);
  expect(res.body).toEqual({
    error: {
      code: "INVALID_RESET_TOKEN",
      message: "This reset link doesn't work any more. It may be too old, already used, or replaced by a newer one",
    },
  });
}

function expectRateLimited(res: request.Response, retryAfterSeconds: number) {
  expect(res.status).toBe(429);
  expect(res.body.error.code).toBe("RATE_LIMITED");
  expect(res.headers["retry-after"]).toBe(String(retryAfterSeconds));
}

describe("POST /v1/auth/forgot-password", () => {
  it("emails a link to our own site, with the token after the #", async () => {
    const { user } = await createUser();

    const res = await forgot(` ${user.email.toUpperCase()} `);

    expect(res.status).toBe(202);
    expect(emails.sent).toHaveLength(1);
    expect(emails.sent[0]).toMatchObject({ to: user.email, subject: "Reset your password" });
    // On a line of its own, so mail programs make the whole link clickable.
    expect(emails.sent[0]?.text.split("\n")).toContain(`${TEST_APP_URL}/reset-password#${lastToken()}`);
  });

  it("stores only the hash of the token, valid for 30 minutes", async () => {
    const { token } = await userWithResetToken();

    const { rows } = await db.query(
      "SELECT token_hash, purpose, (expires_at - created_at)::text AS lifetime FROM email_tokens",
    );
    expect(rows).toEqual([{ token_hash: sha256(token), purpose: "password_reset", lifetime: "00:30:00" }]);
  });

  it("answers exactly the same for an email without an account, and sends nothing", async () => {
    const { user } = await createUser();

    const known = await forgot(user.email);
    const unknown = await forgot("nobody@example.com");

    expect(unknown.status).toBe(known.status);
    expect(unknown.body).toEqual(known.body);
    const names = (res: request.Response) => Object.keys(res.headers).sort();
    expect(names(unknown)).toEqual(names(known));
    expect(emails.sent.map((email) => email.to)).toEqual([user.email]);
  });

  it("answers the same when the email can't be sent, and logs it without the address or the token", async () => {
    const { user } = await createUser();
    emails.failWith(new Error("Brevo answered 500"));

    const res = await forgot(user.email);

    expect(res.status).toBe(202);
    const all = logs.join("\n");
    expect(all).toContain("Brevo answered 500");
    expect(all).not.toContain(user.email);
    expect(all).not.toContain("reset-password#");
  });

  it("returns 400 for something that isn't an email address", async () => {
    for (const body of [{ email: "nope" }, {}]) {
      const res = await request(app).post("/v1/auth/forgot-password").send(body);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
    }
  });

  it("allows 3 requests an hour per email, known or not, however it is typed", async () => {
    const { user } = await createUser({ email: "sam@example.com" });
    for (const email of [user.email, "nobody@example.com"]) {
      setNow(START);
      for (let i = 0; i < 3; i++) expect((await forgot(email)).status).toBe(202);

      setNow(at(59 * MINUTE));
      expectRateLimited(await forgot(email.toUpperCase()), 60);
    }
    expect(emails.sent).toHaveLength(3);

    setNow(at(60 * MINUTE));
    expect((await forgot(user.email)).status).toBe(202);
  });

  it("allows 10 requests an hour per IP", async () => {
    setNow(START);
    for (let i = 0; i < 10; i++) expect((await forgot(`nobody${i}@example.com`)).status).toBe(202);

    expectRateLimited(await forgot("nobody-else@example.com"), 60 * 60);
  });
});

describe("POST /v1/auth/reset-password", () => {
  it("changes the password: the new one logs in, the old one doesn't", async () => {
    const { user, password, token } = await userWithResetToken();

    const res = await reset(token);

    expect(res.status).toBe(204);
    // It doesn't log you in.
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect((await logIn(user.email, NEW_PASSWORD)).status).toBe(200);
    expect((await logIn(user.email, password)).status).toBe(401);
  });

  it("changes only that user's password and sessions", async () => {
    const other = await createUser();
    const session = refreshTokenOf(await logIn(other.user.email, other.password));
    const { token } = await userWithResetToken();

    await reset(token);

    expect((await refresh(session)).status).toBe(200);
    expect((await logIn(other.user.email, other.password)).status).toBe(200);
  });

  it("refuses a used, an expired, a replaced and an unknown token alike", async () => {
    const used = await userWithResetToken();
    await reset(used.token);
    expectInvalidToken(await reset(used.token, "yet another password"));
    expect((await logIn(used.user.email, NEW_PASSWORD)).status).toBe(200);

    const expired = await userWithResetToken();
    await db.query("UPDATE email_tokens SET expires_at = now() - interval '1 second' WHERE token_hash = $1", [
      sha256(expired.token),
    ]);
    expectInvalidToken(await reset(expired.token));

    const replaced = await userWithResetToken();
    await forgot(replaced.user.email);
    expectInvalidToken(await reset(replaced.token));
    expect((await reset(lastToken())).status).toBe(204);

    expectInvalidToken(await reset("not-a-token-we-issued"));
  });

  it("lets only one of two simultaneous requests with the same link win", async () => {
    const { user, token } = await userWithResetToken();
    const passwords = ["first new password", "second new password"] as const;

    const results = await Promise.all(passwords.map((password) => reset(token, password)));

    expect(results.map((res) => res.status).sort()).toEqual([204, 400]);
    const logins = await Promise.all(passwords.map((password) => logIn(user.email, password)));
    expect(logins.map((res) => res.status)).toEqual(results.map((res) => (res.status === 204 ? 200 : 401)));
  });

  it("applies the sign-up password rules, without using the link up", async () => {
    const { token } = await userWithResetToken();

    for (const password of ["short", "password123", "é".repeat(37)]) {
      const res = await reset(token, password);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
      expect(res.body.error.message).toMatch(/^password: Must be /);
    }

    expect((await reset(token)).status).toBe(204);
  });

  it("ends every session of the user", async () => {
    const { user, password } = await createUser();
    const sessions = [];
    for (let i = 0; i < 2; i++) sessions.push(refreshTokenOf(await logIn(user.email, password)));
    await forgot(user.email);

    await reset(lastToken());

    const { rows } = await db.query("SELECT revoked_reason FROM refresh_tokens WHERE user_id = $1", [user.id]);
    expect(rows).toEqual([{ revoked_reason: "password_reset" }, { revoked_reason: "password_reset" }]);
    for (const session of sessions) expect((await refresh(session)).status).toBe(401);
  });

  // The 10-second grace window forgives a token that was only just rotated.
  // Not after a reset: it may be the thief's.
  it("a refresh token rotated just before the reset buys nothing afterwards", async () => {
    const { user, password } = await createUser();
    const rotated = refreshTokenOf(await logIn(user.email, password));
    await refresh(rotated);
    expect((await refresh(rotated)).status).toBe(200); // still in the window
    await forgot(user.email);

    await reset(lastToken());

    expect((await refresh(rotated)).status).toBe(401);
  });

  // Someone who forgot their password has usually just typed several wrong ones.
  it("clears the failed logins, so the new password works straight away", async () => {
    setNow(START);
    const { user } = await createUser();
    for (let i = 0; i < 5; i++) await logIn(user.email, "wrong password");
    expect((await logIn(user.email, TEST_PASSWORD)).status).toBe(429);
    await forgot(user.email);

    await reset(lastToken());

    expect((await logIn(user.email, NEW_PASSWORD)).status).toBe(200);
  });

  it("allows 20 requests an hour per IP", async () => {
    setNow(START);
    for (let i = 0; i < 20; i++) expectInvalidToken(await reset("not-a-token-we-issued"));

    expectRateLimited(await reset("not-a-token-we-issued"), 60 * 60);
  });

  it("never logs the token or the password", async () => {
    const { token } = await userWithResetToken();

    await reset(token);
    await reset(token);

    expect(logs.join("\n")).not.toContain(token);
    expect(logs.join("\n")).not.toContain(NEW_PASSWORD);
  });
});
