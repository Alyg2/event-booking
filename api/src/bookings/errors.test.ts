import { describe, expect, it } from "vitest";
import { AppError } from "../errors.js";
import { mapBookingInsertError } from "./service.js";

// What pg throws for a constraint error: SQLSTATE code + constraint name.
function pgError(code: string, constraint?: string): Error {
  return Object.assign(new Error("database error"), { code, constraint });
}

describe("mapBookingInsertError", () => {
  it("turns 23505 on bookings_one_active into 409 ALREADY_BOOKED", () => {
    const mapped = mapBookingInsertError(pgError("23505", "bookings_one_active"));

    expect(mapped).toBeInstanceOf(AppError);
    expect(mapped).toMatchObject({ status: 409, code: "ALREADY_BOOKED" });
  });

  it("leaves a unique violation on any other constraint alone (a bug, so a 500)", () => {
    const err = pgError("23505", "bookings_pkey");

    expect(mapBookingInsertError(err)).toBe(err);
  });

  it("leaves other database errors alone, e.g. a foreign key failure", () => {
    const err = pgError("23503", "bookings_event_id_fkey");

    expect(mapBookingInsertError(err)).toBe(err);
  });
});
