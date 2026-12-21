import type pg from "pg";
import type { CreateEventInput } from "./schemas.js";

// What anyone (logged in or not) sees of an event. Timestamps are ISO 8601
// UTC strings; the browser shows them in the viewer's timezone.
export type PublicEvent = {
  id: number;
  // The organizer's public face only: never their email.
  organizer: { id: number; displayName: string };
  title: string;
  description: string;
  location: string;
  startsAt: string;
  totalSeats: number;
  // total_seats - seats_booked. Clients never see the raw counter.
  seatsLeft: number;
  status: "scheduled" | "cancelled";
  // Goes up by one on every change to the event (see the migration).
  version: number;
  detailsChangedAt: string | null;
  cancelledAt: string | null;
  createdAt: string;
  updatedAt: string;
};

type PublicEventRow = {
  id: number;
  organizer_id: number;
  organizer_display_name: string;
  title: string;
  description: string;
  location: string;
  starts_at: Date;
  total_seats: number;
  seats_booked: number;
  status: "scheduled" | "cancelled";
  version: number;
  details_changed_at: Date | null;
  cancelled_at: Date | null;
  created_at: Date;
  updated_at: Date;
};

// THE public read path. Every query that shows events to the public (one
// event now; the public list in issue 009) starts with this SELECT and maps
// rows with toPublicEvent. So a future visibility rule, e.g. "hide events
// whose organizer was banned", is written once, here, and can't be forgotten
// by one endpoint. Callers only add WHERE / ORDER BY / LIMIT with $n params.
export const PUBLIC_EVENT_SELECT = `
  SELECT e.id, e.organizer_id, u.display_name AS organizer_display_name,
         e.title, e.description, e.location, e.starts_at, e.total_seats,
         e.seats_booked, e.status, e.version, e.details_changed_at,
         e.cancelled_at, e.created_at, e.updated_at
  FROM events e
  JOIN users u ON u.id = e.organizer_id`;

const iso = (date: Date | null) => (date ? date.toISOString() : null);

export function toPublicEvent(row: PublicEventRow): PublicEvent {
  return {
    id: row.id,
    organizer: { id: row.organizer_id, displayName: row.organizer_display_name },
    title: row.title,
    description: row.description,
    location: row.location,
    startsAt: row.starts_at.toISOString(),
    totalSeats: row.total_seats,
    seatsLeft: row.total_seats - row.seats_booked,
    status: row.status,
    version: row.version,
    detailsChangedAt: iso(row.details_changed_at),
    cancelledAt: iso(row.cancelled_at),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export type EventsService = {
  // Create an event owned by organizerId. The input is already validated.
  create(organizerId: number, input: CreateEventInput): Promise<PublicEvent>;
  // One event as the public sees it, or null if there is none.
  getOne(id: number): Promise<PublicEvent | null>;
};

export function createEventsService({ db }: { db: pg.Pool }): EventsService {
  async function getOne(id: number): Promise<PublicEvent | null> {
    const { rows } = await db.query<PublicEventRow>(`${PUBLIC_EVENT_SELECT} WHERE e.id = $1`, [id]);
    return rows[0] ? toPublicEvent(rows[0]) : null;
  }

  return {
    async create(organizerId, input) {
      // starts_at is sent as the client's string ("...+01:00"), not a JS
      // Date: Postgres parses the offset itself and keeps microseconds.
      // seats_booked, status and version take their defaults.
      const { rows } = await db.query<{ id: number }>(
        `INSERT INTO events (organizer_id, title, description, location, starts_at, total_seats)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id`,
        [organizerId, input.title, input.description, input.location, input.startsAt, input.totalSeats],
      );
      const id = rows[0]?.id;
      if (id === undefined) throw new Error("insert returned no row");
      // Read it back through the one public read path, so the response is
      // exactly what GET /v1/events/:id returns (organizer name included).
      const event = await getOne(id);
      if (!event) throw new Error(`event ${id} vanished right after insert`);
      return event;
    },
    getOne,
  };
}
