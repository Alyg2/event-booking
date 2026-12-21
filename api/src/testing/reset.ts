import type { Redis } from "ioredis";
import type pg from "pg";
import { truncateDataTables } from "../truncate.js";

// Run before each test, so every test starts from empty tables and an empty
// Redis and can't see what an earlier test left behind.
export async function resetData(db: pg.Pool, redis: Redis): Promise<void> {
  await truncateDataTables(db);
  await redis.flushdb();
}
