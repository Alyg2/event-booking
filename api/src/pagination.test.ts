import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AppError } from "./errors.js";
import { buildPage, decodeCursor, encodeCursor, limitSchema, MAX_PAGE_SIZE } from "./pagination.js";

const keySchema = z.object({ startsAt: z.string(), id: z.number().int() });
const key = { startsAt: "2030-01-01T19:00:00.123456Z", id: 7 };

function decodeError(cursor: string, scope = "events", schema: z.ZodType = keySchema): unknown {
  try {
    decodeCursor(cursor, scope, schema);
  } catch (err) {
    return err;
  }
  throw new Error("decodeCursor accepted a cursor it should have refused");
}

function expectInvalidCursor(cursor: string, scope?: string) {
  const err = decodeError(cursor, scope);
  expect(err, cursor).toBeInstanceOf(AppError);
  expect(err).toMatchObject({ status: 400, code: "INVALID_CURSOR" });
}

const base64url = (text: string) => Buffer.from(text).toString("base64url");

describe("encodeCursor / decodeCursor", () => {
  it("round-trips the sort key, microseconds included", () => {
    const cursor = encodeCursor("events", key);

    expect(decodeCursor(cursor, "events", keySchema)).toEqual(key);
  });

  it("produces an opaque, URL-safe string", () => {
    const cursor = encodeCursor("events", key);

    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(cursor).not.toContain("2030");
  });

  it("refuses a cursor made for another list or filter", () => {
    const cursor = encodeCursor('["events",null,null]', key);

    expectInvalidCursor(cursor, '["events","2030-01-01T00:00:00Z",null]');
  });

  it("refuses anything malformed with 400 INVALID_CURSOR", () => {
    const malformed = [
      "", // empty
      "not base64!", // characters outside base64url
      "a".repeat(600), // absurdly long
      base64url("not json"),
      base64url("null"),
      base64url("[]"),
      base64url(JSON.stringify({ scope: "events" })), // no key
      base64url(JSON.stringify({ scope: "events", key: { startsAt: 5, id: 7 } })), // wrong types
      base64url(JSON.stringify({ scope: "events", key: { startsAt: "x" } })), // missing id
      base64url(JSON.stringify({ key })), // no scope
    ];

    for (const cursor of malformed) expectInvalidCursor(cursor);
  });

  it("does not echo the cursor back in the error message", () => {
    const cursor = base64url("secret-looking-garbage");

    expect((decodeError(cursor) as AppError).message).not.toContain(cursor);
  });
});

describe("buildPage", () => {
  const rows = [1, 2, 3, 4].map((id) => ({ id, startsAt: `2030-01-0${id}T00:00:00.000000Z` }));
  const toItem = (row: { id: number }) => ({ id: row.id });
  const keyOf = (row: { id: number; startsAt: string }) => ({ startsAt: row.startsAt, id: row.id });

  it("given limit + 1 rows, returns limit items and a cursor pointing at the last item returned", () => {
    const page = buildPage({ rows, limit: 3, scope: "events", toItem, keyOf });

    expect(page.data).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    expect(page.nextCursor).not.toBeNull();
    expect(decodeCursor(page.nextCursor!, "events", keySchema)).toEqual({
      startsAt: "2030-01-03T00:00:00.000000Z",
      id: 3,
    });
  });

  it("given limit rows or fewer, it is the last page: nextCursor is null", () => {
    expect(buildPage({ rows: rows.slice(0, 3), limit: 3, scope: "events", toItem, keyOf }).nextCursor).toBeNull();
    expect(buildPage({ rows: [], limit: 3, scope: "events", toItem, keyOf })).toEqual({ data: [], nextCursor: null });
  });
});

describe("limitSchema", () => {
  it("defaults to 20 and accepts whole numbers from 1 to 50", () => {
    expect(limitSchema.parse(undefined)).toBe(20);
    expect(limitSchema.parse("1")).toBe(1);
    expect(limitSchema.parse("50")).toBe(MAX_PAGE_SIZE);
  });

  it("refuses anything else, including more than 50", () => {
    for (const limit of ["0", "51", "1000", "-1", "1.5", "abc", "", " 5", "1e1", "99999999999999999999", ["5", "6"]]) {
      expect(limitSchema.safeParse(limit).success, String(limit)).toBe(false);
    }
  });
});
