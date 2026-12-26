import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_DATABASE_URL } from "../testing/config.js";
import { truncateDataTables } from "../truncate.js";

// The database's own rules for events, checked with direct SQL. They are the
// last line of defence: even a buggy handler or a hand-written query can't
// store an event that breaks them.
const db = new pg.Pool({ connectionString: TEST_DATABASE_URL });
let organizerId: number;

beforeEach(async () => {
  await truncateDataTables(db);
  const { rows } = await db.query<{ id: number }>(
    "INSERT INTO users (email, password_hash, display_name) VALUES ('o@example.com', 'x', 'O') RETURNING id",
  );
  organizerId = rows[0]!.id;
});

afterAll(() => db.end());

// Insert an event with defaults, overriding some columns. Column names come
// from this test file only, never from input.
async function insertEvent(columns: Record<string, unknown> = {}) {
  const values: Record<string, unknown> = {
    organizer_id: organizerId,
    title: "Gig",
    location: "Hall",
    starts_at: "2030-01-01T19:00:00Z",
    total_seats: 10,
    ...columns,
  };
  const names = Object.keys(values);
  const placeholders = names.map((_, index) => `$${index + 1}`);
  return db.query(
    `INSERT INTO events (${names.join(", ")}) VALUES (${placeholders.join(", ")}) RETURNING *`,
    Object.values(values),
  );
}

async function violation(columns: Record<string, unknown>): Promise<{ code?: string; constraint?: string }> {
  try {
    await insertEvent(columns);
  } catch (err) {
    return err as { code?: string; constraint?: string };
  }
  throw new Error("insert succeeded but should have been rejected");
}

describe("events table", () => {
  it("fills in the defaults: no seats booked, scheduled, version 1, empty description", async () => {
    const { rows } = await insertEvent();

    expect(rows[0]).toMatchObject({
      description: "",
      seats_booked: 0,
      status: "scheduled",
      version: 1,
      details_changed_at: null,
      cancelled_at: null,
    });
    expect(rows[0].created_at).toBeInstanceOf(Date);
    expect(rows[0].updated_at).toBeInstanceOf(Date);
  });

  it("stores starts_at as an instant: any offset in, the same moment out", async () => {
    const { rows } = await insertEvent({ starts_at: "2030-01-01T20:00:00+01:00" });

    expect(rows[0].starts_at.toISOString()).toBe("2030-01-01T19:00:00.000Z");
  });

  it("keeps total_seats between 1 and 10000", async () => {
    await insertEvent({ total_seats: 1 });
    await insertEvent({ total_seats: 10000 });
    for (const total_seats of [0, 10001]) {
      expect(await violation({ total_seats })).toMatchObject({ code: "23514", constraint: "events_total_seats_range" });
    }
  });

  it("keeps seats_booked between 0 and total_seats", async () => {
    await insertEvent({ total_seats: 5, seats_booked: 5 });
    for (const seats_booked of [-1, 6]) {
      expect(await violation({ total_seats: 5, seats_booked })).toMatchObject({
        code: "23514",
        constraint: "events_seats_booked_within_total",
      });
    }
  });

  it("rejects lowering total_seats below seats_booked (issue 011 maps this to SEATS_BELOW_BOOKED)", async () => {
    const { rows } = await insertEvent({ total_seats: 5, seats_booked: 3 });

    await expect(db.query("UPDATE events SET total_seats = 2 WHERE id = $1", [rows[0].id])).rejects.toMatchObject({
      code: "23514",
      constraint: "events_seats_booked_within_total",
    });
  });

  it("only allows the statuses scheduled and cancelled, with cancelled_at set exactly when cancelled", async () => {
    expect(await violation({ status: "deleted" })).toMatchObject({ code: "23514", constraint: "events_status_check" });
    expect(await violation({ status: "cancelled" })).toMatchObject({
      code: "23514",
      constraint: "events_cancelled_consistent",
    });
    expect(await violation({ cancelled_at: "2030-01-01T00:00:00Z" })).toMatchObject({
      constraint: "events_cancelled_consistent",
    });
    await insertEvent({ status: "cancelled", cancelled_at: "2029-12-01T00:00:00Z" });
  });

  it("enforces the text length limits", async () => {
    expect(await violation({ title: "" })).toMatchObject({ constraint: "events_title_length" });
    expect(await violation({ title: "a".repeat(121) })).toMatchObject({ constraint: "events_title_length" });
    expect(await violation({ location: "" })).toMatchObject({ constraint: "events_location_length" });
    expect(await violation({ location: "a".repeat(201) })).toMatchObject({ constraint: "events_location_length" });
    expect(await violation({ description: "a".repeat(5001) })).toMatchObject({
      constraint: "events_description_length",
    });
  });

  it("requires a real organizer", async () => {
    expect(await violation({ organizer_id: organizerId + 1000 })).toMatchObject({
      code: "23503",
      constraint: "events_organizer_id_fkey",
    });
  });

  it("requires the core columns", async () => {
    for (const column of ["title", "location", "starts_at", "total_seats", "organizer_id"]) {
      expect(await violation({ [column]: null })).toMatchObject({ code: "23502" });
    }
  });
});
