import type { z } from "zod";
import { AppError } from "./errors.js";

// Check a request body, query or params against a zod schema. Returns the
// parsed (typed, trimmed, defaulted) value, or throws 400 VALIDATION_FAILED.
// Called inside handlers rather than as middleware, because Express 5's
// req.query is read-only and the parsed value is what the handler needs.
//
// The message names the fields and what's wrong, e.g.
// "email: Invalid email address; password: Too small", and never includes
// the submitted values (one of them could be a password).
export function parse<Schema extends z.ZodType>(schema: Schema, input: unknown): z.infer<Schema> {
  const result = schema.safeParse(input);
  if (result.success) return result.data;

  const problems = result.error.issues.map((issue) =>
    issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message,
  );
  throw new AppError(400, "VALIDATION_FAILED", problems.join("; "));
}
