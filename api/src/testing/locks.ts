import type pg from "pg";

// For tests that make two transactions overlap on purpose. Resolves once this
// many connections to the test database wait for a row lock; throws if that
// doesn't happen, so a broken test fails with a message instead of hanging.
export async function untilWaiting(db: pg.Pool, count: number): Promise<void> {
  const deadline = Date.now() + 3_000;
  for (;;) {
    const { rows } = await db.query<{ waiting: number }>(
      `SELECT count(*)::int AS waiting FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (rows[0]!.waiting >= count) return;
    if (Date.now() > deadline) throw new Error(`${count} waiting connections expected, found ${rows[0]!.waiting}`);
  }
}

// Holds the rows this SELECT ... FOR UPDATE finds while `during` runs, so that
// others get stuck there, at a moment the test chooses.
export async function whileLocked(
  db: pg.Pool,
  sql: string,
  values: unknown[],
  during: () => Promise<void>,
): Promise<void> {
  const blocker = await db.connect();
  try {
    await blocker.query("BEGIN");
    const { rowCount } = await blocker.query(sql, values);
    if (!rowCount) throw new Error("nothing to lock");
    await during();
  } finally {
    await blocker.query("COMMIT");
    blocker.release();
  }
}
