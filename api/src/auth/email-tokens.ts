import type pg from "pg";
import { hashOpaqueToken, newOpaqueToken } from "./opaque-tokens.js";

// Single-use tokens for links in emails. Whoever has one can read that
// mailbox, which is what a reset link or a confirmation link has to prove.
export type EmailTokenPurpose = "password_reset" | "email_verification";

// The pool, or one client when it must be part of a transaction.
type Queryable = Pick<pg.Pool, "query">;

// Makes a token and stores its hash. It replaces the user's previous token for
// the same purpose: the table has room for one, so the old link stops working.
export async function createEmailToken(
  db: Queryable,
  { userId, purpose, ttlSeconds }: { userId: number; purpose: EmailTokenPurpose; ttlSeconds: number },
): Promise<string> {
  const { token, hash } = newOpaqueToken();
  await db.query(
    `INSERT INTO email_tokens (user_id, purpose, token_hash, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(secs => $4))
     ON CONFLICT (user_id, purpose) DO UPDATE
     SET token_hash = EXCLUDED.token_hash, expires_at = EXCLUDED.expires_at, created_at = now(), used_at = NULL`,
    [userId, purpose, hash, ttlSeconds],
  );
  return token;
}

// Uses the token up and returns whose it is. null = unknown, expired, used or
// replaced; callers don't tell the user which.
//
// One statement both checks and marks it. If two requests bring the same
// token, the second waits for the first one's row lock, then sees used_at is
// set and updates nothing. Run it in the same transaction as the change it
// allows: if that change fails, the token is unused again.
export async function redeemEmailToken(
  db: Queryable,
  token: string,
  purpose: EmailTokenPurpose,
): Promise<number | null> {
  const { rows } = await db.query<{ user_id: number }>(
    `UPDATE email_tokens SET used_at = now()
     WHERE token_hash = $1 AND purpose = $2 AND used_at IS NULL AND expires_at > now()
     RETURNING user_id`,
    [hashOpaqueToken(token), purpose],
  );
  return rows[0]?.user_id ?? null;
}
