import pg from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { TEST_DATABASE_URL } from "../testing/config.js";
import { truncateDataTables } from "../truncate.js";

// The database's own rules for bookings, checked with direct SQL.
const db = new pg.Pool({ connectionString: TEST_DATABASE_URL });
let userId: number;
let eventId: number;

beforeEach(async () => {
  await truncateDataTables(db);
  const users = await db.query<{ id: number }>(
    "INSERT INTO users (email, password_hash, display_name) VALUES ('a@example.com', 'x', 'A') RETURNING id",
  );
  userId = users.rows[0]!.id;
  const events = await db.query<{ id: number }>(
    `INSERT INTO events (organizer_id, title, location, starts_at, total_seats)
     VALUES ($1, 'Gig', 'Hall', '2030-01-01T19:00:00Z', 10) RETURNING id`,
    [userId],
  );
  eventId = events.rows[0]!.id;
});

afterAll(() => db.end());

function insertBooking(columns: { status?: string; cancelled_at?: string | null; event_id?: number; user_id?: number } = {}) {
  return db.query(
    "INSERT INTO bookings (event_id, user_id, status, cancelled_at) VALUES ($1, $2, $3, $4) RETURNING *",
    [columns.event_id ?? eventId, columns.user_id ?? userId, columns.status ?? "active", columns.cancelled_at ?? null],
  );
}

async function violation(columns: Parameters<typeof insertBooking>[0]): Promise<{ code?: string; constraint?: string }> {
  try {
    await insertBooking(columns);
  } catch (err) {
    return err as { code?: string; constraint?: string };
  }
  throw new Error("insert succeeded but should have been rejected");
}

describe("bookings table", () => {
  it("fills in the defaults: active, created now, not cancelled", async () => {
    const { rows } = await db.query("INSERT INTO bookings (event_id, user_id) VALUES ($1, $2) RETURNING *", [
      eventId,
      userId,
    ]);

    expect(rows[0]).toMatchObject({ event_id: eventId, user_id: userId, status: "active", cancelled_at: null });
    expect(rows[0].id).toEqual(expect.any(Number));
    expect(rows[0].created_at).toBeInstanceOf(Date);
  });

  it("allows one active booking per user per event (the partial unique index)", async () => {
    await insertBooking();

    expect(await violation({})).toMatchObject({ code: "23505", constraint: "bookings_one_active" });
  });

  it("allows rebooking: cancelled bookings don't count towards the one-active rule", async () => {
    await insertBooking({ status: "cancelled", cancelled_at: "2029-01-01T00:00:00Z" });
    await insertBooking({ status: "cancelled", cancelled_at: "2029-02-01T00:00:00Z" });
    await insertBooking();

    const { rows } = await db.query("SELECT status FROM bookings ORDER BY id");
    expect(rows.map((row) => row.status)).toEqual(["cancelled", "cancelled", "active"]);
  });

  it("only allows active and cancelled, with cancelled_at set exactly when cancelled", async () => {
    expect(await violation({ status: "pending" })).toMatchObject({ code: "23514", constraint: "bookings_status_check" });
    expect(await violation({ status: "cancelled" })).toMatchObject({
      code: "23514",
      constraint: "bookings_cancelled_consistent",
    });
    expect(await violation({ cancelled_at: "2029-01-01T00:00:00Z" })).toMatchObject({
      constraint: "bookings_cancelled_consistent",
    });
  });

  it("requires a real event and a real user", async () => {
    expect(await violation({ event_id: eventId + 1000 })).toMatchObject({
      code: "23503",
      constraint: "bookings_event_id_fkey",
    });
    expect(await violation({ user_id: userId + 1000 })).toMatchObject({
      code: "23503",
      constraint: "bookings_user_id_fkey",
    });
  });

  it("has the attendee-list index (event_id, created_at, id) and an index by user", async () => {
    const { rows } = await db.query<{ indexname: string; indexdef: string }>(
      "SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'bookings' ORDER BY indexname",
    );
    const defs = Object.fromEntries(rows.map((row) => [row.indexname, row.indexdef]));

    expect(defs.bookings_event_created_at_id_idx).toMatch(/\(event_id, created_at, id\)$/);
    expect(defs.bookings_user_id_idx).toMatch(/\(user_id\)$/);
    expect(defs.bookings_one_active).toMatch(/UNIQUE INDEX .*\(event_id, user_id\) WHERE \(status = 'active'::text\)$/);
  });
});
