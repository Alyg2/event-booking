import express from "express";
import { createLimiter, rateLimited, type RateLimitDeps } from "../rate-limit.js";
import { parse } from "../validation.js";
import type { AccountService } from "./account.js";
import { clearRefreshCookie, readCookie, REFRESH_COOKIE } from "./cookies.js";
import { refuseDemoAccount, requireAuth, userIdOf } from "./middleware.js";
import { changeNameSchema, changePasswordSchema, deleteAccountSchema } from "./schemas.js";
import type { AuthService } from "./service.js";

type AccountRouterDeps = { account: AccountService; auth: AuthService; limits: RateLimitDeps };

// Always your own account: the user id comes from the access token.
export function accountRouter({ account, auth, limits }: AccountRouterDeps): express.Router {
  const router = express.Router();

  // Someone at a computer you left logged in has no password, so don't let them
  // guess it. One count per user, for everything that asks for the password.
  const wrongPasswords = createLimiter(limits, { name: "account-password-user", limit: 5, windowSeconds: 15 * 60 });

  // Run work that checks the password. As at login: count the attempt first, so
  // that simultaneous guesses can't slip through, and clear the count if the
  // password was right (a wrong one throws).
  async function withPasswordLimit(req: express.Request, res: express.Response, work: () => Promise<void>) {
    const key = String(userIdOf(req));
    const attempt = await wrongPasswords.hit(key);
    if (!attempt.allowed) throw rateLimited(res, attempt.retryAfterSeconds);
    await work();
    await wrongPasswords.reset(key);
  }

  // 200 with the user; 400, 401, 403 DEMO_ACCOUNT.
  router.patch("/me", requireAuth(auth), refuseDemoAccount(auth), async (req, res) => {
    res.json(await account.changeName(userIdOf(req), parse(changeNameSchema, req.body)));
  });

  // 204; 400, 401, 403 WRONG_PASSWORD / DEMO_ACCOUNT, 429.
  // Under /v1/auth, because the refresh cookie says which session is this one,
  // and the browser sends it only there (cookies.ts).
  router.post("/auth/change-password", requireAuth(auth), refuseDemoAccount(auth), async (req, res) => {
    const input = parse(changePasswordSchema, req.body);
    const refreshToken = readCookie(req.headers.cookie, REFRESH_COOKIE);
    await withPasswordLimit(req, res, () => account.changePassword(userIdOf(req), input, refreshToken));
    res.status(204).end();
  });

  // 204; 400, 401, 403 WRONG_PASSWORD / DEMO_ACCOUNT, 429. A POST to a
  // sub-path, because it needs the password in a body, and proxies and clients
  // may drop the body of a DELETE.
  router.post("/me/delete", requireAuth(auth), refuseDemoAccount(auth), async (req, res) => {
    const input = parse(deleteAccountSchema, req.body);
    await withPasswordLimit(req, res, () => account.deleteAccount(userIdOf(req), input));
    clearRefreshCookie(res);
    res.status(204).end();
  });

  return router;
}
