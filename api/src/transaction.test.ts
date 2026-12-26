import { Redis } from "ioredis";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_DATABASE_URL, TEST_REDIS_URL } from "./testing/config.js";
import { resetData } from "./testing/reset.js";
import { withTransaction } from "./transaction.js";

const db = new pg.Pool({ connectionString: TEST_DATABASE_URL });
const redis = new Redis(TEST_REDIS_URL);

beforeEach(async () => {
  await resetData(db, redis);
});

afterAll(async () => {
  await db.end();
  redis.disconnect();
});

const insertUser = (client: pg.PoolClient, email: string) =>
  client.query("INSERT INTO users (email, password_hash, display_name) VALUES ($1, 'x', 'X')", [email]);

const emails = async () => (await db.query<{ email: string }>("SELECT email FROM users ORDER BY id")).rows;

describe("withTransaction", () => {
  it("commits what the work did and returns its result", async () => {
    const result = await withTransaction(db, async (client) => {
      await insertUser(client, "a@example.com");
      return 42;
    });

    expect(result).toBe(42);
    expect(await emails()).toEqual([{ email: "a@example.com" }]);
  });

  it("rolls everything back and rethrows when the work throws", async () => {
    const failure = withTransaction(db, async (client) => {
      await insertUser(client, "a@example.com");
      throw new Error("boom");
    });

    await expect(failure).rejects.toThrow("boom");
    expect(await emails()).toEqual([]);
  });

  it("returns the connection to the pool either way", async () => {
    const small = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: 1 });
    try {
      await withTransaction(small, async () => undefined);
      await withTransaction(small, async () => {
        throw new Error("boom");
      }).catch(() => undefined);

      // With max: 1, this would hang if a client had leaked.
      expect((await small.query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }]);
    } finally {
      await small.end();
    }
  });
});
