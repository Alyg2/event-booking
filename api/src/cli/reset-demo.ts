import pg from "pg";
import { createLogger } from "../logger.js";
import { resetDemo } from "../seed.js";

// `npm run reset-demo`: EMPTY EVERY DATA TABLE of DATABASE_URL, then seed.
// The nightly workflow runs it against production. Locally it wipes your
// development data too. Run the migrations first: it needs the tables.
const logger = createLogger();
const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  logger.error("DATABASE_URL is not set");
  process.exit(1);
}

const db = new pg.Pool({ connectionString: databaseUrl });
try {
  await resetDemo(db, { bcryptCost: 10 });
  logger.info("demo data reset");
} catch (err) {
  // The truncate and the seed are one transaction: on failure nothing changed.
  logger.error("demo reset failed", { err });
  process.exitCode = 1;
} finally {
  await db.end();
}
