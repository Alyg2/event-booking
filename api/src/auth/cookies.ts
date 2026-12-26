import type { CookieOptions, Response } from "express";
import { REFRESH_TOKEN_TTL_SECONDS } from "./refresh-tokens.js";

export const REFRESH_COOKIE = "refresh_token";

// HttpOnly: page JavaScript can't read it, so an XSS bug can't steal it.
// Secure: only sent over HTTPS (browsers treat http://localhost as secure).
// SameSite=Strict: never sent on requests started by another site (CSRF).
// Path=/v1/auth: only sent to the auth endpoints, not on every API call.
const REFRESH_COOKIE_OPTIONS: CookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: "strict",
  path: "/v1/auth",
};

export function setRefreshCookie(res: Response, token: string): void {
  res.cookie(REFRESH_COOKIE, token, { ...REFRESH_COOKIE_OPTIONS, maxAge: REFRESH_TOKEN_TTL_SECONDS * 1000 });
}

// The browser only deletes a cookie whose name, path and flags match.
export function clearRefreshCookie(res: Response): void {
  res.clearCookie(REFRESH_COOKIE, REFRESH_COOKIE_OPTIONS);
}

// Reads one cookie from a `Cookie: a=1; b=2` header. That's all cookie-parser
// would do for us here. Our token is base64url, so no decoding is needed.
export function readCookie(header: string | undefined, name: string): string | undefined {
  for (const pair of (header ?? "").split(";")) {
    const equals = pair.indexOf("=");
    if (equals === -1) continue;
    if (pair.slice(0, equals).trim() !== name) continue;
    return pair.slice(equals + 1).trim() || undefined;
  }
  return undefined;
}
