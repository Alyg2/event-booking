import bcrypt from "bcrypt";
import type pg from "pg";
import { AppError } from "../errors.js";
import type { ListCache } from "../list-cache.js";
import type { LiveUpdate } from "../live.js";
import { withTransaction } from "../transaction.js";
import { eraseAccount } from "./erase-account.js";
import { unauthenticated } from "./middleware.js";
import { hashRefreshToken } from "./refresh-tokens.js";
import type { ChangeNameInput, ChangePasswordInput, DeleteAccountInput } from "./schemas.js";
import { toUser, USER_COLUMNS, type PasswordHasher, type User, type UserRow } from "./service.js";

// What you can do to your own account (issue 029).
export type AccountService = {
  changeName(userId: number, input: ChangeNameInput): Promise<User>;
  // Sets a new password and ends every session except the one this refresh
  // token belongs to. Throws AppError 403 WRONG_PASSWORD.
  changePassword(userId: number, input: ChangePasswordInput, refreshToken: string | undefined): Promise<void>;
  // Cancels the user's upcoming events and bookings and erases who they were.
  // Throws AppError 403 WRONG_PASSWORD.
  deleteAccount(userId: number, input: DeleteAccountInput): Promise<void>;
};

type AccountDeps = {
  db: pg.Pool;
  listCache: ListCache;
  // Announce a committed change (live.ts). Never throws.
  publish: (update: LiveUpdate) => Promise<void>;
  // Tells the outbox worker that emails were committed. Returns at once.
  wakeEmailOutbox: () => void;
  bcryptCost: number;
  hasher?: PasswordHasher;
};

// 403, not 401: the login is fine. The web app takes a 401 as "your session
// is over".
const wrongPassword = () => new AppError(403, "WRONG_PASSWORD", "That isn't your current password");

export function createAccountService({
  db,
  listCache,
  publish,
  wakeEmailOutbox,
  bcryptCost,
  hasher = bcrypt,
}: AccountDeps): AccountService {
  // Returns the hash that the password matched, for lockUser below. bcrypt
  // takes about 60 ms, too long to hold locks for, so this runs before the
  // transaction.
  async function checkPassword(userId: number, password: string): Promise<string> {
    const { rows } = await db.query<{ password_hash: string }>(
      "SELECT password_hash FROM users WHERE id = $1 AND deleted_at IS NULL",
      [userId],
    );
    const row = rows[0];
    if (!row) throw unauthenticated();
    if (!(await hasher.compare(password, row.password_hash))) throw wrongPassword();
    return row.password_hash;
  }

  // Locks the user's row until the transaction ends, if the password that
  // checkPassword found right is still the current one: it may have been
  // changed or reset while bcrypt was busy.
  //
  // Everything that takes FOR SHARE on this row now waits for us (login,
  // refresh, booking, creating an event). FOR NO KEY UPDATE rather than FOR
  // UPDATE: it lets through the weak lock Postgres itself takes when a new row
  // points at this user. deleteAccount depends on that.
  async function lockUser(client: pg.PoolClient, userId: number, checkedHash: string): Promise<void> {
    const { rows } = await client.query<{ password_hash: string }>(
      "SELECT password_hash FROM users WHERE id = $1 AND deleted_at IS NULL FOR NO KEY UPDATE",
      [userId],
    );
    const row = rows[0];
    if (!row) throw unauthenticated();
    if (row.password_hash !== checkedHash) throw wrongPassword();
  }

  return {
    async changeName(userId, { displayName }) {
      const { rows } = await db.query<UserRow>(
        `UPDATE users SET display_name = $2 WHERE id = $1 AND deleted_at IS NULL RETURNING ${USER_COLUMNS}`,
        [userId, displayName],
      );
      const row = rows[0];
      if (!row) throw unauthenticated();
      // The cached event lists hold organizer names.
      await listCache.invalidate();
      return toUser(row);
    },

    async changePassword(userId, { currentPassword, newPassword }, refreshToken) {
      const checkedHash = await checkPassword(userId, currentPassword);
      const newHash = await hasher.hash(newPassword, bcryptCost);

      await withTransaction(db, async (client) => {
        // Logins and refreshes in progress finish first, so the UPDATE of the
        // tokens below sees the ones they make (as in a password reset).
        await lockUser(client, userId, checkedHash);
        await client.query("UPDATE users SET password_hash = $2 WHERE id = $1", [userId, newHash]);

        // A session is a family of refresh tokens: all those that descend from
        // one login. End every family but this one. A token that was just
        // 'rotated' would still buy an access token for 10 seconds (the grace
        // window in service.ts), so in the other families it ends too; in this
        // one it stays, for a second tab that is refreshing right now.
        // Without a (known) cookie the subquery is NULL. IS DISTINCT FROM NULL
        // is true for every family, so then all of them end.
        await client.query(
          `UPDATE refresh_tokens SET revoked_at = now(), revoked_reason = 'password_changed'
           WHERE user_id = $1 AND (revoked_at IS NULL OR revoked_reason = 'rotated')
             AND family_id IS DISTINCT FROM
                 (SELECT family_id FROM refresh_tokens WHERE token_hash = $2 AND user_id = $1)`,
          [userId, refreshToken === undefined ? null : hashRefreshToken(refreshToken)],
        );
      });
    },

    async deleteAccount(userId, { password }) {
      const checkedHash = await checkPassword(userId, password);

      // One transaction: all of it, or none. The locks go in this order, so
      // that nothing else that runs at the same time can deadlock with us:
      //
      // 1. The tokens from emails. A password reset locks its token and then
      //    the user, so we do too.
      // 2. The user, so nothing new can appear: login, refresh, booking and
      //    creating an event all lock this row FOR SHARE first (active-user.ts),
      //    wait for us, and then find no active user. The weak lock that
      //    queueing an email to this user takes still gets through. It has to:
      //    an organizer cancelling an event holds that event, which we want
      //    next, while they queue the email.
      // 3. The events, by id (erase-account.ts).
      // 4. The user again. Changing a unique column (email) needs the
      //    strongest lock, which waits for the weak ones too. Last, so we are
      //    not holding up anyone we could be waiting for.
      const changedEvents = await withTransaction(db, async (client) => {
        await client.query("DELETE FROM email_tokens WHERE user_id = $1", [userId]);
        await lockUser(client, userId, checkedHash);
        return eraseAccount(client, userId);
      });

      // AFTER COMMIT, as when an event is cancelled (events/service.ts).
      wakeEmailOutbox();
      await listCache.invalidate();
      for (const update of changedEvents) void publish(update);
    },
  };
}
