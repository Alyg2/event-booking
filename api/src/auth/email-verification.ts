import type pg from "pg";
import type { EmailSender } from "../email/sender.js";
import { AppError } from "../errors.js";
import { withTransaction } from "../transaction.js";
import { createEmailToken, redeemEmailToken } from "./email-tokens.js";

const VERIFICATION_TOKEN_TTL_HOURS = 24;

type EmailVerificationDeps = { db: pg.Pool; emailSender: EmailSender; appUrl: string };

export type EmailVerification = {
  // Emails a confirmation link to this user, unless their address is already
  // confirmed.
  sendLink(userId: number): Promise<void>;
  // Uses the token up and marks its user's address as confirmed.
  verify(token: string): Promise<void>;
};

// One answer for unknown, expired, used and replaced, as in password-reset.ts.
const invalidToken = () =>
  new AppError(
    400,
    "INVALID_VERIFICATION_TOKEN",
    "This confirmation link doesn't work any more. It may be too old, already used, or replaced by a newer one",
  );

// The token goes after the "#", and the display name is left out, for the
// reasons in password-reset.ts.
const verificationEmail = (link: string) => `Someone, hopefully you, signed up for Event booking with this email address.

To confirm that it's yours, open this link and press the button:

${link}

It works once, for ${VERIFICATION_TOKEN_TTL_HOURS} hours.

If it wasn't you, ignore this email. The address stays unconfirmed.
`;

export function createEmailVerification({ db, emailSender, appUrl }: EmailVerificationDeps): EmailVerification {
  return {
    async sendLink(userId) {
      const { rows } = await db.query<{ email: string }>(
        "SELECT email FROM users WHERE id = $1 AND email_verified_at IS NULL AND deleted_at IS NULL",
        [userId],
      );
      const user = rows[0];
      if (!user) return;

      const token = await createEmailToken(db, {
        userId,
        purpose: "email_verification",
        ttlSeconds: VERIFICATION_TOKEN_TTL_HOURS * 60 * 60,
      });
      await emailSender.send({
        to: user.email,
        subject: "Confirm your email address",
        text: verificationEmail(`${appUrl}/verify-email#${token}`),
      });
    },

    // One transaction: a used-up token and an unconfirmed address can't
    // happen. It locks the token's row first and then the user's, the same
    // order as a password reset, so the two can't deadlock.
    async verify(token) {
      await withTransaction(db, async (client) => {
        const userId = await redeemEmailToken(client, token, "email_verification");
        if (userId === null) throw invalidToken();
        // COALESCE keeps the first date, if a password reset confirmed the
        // address before this link was opened.
        const { rowCount } = await client.query(
          `UPDATE users SET email_verified_at = COALESCE(email_verified_at, now())
           WHERE id = $1 AND deleted_at IS NULL`,
          [userId],
        );
        // Their account was deleted while this token was on its way.
        if (rowCount === 0) throw invalidToken();
      });
    },
  };
}
