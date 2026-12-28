import bcrypt from "bcrypt";
import type pg from "pg";
import { DEMO_ATTENDEE } from "../demo-account.js";
import { AppError } from "../errors.js";
import { isUniqueViolation } from "../pg-errors.js";
import { withTransaction } from "../transaction.js";
import { hashRefreshToken, newRefreshToken, REFRESH_TOKEN_TTL_SECONDS } from "./refresh-tokens.js";
import type { LoginInput, SignupInput } from "./schemas.js";
import { signAccessToken, verifyAccessToken } from "./tokens.js";

// What clients see. Never includes password_hash.
export type User = {
  id: number;
  email: string;
  displayName: string;
  // Has confirmed their email address (email-verification.ts).
  emailVerified: boolean;
  // The published demo account, which can't be changed (demo-account.ts).
  isDemo: boolean;
  createdAt: string; // ISO 8601, UTC
};

export type UserRow = {
  id: number;
  email: string;
  display_name: string;
  email_verified_at: Date | null;
  created_at: Date;
};

// The columns behind User. Every query that returns a user selects exactly
// these, so password_hash can't leak into a response by accident.
export const USER_COLUMNS = "id, email, display_name, email_verified_at, created_at";

export function toUser(row: UserRow): User {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    emailVerified: row.email_verified_at !== null,
    isDemo: row.email === DEMO_ATTENDEE.email,
    createdAt: row.created_at.toISOString(),
  };
}

// bcrypt behind a small interface, so a test can watch which hashes are compared.
export type PasswordHasher = {
  hash(password: string, cost: number): Promise<string>;
  compare(password: string, hash: string): Promise<boolean>;
};

type AuthDeps = {
  db: pg.Pool;
  jwtSecret: string;
  // bcrypt cost factor: each +1 doubles the work. 10 in production, 4 in tests.
  bcryptCost: number;
  // The clock for token expiry. Tests pass their own to check expiry without waiting.
  now: () => Date;
  hasher?: PasswordHasher;
};

// refreshToken goes in the HttpOnly cookie, never in the JSON body.
export type AuthResult = { user: User; accessToken: string; refreshToken: string };

// refreshToken is null when the request hit the grace window: the caller
// gets a fresh access token but keeps the cookie it already has.
export type RefreshResult = { accessToken: string; refreshToken: string | null };

// How long a token revoked by rotation still buys an access token. Covers two
// tabs (or a retried request) sending the same cookie at about the same time.
export const REFRESH_GRACE_SECONDS = 10;

export type AuthService = {
  signUp(input: SignupInput): Promise<AuthResult>;
  logIn(input: LoginInput): Promise<AuthResult>;
  // The user id inside a valid, unexpired token, or null.
  verifyAccessToken(token: string): Promise<number | null>;
  // null also for someone who deleted their account: their access token can
  // still be valid for up to 15 minutes.
  getUser(id: number): Promise<User | null>;
  // Rotate a refresh token. null = 401 (missing, unknown, expired, or reused
  // after the grace window, in which case its whole family is now revoked).
  refresh(token: string | undefined): Promise<RefreshResult | null>;
  // Revoke a refresh token. Does nothing for a missing or unknown one.
  logOut(token: string | undefined): Promise<void>;
};

type Queryable = Pick<pg.Pool, "query">;

const invalidCredentials = () => new AppError(401, "INVALID_CREDENTIALS", "Email or password is incorrect");

// Sign up, log in, refresh, log out, and check access tokens. Input is
// already validated (see schemas.ts).
export function createAuthService({ db, jwtSecret, bcryptCost, now, hasher = bcrypt }: AuthDeps): AuthService {
  // A real bcrypt hash, at the same cost as real ones, of a password nobody
  // uses. Login compares against it when the email is unknown, so "no such
  // user" takes as long as "wrong password" and response times don't reveal
  // which emails have accounts. Made once, when the service is created.
  const dummyHash = hasher.hash("dummy password that matches no account", bcryptCost);

  // Store a new refresh token (its hash only) and return the token itself.
  // No familyId = a fresh login, so a new family. Expiry uses the database
  // clock, like every other refresh-token time check.
  async function storeRefreshToken(client: Queryable, userId: number, familyId?: string): Promise<string> {
    const { token, hash } = newRefreshToken();
    await client.query(
      `INSERT INTO refresh_tokens (user_id, family_id, token_hash, expires_at)
       VALUES ($1, COALESCE($2::uuid, gen_random_uuid()), $3, now() + make_interval(secs => $4))`,
      [userId, familyId ?? null, hash, REFRESH_TOKEN_TTL_SECONDS],
    );
    return token;
  }

  async function issue(client: Queryable, row: UserRow): Promise<AuthResult> {
    return {
      user: toUser(row),
      accessToken: await signAccessToken(jwtSecret, row.id, now()),
      refreshToken: await storeRefreshToken(client, row.id),
    };
  }

  return {
    async signUp({ email, password, displayName }) {
      const passwordHash = await hasher.hash(password, bcryptCost);
      try {
        const { rows } = await db.query<UserRow>(
          `INSERT INTO users (email, password_hash, display_name) VALUES ($1, $2, $3) RETURNING ${USER_COLUMNS}`,
          [email, passwordHash, displayName],
        );
        const row = rows[0];
        if (!row) throw new Error("INSERT ... RETURNING returned no row");
        return await issue(db, row);
      } catch (err) {
        // Let the unique constraint decide, rather than checking first: a
        // "SELECT then INSERT" would let two signups with one email race.
        if (isUniqueViolation(err, "users_email_key")) {
          throw new AppError(409, "EMAIL_TAKEN", "An account with this email already exists");
        }
        throw err;
      }
    },

    async logIn({ email, password }) {
      const { rows } = await db.query<UserRow & { password_hash: string }>(
        `SELECT ${USER_COLUMNS}, password_hash FROM users WHERE email = $1 AND deleted_at IS NULL`,
        [email],
      );
      const row = rows[0];

      // Always run exactly one compare, so both failure paths do the same work.
      const matches = await hasher.compare(password, row?.password_hash ?? (await dummyHash));
      if (!row || !matches) throw invalidCredentials();

      // The password may have been reset while bcrypt was busy, and that reset
      // must not miss this session. FOR SHARE locks the user's row until we
      // commit: a reset (which updates that row) either came first, and then
      // the hash is no longer the one we checked, or waits for us and ends
      // the session we are about to create.
      return withTransaction(db, async (client) => {
        const unchanged = await client.query("SELECT 1 FROM users WHERE id = $1 AND password_hash = $2 FOR SHARE", [
          row.id,
          row.password_hash,
        ]);
        if (unchanged.rowCount === 0) throw invalidCredentials();
        return issue(client, row);
      });
    },

    verifyAccessToken(token) {
      return verifyAccessToken(jwtSecret, token, now());
    },

    async getUser(id) {
      const { rows } = await db.query<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE id = $1 AND deleted_at IS NULL`, [
        id,
      ]);
      return rows[0] ? toUser(rows[0]) : null;
    },

    async refresh(token) {
      if (!token) return null;
      const hash = hashRefreshToken(token);

      const outcome = await withTransaction(db, async (client) => {
        // Take turns with a password reset, for the same reason as in logIn:
        // otherwise it could miss the new token we are about to insert. Two
        // refreshes don't wait for each other here: FOR SHARE can be shared.
        await client.query(
          "SELECT 1 FROM users WHERE id = (SELECT user_id FROM refresh_tokens WHERE token_hash = $1) FOR SHARE",
          [hash],
        );

        // The happy path: revoke the token only if it is still live. This one
        // statement is the check *and* the change, so two requests with the
        // same token can't both pass: Postgres locks the row, the second
        // UPDATE waits, then re-checks "revoked_at IS NULL", finds it false,
        // and updates nothing.
        const rotated = await client.query<{ user_id: number; family_id: string }>(
          `UPDATE refresh_tokens SET revoked_at = now(), revoked_reason = 'rotated'
           WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()
           RETURNING user_id, family_id`,
          [hash],
        );
        const live = rotated.rows[0];
        if (live) {
          const refreshToken = await storeRefreshToken(client, live.user_id, live.family_id);
          return { userId: live.user_id, refreshToken };
        }

        // Nothing rotated. Find out why, using the database clock for time.
        const { rows } = await client.query<{
          user_id: number;
          family_id: string;
          expired: boolean;
          in_grace: boolean;
        }>(
          `SELECT user_id, family_id, expires_at <= now() AS expired,
                  revoked_reason = 'rotated' AND revoked_at > now() - make_interval(secs => $2) AS in_grace
           FROM refresh_tokens WHERE token_hash = $1`,
          [hash, REFRESH_GRACE_SECONDS],
        );
        const known = rows[0];
        // Unknown or expired: just no.
        if (!known || known.expired) return null;
        // Just rotated by a request racing this one: an access token, but no
        // new refresh token (the other request already made one).
        if (known.in_grace) return { userId: known.user_id, refreshToken: null };

        // A revoked token came back after the window. Either the user or a
        // thief holds a copy that should be dead, and we can't tell which,
        // so end the session for both: revoke every live token in the family.
        await client.query(
          `UPDATE refresh_tokens SET revoked_at = now(), revoked_reason = 'reuse_detected'
           WHERE family_id = $1 AND revoked_at IS NULL`,
          [known.family_id],
        );
        return null;
      });

      if (!outcome) return null;
      return {
        accessToken: await signAccessToken(jwtSecret, outcome.userId, now()),
        refreshToken: outcome.refreshToken,
      };
    },

    async logOut(token) {
      if (!token) return;
      await db.query(
        `UPDATE refresh_tokens SET revoked_at = now(), revoked_reason = 'logout'
         WHERE token_hash = $1 AND revoked_at IS NULL`,
        [hashRefreshToken(token)],
      );
    },
  };
}
