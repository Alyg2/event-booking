import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError } from "../errors.js";

// Idempotency keys for POST /v1/events/:id/bookings (issue 013, PRD
// "Booking correctness"). The client sends a key it made up (the web app: a
// UUID per click). Sending the same request with the same key again (a
// retry after a timeout) must not book twice: the server answers with the
// response it stored the first time.

// Same limit as the CHECK on idempotency_keys.key. Enough for a UUID (36)
// with room for any client's own scheme; small enough that nobody can
// store kilobytes per request.
export const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

// Visible ASCII only (! to ~): no spaces, control characters or non-ASCII.
// Keeps keys easy to log, compare and type in curl, with no Unicode
// look-alikes that are different keys but appear identical.
const keySchema = z
  .string()
  .max(MAX_IDEMPOTENCY_KEY_LENGTH, `Must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`)
  .regex(/^[\x21-\x7E]+$/, "Must be visible ASCII characters only (no spaces)");

// The header value, checked. Missing or empty is its own error code, because
// it's the one a client is most likely to hit (and the PRD names it).
// Malformed is the usual 400 VALIDATION_FAILED. The message never echoes
// the value back.
export function parseIdempotencyKey(header: string | undefined): string {
  if (header === undefined || header === "") {
    throw new AppError(400, "IDEMPOTENCY_KEY_REQUIRED", "The Idempotency-Key header is required");
  }
  const result = keySchema.safeParse(header);
  if (!result.success) {
    throw new AppError(400, "VALIDATION_FAILED", `Idempotency-Key: ${result.error.issues.map((i) => i.message).join("; ")}`);
  }
  return result.data;
}

// A fingerprint of "what was asked": SHA-256 of the method, the path (which
// holds the event id) and the body. A repeat with the same key but a
// different fingerprint is a client bug (one key reused for two different
// requests): 422 IDEMPOTENCY_KEY_REUSED, never the other request's answer.
//
// `body` must be the zod-PARSED body, not the raw one: zod builds its output
// with the schema's keys in the schema's order, so {"a":1,"b":2} and
// {"b":2,"a":1} hash the same. Today the body is always {} (booking takes
// no fields), but this keeps the rule right if a field is ever added.
export function bookingFingerprint(eventId: number, body: Record<string, unknown>): string {
  const canonical = `POST /v1/events/${eventId}/bookings\n${JSON.stringify(body)}`;
  return createHash("sha256").update(canonical).digest("hex");
}
