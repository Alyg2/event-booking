import bcrypt from "bcrypt";
import type pg from "pg";
import type { EmailSender } from "../email/sender.js";
import { AppError } from "../errors.js";
import { withTransaction } from "../transaction.js";
import { createEmailToken, redeemEmailToken } from "./email-tokens.js";
import type { ResetPasswordInput } from "./schemas.js";

const RESET_TOKEN_TTL_MINUTES = 30;

type PasswordResetDeps = { db: pg.Pool; emailSender: EmailSender; appUrl: string; bcryptCost: number };

export type PasswordReset = {
  // Emails a reset link if this address has an account; otherwise does nothing.
  sendLink(email: string): Promise<void>;
  // Sets the new password and ends every session. Returns whose it was.
  reset(input: ResetPasswordInput): Promise<{ email: string }>;
};

// One answer for unknown, expired, used and replaced: the user needs a new
// link in every case, and someone guessing tokens learns nothing.
const invalidToken = () =>
  new AppError(
    400,
    "INVALID_RESET_TOKEN",
    "This reset link doesn't work any more. It may be too old, already used, or replaced by a newer one",
  );

// The token goes after the "#": a browser never sends that part to a server,
// so it can't end up in an access log or in a Referer header.
// The display name is left out on purpose: whoever signed up chose it, maybe
// using someone else's address, and could put their own text in our email.
const resetEmail = (link: string) => `Someone, hopefully you, asked to reset the password of your Event booking account.

To choose a new password, open this link:

${link}

It works once, for ${RESET_TOKEN_TTL_MINUTES} minutes.

If it wasn't you, ignore this email. Your password stays the same.
`;

export function createPasswordReset({ db, emailSender, appUrl, bcryptCost }: PasswordResetDeps): PasswordReset {
  return {
    async sendLink(email) {
      const { rows } = await db.query<{ id: number }>("SELECT id FROM users WHERE email = $1", [email]);
      const user = rows[0];
      if (!user) return;

      const token = await createEmailToken(db, {
        userId: user.id,
        purpose: "password_reset",
        ttlSeconds: RESET_TOKEN_TTL_MINUTES * 60,
      });
      await emailSender.send({
        to: email,
        subject: "Reset your password",
        text: resetEmail(`${appUrl}/reset-password#${token}`),
      });
    },

    async reset({ token, password }) {
      // Hash before the transaction: it takes about 60 ms, too long to hold
      // row locks for.
      const passwordHash = await bcrypt.hash(password, bcryptCost);

      return withTransaction(db, async (client) => {
        const userId = await redeemEmailToken(client, token, "password_reset");
        if (userId === null) throw invalidToken();

        // This also locks the user's row, which logins and refreshes in
        // progress hold too (service.ts): they finish first, and their new
        // tokens are seen by the UPDATE below.
        // Whoever has this token can read the mailbox, which is all a
        // confirmation link proves (email-verification.ts): the address is
        // confirmed too, if it wasn't yet.
        const { rows } = await client.query<{ email: string }>(
          `UPDATE users SET password_hash = $2, email_verified_at = COALESCE(email_verified_at, now())
           WHERE id = $1 AND deleted_at IS NULL RETURNING email`,
          [userId, passwordHash],
        );
        const user = rows[0];
        // Their account was deleted while this token was on its way.
        if (!user) throw invalidToken();

        // End every session: the reset may be because someone stole the old
        // password. Tokens that were already 'rotated' get the new reason too,
        // because a just-rotated one still buys an access token for 10 seconds
        // (the grace window in service.ts).
        await client.query(
          `UPDATE refresh_tokens SET revoked_at = now(), revoked_reason = 'password_reset'
           WHERE user_id = $1 AND (revoked_at IS NULL OR revoked_reason = 'rotated')`,
          [userId],
        );
        return user;
      });
    },
  };
}
