import { describe, expect, it } from "vitest";
import { loginSchema, signupSchema } from "./schemas.js";

const valid = { email: "aly@example.com", password: "correct horse", displayName: "Aly" };

describe("signupSchema", () => {
  it("trims and lowercases the email and trims the display name", () => {
    const parsed = signupSchema.parse({ ...valid, email: "  Aly@Example.COM ", displayName: "  Aly G  " });

    expect(parsed).toEqual({ email: "aly@example.com", password: "correct horse", displayName: "Aly G" });
  });

  it("rejects an invalid email", () => {
    expect(signupSchema.safeParse({ ...valid, email: "not-an-email" }).success).toBe(false);
  });

  it("requires a password of at least 8 characters", () => {
    expect(signupSchema.safeParse({ ...valid, password: "1234567" }).success).toBe(false);
    expect(signupSchema.safeParse({ ...valid, password: "tr7 kqzw" }).success).toBe(true);
  });

  it("rejects the most common passwords, whatever their case, and says why", () => {
    for (const password of ["12345678", "password123", "PassWord123", "qwertyuiop", "iloveyou"]) {
      const result = signupSchema.safeParse({ ...valid, password });
      expect(result.success, password).toBe(false);
      expect(result.error?.issues[0]?.message, password).toMatch(/less common/);
    }
  });

  it("has no composition rules: a plain phrase is fine, even one containing a common password", () => {
    expect(signupSchema.safeParse({ ...valid, password: "my password is long" }).success).toBe(true);
  });

  it("only blocks common passwords at sign-up, so an existing account can still log in", () => {
    expect(loginSchema.safeParse({ email: "a@example.com", password: "password123" }).success).toBe(true);
  });

  it("rejects passwords over 72 bytes, because bcrypt would silently ignore the rest", () => {
    expect(signupSchema.safeParse({ ...valid, password: "a".repeat(72) }).success).toBe(true);
    expect(signupSchema.safeParse({ ...valid, password: "a".repeat(73) }).success).toBe(false);
    // 24 characters but 96 bytes: "é" is 2 bytes in UTF-8, "😀" is 4.
    expect(signupSchema.safeParse({ ...valid, password: "😀".repeat(24) }).success).toBe(false);
  });

  it("requires a display name of 1 to 50 characters after trimming", () => {
    expect(signupSchema.safeParse({ ...valid, displayName: "   " }).success).toBe(false);
    expect(signupSchema.safeParse({ ...valid, displayName: "a".repeat(50) }).success).toBe(true);
    expect(signupSchema.safeParse({ ...valid, displayName: "a".repeat(51) }).success).toBe(false);
  });

  it("rejects missing fields and wrong types", () => {
    expect(signupSchema.safeParse({}).success).toBe(false);
    expect(signupSchema.safeParse({ ...valid, password: 12345678 }).success).toBe(false);
  });
});

describe("loginSchema", () => {
  it("trims and lowercases the email but does not check its format", () => {
    // Any string is allowed: an unknown or odd email is simply
    // INVALID_CREDENTIALS, like every other failed login.
    expect(loginSchema.parse({ email: " Aly@Example.com ", password: "x" })).toEqual({
      email: "aly@example.com",
      password: "x",
    });
  });

  it("requires both fields and caps the password at 72 bytes", () => {
    expect(loginSchema.safeParse({ email: "aly@example.com", password: "" }).success).toBe(false);
    expect(loginSchema.safeParse({ email: "", password: "x" }).success).toBe(false);
    expect(loginSchema.safeParse({ email: "aly@example.com", password: "a".repeat(73) }).success).toBe(false);
  });
});
