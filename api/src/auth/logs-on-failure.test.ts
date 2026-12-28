import pg from "pg";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createLogger } from "../logger.js";
import { TEST_APP_URL, TEST_BCRYPT_COST, TEST_JWT_SECRET } from "../testing/app.js";
import { createFakeEmailSender } from "../testing/email.js";
import { unavailableRedis } from "../testing/redis.js";
import { noLiveUpdates } from "../testing/live.js";

// When the database is down, signup and login fail with a 500 and the error
// is logged. The log line must not carry the submitted password.
const db = new pg.Pool({ connectionString: "postgres://nobody@localhost:1/none" });
// Redis is down too (the rate limits fail open). A real client here would
// send rate-limit counters to whatever Redis it found, e.g. your dev data.
const redis = unavailableRedis();
const logs: string[] = [];
const app = createApp({
  logger: createLogger({ write: (line) => logs.push(line) }),
  db,
  redis,
  live: noLiveUpdates(),
  emailSender: createFakeEmailSender(),
  appUrl: TEST_APP_URL,
  jwtSecret: TEST_JWT_SECRET,
  bcryptCost: TEST_BCRYPT_COST,
  instanceId: "test",
});

afterAll(async () => {
  await db.end();
  redis.disconnect();
});

describe("logs when auth fails unexpectedly", () => {
  it("contain the error but not the password", async () => {
    const password = "my secret password";

    const signup = await request(app)
      .post("/v1/auth/signup")
      .send({ email: "aly@example.com", password, displayName: "Aly" });
    const login = await request(app).post("/v1/auth/login").send({ email: "aly@example.com", password });

    expect(signup.status).toBe(500);
    expect(login.status).toBe(500);
    // The two unhandled-error lines (the rate limiters' fail-open warnings
    // are extra lines at "warn" level).
    expect(logs.filter((line) => JSON.parse(line).level === "error").length).toBeGreaterThanOrEqual(2);
    expect(logs.join("\n")).not.toContain(password);
  });
});
