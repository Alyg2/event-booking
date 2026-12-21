import { z } from "zod";

// The largest value of a Postgres integer (int4) column, like events.id.
const MAX_INT4 = 2_147_483_647;

// The body of POST /v1/events. JSON fields are camelCase; the SQL columns are
// snake_case; the service maps between them.
//
// `now` is the app's clock, so "in the future" uses the same clock as
// everything else (and tests can move it). The database never sees a past
// start time from this endpoint, but the column has no such CHECK: tests and
// the seed need to write past events directly.
export function createEventSchema(now: () => Date) {
  return z.object({
    title: z.string().trim().min(1, "Required").max(120, "Must be at most 120 characters"),
    description: z.string().trim().max(5000, "Must be at most 5000 characters").default(""),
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
  });
}

export type CreateEventInput = z.infer<ReturnType<typeof createEventSchema>>;

// The :id in /v1/events/:id. Digits only, no leading zero, and small enough
// for the integer id column: "99999999999" would make Postgres throw
// "out of range for type integer", a 500, so it's refused here as a 400.
// (z.coerce.number() would also accept " 1", "1e3" and "0x10".)
export const eventIdSchema = z
  .string()
  .regex(/^[1-9][0-9]{0,9}$/, "Must be a positive whole number")
  .transform(Number)
  .refine((id) => id <= MAX_INT4, "Too large");
