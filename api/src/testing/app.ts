import bcrypt from "bcrypt";
import { Redis } from "ioredis";
import pg from "pg";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { createApp } from "../app.js";
import { toUser, USER_COLUMNS, type User, type UserRow } from "../auth/service.js";
import { signAccessToken } from "../auth/tokens.js";
import { createBackground } from "../background.js";
import { createEmailOutbox } from "../email/outbox.js";
import { createLiveUpdates } from "../live.js";
import { createLogger } from "../logger.js";
import { TEST_DATABASE_URL, TEST_REDIS_URL } from "./config.js";
import { createFakeEmailSender } from "./email.js";
import { resetData } from "./reset.js";

// Only for tests. Long enough to pass the config check (32+ characters).
export const TEST_JWT_SECRET = "test-only-jwt-secret-not-used-anywhere-else";
// bcrypt's minimum cost: about 1 ms per hash instead of ~60 ms at cost 10.
export const TEST_BCRYPT_COST = 4;
export const TEST_PASSWORD = "correct horse battery";
// Links in emails start with this.
export const TEST_APP_URL = "https://app.test";

// The shared setup for integration tests: a real app on the test database and
// Redis database 1, with a logger that captures lines instead of printing.
// Call it once at the top of a test file (or of a describe block). It registers
// beforeEach (empty every table, flush Redis, clear the logs and the sent
// emails, reset the clock)
// and afterAll (close the connections).
//
// Options: trustProxyHops is passed to createApp (default 0). appRedis gives
// the app a different Redis client than the one used for resets, e.g.
// unavailableRedis() to test behaviour during a Redis outage. poolMax sets
// the size of the app's connection pool (pg's default is 10), e.g. 20 for a
// concurrency test, so that many transactions really overlap in Postgres.
// heartbeatMs is the SSE heartbeat interval (default 25 s).
//
// Live updates (issue 018) are real: the app publishes through its Redis
// client and listens on a subscriber connection of its own, so two test
// apps in one file behave like two API instances sharing one Redis.
//
// Emails go to a fake sender: read them in `emails.sent`, or make sending fail
// with `emails.failWith(new Error("..."))`. They are sent after the response, so
// `await background.idle()` before looking.
//
// Emails to attendees go through the outbox (issue 028). Its worker doesn't
// run by itself here: call `sendDueEmails()` to send everything that is due.
// runEmailOutbox: true wakes a real worker after each commit, as index.ts does.
export function useTestApp(
  options: { trustProxyHops?: number; appRedis?: Redis; poolMax?: number; heartbeatMs?: number; runEmailOutbox?: boolean } = {},
) {
  // idleTimeoutMillis 0: the pool sets no timers of its own, so a test with
  // fake timers sees only the app's.
  const db = new pg.Pool({ connectionString: TEST_DATABASE_URL, max: options.poolMax, idleTimeoutMillis: 0 });
  const redis = new Redis(TEST_REDIS_URL);
  const subscriber = new Redis(TEST_REDIS_URL);
  const logs: string[] = [];
  const logger = createLogger({ write: (line) => logs.push(line) });

  // The app's clock. Tests can move it with setNow to check expiry without
  // waiting; it goes back to the real time before each test.
  let fixedNow: Date | null = null;
  const now = () => fixedNow ?? new Date();

  const live = createLiveUpdates({
    publisher: options.appRedis ?? redis,
    subscriber,
    logger,
    heartbeatMs: options.heartbeatMs,
  });

  const emails = createFakeEmailSender();
  const background = createBackground(logger);

  const newOutbox = () => createEmailOutbox({ db, emailSender: emails, appUrl: TEST_APP_URL, logger });
  const outbox = newOutbox();
  // A worker of its own for each call, stopped afterwards, so no timer of one
  // test can go off in another.
  async function sendDueEmails(): Promise<void> {
    const worker = newOutbox();
    await worker.wake();
    await worker.stop();
  }

  const app = createApp({
    logger,
    db,
    redis: options.appRedis ?? redis,
    live,
    emailSender: emails,
    wakeEmailOutbox: () => {
      if (options.runEmailOutbox) void outbox.wake();
    },
    background,
    appUrl: TEST_APP_URL,
    jwtSecret: TEST_JWT_SECRET,
    bcryptCost: TEST_BCRYPT_COST,
    now,
    trustProxyHops: options.trustProxyHops,
    instanceId: "test",
  });

  // Subscribed before the first test, so no published update is missed.
  // (FLUSHDB in the resets doesn't touch pub/sub subscriptions.)
  beforeAll(() => live.ready);

  beforeEach(async () => {
    // Work the previous test started must not write into this one.
    await background.idle();
    logs.length = 0;
    emails.reset();
    fixedNow = null;
    await resetData(db, redis);
  });

  afterAll(async () => {
    await outbox.stop();
    await live.close();
    subscriber.disconnect();
    await db.end();
    redis.disconnect();
    options.appRedis?.disconnect();
  });

  // Hash TEST_PASSWORD once and reuse it, so creating many users is fast.
  let defaultHash: Promise<string> | null = null;
  let counter = 0;

  // Insert a user straight into the database and sign a token for them,
  // skipping the signup endpoint (and its bcrypt work and its 5-an-hour
  // per-IP rate limit).
  // Use it whenever a test needs "some logged-in user", e.g. 20 users for a
  // concurrency test. Emails are unique per call unless you pass one.
  // The email address is verified, because most tests need someone who may do
  // everything; pass emailVerified: false for a user who hasn't confirmed it.
  async function createUser(
    fields: { email?: string; displayName?: string; password?: string; emailVerified?: boolean } = {},
  ): Promise<{ user: User; accessToken: string; password: string }> {
    // Taken before any await, so concurrent calls (Promise.all) each get
    // their own number.
    counter += 1;
    const n = counter;
    const password = fields.password ?? TEST_PASSWORD;
    const hash =
      fields.password === undefined
        ? await (defaultHash ??= bcrypt.hash(TEST_PASSWORD, TEST_BCRYPT_COST))
        : await bcrypt.hash(password, TEST_BCRYPT_COST);
    const { rows } = await db.query<UserRow>(
      `INSERT INTO users (email, password_hash, display_name, email_verified_at)
       VALUES ($1, $2, $3, CASE WHEN $4::boolean THEN now() END) RETURNING ${USER_COLUMNS}`,
      [fields.email ?? `user${n}@example.com`, hash, fields.displayName ?? `User ${n}`, fields.emailVerified ?? true],
    );
    const row = rows[0];
    if (!row) throw new Error("insert returned no row");
    const accessToken = await signAccessToken(TEST_JWT_SECRET, row.id, now());
    return { user: toUser(row), accessToken, password };
  }

  return {
    app,
    db,
    redis,
    live,
    logs,
    emails,
    background,
    sendDueEmails,
    createUser,
    setNow(date: Date | null) {
      fixedNow = date;
    },
  };
}
