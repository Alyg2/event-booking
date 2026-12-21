import type pg from "pg";

// Runs `work` inside BEGIN ... COMMIT on one connection from the pool.
// If `work` throws, everything it did is rolled back and the error is
// rethrown. All of it happens, or none of it does (the A in ACID).
//
// It must be one client, not the pool: each pool.query may run on a
// different connection, and a transaction belongs to a single connection.
export async function withTransaction<T>(db: pg.Pool, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
