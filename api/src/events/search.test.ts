import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { useTestApp } from "../testing/app.js";

// GET /v1/events?q=...: text search in the public list (issue 027).

const { app, db, redis, createUser } = useTestApp();

let organizerId: number;

beforeEach(async () => {
  organizerId = (await createUser({ displayName: "Org" })).user.id;
});

const year = new Date().getUTCFullYear() + 1;

type Fields = { title?: string; description?: string; location?: string; startsAt?: string; cancelled?: boolean };

// Straight into the table, so a test can also write past and cancelled events.
async function insertEvent(fields: Fields = {}): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO events (organizer_id, title, description, location, starts_at, total_seats, status, cancelled_at)
     VALUES ($1, $2, $3, $4, $5, 10, $6, $7) RETURNING id`,
    [
      organizerId,
      fields.title ?? "Untitled",
      fields.description ?? "",
      fields.location ?? "Hall",
      fields.startsAt ?? `${year}-03-01T12:00:00Z`,
      fields.cancelled ? "cancelled" : "scheduled",
      fields.cancelled ? new Date() : null,
    ],
  );
  return rows[0]!.id;
}

const list = (query: Record<string, string | string[]>) => request(app).get("/v1/events").query(query);

async function idsFor(query: Record<string, string>): Promise<number[]> {
  const res = await list(query);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.data.map((event: { id: number }) => event.id);
}

describe("GET /v1/events?q=", () => {
  it("finds the text inside the title, the description or the location, and nothing else", async () => {
    const inTitle = await insertEvent({ title: "Late night jazzfest" });
    const inDescription = await insertEvent({ description: "An evening of jazz and wine" });
    const inLocation = await insertEvent({ location: "The Jazz Cellar" });
    await insertEvent({ title: "Chess club" });

    expect(await idsFor({ q: "jazz" })).toEqual([inTitle, inDescription, inLocation]);
  });

  it("ignores upper and lower case, accented letters included", async () => {
    const id = await insertEvent({ title: "Soirée ÉLECTRO" });

    expect(await idsFor({ q: "SOIRÉE électro" })).toEqual([id]);
  });

  it("needs every word, each in any field and in any order", async () => {
    const both = await insertEvent({ title: "Postgres for beginners", location: "City Library" });
    await insertEvent({ title: "Postgres at the pub" });
    await insertEvent({ title: "Reading group", location: "City Library" });

    expect(await idsFor({ q: "library   postgres" })).toEqual([both]);
  });

  it("treats %, _ and \\ as ordinary text, not as wildcards", async () => {
    const percent = await insertEvent({ title: "100% vinyl" });
    const underscore = await insertEvent({ title: "snake_case meetup" });
    const backslash = await insertEvent({ title: "C:\\ drive nostalgia" });
    await insertEvent({ title: "1000 snakes on a case" });

    expect(await idsFor({ q: "%" })).toEqual([percent]);
    expect(await idsFor({ q: "100%" })).toEqual([percent]);
    expect(await idsFor({ q: "snake_case" })).toEqual([underscore]);
    expect(await idsFor({ q: "\\" })).toEqual([backslash]);
  });

  it("treats SQL in the search as text", async () => {
    const id = await insertEvent({ title: "Rock'n'roll" });

    expect(await idsFor({ q: "rock'n'roll" })).toEqual([id]);
    expect(await idsFor({ q: "'; DROP TABLE events; --" })).toEqual([]);
    expect(await idsFor({})).toEqual([id]);
  });

  it("searches upcoming events by default, cancelled ones included", async () => {
    await insertEvent({ title: "Jazz of the past", startsAt: "2001-01-01T12:00:00Z" });
    const cancelled = await insertEvent({ title: "Jazz called off", cancelled: true });

    const res = await list({ q: "jazz" });

    expect(res.body.data).toEqual([expect.objectContaining({ id: cancelled, status: "cancelled" })]);
  });

  it("combines with from and to", async () => {
    await insertEvent({ title: "Jazz in March", startsAt: `${year}-03-31T12:00:00Z` });
    const april = await insertEvent({ title: "Jazz in April", startsAt: `${year}-04-10T12:00:00Z` });
    await insertEvent({ title: "Chess in April", startsAt: `${year}-04-11T12:00:00Z` });
    await insertEvent({ title: "Jazz in May", startsAt: `${year}-05-01T00:00:00Z` });

    expect(await idsFor({ q: "jazz", from: `${year}-04-01T00:00:00Z`, to: `${year}-05-01T00:00:00Z` })).toEqual([april]);
  });

  it("an empty q, or only spaces, means no text filter", async () => {
    const id = await insertEvent();

    expect(await idsFor({ q: "" })).toEqual([id]);
    expect(await idsFor({ q: "   " })).toEqual([id]);
  });

  it("returns 400 VALIDATION_FAILED for text that is too long, has too many words or a NUL, or a repeated q", async () => {
    const refused: [string | string[], string][] = [
      ["a".repeat(101), "q: Must be at most 100 characters"],
      ["a b c d e f g h i j k", "q: Must be at most 10 words"],
      ["ja\0zz", "q: Must not contain a NUL character"],
    ];
    for (const [q, message] of refused) {
      const res = await list({ q });

      expect(res.status, message).toBe(400);
      expect(res.body).toEqual({ error: { code: "VALIDATION_FAILED", message } });
    }
    const repeated = await request(app).get("/v1/events?q=jazz&q=blues");
    expect(repeated.status).toBe(400);
    expect(repeated.body.error.code).toBe("VALIDATION_FAILED");

    // Exactly at both limits is fine.
    expect((await list({ q: ` ${"a".repeat(100)} ` })).status).toBe(200);
    expect((await list({ q: "a b c d e f g h i j" })).status).toBe(200);
  });

  describe("paging", () => {
    it("walks every match, and only the matches", async () => {
      const ids: number[] = [];
      for (let day = 1; day <= 5; day += 1) {
        ids.push(await insertEvent({ title: `Jazz ${day}`, startsAt: `${year}-03-0${day}T12:00:00Z` }));
        await insertEvent({ title: `Chess ${day}`, startsAt: `${year}-03-0${day}T13:00:00Z` });
      }

      const page1 = await list({ q: "jazz", limit: "2" });
      const page2 = await list({ q: " jazz ", limit: "2", cursor: page1.body.nextCursor });
      const page3 = await list({ q: "jazz", limit: "2", cursor: page2.body.nextCursor });

      const seen = [page1, page2, page3].flatMap((res) => res.body.data.map((event: { id: number }) => event.id));
      expect(seen).toEqual(ids);
      expect(page3.body.nextCursor).toBeNull();
    });

    it("refuses a cursor from another search", async () => {
      for (let i = 0; i < 2; i += 1) await insertEvent({ title: "Jazz and blues" });
      const jazz = await list({ q: "jazz", limit: "1" });
      const everything = await list({ limit: "1" });

      const mixed: Record<string, string>[] = [
        { q: "blues", cursor: jazz.body.nextCursor },
        { cursor: jazz.body.nextCursor },
        { q: "jazz", cursor: everything.body.nextCursor },
      ];
      for (const query of mixed) {
        const res = await list({ ...query, limit: "1" });

        expect(res.status, JSON.stringify(query)).toBe(400);
        expect(res.body.error.code).toBe("INVALID_CURSOR");
      }
    });

    it("works for the longest search there is: its cursor is not refused as too long", async () => {
      // Three bytes a letter in UTF-8, and the cursor carries the search.
      const q = "字".repeat(100);
      for (let i = 0; i < 2; i += 1) await insertEvent({ description: q });
      const range = { from: `${year}-01-01T00:00:00.123456Z`, to: `${year}-12-31T00:00:00.123456Z` };

      const page1 = await list({ q, ...range, limit: "1" });
      const page2 = await list({ q, ...range, limit: "1", cursor: page1.body.nextCursor });

      expect(page2.status).toBe(200);
      expect(page2.body.data).toHaveLength(1);
    });
  });

  describe("cache", () => {
    it("is not used for a search: no key is written, and changes show at once", async () => {
      const first = await insertEvent({ title: "Jazz one" });
      expect(await idsFor({ q: "jazz" })).toEqual([first]);

      expect(await redis.keys("events:list:v*")).toEqual([]);
      // Written by SQL, so nothing invalidates a cache: only a fresh query sees it.
      const second = await insertEvent({ title: "Jazz two" });
      expect(await idsFor({ q: "jazz" })).toEqual([first, second]);
    });

    it("is still used when q is empty, sharing the entry of the plain list", async () => {
      await list({});
      await list({ q: " " });

      expect(await redis.keys("events:list:v*")).toHaveLength(1);
    });
  });
});
