import bcrypt from "bcrypt";
import { Redis } from "ioredis";
import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { AppError } from "../errors.js";
import { TEST_DATABASE_URL, TEST_REDIS_URL } from "../testing/config.js";
import { resetData } from "../testing/reset.js";
import { createAuthService, type PasswordHasher } from "./service.js";

const SECRET = "a-test-secret-that-is-at-least-32-characters";
const db = new pg.Pool({ connectionString: TEST_DATABASE_URL });
const redis = new Redis(TEST_REDIS_URL);
const now = () => new Date("2026-12-21T10:00:00.000Z");

beforeEach(async () => {
  await resetData(db, redis);
});

afterAll(async () => {
  await db.end();
  redis.disconnect();
});

// The real bcrypt, with every compare call recorded.
function spyingHasher() {
  const compares: { password: string; hash: string }[] = [];
  const hasher: PasswordHasher = {
    hash: (password, cost) => bcrypt.hash(password, cost),
    compare: (password, hash) => {
      compares.push({ password, hash });
      return bcrypt.compare(password, hash);
    },
  };
  return { hasher, compares };
}

async function rejection(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof AppError) return err;
    throw err;
  }
  throw new Error("expected the promise to reject");
}

const signup = { email: "aly@example.com", password: "correct horse", displayName: "Aly" };

describe("auth service", () => {
  it("stores a bcrypt hash with the configured cost, never the password", async () => {
    const auth = createAuthService({ db, jwtSecret: SECRET, bcryptCost: 4, now });

    await auth.signUp(signup);

    const { rows } = await db.query<{ password_hash: string }>("SELECT password_hash FROM users");
    expect(rows[0]?.password_hash).toMatch(/^\$2b\$04\$/);
    expect(rows[0]?.password_hash).not.toContain("correct horse");
  });

  it("issues an access token for the new user that it can verify", async () => {
    const auth = createAuthService({ db, jwtSecret: SECRET, bcryptCost: 4, now });

    const { user, accessToken } = await auth.signUp(signup);

    expect(await auth.verifyAccessToken(accessToken)).toBe(user.id);
  });

  it("runs bcrypt.compare against a dummy hash of the same cost when the email is unknown", async () => {
    const { hasher, compares } = spyingHasher();
    const auth = createAuthService({ db, jwtSecret: SECRET, bcryptCost: 4, now, hasher });

    const err = await rejection(auth.logIn({ email: "nobody@example.com", password: "whatever1" }));

    expect(err).toMatchObject({ status: 401, code: "INVALID_CREDENTIALS" });
    // Same work as a real login: one compare, against a hash with the same
    // cost factor as real ones, so both paths take about the same time.
    expect(compares).toHaveLength(1);
    expect(compares[0]?.password).toBe("whatever1");
    expect(compares[0]?.hash).toMatch(/^\$2b\$04\$/);
  });

  it("compares against the user's real hash when the email exists", async () => {
    const { hasher, compares } = spyingHasher();
    const auth = createAuthService({ db, jwtSecret: SECRET, bcryptCost: 4, now, hasher });
    await auth.signUp(signup);
    const { rows } = await db.query<{ password_hash: string }>("SELECT password_hash FROM users");

    const err = await rejection(auth.logIn({ email: signup.email, password: "wrong password" }));

    expect(err).toMatchObject({ status: 401, code: "INVALID_CREDENTIALS" });
    expect(compares).toEqual([{ password: "wrong password", hash: rows[0]?.password_hash }]);
  });

  it("gives unknown email and wrong password the exact same error", async () => {
    const auth = createAuthService({ db, jwtSecret: SECRET, bcryptCost: 4, now });
    await auth.signUp(signup);

    const unknown = await rejection(auth.logIn({ email: "nobody@example.com", password: "correct horse" }));
    const wrong = await rejection(auth.logIn({ email: signup.email, password: "wrong password" }));

    expect({ status: unknown.status, code: unknown.code, message: unknown.message }).toEqual({
      status: wrong.status,
      code: wrong.code,
      message: wrong.message,
    });
  });

  it("checks token expiry with the injected clock", async () => {
    let current = new Date("2026-12-21T10:00:00.000Z");
    const auth = createAuthService({ db, jwtSecret: SECRET, bcryptCost: 4, now: () => current });
    const { user, accessToken } = await auth.signUp(signup);

    current = new Date("2026-12-21T10:14:59.000Z");
    expect(await auth.verifyAccessToken(accessToken)).toBe(user.id);

    current = new Date("2026-12-21T10:15:01.000Z");
    expect(await auth.verifyAccessToken(accessToken)).toBeNull();
  });
});
