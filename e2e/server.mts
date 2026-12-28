// Starts the real API for the end-to-end tests, serving the built web app
// from one origin as in production. Same code as `npm start`, on its own
// database (dropped and rebuilt by the real migrations on every run) and
// Redis index, so your development data is never touched.
import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Redis } from "ioredis";
import { MIGRATIONS_DIR, migrate } from "../api/src/migrate.js";
import { recreateDatabase } from "../api/src/testing/databases.js";
import { EMAIL_DIR } from "./emails.js";

const REDIS_URL = "redis://localhost:6379/2";

const databaseUrl = await recreateDatabase("event_booking_e2e_test");
await migrate(databaseUrl, MIGRATIONS_DIR);

// Yesterday's rate-limit counters and cached lists belong to the old database.
const redis = new Redis(REDIS_URL);
await redis.flushdb();
await redis.quit();

// Emails of the previous run.
await rm(EMAIL_DIR, { recursive: true, force: true });

Object.assign(process.env, {
  DATABASE_URL: databaseUrl,
  REDIS_URL,
  JWT_SECRET: "e2e-only-jwt-secret-not-used-anywhere-else",
  // The tests play the proxy: each sends its own X-Forwarded-For, so the
  // per-IP limits stay on without every test sharing one counter.
  TRUST_PROXY_HOPS: "1",
  INSTANCE_ID: "e2e",
  // Emails become files the tests can read (emails.ts); nothing is sent.
  EMAIL_FILE_DIR: EMAIL_DIR,
  // Instead of a minute: the wait before "the time or place changed" emails.
  EMAIL_CHANGE_DELAY_SECONDS: "1",
  APP_URL: `http://localhost:${process.env.PORT}`,
  WEB_DIST_DIR: fileURLToPath(new URL("../web/dist", import.meta.url)),
});

// Imported last: index.ts reads the environment as soon as it loads.
await import("../api/src/index.js");
