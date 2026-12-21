import { Redis } from "ioredis";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { TEST_DATABASE_URL, TEST_REDIS_URL } from "./config.js";
import { resetData } from "./reset.js";

const db = new pg.Pool({ connectionString: TEST_DATABASE_URL });
const redis = new Redis(TEST_REDIS_URL);

afterAll(async () => {
  await db.query("DROP TABLE IF EXISTS reset_probe");
  await db.end();
  redis.disconnect();
});

describe("resetData", () => {
  it("empties every data table, restarts ids, keeps schema_migrations, and flushes Redis", async () => {
    await db.query("CREATE TABLE IF NOT EXISTS reset_probe (id int GENERATED ALWAYS AS IDENTITY, name text)");
    await db.query("INSERT INTO reset_probe (name) VALUES ('a'), ('b')");
    await redis.set("some-key", "1");
    const migrationsBefore = await db.query("SELECT name FROM schema_migrations");

    await resetData(db, redis);

    expect((await db.query("SELECT * FROM reset_probe")).rows).toEqual([]);
    expect(await redis.dbsize()).toBe(0);
    expect((await db.query("SELECT name FROM schema_migrations")).rows).toEqual(migrationsBefore.rows);
    // RESTART IDENTITY: ids start from 1 again, so tests can't depend on order.
    const { rows } = await db.query("INSERT INTO reset_probe (name) VALUES ('c') RETURNING id");
    expect(rows).toEqual([{ id: 1 }]);
  });
});
