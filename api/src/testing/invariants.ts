import type pg from "pg";

export type SeatCountMismatch = { eventId: number; seatsBooked: number; activeBookings: number };

// The rule behind the denormalized counter: for every event, seats_booked
// equals the number of its active bookings. Returns every event that breaks
// it (an empty array means all is well), so a failing test shows which
// event is off and by how much:
//
//   expect(await seatCountMismatches(db)).toEqual([]);
//
// Use it at the end of any test that books or cancels (issues 012 to 014).
export async function seatCountMismatches(db: Pick<pg.Pool, "query">): Promise<SeatCountMismatch[]> {
  const { rows } = await db.query<SeatCountMismatch>(
    `SELECT e.id AS "eventId", e.seats_booked AS "seatsBooked", count(b.id)::integer AS "activeBookings"
     FROM events e
     LEFT JOIN bookings b ON b.event_id = e.id AND b.status = 'active'
     GROUP BY e.id
     HAVING e.seats_booked <> count(b.id)
     ORDER BY e.id`,
  );
  return rows;
}
