import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import pg from "pg";
import { expect, it } from "vitest";
import { MIGRATIONS_DIR, migrate } from "../migrate.js";
import { dropDatabase, recreateDatabase } from "../testing/databases.js";

const DB_NAME = "event_booking_verified_migration_test";

// The rest of the tests start from the finished schema. This one needs the
// moment before: a database with users in it that gets migration 0007.
it("marks existing users as verified; one the old code adds afterwards is not", async () => {
  const folder = await mkdtemp(join(tmpdir(), "migrations-"));
  const url = await recreateDatabase(DB_NAME);
  const db = new pg.Client({ connectionString: url });
  // The old code's sign-up: it knows nothing about the new column.
  const oldSignUp = (email: string) =>
    db.query("INSERT INTO users (email, password_hash, display_name) VALUES ($1, 'x', 'X')", [email]);
  try {
    await cp(MIGRATIONS_DIR, folder, {
      recursive: true,
      filter: (path) => !path.endsWith(".sql") || basename(path) < "0007",
    });
    await migrate(url, folder);
    await db.connect();
    await oldSignUp("before@example.com");

    await migrate(url, MIGRATIONS_DIR);
    await oldSignUp("in-the-gap@example.com");

    const { rows } = await db.query("SELECT email, email_verified_at IS NOT NULL AS verified FROM users ORDER BY id");
    expect(rows).toEqual([
      { email: "before@example.com", verified: true },
      { email: "in-the-gap@example.com", verified: false },
    ]);
  } finally {
    await db.end();
    await dropDatabase(DB_NAME);
    await rm(folder, { recursive: true });
  }
});
