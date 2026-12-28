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

// The words of a search: "  postgres   library " is ["postgres", "library"].
export function searchWords(q: string): string[] {
  return q.split(/\s+/).filter((word) => word !== "");
}

const MAX_SEARCH_WORDS = 10;

// ?q=, the text search. Each word becomes one more condition on every row
// read, so their number is capped. Postgres text can't hold a NUL character
// and would throw, a 500, so it's refused here. An empty search box is not an
// error: it means "no text filter".
const searchText = z
  .string()
  .trim()
  .max(100, "Must be at most 100 characters")
  .refine((q) => !q.includes("\0"), "Must not contain a NUL character")
  .refine((q) => searchWords(q).length <= MAX_SEARCH_WORDS, `Must be at most ${MAX_SEARCH_WORDS} words`)
  .transform((q) => (q === "" ? undefined : q));

// The query of GET /v1/events. Kept a plain object of strings and numbers,
// so it is easy to turn into a cache key later (issue 019).
//
// No from / to: upcoming events, starts_at > now() (the database's clock).
// If either is given, the range replaces "upcoming": from is inclusive
// (starts_at >= from), to is exclusive (starts_at < to), and either can be
// left open. So ?to=... alone includes past events too. Inclusive start +
// exclusive end means back-to-back ranges (January, then February) never
// show an event twice or miss one at exactly midnight.
// q narrows whichever of the two applies: every word must appear somewhere in
// the title, description or location.
// from / to stay the client's strings here; the service turns them into one
// canonical UTC spelling (canonicalListQuery below) before using them.
export const listEventsQuerySchema = z
  .object({
    limit: limitSchema,
    cursor: z.string().optional(),
    q: searchText.optional(),
    from: instant.optional(),
    to: instant.optional(),
  })
  .refine(
    ({ from, to }) => from === undefined || to === undefined || new Date(from).getTime() < new Date(to).getTime(),
    { message: "Must be after from", path: ["to"] },
  );

export type ListEventsQuery = z.infer<typeof listEventsQuerySchema>;

// One spelling per instant, so equivalent queries share a cache key (issue
// 019) and a cursor scope: "2030-01-01T01:00:00+01:00" and
// "2030-01-01T00:00:00Z" both become "2030-01-01T00:00:00.000Z".
// toISOString alone would drop digits past the millisecond (a JS Date only
// keeps milliseconds), and ?from=...00.000001Z must not become ...00.000Z:
// that would change which events match. So the date is converted without
// them and they are put back (offsets are whole minutes, so they never
// touch the fraction). Only called on values the schema already accepted.
export function canonicalInstant(value: string): string {
  const match = /^(.*T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/i.exec(value);
  if (!match) throw new Error("not an ISO 8601 instant with a timezone");
  const [, dateTime, fraction = "", zone] = match;
  const millis = fraction.slice(0, 3).padEnd(3, "0");
  const beyondMillis = fraction.slice(3).replace(/0+$/, "");
  const utc = new Date(`${dateTime}.${millis}${zone}`).toISOString();
  return beyondMillis ? utc.replace(/Z$/, `${beyondMillis}Z`) : utc;
}

// The parsed list query with from / to in their one canonical spelling, and
// one space between the words of q.
// Applied before anything else uses the query (cursor scope, SQL, cache key).
export function canonicalListQuery(query: ListEventsQuery): ListEventsQuery {
  const canonical: ListEventsQuery = { limit: query.limit };
  if (query.cursor !== undefined) canonical.cursor = query.cursor;
  if (query.q !== undefined) canonical.q = searchWords(query.q).join(" ");
  if (query.from !== undefined) canonical.from = canonicalInstant(query.from);
  if (query.to !== undefined) canonical.to = canonicalInstant(query.to);
  return canonical;
}

// The filter part of a list cache key: built from the PARSED, canonical
// query (defaults applied), never the raw query string, with the fields in
// a fixed order. So ?limit=20 and no limit, or from=01:00+01:00 and
// from=00:00Z, share one key. The cursor is a separate part of the key.
// q isn't in it because a search never reaches the cache (service.ts).
export function listCacheFilter(query: ListEventsQuery): string {
  return JSON.stringify({ limit: query.limit, from: query.from ?? null, to: query.to ?? null });
}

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
