import type pg from "pg";
import { unauthenticated } from "./middleware.js";

// Call it first in a transaction that creates something for this user (a
// booking, an event). 401 if they have deleted their account: their access
// token can still be valid for up to 15 minutes.
//
// FOR SHARE keeps the row as it is until we commit. So deleting the account
// (account.ts) either came first, and then we find nobody here, or it waits
// for us and then sees what we created. It can be shared: one user's requests
// don't wait for each other, and other users have other rows.
//
// First, because whatever the transaction inserts for this user makes Postgres
// lock the same row, weakly. Asking for the stronger lock only after that,
// while a deletion is already waiting, would be a deadlock.
export async function lockActiveUser(client: pg.PoolClient, userId: number): Promise<void> {
  const { rowCount } = await client.query("SELECT 1 FROM users WHERE id = $1 AND deleted_at IS NULL FOR SHARE", [
    userId,
  ]);
  if (rowCount === 0) throw unauthenticated();
}
