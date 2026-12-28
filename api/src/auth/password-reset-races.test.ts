import { createHash } from "node:crypto";
import bcrypt from "bcrypt";
import { describe, expect, it } from "vitest";
import { TEST_APP_URL, TEST_BCRYPT_COST, TEST_JWT_SECRET, useTestApp } from "../testing/app.js";
import { createEmailToken } from "./email-tokens.js";
import { createPasswordReset } from "./password-reset.js";
import { createAuthService } from "./service.js";

// A reset promises: whoever knew the old password is out. These tests let a
// thief's request overlap with the reset, at the worst moment.
const { db, emails, createUser } = useTestApp();

const passwordReset = createPasswordReset({ db, emailSender: emails, appUrl: TEST_APP_URL, bcryptCost: TEST_BCRYPT_COST });
const authWith = (hasher = bcrypt as Pick<typeof bcrypt, "hash" | "compare">) =>
  createAuthService({ db, jwtSecret: TEST_JWT_SECRET, bcryptCost: TEST_BCRYPT_COST, now: () => new Date(), hasher });

const NEW_PASSWORD = "brand new password words";
const resetTokenFor = (userId: number) =>
  createEmailToken(db, { userId, purpose: "password_reset", ttlSeconds: 60 });

async function liveSessions(): Promise<number> {
  const { rows } = await db.query<{ count: number }>(
    "SELECT count(*)::int AS count FROM refresh_tokens WHERE revoked_at IS NULL",
  );
  return rows[0]!.count;
}

// Resolves once this many connections to this database wait for a row lock.
async function untilWaiting(count: number): Promise<void> {
  for (;;) {
    const { rows } = await db.query<{ waiting: number }>(
      `SELECT count(*)::int AS waiting FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    if (rows[0]!.waiting >= count) return;
  }
}

describe("a password reset at the same moment as", () => {
  it("a refresh: the token that refresh hands out is dead too", async () => {
    const auth = authWith();
    const { user, password } = await createUser();
    const { refreshToken } = await auth.logIn({ email: user.email, password });
    const resetToken = await resetTokenFor(user.id);

    // Hold the refresh token's row, so the refresh stops halfway and the
    // reset starts in the meantime.
    const blocker = await db.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT 1 FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE", [
        createHash("sha256").update(refreshToken).digest("hex"),
      ]);
      const refreshing = auth.refresh(refreshToken);
      await untilWaiting(1);
      const resetting = passwordReset.reset({ token: resetToken, password: NEW_PASSWORD });
      await untilWaiting(2);
      await blocker.query("COMMIT");
      await Promise.all([refreshing, resetting]);
    } finally {
      blocker.release();
    }

    expect(await liveSessions()).toBe(0);
  });

  it("a login with the old password: it gets no session", async () => {
    const { user, password } = await createUser();
    const resetToken = await resetTokenFor(user.id);
    // The reset finishes just after the old password was found to be right.
    const auth = authWith({
      hash: bcrypt.hash,
      async compare(plain: string | Buffer, hash: string) {
        const matches = await bcrypt.compare(plain, hash);
        await passwordReset.reset({ token: resetToken, password: NEW_PASSWORD });
        return matches;
      },
    });

    await expect(auth.logIn({ email: user.email, password })).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });

    expect(await liveSessions()).toBe(0);
  });
});
