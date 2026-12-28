import express from "express";
import { parse } from "../validation.js";
import type { AccountService } from "./account.js";
import { refuseDemoAccount, requireAuth, userIdOf } from "./middleware.js";
import { changeNameSchema } from "./schemas.js";
import type { AuthService } from "./service.js";

type AccountRouterDeps = { account: AccountService; auth: AuthService };

// Always your own account: the user id comes from the access token.
export function accountRouter({ account, auth }: AccountRouterDeps): express.Router {
  const router = express.Router();

  // 200 with the user; 400, 401, 403 DEMO_ACCOUNT.
  router.patch("/me", requireAuth(auth), refuseDemoAccount(auth), async (req, res) => {
    res.json(await account.changeName(userIdOf(req), parse(changeNameSchema, req.body)));
  });

  return router;
}
