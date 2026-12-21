import bcrypt from "bcrypt";
import type pg from "pg";
import { AppError } from "../errors.js";
import { isUniqueViolation } from "../pg-errors.js";
import type { LoginInput, SignupInput } from "./schemas.js";
import { signAccessToken, verifyAccessToken } from "./tokens.js";

// What clients see. Never includes password_hash.
export type User = {
  id: number;
  email: string;
  displayName: string;
  createdAt: string; // ISO 8601, UTC
};

export type UserRow = {
  id: number;
  email: string;
  display_name: string;
  created_at: Date;
};

// The columns behind User. Every query that returns a user selects exactly
// these, so password_hash can't leak into a response by accident.
export const USER_COLUMNS = "id, email, display_name, created_at";

export function toUser(row: UserRow): User {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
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

export type AuthResult = { user: User; accessToken: string };

export type AuthService = {
  signUp(input: SignupInput): Promise<AuthResult>;
  logIn(input: LoginInput): Promise<AuthResult>;
  // The user id inside a valid, unexpired token, or null.
  verifyAccessToken(token: string): Promise<number | null>;
  getUser(id: number): Promise<User | null>;
};

const invalidCredentials = () => new AppError(401, "INVALID_CREDENTIALS", "Email or password is incorrect");

// Sign up, log in, and check access tokens. Input is already validated
// (see schemas.ts). Refresh tokens and logout arrive in issue 006.
export function createAuthService({ db, jwtSecret, bcryptCost, now, hasher = bcrypt }: AuthDeps): AuthService {
  // A real bcrypt hash, at the same cost as real ones, of a password nobody
  // uses. Login compares against it when the email is unknown, so "no such
  // user" takes as long as "wrong password" and response times don't reveal
  // which emails have accounts. Made once, when the service is created.
  const dummyHash = hasher.hash("dummy password that matches no account", bcryptCost);

  async function issue(row: UserRow): Promise<AuthResult> {
    return { user: toUser(row), accessToken: await signAccessToken(jwtSecret, row.id, now()) };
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
        return await issue(row);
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
        `SELECT ${USER_COLUMNS}, password_hash FROM users WHERE email = $1`,
        [email],
      );
      const row = rows[0];

      // Always run exactly one compare, so both failure paths do the same work.
      const matches = await hasher.compare(password, row?.password_hash ?? (await dummyHash));
      if (!row || !matches) throw invalidCredentials();

      return issue(row);
    },

    verifyAccessToken(token) {
      return verifyAccessToken(jwtSecret, token, now());
    },

    async getUser(id) {
      const { rows } = await db.query<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE id = $1`, [id]);
      return rows[0] ? toUser(rows[0]) : null;
    },
  };
}
