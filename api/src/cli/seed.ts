import pg from "pg";
import { createLogger } from "../logger.js";
import { seedDemo } from "../seed.js";

// `npm run seed`: add the demo data to DATABASE_URL, or put it back the way
// the seed makes it. Safe to run again. Doesn't touch other users' events.
const logger = createLogger();
const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  logger.error("DATABASE_URL is not set");
  process.exit(1);
}

const db = new pg.Pool({ connectionString: databaseUrl });
try {
  // Cost 10, like real sign-ups, so the demo login behaves like any other.
  await seedDemo(db, { bcryptCost: 10 });
  logger.info("demo data seeded");
} catch (err) {
  // A non-zero exit code is what turns the workflow red.
  logger.error("seed failed", { err });
  process.exitCode = 1;
} finally {
  await db.end();
}
