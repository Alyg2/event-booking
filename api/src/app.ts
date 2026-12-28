import { resolve } from "node:path";
import express from "express";
import helmet from "helmet";
import type { Redis } from "ioredis";
import type pg from "pg";
import { accountRouter } from "./auth/account-routes.js";
import { createAccountService } from "./auth/account.js";
import { createEmailVerification } from "./auth/email-verification.js";
import { authRouter } from "./auth/routes.js";
import { createPasswordReset } from "./auth/password-reset.js";
import { createAuthService } from "./auth/service.js";
import type { Background } from "./background.js";
import { bookingsRouter } from "./bookings/routes.js";
import { createBookingsService } from "./bookings/service.js";
import type { EmailSender } from "./email/sender.js";
import { AppError, errorHandler } from "./errors.js";
import { eventsRouter } from "./events/routes.js";
import { createEventsService } from "./events/service.js";
import { healthRouter } from "./health.js";
import { createListCache } from "./list-cache.js";
import type { LiveUpdates } from "./live.js";
import type { Logger } from "./logger.js";

type AppDeps = {
  logger: Logger;
  db: pg.Pool;
  redis: Redis;
  // Live seat counts over SSE (live.ts): publish after commit, open streams.
  live: LiveUpdates;
  // Sends one email (src/email/). Tests pass a fake.
  emailSender: EmailSender;
  // Tells the outbox worker (email/outbox.ts) that a commit queued emails to
  // attendees. It returns at once.
  wakeEmailOutbox: () => void;
  // How long a "time or place changed" email waits, so that several quick
  // edits become one email. Default 60 s.
  emailChangeDelaySeconds?: number;
  // This site's own address (APP_URL), for links in emails. Never build them
  // from the request's Host header: an attacker could ask for a reset link
  // for you with their own host in it.
  appUrl: string;
  // Runs work after the response, e.g. sending an email. The caller keeps it
  // too: index.ts waits for it at shutdown, tests before they look.
  background: Background;
  // Signs and verifies access tokens (JWT_SECRET).
  jwtSecret: string;
  // bcrypt cost factor. Default 10 (about 60 ms per hash); tests use 4.
  bcryptCost?: number;
  // The clock used for token expiry. Tests pass their own.
  now?: () => Date;
  // Folder of the built web app. Set in production (single origin); in
  // development Vite serves the web app itself.
  webDistDir?: string;
  // How many proxies sit in front of the app (Render: 1). Express then takes
  // the client IP from X-Forwarded-For, counting that many entries from the
  // right, which are the ones our proxies wrote. Default 0: trust no header.
  // Never `true`: that trusts the leftmost entry, which the client can fake.
  trustProxyHops?: number;
  // Names this server in GET /v1/health (INSTANCE_ID, else the hostname), so
  // behind a load balancer you can see which instance answered.
  instanceId: string;
};

// Builds the app without starting a server, so tests can call it with Supertest
// and pass in their own dependencies.
export function createApp({
  logger,
  db,
  redis,
  live,
  emailSender,
  wakeEmailOutbox,
  emailChangeDelaySeconds = 60,
  appUrl,
  background,
  jwtSecret,
  bcryptCost = 10,
  now = () => new Date(),
  webDistDir,
  trustProxyHops = 0,
  instanceId,
}: AppDeps): express.Express {
  const app = express();
  app.set("trust proxy", trustProxyHops);

  app.use(helmet());
  app.use(express.json());

  const auth = createAuthService({ db, jwtSecret, bcryptCost, now });
  const passwordReset = createPasswordReset({ db, emailSender, appUrl, bcryptCost });
  const emailVerification = createEmailVerification({ db, emailSender, appUrl });
  // The events, bookings and account services announce committed changes through live.publish.
  // The public event list is cached in Redis (cache-aside, 30 s TTL). It
  // shares the app's Redis client, so during an outage it fails fast and
  // falls back to Postgres. The events service invalidates it (create, edit
  // and cancel change the list) and so does the account service (organizer
  // names); bookings deliberately don't.
  const listCache = createListCache({ redis, logger, now });
  const events = createEventsService({
    db,
    publish: live.publish,
    listCache,
    wakeEmailOutbox,
    emailChangeDelaySeconds,
  });
  const account = createAccountService({
    db,
    listCache,
    publish: live.publish,
    wakeEmailOutbox,
    bcryptCost,
  });
  const bookings = createBookingsService({ db, publish: live.publish });

  const v1 = express.Router();
  v1.use(healthRouter({ logger, db, redis, instanceId }));
  // Rate limits share the app's clock, so tests can move to the next window.
  const limits = { redis, logger, now };
  v1.use(authRouter({ auth, passwordReset, emailVerification, background, limits }));
  v1.use(accountRouter({ account, auth, limits }));
  v1.use(eventsRouter({ events, auth, now, limits, live }));
  v1.use(bookingsRouter({ bookings, auth, limits }));
  // Anything under /v1 that no route matched is a JSON 404, never an HTML page.
  v1.use(() => {
    throw new AppError(404, "NOT_FOUND", "Route not found");
  });
  app.use("/v1", v1);

  if (webDistDir) {
    app.use(express.static(webDistDir));

    // SPA fallback: the browser asks the server for app URLs like /events/42
    // on refresh or a shared link. Answer with index.html and let the web app
    // pick the screen. Paths that look like files (last segment has a dot)
    // are skipped, so a missing asset is a real 404, not HTML posing as JS.
    const indexHtml = resolve(webDistDir, "index.html");
    app.use((req, res, next) => {
      const lastSegment = req.path.split("/").pop() ?? "";
      if (req.method !== "GET" || lastSegment.includes(".")) return next();
      res.sendFile(indexHtml);
    });
  }

  app.use(errorHandler(logger));
  return app;
}
