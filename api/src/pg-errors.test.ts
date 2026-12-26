import { describe, expect, it } from "vitest";
import { isCheckViolation, isUniqueViolation } from "./pg-errors.js";

// What pg throws: an Error carrying Postgres's SQLSTATE code and, for
// constraint errors, the constraint's name.
function pgError(code: string, constraint?: string): Error {
  return Object.assign(new Error("duplicate key value violates unique constraint"), { code, constraint });
}

describe("isUniqueViolation", () => {
  it("recognises 23505 on the named constraint", () => {
    expect(isUniqueViolation(pgError("23505", "users_email_key"), "users_email_key")).toBe(true);
  });

  it("ignores a unique violation on another constraint", () => {
    expect(isUniqueViolation(pgError("23505", "bookings_one_active"), "users_email_key")).toBe(false);
  });

  it("ignores other Postgres errors and things that aren't errors", () => {
    expect(isUniqueViolation(pgError("23514", "users_email_key"), "users_email_key")).toBe(false);
    expect(isUniqueViolation("23505", "users_email_key")).toBe(false);
    expect(isUniqueViolation(null, "users_email_key")).toBe(false);
  });
});

describe("isCheckViolation", () => {
  it("recognises 23514 on the named constraint", () => {
    expect(isCheckViolation(pgError("23514", "events_seats_booked_within_total"), "events_seats_booked_within_total")).toBe(
      true,
    );
  });

  it("ignores a check violation on another constraint, so it isn't mislabelled", () => {
    expect(isCheckViolation(pgError("23514", "events_total_seats_range"), "events_seats_booked_within_total")).toBe(false);
  });

  it("ignores other Postgres errors and things that aren't errors", () => {
    expect(isCheckViolation(pgError("23505", "events_seats_booked_within_total"), "events_seats_booked_within_total")).toBe(
      false,
    );
    expect(isCheckViolation(undefined, "events_seats_booked_within_total")).toBe(false);
  });
});
