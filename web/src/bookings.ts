import { apiRequest, type ApiResult } from "./api";
import type { ListPage, PublicEvent } from "./events";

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

// Which booking control the event page shows. Like isBookable, only a hint
// for the UI; the server decides for real.
// - "cancel": you hold an active booking and the event is still upcoming
//   and scheduled (the server allows cancelling until the start).
// - "book" / "login": no booking and the event can be booked; "login" for
//   a visitor.
// - "none": nothing to offer (full, started, cancelled).
export type BookingAction = "cancel" | "book" | "login" | "none";

export function bookingAction(
  event: PublicEvent,
  myBooking: Booking | null,
  loggedIn: boolean,
  now: Date = new Date(),
): BookingAction {
  if (myBooking?.status === "active") {
    return event.status === "scheduled" && new Date(event.startsAt) > now ? "cancel" : "none";
  }
  if (!isBookable(event, now)) return "none";
  return loggedIn ? "book" : "login";
}

// Why there is no Book button, for the event page, or null when the event
// can be booked. The exact opposite of isBookable, in words.
export function bookingClosedReason(event: PublicEvent, now: Date = new Date()): string | null {
  if (event.status === "cancelled") return "This event has been cancelled by the organizer.";
  if (new Date(event.startsAt) <= now) return "This event has already started, so booking is closed.";
  if (event.seatsLeft <= 0) return "This event is full. If someone cancels, you can book their seat here.";
  return null;
}

// Cancel one of my bookings. Safe to repeat: the server answers 200 with
// the cancelled booking again and frees the seat only once.
export function cancelBooking(bookingId: number, fetchFn?: typeof fetch): Promise<ApiResult<Booking>> {
  return apiRequest<Booking>(`/v1/bookings/${bookingId}/cancel`, { method: "POST", fetchFn });
}

// My active booking for an event, or null. So the page knows to show
// "Cancel booking" after a reload, not only right after booking.
export async function getMyBooking(eventId: number, fetchFn?: typeof fetch): Promise<ApiResult<Booking | null>> {
  const result = await apiRequest<{ booking: Booking | null }>(`/v1/events/${eventId}/bookings/mine`, { fetchFn });
  return result.ok ? { ...result, data: result.data.booking } : result;
}

// One row of GET /v1/me/bookings: the booking, a summary of its event, and
// two labels the server worked out when it read the list.
export type MyBooking = {
  id: number;
  status: "active" | "cancelled";
  createdAt: string;
  cancelledAt: string | null;
  event: { id: number; title: string; startsAt: string; location: string; status: "scheduled" | "cancelled" };
  // The organizer cancelled the event.
  eventCancelled: boolean;
  // The event's time or location changed after this booking was made.
  detailsChanged: boolean;
};

// The two tabs of My bookings. Each has its own cursor: the server refuses
// a cursor from one tab on the other.
export type BookingsTab = "upcoming" | "past";

// GET /v1/me/bookings?when=...: one page of my bookings for one tab.
// null = the first page; otherwise the nextCursor of the page before.
export function listMyBookings(
  when: BookingsTab,
  cursor: string | null,
  fetchFn?: typeof fetch,
): Promise<ApiResult<ListPage<MyBooking>>> {
  const query = cursor === null ? `?when=${when}` : `?when=${when}&cursor=${encodeURIComponent(cursor)}`;
  return apiRequest<ListPage<MyBooking>>(`/v1/me/bookings${query}`, { fetchFn });
}

// The badges shown next to a booking in My bookings, in display order.
export function myBookingLabels(item: MyBooking): string[] {
  const labels: string[] = [];
  if (item.status === "cancelled") labels.push("Booking cancelled");
  if (item.eventCancelled) labels.push("Event cancelled");
  if (item.detailsChanged) labels.push("Updated");
  return labels;
}
