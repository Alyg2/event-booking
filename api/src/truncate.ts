import type pg from "pg";

type Queryable = Pick<pg.Pool, "query"> | Pick<pg.Client, "query">;

// Empty every data table (every table except schema_migrations) in one
// statement. RESTART IDENTITY resets id counters; CASCADE also empties tables
// that point at these ones. Used by tests before each test and by the
// nightly demo reset.
export async function truncateDataTables(db: Queryable): Promise<void> {
  const { rows } = await db.query<{ name: string }>(
    "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations'",
  );
  if (rows.length === 0) return;
  // Table names can't be $1 parameters; they come from Postgres's own
  // catalogue, and each one is quoted as an identifier anyway.
  const tables = rows.map((row) => `"${row.name.replaceAll('"', '""')}"`).join(", ");
  await db.query(`TRUNCATE ${tables} RESTART IDENTITY CASCADE`);
}
