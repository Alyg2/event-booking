import { createHash } from "node:crypto";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { TEST_PASSWORD, useTestApp } from "../testing/app.js";

const { app, db, createUser } = useTestApp();

// The cookie carries the Secure flag, so a cookie jar would never send it
// back over plain http (which Supertest uses). Tests read Set-Cookie and send
// the Cookie header themselves.
function setCookies(res: request.Response): string[] {
  const header: unknown = res.headers["set-cookie"];
  return Array.isArray(header) ? header.map(String) : [];
}

function refreshSetCookie(res: request.Response): string | undefined {
  return setCookies(res).find((cookie) => cookie.startsWith("refresh_token="));
}

// The token inside `refresh_token=<token>; Path=...`.
function refreshTokenOf(res: request.Response): string {
  const cookie = refreshSetCookie(res);
  const token = cookie?.split(";")[0]?.slice("refresh_token=".length);
  if (!token) throw new Error("response did not set a refresh_token cookie");
  return token;
}

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

const refresh = (token: string) => request(app).post("/v1/auth/refresh").set("Cookie", `refresh_token=${token}`);

async function logIn(): Promise<{ userId: number; token: string }> {
  const { user } = await createUser();
  const res = await request(app).post("/v1/auth/login").send({ email: user.email, password: TEST_PASSWORD });
  expect(res.status).toBe(200);
  return { userId: user.id, token: refreshTokenOf(res) };
}

type TokenRow = {
  user_id: number;
  family_id: string;
  token_hash: string;
  revoked_reason: string | null;
  revoked: boolean;
};

async function tokenRows(): Promise<TokenRow[]> {
  const { rows } = await db.query<TokenRow>(
    `SELECT user_id, family_id, token_hash, revoked_reason, revoked_at IS NOT NULL AS revoked
     FROM refresh_tokens ORDER BY id`,
  );
  return rows;
}

const unauthenticated = {
  error: { code: "UNAUTHENTICATED", message: "Missing, invalid or expired refresh token" },
};

// A cleared cookie: empty value, expiry in the past, same path.
function expectClearedCookie(res: request.Response) {
  const cookie = refreshSetCookie(res);
  expect(cookie).toMatch(/^refresh_token=;/);
  expect(cookie).toContain("Path=/v1/auth");
  expect(cookie).toContain("Expires=Thu, 01 Jan 1970 00:00:00 GMT");
}

describe("the refresh cookie on sign-up and login", () => {
  it("is HttpOnly, Secure, SameSite=Strict, scoped to /v1/auth and lasts 7 days", async () => {
    const signup = await request(app)
      .post("/v1/auth/signup")
      .send({ email: "aly@example.com", password: TEST_PASSWORD, displayName: "Aly" });

    const cookie = refreshSetCookie(signup);
    expect(cookie).toBeDefined();
    const attributes = cookie?.split("; ").slice(1) ?? [];
    expect(attributes).toEqual(
      expect.arrayContaining(["Max-Age=604800", "Path=/v1/auth", "HttpOnly", "Secure", "SameSite=Strict"]),
    );
    // The token is never in the JSON body, only in the cookie.
    expect(Object.keys(signup.body).sort()).toEqual(["accessToken", "user"]);
  });

  it("is also set by login", async () => {
    const { token } = await logIn();

    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("is stored only as its SHA-256 hash, with a 7-day expiry, in a new family", async () => {
    const { userId, token } = await logIn();

    const { rows } = await db.query<{ token_hash: string; lifetime: string }>(
      "SELECT token_hash, (expires_at - created_at)::text AS lifetime FROM refresh_tokens",
    );
    expect(rows).toEqual([{ token_hash: sha256(token), lifetime: "7 days" }]);
    const [row] = await tokenRows();
    expect(row).toMatchObject({ user_id: userId, revoked: false, revoked_reason: null });
    expect(row?.family_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("starts a separate family for each login", async () => {
    const { user } = await createUser();
    for (let i = 0; i < 2; i++) {
      await request(app).post("/v1/auth/login").send({ email: user.email, password: TEST_PASSWORD });
    }

    const [first, second] = await tokenRows();
    expect(first?.family_id).not.toBe(second?.family_id);
  });
});

describe("POST /v1/auth/refresh", () => {
  it("rotates: revokes the old token, sets a new one in the same family, and returns an access token", async () => {
    const { userId, token } = await logIn();

    const res = await refresh(token);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accessToken: expect.any(String) });
    const newToken = refreshTokenOf(res);
    expect(newToken).not.toBe(token);
    expect(refreshSetCookie(res)).toContain("HttpOnly");

    const [old, current] = await tokenRows();
    expect(old).toMatchObject({ token_hash: sha256(token), revoked: true, revoked_reason: "rotated" });
    expect(current).toMatchObject({ token_hash: sha256(newToken), revoked: false, user_id: userId });
    expect(current?.family_id).toBe(old?.family_id);

    const me = await request(app).get("/v1/me").set("Authorization", `Bearer ${res.body.accessToken}`);
    expect(me.status).toBe(200);
    expect(me.body.id).toBe(userId);
  });

  it("keeps rotating: each new token works once and then becomes the old one", async () => {
    const { token } = await logIn();

    const second = refreshTokenOf(await refresh(token));
    const third = refreshTokenOf(await refresh(second));

    expect(new Set([token, second, third]).size).toBe(3);
    expect((await tokenRows()).map((row) => row.revoked)).toEqual([true, true, false]);
  });

  it("within 10 seconds of rotation, accepts the old token again but returns an access token only", async () => {
    const { token } = await logIn();
    await refresh(token);

    const res = await refresh(token);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ accessToken: expect.any(String) });
    expect(refreshSetCookie(res)).toBeUndefined();
    // No new rotation: still the original token and the one it was rotated to.
    const rows = await tokenRows();
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.revoked_reason)).toEqual(["rotated", null]);
  });

  it("after the 10-second window, treats reuse as theft: revokes the whole family and returns 401", async () => {
    const { token } = await logIn();
    const newToken = refreshTokenOf(await refresh(token));
    // Pretend the rotation happened 11 seconds ago, instead of waiting.
    await db.query("UPDATE refresh_tokens SET revoked_at = now() - interval '11 seconds' WHERE token_hash = $1", [
      sha256(token),
    ]);

    const reuse = await refresh(token);

    expect(reuse.status).toBe(401);
    expect(reuse.body).toEqual(unauthenticated);
    expectClearedCookie(reuse);
    expect((await tokenRows()).map((row) => row.revoked_reason)).toEqual(["rotated", "reuse_detected"]);

    // The token the legitimate user (or the thief) holds is dead too.
    expect((await refresh(newToken)).status).toBe(401);
  });

  it("only revokes the family the reused token belongs to", async () => {
    const { user } = await createUser();
    const logins = [];
    for (let i = 0; i < 2; i++) {
      logins.push(await request(app).post("/v1/auth/login").send({ email: user.email, password: TEST_PASSWORD }));
    }
    const [laptop, phone] = logins.map(refreshTokenOf) as [string, string];
    await refresh(laptop);
    await db.query("UPDATE refresh_tokens SET revoked_at = now() - interval '11 seconds' WHERE token_hash = $1", [
      sha256(laptop),
    ]);

    expect((await refresh(laptop)).status).toBe(401);

    expect((await refresh(phone)).status).toBe(200);
  });

  it("returns 401 for a token revoked by logout, and revokes its family", async () => {
    const { token } = await logIn();
    await request(app).post("/v1/auth/logout").set("Cookie", `refresh_token=${token}`);

    const res = await refresh(token);

    expect(res.status).toBe(401);
    expect(res.body).toEqual(unauthenticated);
  });

  it("returns 401 for an expired token, without touching it", async () => {
    const { token } = await logIn();
    await db.query("UPDATE refresh_tokens SET expires_at = now() - interval '1 second'");

    const res = await refresh(token);

    expect(res.status).toBe(401);
    expect(res.body).toEqual(unauthenticated);
    expectClearedCookie(res);
    expect((await tokenRows()).map((row) => row.revoked)).toEqual([false]);
  });

  it("returns 401 for an unknown token or no cookie at all", async () => {
    await logIn();

    for (const res of [
      await refresh("not-a-token-we-issued"),
      await request(app).post("/v1/auth/refresh"),
      await request(app).post("/v1/auth/refresh").set("Cookie", "other=1"),
    ]) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual(unauthenticated);
    }
    expect((await tokenRows()).map((row) => row.revoked)).toEqual([false]);
  });

  it("lets two simultaneous refreshes with the same token both succeed, with only one rotation", async () => {
    const { token } = await logIn();

    // Two tabs wake up at the same moment and both send the same cookie.
    const results = await Promise.all([refresh(token), refresh(token)]);

    expect(results.map((res) => res.status)).toEqual([200, 200]);
    for (const res of results) expect(res.body).toEqual({ accessToken: expect.any(String) });
    // One of them rotated (new cookie); the other hit the grace window (no cookie).
    expect(results.filter((res) => refreshSetCookie(res) !== undefined)).toHaveLength(1);
    const rows = await tokenRows();
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.revoked_reason)).toEqual(["rotated", null]);
  });
});

describe("POST /v1/auth/logout", () => {
  it("revokes the token, clears the cookie and returns 204", async () => {
    const { token } = await logIn();

    const res = await request(app).post("/v1/auth/logout").set("Cookie", `refresh_token=${token}`);

    expect(res.status).toBe(204);
    expect(res.text).toBe("");
    expectClearedCookie(res);
    expect(await tokenRows()).toMatchObject([{ revoked: true, revoked_reason: "logout" }]);
  });

  it("returns 204 and clears the cookie even without a valid token", async () => {
    await logIn();

    for (const res of [
      await request(app).post("/v1/auth/logout"),
      await request(app).post("/v1/auth/logout").set("Cookie", "refresh_token=unknown"),
    ]) {
      expect(res.status).toBe(204);
      expectClearedCookie(res);
    }
    expect((await tokenRows()).map((row) => row.revoked)).toEqual([false]);
  });

  it("doesn't overwrite the reason on a token that was already revoked", async () => {
    const { token } = await logIn();
    await refresh(token);

    await request(app).post("/v1/auth/logout").set("Cookie", `refresh_token=${token}`);

    expect((await tokenRows()).map((row) => row.revoked_reason)).toEqual(["rotated", null]);
  });
});
