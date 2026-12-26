import { MIGRATIONS_DIR, migrate } from "../migrate.js";
import { assertTestTargets, TEST_DATABASE_URL, TEST_REDIS_URL } from "./config.js";
import { recreateDatabase } from "./databases.js";

// Vitest runs this once, before any test file.
export default async function setup(): Promise<void> {
  assertTestTargets(TEST_DATABASE_URL, TEST_REDIS_URL);

  // Start every run from an empty test database and build its schema with the
  // real migration runner and the real migration files. So the tests also
  // prove the migrations apply cleanly from scratch, exactly as in CI and on
  // a new production database, and an edited file can never leave a stale
  // schema behind between runs.
  const name = new URL(TEST_DATABASE_URL).pathname.slice(1);
  await recreateDatabase(name);
  await migrate(TEST_DATABASE_URL, MIGRATIONS_DIR);
}
