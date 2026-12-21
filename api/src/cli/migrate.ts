import { createLogger } from "../logger.js";
import { MIGRATIONS_DIR, migrate } from "../migrate.js";

// `npm run migrate`: apply pending migrations to DATABASE_URL.
// Optional argument: another folder of .sql files (used by tests).
const logger = createLogger();
const databaseUrl = process.env.DATABASE_URL;
const folder = process.argv[2] ?? MIGRATIONS_DIR;

if (!databaseUrl) {
  logger.error("DATABASE_URL is not set");
  process.exit(1);
}

try {
  const applied = await migrate(databaseUrl, folder);
  if (applied.length === 0) logger.info("no pending migrations");
  for (const name of applied) logger.info("applied migration", { name });
} catch (err) {
  // A non-zero exit code is what makes CI (and the deploy) stop here.
  logger.error("migration failed", { err });
  process.exit(1);
}
