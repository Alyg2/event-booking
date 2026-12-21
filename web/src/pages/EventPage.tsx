import { useEffect, useState } from "react";
import type { User } from "../auth";
import { createBooker, isBookable, type Booking } from "../bookings";
import { formatEventTime, getEvent, type PublicEvent } from "../events";
import { Link } from "../Link";
import { NotFoundPage } from "./NotFoundPage";

type State =
  | { kind: "loading" }
  | { kind: "loaded"; event: PublicEvent }
  | { kind: "notFound" }
  | { kind: "error"; message: string };

// The Book button's state. "booked" holds the booking the API returned.
type BookingState =
  | { kind: "idle" }
  | { kind: "booking" }
  | { kind: "booked"; booking: Booking }
  | { kind: "failed"; message: string };

// /events/:id: one event, readable by anyone. Logged-in users can book it.
export function EventPage({ id, user }: { id: string; user: User | null }) {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [bookingState, setBookingState] = useState<BookingState>({ kind: "idle" });
  // One booker per page: it remembers the Idempotency-Key of an attempt
  // whose outcome is unknown, so clicking again after a network error resends the same key.
  const [bookSeat] = useState(() => createBooker());

  useEffect(() => {
    // Ignore a late answer for an id we've already navigated away from.
    let current = true;
    setState({ kind: "loading" });
    setBookingState({ kind: "idle" });
    void getEvent(id).then((result) => {
      if (!current) return;
      if (result.ok) setState({ kind: "loaded", event: result.data });
      // 400: the id can't be an event id ("/events/abc"); for a visitor
      // that's the same as an event that doesn't exist.
      else if (result.status === 404 || result.status === 400) setState({ kind: "notFound" });
      else setState({ kind: "error", message: result.message });
    });
    return () => {
      current = false;
    };
  }, [id]);

  if (state.kind === "loading") return <p className="muted">Loading…</p>;
  if (state.kind === "notFound") return <NotFoundPage title="Event not found" />;
  if (state.kind === "error") return <p role="alert">Could not load the event: {state.message}</p>;

  const { event } = state;

  async function handleBook() {
    setBookingState({ kind: "booking" });
    const result = await bookSeat(event.id);
    setBookingState(result.ok ? { kind: "booked", booking: result.data } : { kind: "failed", message: result.message });
    // Success or not, the seat count has probably changed (ours, or the
    // last seat went to someone else): show the server's current copy.
    const fresh = await getEvent(String(event.id));
    if (fresh.ok) setState({ kind: "loaded", event: fresh.data });
  }

  return (
    <article className="event">
      <h2>
        {event.title} {event.status === "cancelled" && <span className="badge badge-cancelled">Cancelled</span>}
      </h2>
      <dl>
        <dt>When</dt>
        {/* startsAt is UTC; this shows it in the viewer's own timezone. */}
        <dd>
          <time dateTime={event.startsAt}>{formatEventTime(event.startsAt)}</time>
        </dd>
        <dt>Where</dt>
        <dd>{event.location}</dd>
        <dt>Seats left</dt>
        <dd>
          {event.seatsLeft} of {event.totalSeats}
        </dd>
        <dt>Organizer</dt>
        <dd>{event.organizer.displayName}</dd>
      </dl>
      {/* Plain text: React escapes it, so a description can't inject HTML. */}
      {event.description && <p className="event-description">{event.description}</p>}

      <section className="booking">
        {bookingState.kind === "booked" ? (
          <p role="status">You're booked. See you there!</p>
        ) : (
          isBookable(event) &&
          (user ? (
            <>
              {/* Consent before booking: the attendee list shows these. */}
              <p className="muted">The organizer will see your name and email.</p>
              <button type="button" onClick={() => void handleBook()} disabled={bookingState.kind === "booking"}>
                {bookingState.kind === "booking" ? "Booking…" : "Book a seat"}
              </button>
            </>
          ) : (
            <p className="muted">
              <Link to="/login">Log in</Link> to book a seat.
            </p>
          ))
        )}
        {bookingState.kind === "failed" && <p role="alert">Could not book: {bookingState.message}</p>}
      </section>
    </article>
  );
}
