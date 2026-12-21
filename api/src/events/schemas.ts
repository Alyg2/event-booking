import { z } from "zod";
import { limitSchema } from "../pagination.js";

// The largest value of a Postgres integer (int4) column, like events.id.
const MAX_INT4 = 2_147_483_647;

// The editable fields of an event and their limits, shared by create and
// edit so the two can never disagree. JSON fields are camelCase; the SQL
// columns are snake_case; the service maps between them.
//
// `now` is the app's clock, so "in the future" uses the same clock as
// everything else (and tests can move it). The database never sees a past
// start time from these endpoints, but the column has no such CHECK: tests and
// the seed need to write past events directly.
function eventFields(now: () => Date) {
  return {
    title: z.string().trim().min(1, "Required").max(120, "Must be at most 120 characters"),
    description: z.string().trim().max(5000, "Must be at most 5000 characters"),
    location: z.string().trim().min(1, "Required").max(200, "Must be at most 200 characters"),
    // An ISO 8601 instant that says which timezone it is in: "...Z" or
    // "...+01:00". "2027-01-15T19:30" is refused: 19:30 where? The API never
    // guesses; the browser knows its timezone and converts before sending.
    startsAt: z.iso
      .datetime({ offset: true, message: "Must be an ISO 8601 date-time with Z or an offset, e.g. 2027-01-15T19:30:00Z" })
      .refine((value) => new Date(value).getTime() > now().getTime(), "Must be in the future"),
    totalSeats: z
      .number()
      .int("Must be a whole number")
      .min(1, "Must be at least 1")
      .max(10000, "Must be at most 10000"),
  };
}

// The body of POST /v1/events. Unknown fields (seatsBooked, status...) are
// dropped.
export function createEventSchema(now: () => Date) {
  const fields = eventFields(now);
  return z.object({ ...fields, description: fields.description.default("") });
}

export type CreateEventInput = z.infer<ReturnType<typeof createEventSchema>>;

// The body of PATCH /v1/events/:id: any non-empty subset of the five
// editable fields, with the same limits as create. A field left out stays
// as it is; null is refused (no column can be empty). Strict: an unknown
// field like seatsBooked or status is a 400, not silently dropped, so a
// client that thinks it changed something hears that it didn't.
export function editEventSchema(now: () => Date) {
  const fields = eventFields(now);
  return z
    .strictObject({
      title: fields.title.optional(),
      description: fields.description.optional(),
      location: fields.location.optional(),
      startsAt: fields.startsAt.optional(),
      totalSeats: fields.totalSeats.optional(),
    })
    .refine((input) => Object.values(input).some((value) => value !== undefined), "Send at least one field to change");
}

export type EditEventInput = z.infer<ReturnType<typeof editEventSchema>>;

// The :id in /v1/events/:id. Digits only, no leading zero, and small enough
// for the integer id column: "99999999999" would make Postgres throw
// "out of range for type integer", a 500, so it's refused here as a 400.
// (z.coerce.number() would also accept " 1", "1e3" and "0x10".)
export const eventIdSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,9}$/, "Must be a positive whole number")
  .transform(Number)
  .refine((id) => id <= MAX_INT4, "Too large");

// An instant that names its timezone, for ?from= and ?to=.
const instant = z.iso.datetime({
  offset: true,
  message: "Must be an ISO 8601 date-time with Z or an offset, e.g. 2027-01-15T19:30:00Z",
});

// The query of GET /v1/events. Kept a plain object of strings and numbers,
// so it is easy to turn into a cache key later (issue 019).
//
// No from / to: upcoming events, starts_at > now() (the database's clock).
// If either is given, the range replaces "upcoming": from is inclusive
// (starts_at >= from), to is exclusive (starts_at < to), and either can be
// left open. So ?to=... alone includes past events too. Inclusive start +
// exclusive end means back-to-back ranges (January, then February) never
// show an event twice or miss one at exactly midnight.
// from / to stay the client's strings: Postgres parses the offset itself.
export const listEventsQuerySchema = z
  .object({
    limit: limitSchema,
    cursor: z.string().optional(),
    from: instant.optional(),
    to: instant.optional(),
  })
  .refine(
    ({ from, to }) => from === undefined || to === undefined || new Date(from).getTime() < new Date(to).getTime(),
    { message: "Must be after from", path: ["to"] },
  );

export type ListEventsQuery = z.infer<typeof listEventsQuerySchema>;

// The query of GET /v1/me/events: just paging.
export const listMyEventsQuerySchema = z.object({
  limit: limitSchema,
  cursor: z.string().optional(),
});

export type ListMyEventsQuery = z.infer<typeof listMyEventsQuerySchema>;

// What a public-list (and My events) cursor holds: the (starts_at, id) of the last event on
// the page. startsAt is Postgres's own text for the timestamp, in UTC with
// all six microsecond digits ("2030-01-01T19:00:00.123456Z"), never a JS
// Date, which only keeps milliseconds. Checked strictly (a real calendar
// date, year 1 or later, id in the integer range) because anyone can forge
// a cursor, and a value Postgres can't parse would otherwise be a 500.
export const cursorKeySchema = z.object({
  startsAt: z.iso
    .datetime({ precision: 6 })
    .refine((value) => !value.startsWith("0000"), "Year must be 1 or later"),
  id: z.number().int().min(1).max(MAX_INT4),
});

export type CursorKey = z.infer<typeof cursorKeySchema>;

// The query of GET /v1/events/:id/attendees: just paging.
export const listAttendeesQuerySchema = z.object({
  limit: limitSchema,
  cursor: z.string().optional(),
});

export type ListAttendeesQuery = z.infer<typeof listAttendeesQuerySchema>;

// What an attendee-list cursor holds: the (created_at, booking id) of the
// last attendee on the page. bookedAt is Postgres's text for created_at
// with all six microsecond digits, for the same reason as startsAt above:
// two bookings in the same millisecond (easy under load) must not merge.
export const attendeeCursorKeySchema = z.object({
  bookedAt: z.iso
    .datetime({ precision: 6 })
    .refine((value) => !value.startsWith("0000"), "Year must be 1 or later"),
  id: z.number().int().min(1).max(MAX_INT4),
});

export type AttendeeCursorKey = z.infer<typeof attendeeCursorKeySchema>;
