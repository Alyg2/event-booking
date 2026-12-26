// Postgres reports errors with a five-character SQLSTATE code, which pg puts
// on the thrown error as `code`, plus the name of the constraint that fired.
// Checking both means we only turn the error we expect into a domain error
// (e.g. 409 EMAIL_TAKEN); any other database error stays a 500 bug.

const UNIQUE_VIOLATION = "23505";
const CHECK_VIOLATION = "23514";

function hasPgFields(err: unknown): err is { code?: unknown; constraint?: unknown } {
  return typeof err === "object" && err !== null;
}

export function isUniqueViolation(err: unknown, constraint: string): boolean {
  return hasPgFields(err) && err.code === UNIQUE_VIOLATION && err.constraint === constraint;
}

// A CHECK constraint refused the row, e.g. events_seats_booked_within_total
// when an edit lowers total_seats below seats_booked. Keyed on the name so
// another CHECK on the same table (say, the seat range) is never mislabelled.
export function isCheckViolation(err: unknown, constraint: string): boolean {
  return hasPgFields(err) && err.code === CHECK_VIOLATION && err.constraint === constraint;
}
