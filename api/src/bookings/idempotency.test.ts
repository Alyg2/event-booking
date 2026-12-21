import { describe, expect, it } from "vitest";
import { AppError } from "../errors.js";
import { bookingFingerprint, MAX_IDEMPOTENCY_KEY_LENGTH, parseIdempotencyKey } from "./idempotency.js";

function errorOf(fn: () => unknown): AppError {
  try {
    fn();
  } catch (err) {
    if (err instanceof AppError) return err;
    throw err;
  }
  throw new Error("expected an AppError");
}

describe("parseIdempotencyKey", () => {
  it("accepts a UUID, as the web app sends, and returns it unchanged", () => {
    const key = "0b8e4f7c-3a2d-4c1e-9f6a-5d4b3c2a1f0e";

    expect(parseIdempotencyKey(key)).toBe(key);
  });

  it("accepts any visible ASCII up to the maximum length", () => {
    expect(parseIdempotencyKey("order_42:retry#1")).toBe("order_42:retry#1");
    expect(parseIdempotencyKey("k".repeat(MAX_IDEMPOTENCY_KEY_LENGTH))).toHaveLength(MAX_IDEMPOTENCY_KEY_LENGTH);
  });

  it("is 400 IDEMPOTENCY_KEY_REQUIRED when the header is missing or empty", () => {
    for (const header of [undefined, ""]) {
      expect(errorOf(() => parseIdempotencyKey(header))).toMatchObject({
        status: 400,
        code: "IDEMPOTENCY_KEY_REQUIRED",
      });
    }
  });

  it("is 400 VALIDATION_FAILED for a key that is too long or has spaces or non-ASCII characters", () => {
    for (const header of ["k".repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1), "two words", "clé"]) {
      const err = errorOf(() => parseIdempotencyKey(header));
      expect(err).toMatchObject({ status: 400, code: "VALIDATION_FAILED" });
      // The message names the header, never echoes the value.
      expect(err.message).toMatch(/^Idempotency-Key: /);
      expect(err.message).not.toContain(header);
    }
  });
});

describe("bookingFingerprint", () => {
  it("is a SHA-256 hex digest", () => {
    expect(bookingFingerprint(7, {})).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is the same for the same request every time", () => {
    expect(bookingFingerprint(7, {})).toBe(bookingFingerprint(7, {}));
  });

  it("differs when the event differs or the body differs", () => {
    const base = bookingFingerprint(7, {});

    expect(bookingFingerprint(8, {})).not.toBe(base);
    expect(bookingFingerprint(7, { seats: 2 })).not.toBe(base);
  });
});
