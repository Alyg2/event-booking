import { describe, expect, it } from "vitest";
import { createEventSchema, eventIdSchema } from "./schemas.js";

const now = new Date("2026-12-21T12:00:00Z");
const schema = createEventSchema(() => now);

const valid = {
  title: "Jazz night",
  location: "The Blue Room",
  startsAt: "2027-01-15T19:30:00+01:00",
  totalSeats: 40,
};

describe("createEventSchema", () => {
  it("accepts a valid event, trims text and defaults description to ''", () => {
    expect(schema.parse({ ...valid, title: "  Jazz night  ", location: " The Blue Room " })).toEqual({
      ...valid,
      description: "",
    });
  });

  it("accepts startsAt with Z or with an offset", () => {
    expect(schema.safeParse({ ...valid, startsAt: "2027-01-15T18:30:00Z" }).success).toBe(true);
    expect(schema.safeParse({ ...valid, startsAt: "2027-01-15T18:30:00.123456-05:00" }).success).toBe(true);
  });

  it("rejects a startsAt without an offset: the API never guesses a timezone", () => {
    expect(schema.safeParse({ ...valid, startsAt: "2027-01-15T19:30:00" }).success).toBe(false);
    expect(schema.safeParse({ ...valid, startsAt: "2027-01-15" }).success).toBe(false);
    expect(schema.safeParse({ ...valid, startsAt: "next friday" }).success).toBe(false);
  });

  it("rejects a startsAt that is not after the app's clock", () => {
    expect(schema.safeParse({ ...valid, startsAt: "2026-12-21T12:00:00Z" }).success).toBe(false);
    expect(schema.safeParse({ ...valid, startsAt: "2026-12-21T11:59:59Z" }).success).toBe(false);
    expect(schema.safeParse({ ...valid, startsAt: "2026-12-21T12:00:01Z" }).success).toBe(true);
    // Same instant written in another timezone: 13:00+01:00 is 12:00Z, so not in the future.
    expect(schema.safeParse({ ...valid, startsAt: "2026-12-21T13:00:00+01:00" }).success).toBe(false);
  });

  it("checks title, description and location lengths after trimming", () => {
    expect(schema.safeParse({ ...valid, title: "" }).success).toBe(false);
    expect(schema.safeParse({ ...valid, title: "   " }).success).toBe(false);
    expect(schema.safeParse({ ...valid, title: "a".repeat(120) }).success).toBe(true);
    expect(schema.safeParse({ ...valid, title: "a".repeat(121) }).success).toBe(false);
    expect(schema.safeParse({ ...valid, description: "a".repeat(5000) }).success).toBe(true);
    expect(schema.safeParse({ ...valid, description: "a".repeat(5001) }).success).toBe(false);
    expect(schema.safeParse({ ...valid, location: "" }).success).toBe(false);
    expect(schema.safeParse({ ...valid, location: "a".repeat(200) }).success).toBe(true);
    expect(schema.safeParse({ ...valid, location: "a".repeat(201) }).success).toBe(false);
  });

  it("requires totalSeats to be a whole number from 1 to 10000", () => {
    expect(schema.safeParse({ ...valid, totalSeats: 1 }).success).toBe(true);
    expect(schema.safeParse({ ...valid, totalSeats: 10000 }).success).toBe(true);
    for (const totalSeats of [0, -1, 10001, 2.5, "40", null]) {
      expect(schema.safeParse({ ...valid, totalSeats }).success).toBe(false);
    }
  });

  it("requires title, location, startsAt and totalSeats", () => {
    for (const key of ["title", "location", "startsAt", "totalSeats"] as const) {
      const { [key]: _omitted, ...rest } = valid;
      expect(schema.safeParse(rest).success).toBe(false);
    }
  });

  it("drops fields the client may not set, like seatsBooked or status", () => {
    const parsed = schema.parse({ ...valid, seatsBooked: 40, status: "cancelled", organizerId: 7 });
    expect(parsed).not.toHaveProperty("seatsBooked");
    expect(parsed).not.toHaveProperty("status");
    expect(parsed).not.toHaveProperty("organizerId");
  });
});

describe("eventIdSchema", () => {
  it("accepts a positive whole number within Postgres's integer range", () => {
    expect(eventIdSchema.parse("1")).toBe(1);
    expect(eventIdSchema.parse("2147483647")).toBe(2147483647);
  });

  it("rejects anything else, including numbers too big for the id column", () => {
    for (const id of ["0", "-1", "01", "1.5", "1e3", " 1", "0x10", "abc", "", "2147483648", "99999999999999999999"]) {
      expect(eventIdSchema.safeParse(id).success).toBe(false);
    }
  });
});
