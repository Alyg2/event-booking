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

// Book one seat as the logged-in user. (Idempotency-Key: issue 013.)
export function bookEvent(eventId: number, fetchFn?: typeof fetch): Promise<ApiResult<Booking>> {
  return apiRequest<Booking>(`/v1/events/${eventId}/bookings`, { method: "POST", fetchFn });
}
