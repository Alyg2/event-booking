import express from "express";
import { parse } from "../validation.js";
import { AppError } from "../errors.js";
import { clearRefreshCookie, readCookie, REFRESH_COOKIE, setRefreshCookie } from "./cookies.js";
import { requireAuth, unauthenticated, userIdOf } from "./middleware.js";
import { loginSchema, signupSchema } from "./schemas.js";
import type { AuthResult, AuthService } from "./service.js";

const invalidRefreshToken = () =>
  new AppError(401, "UNAUTHENTICATED", "Missing, invalid or expired refresh token");

// The refresh token goes in the cookie; the body gets the rest.
function sendAuthResult(res: express.Response, status: number, { refreshToken, ...body }: AuthResult): void {
  setRefreshCookie(res, refreshToken);
  res.status(status).json(body);
}

export function authRouter(auth: AuthService): express.Router {
  const router = express.Router();

  // Sign-up logs you in: it returns an access token straight away.
  router.post("/auth/signup", async (req, res) => {
    const result = await auth.signUp(parse(signupSchema, req.body));
    sendAuthResult(res.location("/v1/me"), 201, result);
  });

  router.post("/auth/login", async (req, res) => {
    sendAuthResult(res, 200, await auth.logIn(parse(loginSchema, req.body)));
  });

  // No access token needed: the refresh cookie is the credential. It is only
  // sent here (Path=/v1/auth) and never by another site (SameSite=Strict).
  router.post("/auth/refresh", async (req, res) => {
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

  router.get("/me", requireAuth(auth), async (req, res) => {
    const user = await auth.getUser(userIdOf(req));
    // A valid token for a user that no longer exists (e.g. after the nightly
    // demo reset) is as good as no token.
    if (!user) throw unauthenticated();
    res.json(user);
  });

  return router;
}
