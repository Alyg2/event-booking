import { apiRequest, type ApiResult } from "./api";
import type { ListPage } from "./events";

// One row of GET /v1/events/:id/attendees (organizer only). bookedAt is an
// ISO 8601 UTC string.
export type Attendee = {
  bookingId: number;
  displayName: string;
  // null if they deleted their account.
  email: string | null;
  bookedAt: string;
};

// GET /v1/events/:id/attendees: active bookings, oldest first. null = the
// first page; otherwise the nextCursor of the page before. A non-organizer
// gets 403 FORBIDDEN (the page only offers this on your own events).
export function listAttendees(
  eventId: number,
  cursor: string | null,
  fetchFn?: typeof fetch,
): Promise<ApiResult<ListPage<Attendee>>> {
  const query = cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`;
  return apiRequest<ListPage<Attendee>>(`/v1/events/${eventId}/attendees${query}`, { fetchFn });
}

// "Load more" for attendees: like appendPage in events.ts, but attendees are
// keyed by bookingId. Guards against a double click appending a page twice.
export function appendAttendees(shown: Attendee[], next: Attendee[]): Attendee[] {
  const seen = new Set(shown.map((item) => item.bookingId));
  return [...shown, ...next.filter((item) => !seen.has(item.bookingId))];
}
