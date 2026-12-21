import { apiRequest, type ApiResult } from "./api";
import type { PublicEvent } from "./events";

// What POST /v1/events/:id/bookings and GET /v1/bookings/:id return.
export type Booking = {
  id: number;
  eventId: number;
  status: "active" | "cancelled";
  createdAt: string;
  cancelledAt: string | null;
};

// Whether to offer the Book button: scheduled, not started, a seat left.
// Only a hint for the UI, using the browser's clock and a copy of the event
// that may be a little old. The server decides for real, in the booking
// transaction, and the page shows its error if the hint was wrong.
export function isBookable(event: PublicEvent, now: Date = new Date()): boolean {
  return event.status === "scheduled" && new Date(event.startsAt) > now && event.seatsLeft > 0;
}

// Book one seat as the logged-in user. `key` is the Idempotency-Key: the
// same key for retries of the same attempt, a new one for a new attempt.
export function bookEvent(eventId: number, key: string, fetchFn?: typeof fetch): Promise<ApiResult<Booking>> {
  return apiRequest<Booking>(`/v1/events/${eventId}/bookings`, {
    method: "POST",
    headers: { "Idempotency-Key": key },
    fetchFn,
  });
}

// The outcome is unknown when the network failed (status 0: maybe the
// request never arrived, maybe only the answer was lost) or a 5xx came back
// (e.g. a proxy timed out while our server was still booking). Anything
// else (201, 409 EVENT_FULL, 401 ...) is a definite answer.
function outcomeUnknown(result: ApiResult<Booking>): boolean {
  return result.status === 0 || result.status >= 500;
}

// Returns a book(eventId) function for the Book button: one Idempotency-Key
// per booking attempt. A click makes a new key, unless the previous click
// for the same event ended with an unknown outcome: then the click is a
// retry and sends the SAME key, so if the first request did book, the
// server replays that booking instead of making a second one (or saying
// ALREADY_BOOKED). `newKey` is a parameter so tests get predictable keys.
export function createBooker(newKey: () => string = () => crypto.randomUUID()) {
  // The attempt whose outcome we don't know yet, if any.
  let unresolved: { eventId: number; key: string } | null = null;

  return async function book(eventId: number, fetchFn?: typeof fetch): Promise<ApiResult<Booking>> {
    const key = unresolved?.eventId === eventId ? unresolved.key : newKey();
    const result = await bookEvent(eventId, key, fetchFn);
    unresolved = outcomeUnknown(result) ? { eventId, key } : null;
    return result;
  };
}
