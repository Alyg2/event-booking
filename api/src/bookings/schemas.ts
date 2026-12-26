import { z } from "zod";
import { limitSchema } from "../pagination.js";

// The query of GET /v1/me/bookings. `when` picks the tab: "upcoming"
// (the default, events that haven't started) or "past" (started ones).
// Anything else is a 400: a typo like ?when=pasts should be an error, not
// quietly show the upcoming tab.
export const listMyBookingsQuerySchema = z.object({
  when: z.enum(["upcoming", "past"]).default("upcoming"),
  limit: limitSchema,
  cursor: z.string().optional(),
});

export type ListMyBookingsQuery = z.infer<typeof listMyBookingsQuerySchema>;
export type BookingsWhen = ListMyBookingsQuery["when"];
