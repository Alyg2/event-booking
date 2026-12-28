import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useTestApp } from "../testing/app.js";
import { createEmailToken, redeemEmailToken } from "./email-tokens.js";

const { db, createUser } = useTestApp();

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const MINUTES_30 = 30 * 60;

async function userWithToken() {
  const { user } = await createUser();
  const token = await createEmailToken(db, { userId: user.id, purpose: "password_reset", ttlSeconds: MINUTES_30 });
  return { userId: user.id, token };
}

describe("email tokens", () => {
  it("are 256 random bits, stored only as a SHA-256 hash, and expire", async () => {
    const { userId, token } = await userWithToken();

    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const { rows } = await db.query(
      "SELECT user_id, purpose, token_hash, used_at, (expires_at - created_at)::text AS lifetime FROM email_tokens",
    );
    expect(rows).toEqual([
      { user_id: userId, purpose: "password_reset", token_hash: sha256(token), used_at: null, lifetime: "00:30:00" },
    ]);
  });

  it("can be redeemed once, and say whose they are", async () => {
    const { userId, token } = await userWithToken();

    expect(await redeemEmailToken(db, token, "password_reset")).toBe(userId);
    expect(await redeemEmailToken(db, token, "password_reset")).toBeNull();
  });

  it("can't be redeemed when unknown or expired", async () => {
    const { token } = await userWithToken();
    expect(await redeemEmailToken(db, "not-a-token-we-issued", "password_reset")).toBeNull();

    await db.query("UPDATE email_tokens SET expires_at = now() - interval '1 second'");
    expect(await redeemEmailToken(db, token, "password_reset")).toBeNull();
  });

  it("only work for the purpose they were made for", async () => {
    const { userId, token } = await userWithToken();

    expect(await redeemEmailToken(db, token, "email_verification")).toBeNull();
    // ...and trying didn't use it up.
    expect(await redeemEmailToken(db, token, "password_reset")).toBe(userId);
  });

  it("replace the user's older token for the same purpose, and nothing else", async () => {
    const { userId, token: older } = await userWithToken();
    const other = await userWithToken();
    const verification = await createEmailToken(db, { userId, purpose: "email_verification", ttlSeconds: 60 });

    const newer = await createEmailToken(db, { userId, purpose: "password_reset", ttlSeconds: MINUTES_30 });

    expect(await redeemEmailToken(db, older, "password_reset")).toBeNull();
    expect(await redeemEmailToken(db, newer, "password_reset")).toBe(userId);
    expect(await redeemEmailToken(db, verification, "email_verification")).toBe(userId);
    expect(await redeemEmailToken(db, other.token, "password_reset")).toBe(other.userId);
  });

  it("can be asked for again after one was used", async () => {
    const { userId, token } = await userWithToken();
    await redeemEmailToken(db, token, "password_reset");

    const next = await createEmailToken(db, { userId, purpose: "password_reset", ttlSeconds: MINUTES_30 });

    expect(await redeemEmailToken(db, next, "password_reset")).toBe(userId);
  });

  it("leave only one that works when several are made at the same moment", async () => {
    const { user } = await createUser();

    const tokens = await Promise.all(
      Array.from({ length: 5 }, () =>
        createEmailToken(db, { userId: user.id, purpose: "password_reset", ttlSeconds: MINUTES_30 }),
      ),
    );

    const redeemed = [];
    for (const token of tokens) redeemed.push(await redeemEmailToken(db, token, "password_reset"));
    expect(redeemed.filter((id) => id !== null)).toEqual([user.id]);
  });

  it("are deleted with their user", async () => {
    const { userId } = await userWithToken();

    await db.query("DELETE FROM users WHERE id = $1", [userId]);

    expect((await db.query("SELECT 1 FROM email_tokens")).rowCount).toBe(0);
  });
});
