import { SignJWT, UnsecuredJWT } from "jose";
import { describe, expect, it } from "vitest";
import { ACCESS_TOKEN_TTL_SECONDS, signAccessToken, verifyAccessToken } from "./tokens.js";

const SECRET = "a-test-secret-that-is-at-least-32-characters";
const issuedAt = new Date("2026-12-21T10:00:00.000Z");
const later = (seconds: number) => new Date(issuedAt.getTime() + seconds * 1000);

describe("access tokens", () => {
  it("lasts 15 minutes", () => {
    expect(ACCESS_TOKEN_TTL_SECONDS).toBe(15 * 60);
  });

  it("round-trips the user id", async () => {
    const token = await signAccessToken(SECRET, 42, issuedAt);

    expect(await verifyAccessToken(SECRET, token, later(60))).toBe(42);
  });

  it("is an HS256 JWT whose only custom claim is the user id (sub)", async () => {
    const token = await signAccessToken(SECRET, 42, issuedAt);
    const decode = (part = "") => JSON.parse(Buffer.from(part, "base64url").toString());
    const [header, payload] = token.split(".").slice(0, 2).map(decode);

    expect(header).toEqual({ alg: "HS256", typ: "JWT" });
    expect(payload).toEqual({
      sub: "42",
      iat: issuedAt.getTime() / 1000,
      exp: issuedAt.getTime() / 1000 + 15 * 60,
    });
  });

  it("is still valid just before 15 minutes and rejected just after (injected clock)", async () => {
    const token = await signAccessToken(SECRET, 42, issuedAt);

    expect(await verifyAccessToken(SECRET, token, later(15 * 60 - 1))).toBe(42);
    expect(await verifyAccessToken(SECRET, token, later(15 * 60 + 1))).toBeNull();
  });

  it("rejects a token signed with another secret", async () => {
    const token = await signAccessToken("another-secret-that-is-at-least-32-chars!!", 42, issuedAt);

    expect(await verifyAccessToken(SECRET, token, later(60))).toBeNull();
  });

  it('rejects an unsigned token (alg "none")', async () => {
    const token = new UnsecuredJWT({}).setSubject("42").setIssuedAt(issuedAt).setExpirationTime(later(900)).encode();

    expect(await verifyAccessToken(SECRET, token, later(60))).toBeNull();
  });

  it("rejects a token signed with another HMAC algorithm, because HS256 is pinned", async () => {
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: "HS512" })
      .setSubject("42")
      .setIssuedAt(issuedAt)
      .setExpirationTime(later(900))
      .sign(new TextEncoder().encode(SECRET));

    expect(await verifyAccessToken(SECRET, token, later(60))).toBeNull();
  });

  it("rejects a tampered token", async () => {
    const token = await signAccessToken(SECRET, 42, issuedAt);
    const [header, , signature] = token.split(".");
    const forgedPayload = Buffer.from(JSON.stringify({ sub: "1", iat: 0, exp: 9999999999 })).toString("base64url");

    expect(await verifyAccessToken(SECRET, `${header}.${forgedPayload}.${signature}`, later(60))).toBeNull();
  });

  it("rejects garbage and a valid token whose subject is not a user id", async () => {
    const odd = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("not-a-number")
      .setIssuedAt(issuedAt)
      .setExpirationTime(later(900))
      .sign(new TextEncoder().encode(SECRET));

    expect(await verifyAccessToken(SECRET, "not.a.jwt", later(60))).toBeNull();
    expect(await verifyAccessToken(SECRET, odd, later(60))).toBeNull();
  });
});
