import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { encodeCursor } from "../pagination.js";
import { useTestApp } from "../testing/app.js";
import { publicListScope } from "./service.js";

const { app, db, createUser } = useTestApp();

let organizerId: number;

beforeEach(async () => {
  organizerId = (await createUser({ displayName: "Org" })).user.id;
});

// Insert straight into the table, so tests can write any starts_at: past,
// future, or with microseconds. Returns the new id.
async function insertEvent(startsAt: string, fields: { title?: string; cancelled?: boolean } = {}): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO events (organizer_id, title, location, starts_at, total_seats, status, cancelled_at)
     VALUES ($1, $2, 'Hall', $3, 10, $4, $5) RETURNING id`,
    [
      organizerId,
      fields.title ?? `Event at ${startsAt}`,
      startsAt,
      fields.cancelled ? "cancelled" : "scheduled",
      fields.cancelled ? new Date() : null,
    ],
  );
  return rows[0]!.id;
}

const year = new Date().getUTCFullYear() + 1;
// A future instant on day `day` of January next year.
const future = (day: number, time = "12:00:00") => `${year}-01-${String(day).padStart(2, "0")}T${time}Z`;

const list = (query: Record<string, string> = {}) => request(app).get("/v1/events").query(query);

// Follow nextCursor until the last page; returns every id in order.
async function allIds(query: Record<string, string> = {}): Promise<number[]> {
  const ids: number[] = [];
  let cursor: string | null = null;
  do {
    const res = await list(cursor ? { ...query, cursor } : query);
    expect(res.status).toBe(200);
    ids.push(...res.body.data.map((event: { id: number }) => event.id));
    cursor = res.body.nextCursor;
  } while (cursor);
  return ids;
}

describe("GET /v1/events", () => {
  it("is public and returns { data, nextCursor } with the same event shape as GET /v1/events/:id", async () => {
    const id = await insertEvent(future(1));

    const res = await list();
    const one = await request(app).get(`/v1/events/${id}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: [one.body], nextCursor: null });
  });

  it("orders by starts_at, then id for events starting at the same moment", async () => {
    const third = await insertEvent(future(3));
    const sameTimeA = await insertEvent(future(2));
    const first = await insertEvent(future(1));
    const sameTimeB = await insertEvent(future(2));

    expect(await allIds()).toEqual([first, sameTimeA, sameTimeB, third]);
  });

  it("returns 20 by default and up to 50 when asked, with no total count", async () => {
    for (let day = 1; day <= 30; day += 1) await insertEvent(future(day));
    for (let day = 1; day <= 30; day += 1) await insertEvent(future(day, "18:00:00"));

    const byDefault = await list();
    const max = await list({ limit: "50" });

    expect(byDefault.body.data).toHaveLength(20);
    expect(max.body.data).toHaveLength(50);
    expect(Object.keys(byDefault.body).sort()).toEqual(["data", "nextCursor"]);
  });

  it("returns 400 VALIDATION_FAILED for a limit over 50 or not a whole number from 1", async () => {
    for (const limit of ["51", "0", "abc", "-5"]) {
      const res = await list({ limit });

      expect(res.status, limit).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_FAILED");
      expect(res.body.error.message).toMatch(/limit/);
    }
  });

  it("walks every page with nextCursor: no duplicates, no gaps, null on the last page", async () => {
    const ids: number[] = [];
    for (let i = 0; i < 7; i += 1) ids.push(await insertEvent(future(i + 1)));

    const page1 = await list({ limit: "3" });
    const page2 = await list({ limit: "3", cursor: page1.body.nextCursor });
    const page3 = await list({ limit: "3", cursor: page2.body.nextCursor });

    expect(await allIds({ limit: "3" })).toEqual(ids);
    expect(page3.body.data.map((event: { id: number }) => event.id)).toEqual([ids[6]]);
    expect(page3.body.nextCursor).toBeNull();
  });

  it("gives nextCursor null when the last page is exactly full", async () => {
    for (let i = 0; i < 3; i += 1) await insertEvent(future(i + 1));

    expect((await list({ limit: "3" })).body.nextCursor).toBeNull();
  });

  it("keeps pages stable when an event that sorts earlier is inserted between page requests", async () => {
    const ids: number[] = [];
    for (let i = 0; i < 6; i += 1) ids.push(await insertEvent(future(i + 10)));

    const page1 = await list({ limit: "3" });
    // With OFFSET 3, this new first event would push ids[2] onto page 2: a duplicate.
    await insertEvent(future(1));
    const page2 = await list({ limit: "3", cursor: page1.body.nextCursor });

    const seen = [...page1.body.data, ...page2.body.data].map((event: { id: number }) => event.id);
    expect(seen).toEqual(ids);
  });

  it("pages correctly through events whose starts_at differ only in microseconds", async () => {
    // A JS Date would round all three to .123 and the cursor would skip or repeat.
    const a = await insertEvent(`${year}-03-01T10:00:00.123001Z`);
    const b = await insertEvent(`${year}-03-01T10:00:00.123002Z`);
    const c = await insertEvent(`${year}-03-01T10:00:00.123003Z`);

    expect(await allIds({ limit: "1" })).toEqual([a, b, c]);
  });

  it("by default lists only upcoming events: starts_at after the database's now()", async () => {
    await insertEvent("2001-01-01T00:00:00Z");
    await db.query(
      `INSERT INTO events (organizer_id, title, location, starts_at, total_seats)
       VALUES ($1, 'Just started', 'Hall', now() - interval '1 second', 10)`,
      [organizerId],
    );
    const upcoming = await insertEvent(future(1));

    expect(await allIds()).toEqual([upcoming]);
  });

  it("includes cancelled events, with their status", async () => {
    const id = await insertEvent(future(1), { cancelled: true });

    const res = await list();

    expect(res.body.data).toEqual([expect.objectContaining({ id, status: "cancelled" })]);
  });

  describe("from / to", () => {
    it("from is inclusive and to is exclusive", async () => {
      const before = await insertEvent(`${year}-02-28T23:59:59.999999Z`);
      const atFrom = await insertEvent(`${year}-03-01T00:00:00Z`);
      const inside = await insertEvent(`${year}-03-15T12:00:00Z`);
      const atTo = await insertEvent(`${year}-04-01T00:00:00Z`);

      const ids = await allIds({ from: `${year}-03-01T00:00:00Z`, to: `${year}-04-01T00:00:00Z` });

      expect(ids).toEqual([atFrom, inside]);
      expect(ids).not.toContain(before);
      expect(ids).not.toContain(atTo);
    });

    it("replaces the upcoming default, so past events can be listed", async () => {
      const past = await insertEvent("2001-06-01T12:00:00Z");
      const upcoming = await insertEvent(future(1));

      expect(await allIds({ from: "2001-01-01T00:00:00Z" })).toEqual([past, upcoming]);
      expect(await allIds({ to: "2002-01-01T00:00:00Z" })).toEqual([past]);
    });

    it("reads the offset: 01:00+01:00 is midnight UTC", async () => {
      const midnight = await insertEvent(`${year}-03-01T00:00:00Z`);

      expect(await allIds({ from: `${year}-03-01T01:00:00+01:00` })).toEqual([midnight]);
      expect(await allIds({ to: `${year}-03-01T01:00:00+01:00`, from: "2001-01-01T00:00:00Z" })).toEqual([]);
    });

    it("pages within the range", async () => {
      const ids: number[] = [];
      for (let day = 1; day <= 5; day += 1) ids.push(await insertEvent(`${year}-05-0${day}T12:00:00Z`));
      await insertEvent(`${year}-06-01T12:00:00Z`);

      expect(await allIds({ from: `${year}-05-01T00:00:00Z`, to: `${year}-06-01T00:00:00Z`, limit: "2" })).toEqual(ids);
    });

    it("returns 400 VALIDATION_FAILED without a timezone, or when from is not before to", async () => {
      const queries: Record<string, string>[] = [
        { from: `${year}-03-01T00:00:00` },
        { to: `${year}-03-01` },
        { from: `${year}-03-02T00:00:00Z`, to: `${year}-03-01T00:00:00Z` },
      ];
      for (const query of queries) {
        const res = await list(query);

        expect(res.status, JSON.stringify(query)).toBe(400);
        expect(res.body.error.code).toBe("VALIDATION_FAILED");
      }
    });
  });

  describe("invalid cursors", () => {
    it("returns 400 INVALID_CURSOR for a malformed cursor", async () => {
      for (const cursor of ["garbage!", "abc", Buffer.from('{"scope":1}').toString("base64url")]) {
        const res = await list({ cursor });

        expect(res.status, cursor).toBe(400);
        expect(res.body).toEqual({
          error: { code: "INVALID_CURSOR", message: "The cursor is invalid or belongs to another list" },
        });
      }
    });

    it("returns 400 INVALID_CURSOR for a forged key Postgres couldn't read, never a 500", async () => {
      // The right scope for the default list, so only the key is wrong.
      const scope = publicListScope({});

      for (const key of [
        { startsAt: "2030-02-30T00:00:00.000000Z", id: 1 },
        { startsAt: "'; DROP TABLE events; --", id: 1 },
        { startsAt: "2030-01-01T00:00:00.000000Z", id: 99999999999 },
      ]) {
        const res = await list({ cursor: encodeCursor(scope, key) });

        expect(res.status, JSON.stringify(key)).toBe(400);
        expect(res.body.error.code).toBe("INVALID_CURSOR");
      }
    });

    it("returns 400 INVALID_CURSOR for a cursor made by a different filter", async () => {
      for (let day = 1; day <= 3; day += 1) await insertEvent(future(day));
      const ranged = await list({ limit: "1", from: `${year}-01-01T00:00:00Z` });
      const upcoming = await list({ limit: "1" });

      const mixed1 = await list({ limit: "1", cursor: ranged.body.nextCursor });
      const mixed2 = await list({ limit: "1", cursor: upcoming.body.nextCursor, to: `${year}-12-31T00:00:00Z` });

      expect(mixed1.status).toBe(400);
      expect(mixed1.body.error.code).toBe("INVALID_CURSOR");
      expect(mixed2.status).toBe(400);
      expect(mixed2.body.error.code).toBe("INVALID_CURSOR");
    });
  });
});
