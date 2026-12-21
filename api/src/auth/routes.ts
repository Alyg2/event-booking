import express from "express";
import { parse } from "../validation.js";
import { requireAuth, unauthenticated, userIdOf } from "./middleware.js";
import { loginSchema, signupSchema } from "./schemas.js";
import type { AuthService } from "./service.js";

export function authRouter(auth: AuthService): express.Router {
  const router = express.Router();

  // Sign-up logs you in: it returns an access token straight away.
  router.post("/auth/signup", async (req, res) => {
    const result = await auth.signUp(parse(signupSchema, req.body));
    res.status(201).location("/v1/me").json(result);
  });

  router.post("/auth/login", async (req, res) => {
    res.json(await auth.logIn(parse(loginSchema, req.body)));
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
