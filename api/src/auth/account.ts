import type pg from "pg";
import type { ListCache } from "../list-cache.js";
import { unauthenticated } from "./middleware.js";
import type { ChangeNameInput } from "./schemas.js";
import { toUser, USER_COLUMNS, type User, type UserRow } from "./service.js";

// What you can do to your own account (issue 029).
export type AccountService = {
  changeName(userId: number, input: ChangeNameInput): Promise<User>;
};

type AccountDeps = {
  db: pg.Pool;
  listCache: ListCache;
};

export function createAccountService({ db, listCache }: AccountDeps): AccountService {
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
  };
}
