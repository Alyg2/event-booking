import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { hashRefreshToken, newRefreshToken, REFRESH_TOKEN_TTL_SECONDS } from "./refresh-tokens.js";

describe("refresh tokens", () => {
  it("last 7 days", () => {
    expect(REFRESH_TOKEN_TTL_SECONDS).toBe(7 * 24 * 60 * 60);
  });

  it("are 256 random bits, base64url encoded, different every time", () => {
    const a = newRefreshToken();
    const b = newRefreshToken();

    // 32 bytes = 43 base64url characters (no padding).
    expect(a.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(a.token, "base64url")).toHaveLength(32);
    expect(a.token).not.toBe(b.token);
  });

  it("come with their SHA-256 hash (hex), which is what the database stores", () => {
    const { token, hash } = newRefreshToken();

    expect(hash).toBe(createHash("sha256").update(token).digest("hex"));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashRefreshToken(token)).toBe(hash);
  });
});
