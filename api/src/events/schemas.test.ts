import { describe, expect, it } from "vitest";
import {
  canonicalInstant,
  canonicalListQuery,
  createEventSchema,
  cursorKeySchema,
  editEventSchema,
  eventIdSchema,
  listCacheFilter,
  listEventsQuerySchema,
} from "./schemas.js";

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

describe("listEventsQuerySchema", () => {
  it("defaults to 20 items, no cursor and no range (upcoming)", () => {
    expect(listEventsQuerySchema.parse({})).toEqual({ limit: 20 });
  });

  it("accepts limit, cursor and from / to instants with Z or an offset", () => {
    expect(
      listEventsQuerySchema.parse({
        limit: "5",
        cursor: "abc",
        from: "2030-01-01T00:00:00+01:00",
        to: "2030-02-01T00:00:00Z",
      }),
    ).toEqual({ limit: 5, cursor: "abc", from: "2030-01-01T00:00:00+01:00", to: "2030-02-01T00:00:00Z" });
    expect(listEventsQuerySchema.safeParse({ from: "2030-01-01T00:00:00Z" }).success).toBe(true);
    expect(listEventsQuerySchema.safeParse({ to: "2030-01-01T00:00:00.123456-05:00" }).success).toBe(true);
  });

  it("refuses from / to without a timezone, or not a date-time at all", () => {
    for (const value of ["2030-01-01T00:00:00", "2030-01-01", "tomorrow", ""]) {
      expect(listEventsQuerySchema.safeParse({ from: value }).success, value).toBe(false);
      expect(listEventsQuerySchema.safeParse({ to: value }).success, value).toBe(false);
    }
  });

  it("requires from to be before to, comparing instants, not strings", () => {
    expect(listEventsQuerySchema.safeParse({ from: "2030-01-02T00:00:00Z", to: "2030-01-01T00:00:00Z" }).success).toBe(
      false,
    );
    expect(listEventsQuerySchema.safeParse({ from: "2030-01-01T00:00:00Z", to: "2030-01-01T00:00:00Z" }).success).toBe(
      false,
    );
    // 01:00+01:00 is midnight UTC: the same instant, so not before.
    expect(
      listEventsQuerySchema.safeParse({ from: "2030-01-01T01:00:00+01:00", to: "2030-01-01T00:00:00Z" }).success,
    ).toBe(false);
  });

  it("refuses a limit over 50 and repeated parameters", () => {
    expect(listEventsQuerySchema.safeParse({ limit: "51" }).success).toBe(false);
    expect(listEventsQuerySchema.safeParse({ cursor: ["a", "b"] }).success).toBe(false);
  });

  it("drops unknown parameters", () => {
    expect(listEventsQuerySchema.parse({ sort: "title" })).toEqual({ limit: 20 });
  });
});

describe("cursorKeySchema", () => {
  it("accepts the key the list query writes: a UTC instant with microseconds and an id", () => {
    expect(cursorKeySchema.safeParse({ startsAt: "2030-01-01T19:00:00.123456Z", id: 1 }).success).toBe(true);
  });

  it("refuses keys Postgres would choke on, so a forged cursor is a 400, never a 500", () => {
    for (const key of [
      { startsAt: "2030-02-30T19:00:00.000000Z", id: 1 },
      { startsAt: "2030-01-01 19:00:00", id: 1 },
      { startsAt: "0000-01-01T00:00:00.000000Z", id: 1 },
      { startsAt: "2030-01-01T19:00:00.000000Z", id: 0 },
      { startsAt: "2030-01-01T19:00:00.000000Z", id: 2147483648 },
      { startsAt: "2030-01-01T19:00:00.000000Z", id: 1.5 },
    ]) {
      expect(cursorKeySchema.safeParse(key).success, JSON.stringify(key)).toBe(false);
    }
  });
});

describe("editEventSchema", () => {
  const edit = editEventSchema(() => now);

  it("accepts any one field on its own, trimmed, and adds nothing else", () => {
    expect(edit.parse({ title: "  New title " })).toEqual({ title: "New title" });
    expect(edit.parse({ description: "" })).toEqual({ description: "" });
    expect(edit.parse({ location: " Hall B " })).toEqual({ location: "Hall B" });
    expect(edit.parse({ startsAt: "2027-02-01T19:00:00+01:00" })).toEqual({ startsAt: "2027-02-01T19:00:00+01:00" });
    expect(edit.parse({ totalSeats: 5 })).toEqual({ totalSeats: 5 });
  });

  it("accepts all five fields at once", () => {
    const all = { ...valid, description: "Bring a friend" };
    expect(edit.parse(all)).toEqual(all);
  });

  it("uses the same limits as create", () => {
    for (const body of [
      { title: "" },
      { title: "   " },
      { title: "a".repeat(121) },
      { description: "a".repeat(5001) },
      { location: "" },
      { location: "a".repeat(201) },
      { startsAt: "2027-01-15T19:30:00" },
      { startsAt: "2026-12-21T12:00:00Z" },
      { totalSeats: 0 },
      { totalSeats: 10001 },
      { totalSeats: 2.5 },
    ]) {
      expect(edit.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });

  it("refuses null: a field is either sent with a value or left out", () => {
    for (const key of ["title", "description", "location", "startsAt", "totalSeats"]) {
      expect(edit.safeParse({ [key]: null }).success, key).toBe(false);
    }
  });

  it("refuses an empty body: an edit has to change something", () => {
    expect(edit.safeParse({}).success).toBe(false);
  });

  it("refuses fields that can't be edited, rather than silently dropping them", () => {
    for (const body of [{ seatsBooked: 0 }, { status: "cancelled" }, { organizerId: 7 }, { title: "x", version: 9 }]) {
      expect(edit.safeParse(body).success, JSON.stringify(body)).toBe(false);
    }
  });
});

describe("canonicalInstant", () => {
  it("turns any offset into UTC with milliseconds, keeping extra digits", () => {
    expect(canonicalInstant("2030-01-01T01:00:00+01:00")).toBe("2030-01-01T00:00:00.000Z");
    expect(canonicalInstant("2030-01-01T00:00:00Z")).toBe("2030-01-01T00:00:00.000Z");
    expect(canonicalInstant("2030-01-01T00:00:00.5Z")).toBe("2030-01-01T00:00:00.500Z");
    expect(canonicalInstant("2030-01-01T00:00:00.123456-05:00")).toBe("2030-01-01T05:00:00.123456Z");
    // Trailing zeros past the millisecond say nothing new.
    expect(canonicalInstant("2030-01-01T00:00:00.123000Z")).toBe("2030-01-01T00:00:00.123Z");
  });
});

describe("canonicalListQuery and listCacheFilter", () => {
  const filterOf = (raw: Record<string, string>) =>
    listCacheFilter(canonicalListQuery(listEventsQuerySchema.parse(raw)));

  it("maps equivalent query strings to the same filter", () => {
    expect(filterOf({})).toBe(filterOf({ limit: "20" }));
    expect(filterOf({ from: "2030-01-01T01:00:00+01:00" })).toBe(filterOf({ from: "2030-01-01T00:00:00Z" }));
    expect(filterOf({ to: "2030-01-01T00:00:00.000Z", from: "2029-01-01T00:00:00Z" })).toBe(
      filterOf({ from: "2029-01-01T00:00:00+00:00", to: "2030-01-01T00:00:00Z" }),
    );
  });

  it("keeps different filters apart and leaves the cursor out (it is a separate key part)", () => {
    expect(filterOf({})).not.toBe(filterOf({ limit: "5" }));
    expect(filterOf({ from: "2030-01-01T00:00:00Z" })).not.toBe(filterOf({ to: "2030-01-01T00:00:00Z" }));
    expect(filterOf({ from: "2030-01-01T00:00:00Z" })).not.toBe(filterOf({ from: "2030-01-01T00:00:00.000001Z" }));
    expect(filterOf({ cursor: "abc" })).toBe(filterOf({}));
  });

  it("looks like a readable, stable string", () => {
    expect(filterOf({ from: "2030-01-01T01:00:00+01:00", limit: "5" })).toBe(
      '{"limit":5,"from":"2030-01-01T00:00:00.000Z","to":null}',
    );
  });

  it("canonicalListQuery normalises from / to and keeps limit and cursor", () => {
    expect(canonicalListQuery({ limit: 5, cursor: "c", from: "2030-01-01T01:00:00+01:00" })).toEqual({
      limit: 5,
      cursor: "c",
      from: "2030-01-01T00:00:00.000Z",
    });
  });
});
