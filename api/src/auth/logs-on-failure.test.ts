import { Redis } from "ioredis";
import pg from "pg";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../app.js";
import { createLogger } from "../logger.js";
import { TEST_BCRYPT_COST, TEST_JWT_SECRET } from "../testing/app.js";

// When the database is down, signup and login fail with a 500 and the error
// is logged. The log line must not carry the submitted password.
const db = new pg.Pool({ connectionString: "postgres://nobody@localhost:1/none" });
const redis = new Redis({ lazyConnect: true });
const logs: string[] = [];
const app = createApp({
  logger: createLogger({ write: (line) => logs.push(line) }),
  db,
  redis,
  jwtSecret: TEST_JWT_SECRET,
  bcryptCost: TEST_BCRYPT_COST,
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
    expect(logs.length).toBeGreaterThanOrEqual(2);
    expect(logs.join("\n")).not.toContain(password);
  });
});
