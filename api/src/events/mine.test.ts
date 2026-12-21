import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { encodeCursor } from "../pagination.js";
import { useTestApp } from "../testing/app.js";
import { myEventsPageQuery, publicListScope } from "./service.js";

const { app, db, createUser } = useTestApp();

let me: { id: number; token: string };

beforeEach(async () => {
  const { user, accessToken } = await createUser({ displayName: "Org" });
  me = { id: user.id, token: accessToken };
});

// Insert straight into the table, so tests can write any starts_at (past,
// future, with microseconds) and any organizer. Returns the new id.
async function insertEvent(
  startsAt: string,
  fields: { organizerId?: number; cancelled?: boolean } = {},
): Promise<number> {
  const { rows } = await db.query<{ id: number }>(
    `INSERT INTO events (organizer_id, title, location, starts_at, total_seats, status, cancelled_at)
     VALUES ($1, 'Gig', 'Hall', $2, 10, $3, $4) RETURNING id`,
    [
      fields.organizerId ?? me.id,
      startsAt,
      fields.cancelled ? "cancelled" : "scheduled",
      fields.cancelled ? new Date() : null,
    ],
  );
  return rows[0]!.id;
}

const list = (query: Record<string, string> = {}, token = me.token) =>
  request(app).get("/v1/me/events").set("Authorization", `Bearer ${token}`).query(query);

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

describe("GET /v1/me/events", () => {
  it("returns 401 without a valid token", async () => {
    const noToken = await request(app).get("/v1/me/events");
    const badToken = await list({}, "not-a-token");

    expect(noToken.status).toBe(401);
    expect(noToken.body.error.code).toBe("UNAUTHENTICATED");
    expect(badToken.status).toBe(401);
  });

  it("returns { data, nextCursor } with the same event shape as GET /v1/events/:id", async () => {
    const id = await insertEvent("2030-01-01T19:00:00Z");

    const res = await list();
    const one = await request(app).get(`/v1/events/${id}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: [one.body], nextCursor: null });
  });

  it("returns only the caller's events, including past and cancelled ones", async () => {
    const other = await createUser();
    const past = await insertEvent("2001-01-01T10:00:00Z");
    const cancelled = await insertEvent("2030-01-01T10:00:00Z", { cancelled: true });
    await insertEvent("2030-02-01T10:00:00Z", { organizerId: other.user.id });

    const res = await list();

    expect(res.body.data.map((event: { id: number }) => event.id)).toEqual([cancelled, past]);
    expect(res.body.data[0].status).toBe("cancelled");
  });

  it("orders by starts_at newest first, ties broken by id ascending", async () => {
    const early = await insertEvent("2030-01-01T10:00:00Z");
    const tieA = await insertEvent("2030-06-01T10:00:00Z");
    const tieB = await insertEvent("2030-06-01T10:00:00Z");
    const late = await insertEvent("2031-01-01T10:00:00Z");

    expect(await allIds()).toEqual([late, tieA, tieB, early]);
  });

  it("pages through every event exactly once, across ties and microseconds", async () => {
    const expected: number[] = [];
    // Inserted in an order unlike the sort order, with ties and times that
    // differ only in microseconds (a JS Date would merge them).
    const times = [
      "2030-01-01T10:00:00.000002Z",
      "2030-01-01T10:00:00.000001Z",
      "2030-01-01T10:00:00.000002Z",
      "2029-05-05T10:00:00Z",
      "2031-05-05T10:00:00Z",
      "2030-01-01T10:00:00.000001Z",
      "2031-05-05T10:00:00Z",
    ];
    const inserted = [];
    for (const time of times) inserted.push({ time, id: await insertEvent(time) });
    inserted.sort((a, b) => (a.time === b.time ? a.id - b.id : a.time < b.time ? 1 : -1));
    expected.push(...inserted.map((row) => row.id));

    for (const limit of ["1", "2", "3"]) {
      expect(await allIds({ limit }), `limit ${limit}`).toEqual(expected);
    }
  });

  it("defaults to 20 per page and caps the page size at 50", async () => {
    for (let day = 1; day <= 21; day += 1) await insertEvent(`2030-01-${String(day).padStart(2, "0")}T10:00:00Z`);

    const first = await list();
    const tooBig = await list({ limit: "51" });

    expect(first.body.data).toHaveLength(20);
    expect(first.body.nextCursor).toEqual(expect.any(String));
    expect(tooBig.status).toBe(400);
    expect(tooBig.body.error.code).toBe("VALIDATION_FAILED");
  });

  it("refuses a cursor from the public list, or garbage, with 400 INVALID_CURSOR", async () => {
    const publicCursor = encodeCursor(publicListScope({}), { startsAt: "2030-01-01T10:00:00.000000Z", id: 1 });

    for (const cursor of [publicCursor, "nonsense"]) {
      const res = await list({ cursor });
      expect(res.status, cursor).toBe(400);
      expect(res.body.error.code).toBe("INVALID_CURSOR");
    }
  });

  it("refuses another user's My events cursor", async () => {
    // A cursor is scoped to the list that made it, and "my events" is a
    // different list for every user.
    for (let day = 1; day <= 2; day += 1) await insertEvent(`2030-01-0${day}T10:00:00Z`);
    const mine = await list({ limit: "1" });
    const other = await createUser();

    const res = await list({ cursor: mine.body.nextCursor }, other.accessToken);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("INVALID_CURSOR");
  });

  it("answers the page query with the organizer index", async () => {
    // Proof that the keyset query can use (organizer_id, starts_at DESC, id),
    // so a deep page costs the same as the first. Seq scans are switched off
    // for this check only, because on a tiny table a full scan is cheaper and
    // the planner would rightly pick it.
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL enable_seqscan = off");
      // The exact query the service runs for a second page.
      const query = myEventsPageQuery(me.id, { startsAt: "2030-01-01T10:00:00.000000Z", id: 5 }, 20);
      const { rows } = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN ${query.text}`, query.values);
      const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
      expect(plan).toContain("events_organizer_starts_at_id_idx");
      expect(plan).not.toContain("Sort");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
