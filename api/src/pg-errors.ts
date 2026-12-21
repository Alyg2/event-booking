// Postgres reports errors with a five-character SQLSTATE code, which pg puts
// on the thrown error as `code`, plus the name of the constraint that fired.
// Checking both means we only turn the error we expect into a domain error
// (e.g. 409 EMAIL_TAKEN); any other database error stays a 500 bug.

const UNIQUE_VIOLATION = "23505";

function hasPgFields(err: unknown): err is { code?: unknown; constraint?: unknown } {
  return typeof err === "object" && err !== null;
}

export function isUniqueViolation(err: unknown, constraint: string): boolean {
  return hasPgFields(err) && err.code === UNIQUE_VIOLATION && err.constraint === constraint;
}
