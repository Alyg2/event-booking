import { Redis } from "ioredis";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { TEST_DATABASE_URL, TEST_REDIS_URL } from "./config.js";

const db = new pg.Pool({ connectionString: TEST_DATABASE_URL });
const redis = new Redis(TEST_REDIS_URL);

afterAll(async () => {
  await db.end();
  redis.disconnect();
});

// Ask the servers themselves where we are connected, rather than trusting our
// own config, so this would catch a URL that is silently ignored.
describe("test targets", () => {
  it("connects to the separate test database", async () => {
    const { rows } = await db.query<{ name: string }>("SELECT current_database() AS name");

    expect(rows[0]?.name).toBe("event_booking_test");
  });

  it("uses Redis database 1", async () => {
    const info = String(await redis.call("CLIENT", "INFO"));

    expect(info).toMatch(/\bdb=1\b/);
  });
});
