import request from "supertest";
import { describe, expect, it } from "vitest";
import { TEST_PASSWORD, useTestApp } from "../testing/app.js";
import { unavailableRedis } from "../testing/redis.js";

// The auth limits from the PRD. The app's clock (setNow) also decides the
// rate-limit window, so "15 minutes later" is one setNow call, not a wait.
// 12:00:00 UTC starts a minute, a 15-minute window and an hour.
const START = new Date("2026-01-01T12:00:00.000Z");
const at = (ms: number) => new Date(START.getTime() + ms);
const MINUTE = 60_000;

function expectRateLimited(res: request.Response, retryAfterSeconds: number) {
  expect(res.status).toBe(429);
  expect(res.headers["retry-after"]).toBe(String(retryAfterSeconds));
  expect(res.body).toEqual({ error: { code: "RATE_LIMITED", message: "Too many requests, try again later" } });
}

describe("auth rate limits", () => {
  const { app, createUser, setNow, logs } = useTestApp();

  const login = (email: string, password: string) => request(app).post("/v1/auth/login").send({ email, password });

  describe("POST /v1/auth/login per IP: 20 a minute", () => {
    it("allows 20 attempts, then returns 429 with Retry-After until the next minute", async () => {
      setNow(START);
      // A different unknown email each time, so only the per-IP limit applies.
      for (let i = 0; i < 20; i++) {
        expect((await login(`nobody${i}@example.com`, "wrong password")).status).toBe(401);
      }

      setNow(at(15_000));
      expectRateLimited(await login("nobody-else@example.com", "wrong password"), 45);

      setNow(at(MINUTE));
      expect((await login("nobody-else@example.com", "wrong password")).status).toBe(401);
    });
  });

  describe("POST /v1/auth/login per email: 5 failures per 15 minutes", () => {
    it("after 5 wrong passwords, refuses even the right one, until the window ends", async () => {
      setNow(START);
      const { user, password } = await createUser();
      for (let i = 0; i < 5; i++) {
        expect((await login(user.email, "wrong password")).status).toBe(401);
      }

      setNow(at(10 * MINUTE));
      // Refused before the password is checked: a 429 says nothing about it.
      expectRateLimited(await login(user.email, password), 5 * 60);

      // Throttled, never locked: the next window starts from zero.
      setNow(at(15 * MINUTE));
      expect((await login(user.email, password)).status).toBe(200);
    });

    it("counts the email however it is typed (trimmed, any case)", async () => {
      setNow(START);
      const { user, password } = await createUser({ email: "sam@example.com" });
      for (const email of ["sam@example.com", "SAM@example.com", " Sam@Example.com ", "sam@EXAMPLE.com", "SAM@EXAMPLE.COM"]) {
        await login(email, "wrong password");
      }

      expectRateLimited(await login(user.email, password), 15 * 60);
    });

    it("limits each email separately", async () => {
      setNow(START);
      const victim = await createUser();
      const other = await createUser();
      for (let i = 0; i < 5; i++) await login(victim.user.email, "wrong password");

      expect((await login(other.user.email, other.password)).status).toBe(200);
    });

    it("doesn't count successful logins", async () => {
      setNow(START);
      const { user, password } = await createUser();
      for (let i = 0; i < 10; i++) {
        expect((await login(user.email, password)).status).toBe(200);
      }

      expect((await login(user.email, "wrong password")).status).toBe(401);
    });

    it("a successful login clears the failures counted so far", async () => {
      setNow(START);
      const { user, password } = await createUser();
      for (let i = 0; i < 4; i++) await login(user.email, "wrong password");
      expect((await login(user.email, password)).status).toBe(200);

      // Without the reset, the second of these would be the 6th failure.
      for (let i = 0; i < 4; i++) {
        expect((await login(user.email, "wrong password")).status).toBe(401);
      }
    });

    it("lets only 5 of 15 simultaneous wrong-password attempts reach the password check", async () => {
      setNow(START);
      const { user } = await createUser();

      const results = await Promise.all(Array.from({ length: 15 }, () => login(user.email, "wrong password")));

      expect(results.filter((r) => r.status === 401)).toHaveLength(5);
      expect(results.filter((r) => r.status === 429)).toHaveLength(10);
    });
  });

  describe("POST /v1/auth/signup per IP: 5 an hour", () => {
    it("allows 5 sign-ups, then returns 429 until the next hour", async () => {
      setNow(START);
      const signup = (n: number) =>
        request(app)
          .post("/v1/auth/signup")
          .send({ email: `new${n}@example.com`, password: TEST_PASSWORD, displayName: `New ${n}` });
      for (let i = 0; i < 5; i++) expect((await signup(i)).status).toBe(201);

      setNow(at(59 * MINUTE));
      expectRateLimited(await signup(5), 60);

      setNow(at(60 * MINUTE));
      expect((await signup(6)).status).toBe(201);
    });
  });

  describe("POST /v1/auth/refresh per IP: 30 a minute", () => {
    it("allows 30 refreshes, then returns 429", async () => {
      setNow(START);
      for (let i = 0; i < 30; i++) {
        expect((await request(app).post("/v1/auth/refresh")).status).toBe(401);
      }

      expectRateLimited(await request(app).post("/v1/auth/refresh"), 60);
    });
  });

  it("logs no warning while Redis is up", async () => {
    await login("nobody@example.com", "wrong password");

    expect(logs.join("\n")).not.toContain("failing open");
  });
});

describe("the client IP that is limited (TRUST_PROXY_HOPS)", () => {
  async function useUpTheLoginLimit(app: Parameters<typeof request>[0], forwardedFor: string) {
    for (let i = 0; i < 20; i++) {
      await request(app)
        .post("/v1/auth/login")
        .set("X-Forwarded-For", forwardedFor)
        .send({ email: `nobody${i}@example.com`, password: "wrong password" });
    }
  }
  const nextLogin = (app: Parameters<typeof request>[0], forwardedFor: string) =>
    request(app)
      .post("/v1/auth/login")
      .set("X-Forwarded-For", forwardedFor)
      .send({ email: "nobody-else@example.com", password: "wrong password" });

  describe("with 1 hop (Render)", () => {
    const { app, setNow } = useTestApp({ trustProxyHops: 1 });

    it("limits the address the proxy saw, whatever the client put in front of it", async () => {
      setNow(START);
      await useUpTheLoginLimit(app, "6.6.6.1, 203.0.113.9");

      // Same real client, a new fake address: still limited.
      expectRateLimited(await nextLogin(app, "6.6.6.2, 203.0.113.9"), 60);
      // A different real client is not affected.
      expect((await nextLogin(app, "203.0.113.10")).status).toBe(401);
    });
  });

  describe("with 0 hops (no proxy)", () => {
    const { app, setNow } = useTestApp({ trustProxyHops: 0 });

    it("ignores X-Forwarded-For, so changing it doesn't reset the limit", async () => {
      setNow(START);
      await useUpTheLoginLimit(app, "203.0.113.9");

      expectRateLimited(await nextLogin(app, "203.0.113.10"), 60);
    });
  });
});

describe("auth when Redis is down (fail open)", () => {
  const { app, createUser, logs } = useTestApp({ appRedis: unavailableRedis() });

  it("still lets people sign up, log in and refresh, and logs one warning per limiter", async () => {
    const { user, password } = await createUser();

    const logins = [];
    for (let i = 0; i < 25; i++) logins.push(await request(app).post("/v1/auth/login").send({ email: user.email, password: "wrong password" }));
    const ok = await request(app).post("/v1/auth/login").send({ email: user.email, password });
    const signup = await request(app)
      .post("/v1/auth/signup")
      .send({ email: "new@example.com", password: TEST_PASSWORD, displayName: "New" });
    const refresh = await request(app).post("/v1/auth/refresh");

    expect(logins.every((res) => res.status === 401)).toBe(true);
    expect(ok.status).toBe(200);
    expect(signup.status).toBe(201);
    expect(refresh.status).toBe(401);
    const warnings = logs.map((line) => JSON.parse(line)).filter((entry) => entry.msg === "rate limiter failing open: redis unavailable");
    expect(warnings.map((w) => w.limiter).sort()).toEqual(["login-email", "login-ip", "refresh-ip", "signup-ip"]);
  });
});
