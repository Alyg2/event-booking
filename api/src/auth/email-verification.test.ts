import { createHash } from "node:crypto";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { TEST_APP_URL, TEST_PASSWORD, useTestApp } from "../testing/app.js";

const { app, db, logs, emails, background, createUser, setNow } = useTestApp();

// 12:00:00 UTC starts an hour, and so a rate-limit window.
const START = new Date("2026-01-01T12:00:00.000Z");
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

const EMAIL = "aly@example.com";

// Sign up, then wait for the work that goes on after the response.
async function signUp(email = EMAIL) {
  const res = await request(app)
    .post("/v1/auth/signup")
    .send({ email, password: TEST_PASSWORD, displayName: "WIN A PRIZE" });
  await background.idle();
  return res;
}

const verify = (token: string) => request(app).post("/v1/auth/verify-email").send({ token });

async function resend(accessToken: string) {
  const res = await request(app).post("/v1/auth/resend-verification").set("Authorization", `Bearer ${accessToken}`);
  await background.idle();
  return res;
}

async function isVerified(accessToken: string): Promise<boolean> {
  const res = await request(app).get("/v1/me").set("Authorization", `Bearer ${accessToken}`);
  return res.body.emailVerified;
}

function lastToken(page = "verify-email"): string {
  const token = new RegExp(`/${page}#(\\S+)`).exec(emails.sent.at(-1)?.text ?? "")?.[1];
  if (!token) throw new Error(`no /${page} link was sent`);
  return token;
}

function expectInvalidToken(res: request.Response) {
  expect(res.status).toBe(400);
  expect(res.body).toEqual({
    error: {
      code: "INVALID_VERIFICATION_TOKEN",
      message: "This confirmation link doesn't work any more. It may be too old, already used, or replaced by a newer one",
    },
  });
}

function expectRateLimited(res: request.Response, retryAfterSeconds: number) {
  expect(res.status).toBe(429);
  expect(res.body.error.code).toBe("RATE_LIMITED");
  expect(res.headers["retry-after"]).toBe(String(retryAfterSeconds));
}

describe("sign-up", () => {
  it("emails a link to our own site, with the token after the #, and without the display name", async () => {
    const res = await signUp();

    expect(res.body.user.emailVerified).toBe(false);
    expect(emails.sent).toHaveLength(1);
    expect(emails.sent[0]).toMatchObject({ to: EMAIL, subject: "Confirm your email address" });
    // On a line of its own, so mail programs make the whole link clickable.
    expect(emails.sent[0]?.text.split("\n")).toContain(`${TEST_APP_URL}/verify-email#${lastToken()}`);
    // Whoever signs up chooses the name, maybe with someone else's address.
    expect(emails.sent[0]?.text).not.toContain("WIN A PRIZE");
  });

  it("stores only the hash of the token, valid for 24 hours", async () => {
    await signUp();

    const { rows } = await db.query(
      "SELECT token_hash, purpose, (expires_at - created_at)::text AS lifetime FROM email_tokens",
    );
    expect(rows).toEqual([{ token_hash: sha256(lastToken()), purpose: "email_verification", lifetime: "1 day" }]);
  });

  it("sends nothing when the email is already registered", async () => {
    await createUser({ email: EMAIL });

    expect((await signUp()).status).toBe(409);

    expect(emails.sent).toEqual([]);
  });

  it("works when the email can't be sent, and logs that without the address or the token", async () => {
    emails.failWith(new Error("Brevo answered 500"));

    const res = await signUp();

    expect(res.status).toBe(201);
    expect(await isVerified(res.body.accessToken)).toBe(false);
    const all = logs.join("\n");
    expect(all).toContain("Brevo answered 500");
    expect(all).not.toContain(EMAIL);
    expect(all).not.toContain("verify-email#");
  });

  it("doesn't wait for a slow email", async () => {
    let finishSending = () => {};
    const sending = new Promise<void>((resolve) => (finishSending = resolve));
    const send = emails.send;
    emails.send = () => sending;
    try {
      const res = await request(app)
        .post("/v1/auth/signup")
        .send({ email: EMAIL, password: TEST_PASSWORD, displayName: "Aly" });

      expect(res.status).toBe(201);
    } finally {
      // Or the next test would wait for it forever.
      finishSending();
      await background.idle();
      emails.send = send;
    }
  });
});

describe("POST /v1/auth/verify-email", () => {
  it("confirms the address, without being logged in", async () => {
    const { accessToken } = (await signUp()).body;

    const res = await verify(lastToken());

    expect(res.status).toBe(204);
    expect(await isVerified(accessToken)).toBe(true);
    const login = await request(app).post("/v1/auth/login").send({ email: EMAIL, password: TEST_PASSWORD });
    expect(login.body.user.emailVerified).toBe(true);
  });

  it("confirms only that user's address", async () => {
    const other = (await signUp("other@example.com")).body;
    await signUp();

    await verify(lastToken());

    expect(await isVerified(other.accessToken)).toBe(false);
  });

  it("refuses a used, an expired, an unknown and a password reset token alike", async () => {
    await signUp();
    const used = lastToken();
    await verify(used);
    expectInvalidToken(await verify(used));

    const { accessToken } = (await signUp("late@example.com")).body;
    const expired = lastToken();
    await db.query("UPDATE email_tokens SET expires_at = now() - interval '1 second' WHERE token_hash = $1", [
      sha256(expired),
    ]);
    expectInvalidToken(await verify(expired));

    await request(app).post("/v1/auth/forgot-password").send({ email: "late@example.com" });
    await background.idle();
    expectInvalidToken(await verify(lastToken("reset-password")));

    expectInvalidToken(await verify("not-a-token-we-issued"));
    expect(await isVerified(accessToken)).toBe(false);
  });

  it("lets only one of two simultaneous requests with the same link win", async () => {
    await signUp();

    const results = await Promise.all([verify(lastToken()), verify(lastToken())]);

    expect(results.map((res) => res.status).sort()).toEqual([204, 400]);
  });

  it("returns 400 VALIDATION_FAILED without a token", async () => {
    const res = await request(app).post("/v1/auth/verify-email").send({});

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
  });

  it("allows 20 requests an hour per IP", async () => {
    setNow(START);
    for (let i = 0; i < 20; i++) expectInvalidToken(await verify("not-a-token-we-issued"));

    expectRateLimited(await verify("not-a-token-we-issued"), 60 * 60);
  });

  it("never logs the token", async () => {
    await signUp();
    const token = lastToken();

    await verify(token);
    await verify(token);

    expect(logs.join("\n")).not.toContain(token);
  });
});

describe("POST /v1/auth/resend-verification", () => {
  it("emails a new link, and the older one stops working", async () => {
    const { accessToken } = (await signUp()).body;
    const first = lastToken();

    const res = await resend(accessToken);

    expect(res.status).toBe(202);
    expect(emails.sent.map((email) => email.to)).toEqual([EMAIL, EMAIL]);
    expectInvalidToken(await verify(first));
    expect((await verify(lastToken())).status).toBe(204);
  });

  it("does nothing for an address that is already confirmed", async () => {
    const { accessToken } = await createUser();

    expect((await resend(accessToken)).status).toBe(202);

    expect(emails.sent).toEqual([]);
  });

  it("returns 401 without a token", async () => {
    expect((await request(app).post("/v1/auth/resend-verification")).status).toBe(401);
  });

  it("allows 3 requests an hour per user", async () => {
    setNow(START);
    const { accessToken } = await createUser({ emailVerified: false });
    const other = await createUser({ emailVerified: false });
    for (let i = 0; i < 3; i++) expect((await resend(accessToken)).status).toBe(202);

    expectRateLimited(await resend(accessToken), 60 * 60);
    expect(emails.sent).toHaveLength(3);
    expect((await resend(other.accessToken)).status).toBe(202);
  });
});

// Whoever opens a reset link can read that mailbox, which is all that a
// confirmation link proves.
it("a password reset confirms the address too", async () => {
  const { user, accessToken } = await createUser({ emailVerified: false });
  await request(app).post("/v1/auth/forgot-password").send({ email: user.email });
  await background.idle();
  expect(await isVerified(accessToken)).toBe(false);

  await request(app)
    .post("/v1/auth/reset-password")
    .send({ token: lastToken("reset-password"), password: "brand new password words" });

  expect(await isVerified(accessToken)).toBe(true);
});
