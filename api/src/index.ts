import { hostname } from "node:os";
import { Redis } from "ioredis";
import pg from "pg";
import { createApp } from "./app.js";
import { createBackground } from "./background.js";
import { ConfigError, loadConfig, type Config } from "./config.js";
import { createEmailSender } from "./email/create.js";
import { createEmailOutbox } from "./email/outbox.js";
import { createLiveUpdates } from "./live.js";
import { createLogger } from "./logger.js";

// The only file that touches the real world: it reads the environment, opens
// connections, starts listening and handles shutdown. Everything else gets its
// dependencies passed in, so it can be tested without any of this.

const logger = createLogger();

let config: Config;
try {
  config = loadConfig(process.env);
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  // Fail fast: refuse to start rather than crash later on first use.
  logger.error("invalid configuration", { details: err.message });
  process.exit(1);
}

const db = new pg.Pool({
  connectionString: config.DATABASE_URL,
  // Give up on a new connection after 5 s, so requests fail instead of hanging.
  connectionTimeoutMillis: 5_000,
});
// An idle connection can break (e.g. the database restarts). Without this
// listener that error would crash the whole process; the pool replaces it.
db.on("error", (err) => logger.error("postgres pool error", { err }));

const redis = new Redis(config.REDIS_URL, {
  // While disconnected, ioredis normally queues commands and sends them once
  // it reconnects, so a request would wait for as long as Redis is down.
  // Reject them at once instead: the rate limiter and the event list cache
  // then fail open straight away (the list is served from Postgres).
  enableOfflineQueue: false,
  // Connected but no answer (a hung server, a dropped network path): give up
  // after 1 s rather than hang the request.
  commandTimeout: 1_000,
});
// ioredis reconnects by itself; log errors instead of letting them go unhandled.
redis.on("error", (err) => logger.warn("redis error", { err }));

// Live updates need a second connection: one that has run SUBSCRIBE can do
// nothing else. Unlike the main client it keeps ioredis's offline queue on
// (the default): the only command it ever sends is SUBSCRIBE, sent once at
// startup, and if Redis isn't reachable yet that SUBSCRIBE should wait and
// go out on connect rather than fail for good. No request ever waits on it.
// After a reconnect ioredis re-subscribes by itself (autoResubscribe).
const subscriber = new Redis(config.REDIS_URL);
subscriber.on("error", (err) => logger.warn("redis subscriber error", { err }));
const live = createLiveUpdates({ publisher: redis, subscriber, logger });

const background = createBackground(logger);

const emailSender = createEmailSender(config, logger);
// Only unset while email is off (config.ts requires it otherwise), and then
// no link leaves the server.
const appUrl = config.APP_URL ?? `http://localhost:${config.PORT}`;
const emailOutbox = createEmailOutbox({ db, emailSender, appUrl, logger });

const app = createApp({
  logger,
  db,
  redis,
  live,
  emailSender,
  // Not awaited: the request that caused it doesn't wait for the emails.
  wakeEmailOutbox: () => void emailOutbox.wake(),
  emailChangeDelaySeconds: config.EMAIL_CHANGE_DELAY_SECONDS,
  appUrl,
  background,
  jwtSecret: config.JWT_SECRET,
  webDistDir: config.WEB_DIST_DIR,
  trustProxyHops: config.TRUST_PROXY_HOPS,
  // In Docker the hostname is the container id, so even without INSTANCE_ID
  // two containers report different names.
  instanceId: config.INSTANCE_ID ?? hostname(),
});

// Express 5 calls this both on success and on failure (e.g. port in use),
// passing the error in the second case.
const server = app.listen(config.PORT, (err) => {
  if (err) {
    logger.error("server failed to start", { err });
    process.exit(1);
  }
  logger.info("api listening", { port: config.PORT });
  // Emails that were still waiting when the last server stopped.
  void emailOutbox.wake();
});

// Graceful shutdown: on Ctrl+C (SIGINT) or a redeploy (SIGTERM), stop taking
// new requests, let in-flight ones finish, then close connections cleanly.
let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info("shutting down", { signal });

  // If something hangs, don't wait forever.
  setTimeout(() => {
    logger.error("shutdown timed out, forcing exit");
    process.exit(1);
  }, 10_000).unref();

  // Start no more emails to attendees. What is left stays in the table, and the
  // next server sends it. (stop() resolves when the email on its way is done.)
  const outboxStopped = emailOutbox.stop();

  // server.close() waits for every open connection to finish, and an SSE
  // stream never finishes by itself. So stop taking new connections, then
  // end the streams (browsers reconnect, to another instance if there is
  // one), then wait.
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  await live.close();
  await closed;
  // No more requests, so no new background work. Let what is left (emails on
  // their way) finish while the database is still there.
  await background.idle();
  await outboxStopped;
  await db.end();
  // quit() is refused while Redis is unreachable (no offline queue), so
  // fall back to just closing the socket.
  await redis.quit().catch(() => redis.disconnect());
  subscriber.disconnect();
  logger.info("shutdown complete");
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
