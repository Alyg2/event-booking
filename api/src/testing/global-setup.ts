import pg from "pg";
import { assertTestTargets, TEST_DATABASE_URL, TEST_REDIS_URL } from "./config.js";

// Vitest runs this once, before any test file.
export default async function setup(): Promise<void> {
  assertTestTargets(TEST_DATABASE_URL, TEST_REDIS_URL);

  // A database can't create itself, so connect to the built-in "postgres"
  // database on the same server to create the test database if it's missing.
  const url = new URL(TEST_DATABASE_URL);
  const name = url.pathname.slice(1);
  url.pathname = "/postgres";

  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  try {
    const { rowCount } = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);
    if (rowCount === 0) {
      // CREATE DATABASE can't take a $1 parameter for the name, so the name is
      // quoted with escapeIdentifier (and the guard above already checked it).
      await admin.query(`CREATE DATABASE ${admin.escapeIdentifier(name)}`);
    }
  } finally {
    await admin.end();
  }
}
