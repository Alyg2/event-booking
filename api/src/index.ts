import { Redis } from "ioredis";
import pg from "pg";
import { createApp } from "./app.js";
import { ConfigError, loadConfig, type Config } from "./config.js";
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

const redis = new Redis(config.REDIS_URL);
// ioredis reconnects by itself; log errors instead of letting them go unhandled.
redis.on("error", (err) => logger.warn("redis error", { err }));

const app = createApp({
  logger,
  db,
  redis,
  jwtSecret: config.JWT_SECRET,
  webDistDir: config.WEB_DIST_DIR,
  trustProxyHops: config.TRUST_PROXY_HOPS,
});

// Express 5 calls this both on success and on failure (e.g. port in use),
// passing the error in the second case.
const server = app.listen(config.PORT, (err) => {
  if (err) {
    logger.error("server failed to start", { err });
    process.exit(1);
  }
  logger.info("api listening", { port: config.PORT });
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

  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
  await redis.quit();
  logger.info("shutdown complete");
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
