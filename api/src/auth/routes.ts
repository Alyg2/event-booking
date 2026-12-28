import { createHash } from "node:crypto";
import express from "express";
import type { Background } from "../background.js";
import { createLimiter, rateLimit, rateLimited, type RateLimitDeps } from "../rate-limit.js";
import { parse } from "../validation.js";
import { AppError } from "../errors.js";
import { clearRefreshCookie, readCookie, REFRESH_COOKIE, setRefreshCookie } from "./cookies.js";
import type { EmailVerification } from "./email-verification.js";
import { requireAuth, unauthenticated, userIdOf } from "./middleware.js";
import type { PasswordReset } from "./password-reset.js";
import {
  forgotPasswordSchema,
  loginSchema,
  resetPasswordSchema,
  signupSchema,
  verifyEmailSchema,
} from "./schemas.js";
import type { AuthResult, AuthService } from "./service.js";

const invalidRefreshToken = () =>
  new AppError(401, "UNAUTHENTICATED", "Missing, invalid or expired refresh token");

// The refresh token goes in the cookie; the body gets the rest.
function sendAuthResult(res: express.Response, status: number, { refreshToken, ...body }: AuthResult): void {
  setRefreshCookie(res, refreshToken);
  res.status(status).json(body);
}

// The client's IP, as Express worked it out with "trust proxy" (see app.ts).
const clientIp = (req: express.Request) => req.ip ?? "unknown";

// The rate-limit key for an email: its SHA-256, so Redis never holds email
// addresses. The schema has already trimmed and lowercased it, so
// "Sam@Example.com " and "sam@example.com" share one counter.
const emailKey = (email: string) => createHash("sha256").update(email).digest("hex");

type AuthRouterDeps = {
  auth: AuthService;
  passwordReset: PasswordReset;
  emailVerification: EmailVerification;
  background: Background;
  limits: RateLimitDeps;
};

export function authRouter({
  auth,
  passwordReset,
  emailVerification,
  background,
  limits,
}: AuthRouterDeps): express.Router {
  const router = express.Router();

  // Rate limits from the PRD. Per IP, every request counts (even a 400).
  const signupPerIp = rateLimit(limits, { name: "signup-ip", limit: 5, windowSeconds: 60 * 60, key: clientIp });
  const loginPerIp = rateLimit(limits, { name: "login-ip", limit: 20, windowSeconds: 60, key: clientIp });
  const refreshPerIp = rateLimit(limits, { name: "refresh-ip", limit: 30, windowSeconds: 60, key: clientIp });
  // Failed logins per account, whichever IPs they come from.
  const loginFailuresPerEmail = createLimiter(limits, { name: "login-email", limit: 5, windowSeconds: 15 * 60 });
  const HOUR = 60 * 60;
  const forgotPerIp = rateLimit(limits, { name: "forgot-password-ip", limit: 10, windowSeconds: HOUR, key: clientIp });
  // So nobody can fill someone's mailbox with reset emails.
  const forgotPerEmail = createLimiter(limits, { name: "forgot-password-email", limit: 3, windowSeconds: HOUR });
  const resetPerIp = rateLimit(limits, { name: "reset-password-ip", limit: 20, windowSeconds: HOUR, key: clientIp });
  const verifyPerIp = rateLimit(limits, { name: "verify-email-ip", limit: 20, windowSeconds: HOUR, key: clientIp });
  const resendPerUser = rateLimit(limits, {
    name: "resend-verification-user",
    limit: 3,
    windowSeconds: HOUR,
    key: (req) => String(userIdOf(req)),
  });

  // Sign-up logs you in: it returns an access token straight away.
  router.post("/auth/signup", signupPerIp, async (req, res) => {
    const result = await auth.signUp(parse(signupSchema, req.body));
    sendAuthResult(res.location("/v1/me"), 201, result);
    // After the response, so signing up neither waits for the email nor fails
    // with it. If it's lost, the banner in the app offers a new one.
    background.run("send a verification email", () => emailVerification.sendLink(result.user.id));
  });

  router.post("/auth/login", loginPerIp, async (req, res) => {
    const input = parse(loginSchema, req.body);
    const key = emailKey(input.email);

    // Count the attempt *before* checking the password, so 100 simultaneous
    // guesses can't all slip past a "fewer than 5 so far?" check: the counter
    // is incremented atomically and only the first 5 get through. Refused
    // attempts never reach bcrypt, and a 429 says nothing about the password.
    const attempt = await loginFailuresPerEmail.hit(key);
    if (!attempt.allowed) throw rateLimited(res, attempt.retryAfterSeconds);

    // A wrong password throws 401 here and the attempt stays counted.
    const result = await auth.logIn(input);
    // It was the right password, so this attempt wasn't a failure: clear the
    // count. Someone who knows the password has nothing left to guess.
    await loginFailuresPerEmail.reset(key);
    sendAuthResult(res, 200, result);
  });

  // No access token needed: the refresh cookie is the credential. It is only
  // sent here (Path=/v1/auth) and never by another site (SameSite=Strict).
  router.post("/auth/refresh", refreshPerIp, async (req, res) => {
    const result = await auth.refresh(readCookie(req.headers.cookie, REFRESH_COOKIE));
    if (!result) {
      // The cookie is useless now; tell the browser to drop it.
      clearRefreshCookie(res);
      throw invalidRefreshToken();
    }
    if (result.refreshToken) setRefreshCookie(res, result.refreshToken);
    res.json({ accessToken: result.accessToken });
  });

  // Always 204: logging out twice, or with no cookie, is still logged out.
  router.post("/auth/logout", async (req, res) => {
    await auth.logOut(readCookie(req.headers.cookie, REFRESH_COOKIE));
    clearRefreshCookie(res);
    res.status(204).end();
  });

  // The same answer, just as fast, whether or not the email has an account.
  // So: respond first, and only then look the email up. The limit counts
  // unknown emails too, so a 429 gives nothing away either.
  router.post("/auth/forgot-password", forgotPerIp, async (req, res) => {
    const { email } = parse(forgotPasswordSchema, req.body);
    const attempt = await forgotPerEmail.hit(emailKey(email));
    if (!attempt.allowed) throw rateLimited(res, attempt.retryAfterSeconds);

    res.status(202).json({ message: "If this email has an account, a reset link is on its way" });
    background.run("send a password reset email", () => passwordReset.sendLink(email));
  });

  // The token from the email is the credential. This doesn't log you in: the
  // new password then has to work on the login form.
  router.post("/auth/reset-password", resetPerIp, async (req, res) => {
    // Checks the password rules too, so a refused password doesn't use the
    // link up.
    const { email } = await passwordReset.reset(parse(resetPasswordSchema, req.body));
    // Whoever forgot a password probably typed a few wrong ones first. Those
    // shouldn't lock them out of the new one.
    await loginFailuresPerEmail.reset(emailKey(email));
    res.status(204).end();
  });

  // The token from the email is the credential, so this works logged out and in
  // another browser. It doesn't log you in.
  router.post("/auth/verify-email", verifyPerIp, async (req, res) => {
    await emailVerification.verify(parse(verifyEmailSchema, req.body).token);
    res.status(204).end();
  });

  // 202: the email goes out after the response. The same answer if the address
  // is already confirmed; then nothing is sent.
  router.post("/auth/resend-verification", requireAuth(auth), resendPerUser, async (req, res) => {
    const userId = userIdOf(req);
    res.status(202).json({ message: "If your address isn't confirmed yet, a new link is on its way" });
    background.run("send a verification email", () => emailVerification.sendLink(userId));
  });

  router.get("/me", requireAuth(auth), async (req, res) => {
    const user = await auth.getUser(userIdOf(req));
    // A valid token for a user that no longer exists (e.g. after the nightly
    // demo reset) is as good as no token.
    if (!user) throw unauthenticated();
    res.json(user);
  });

  return router;
}
