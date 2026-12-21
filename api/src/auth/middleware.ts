import type { Request, RequestHandler } from "express";
import { AppError } from "../errors.js";
import type { AuthService } from "./service.js";

// Teach TypeScript that a request may carry the id of the logged-in user.
// Only requireAuth sets it; handlers read it with userIdOf(req).
declare global {
  namespace Express {
    interface Request {
      userId?: number;
    }
  }
}

export const unauthenticated = () => new AppError(401, "UNAUTHENTICATED", "Missing or invalid access token");

// Authentication: "who are you?". Reads `Authorization: Bearer <token>`,
// verifies it, and puts the user id on the request. Missing, malformed,
// forged or expired = 401. Whether this user may touch a given resource
// (authorization) is checked later, in each handler.
export function requireAuth(auth: AuthService): RequestHandler {
  return async (req, _res, next) => {
    const match = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "");
    const userId = match?.[1] ? await auth.verifyAccessToken(match[1]) : null;
    if (userId === null) throw unauthenticated();
    req.userId = userId;
    next();
  };
}

// The logged-in user's id in a route behind requireAuth. Throws (a 500) if a
// route forgot requireAuth, instead of silently treating it as public.
export function userIdOf(req: Request): number {
  if (req.userId === undefined) throw new Error("userIdOf called on a route without requireAuth");
  return req.userId;
}
