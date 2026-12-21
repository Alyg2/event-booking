import { createHash, randomBytes } from "node:crypto";

export const REFRESH_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;

// A refresh token is opaque: just 256 random bits, meaning nothing by itself.
// The database row it points to says whose it is and whether it still works.
// The browser gets the token; the database gets only its hash.
export function newRefreshToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: hashRefreshToken(token) };
}

// A plain SHA-256 is enough here (no bcrypt, no salt): the input is 256 random
// bits, not a guessable password, so there is nothing to brute-force.
export function hashRefreshToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
